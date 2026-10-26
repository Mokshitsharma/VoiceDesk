import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import cors from 'cors';
import { WebSocketServer } from 'ws';

import { config } from './config/index.js';
import { logger } from './util/logger.js';
import { mongoReady as defaultMongoReady } from './config/db.js';
import { clientsRouter } from './api/clients.js';
import { CallHandler } from './ws/callHandler.js';
import { tryAcquireCallSlot, releaseCallSlot, activeCalls } from './ws/callLimiter.js';
import { resolveApiKey as defaultResolveApiKey, cacheStats } from './middleware/auth.js';
import { inc, renderMetrics } from './util/metrics.js';
import { breakers } from './util/circuitBreaker.js';
import { postCallQueue } from './services/calls/postCall.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '../../frontend');

/**
 * Origin policy shared by CORS (REST) and the WebSocket upgrade.
 * - No Origin header (curl, server-to-server, tests): allowed — not a browser, so no CSWSH risk.
 * - Origin in ALLOWED_ORIGINS: allowed.
 * - Otherwise only same-origin (Origin host === Host header).
 */
export function isOriginAllowed(origin, host, allowed = config.security.allowedOrigins) {
  if (!origin) return true;
  if (allowed.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Builds the HTTP + WebSocket server without listening. Dependencies are injectable so
 * the integration tests run offline with mocked STT/TTS/LLM and no MongoDB.
 */
export function createServer({
  resolveApiKey = defaultResolveApiKey,
  mongoReady = defaultMongoReady,
  handlerDeps = {},
} = {}) {
  const state = { draining: false, pendingAuth: 0 };
  const handlers = new Set();

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.setHeader('x-request-id', req.id);
    res.on('finish', () => inc('voicedesk_http_requests_total', { status: Math.floor(res.statusCode / 100) + 'xx' }));
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );
  app.use(
    cors((req, cb) => {
      const ok = isOriginAllowed(req.headers.origin, req.headers.host);
      cb(null, { origin: ok && req.headers.origin ? req.headers.origin : false });
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  // Lets the public demo page prefill the demo business's key. Returns null outside demo mode.
  app.get('/demo-config', (_req, res) => res.json({ apiKey: config.demoApiKey || null }));

  // Liveness: the process is up.
  app.get('/healthz', (_req, res) =>
    res.json({ ok: true, mongo: mongoReady(), providers: config.providers, uptime: process.uptime() }),
  );
  // Readiness: can take new calls (DB up, not draining).
  app.get('/readyz', (_req, res) => {
    const ready = mongoReady() && !state.draining;
    res.status(ready ? 200 : 503).json({ ready, mongo: mongoReady(), draining: state.draining });
  });

  app.get('/metrics', (req, res) => {
    if (config.metricsToken && req.headers.authorization !== `Bearer ${config.metricsToken}`) {
      return res.status(401).end();
    }
    const c = cacheStats();
    res.type('text/plain').send(
      renderMetrics({
        voicedesk_active_calls: activeCalls(),
        voicedesk_client_cache_hit_ratio: c.hitRatio,
        voicedesk_post_call_queue_size: postCallQueue.size,
        voicedesk_post_call_dead_letter: postCallQueue.deadLetter.length,
        ...Object.fromEntries(
          Object.entries(breakers).map(([k, b]) => [`voicedesk_breaker_open{dep="${k}"}`, b.state === 'open' ? 1 : 0]),
        ),
      }),
    );
  });

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api/', apiLimiter);
  app.use('/api/clients', clientsRouter);
  app.use(express.static(frontendDir));

  app.use((err, req, res, _next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload too large' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    logger.error({ err: err.message, reqId: req.id }, 'request error');
    res.status(500).json({ error: 'internal error' });
  });

  const server = http.createServer(app);
  // maxPayload: the ws library closes the socket (1009) on any larger frame/message.
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.security.wsMaxPayloadBytes });

  const rejectUpgrade = (socket, status, message) => {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== '/call/connect') return socket.destroy();
    if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
      inc('voicedesk_ws_rejected_total', { reason: 'origin' });
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    if (state.draining || !mongoReady()) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (state.pendingAuth >= config.security.wsMaxPendingAuth) return rejectUpgrade(socket, 503, 'Service Unavailable');

    wss.handleUpgrade(req, socket, head, (ws) => authenticate(ws, req));
  });

  /**
   * Auth happens in the FIRST WebSocket message — {"type":"auth","apiKey":"..."} — so the
   * key never appears in a URL, proxy access log or browser history. Anything else first,
   * or nothing within WS_AUTH_TIMEOUT_MS, closes the socket with 4401.
   */
  function authenticate(ws, req) {
    state.pendingAuth++;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        state.pendingAuth--;
      }
    };
    const fail = (code, reason) => {
      finish();
      inc('voicedesk_ws_rejected_total', { reason });
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'error', code, reason }));
        ws.close(code === 429 ? 4429 : code === 503 ? 4503 : 4401, reason);
      }
    };
    const timer = setTimeout(() => fail(401, 'auth timeout'), config.security.wsAuthTimeoutMs);
    ws.on('close', () => {
      clearTimeout(timer);
      finish();
    });

    // Frames the client sends right after auth (mode/start/audio) arrive while the key
    // lookup is still in flight; hold a bounded number and replay them to the handler.
    const early = [];
    const buffer = (data, isBinary) => {
      if (early.length < 50) early.push([data, isBinary]);
    };

    ws.once('message', async (data, isBinary) => {
      clearTimeout(timer);
      ws.on('message', buffer);
      let msg = null;
      if (!isBinary && data.length <= config.security.wsMaxControlBytes) {
        try {
          msg = JSON.parse(data.toString());
        } catch {
          msg = null;
        }
      }
      if (!msg || msg.type !== 'auth' || typeof msg.apiKey !== 'string') return fail(401, 'auth required');

      let client;
      try {
        client = await resolveApiKey(msg.apiKey);
      } catch (err) {
        logger.error({ err: err.message }, 'api key lookup failed during ws auth');
        return fail(503, 'auth unavailable');
      }
      if (!client) return fail(401, 'invalid api key');
      if (ws.readyState !== ws.OPEN) return finish();

      // Direct remote address only — NOT X-Forwarded-For, which a client can spoof.
      // (Behind a trusted load balancer, set the per-IP cap accordingly; see docs/architecture.md.)
      const ip = req.socket.remoteAddress || 'unknown';
      const clientId = client._id.toString();
      const slot = await tryAcquireCallSlot(ip, clientId);
      if (!slot.ok) {
        logger.warn({ clientId, reason: slot.reason }, 'call rejected — rate limited');
        return fail(429, slot.reason);
      }
      finish();
      if (ws.readyState !== ws.OPEN) return releaseCallSlot(ip, clientId);
      ws.off('message', buffer);
      const handler = new CallHandler(ws, client, handlerDeps);
      handlers.add(handler);
      for (const [d, b] of early.splice(0)) ws.emit('message', d, b);
      ws.on('close', () => {
        handlers.delete(handler);
        releaseCallSlot(ip, clientId);
      });
    });
  }

  /** Graceful shutdown: stop new calls, end live calls politely, flush post-call queue. */
  async function shutdown({ graceMs = 3000 } = {}) {
    state.draining = true;
    for (const h of handlers) h.shutdown();
    const deadline = Date.now() + graceMs;
    while (handlers.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    wss.clients.forEach((ws) => ws.terminate());
    await postCallQueue.drain(graceMs);
    await new Promise((r) => server.close(() => r()));
  }

  return { app, server, wss, state, shutdown };
}
