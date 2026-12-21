import fs from 'node:fs';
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
import { admitDemoCall, releaseDemoCall, demoSecondsLeft } from './ws/demoLimiter.js';
import { liveBudgetOk } from './services/groq/quota.js';
import { prewarmGroq } from './services/groq/client.js';
import { publicShops, shopConfig, SHOP_IDS, DEFAULT_SHOP } from './demo/shops.js';
import { validateProducts } from './services/negotiation/pricing.js';
import { extractPhone } from './services/negotiation/parser.js';
import { Lead, LEAD_ROLES, newLeadToken, hashLeadToken, findLeadByToken as defaultFindLead, takeAccountCall as defaultTakeAccountCall } from './models/Lead.js';

/** Groq reachability for /healthz: GET /models (no quota used), at most once a minute. */
let groqCheck = { at: 0, value: null };
async function groqReachable() {
  if (!config.groq.apiKey) return { configured: false };
  if (Date.now() - groqCheck.at > 60_000) {
    const ms = await prewarmGroq();
    groqCheck = { at: Date.now(), value: { configured: true, reachable: ms != null, ms } };
  }
  return { ...groqCheck.value, checkedAt: new Date(groqCheck.at).toISOString() };
}
import { Client } from './models/Client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, process.env.FRONTEND_DIR || '../../frontend/dist');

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
 * Caller IP for the WebSocket upgrade. Behind TRUST_PROXY trusted hops (Render: 1) the
 * client is the entry that many places from the end of X-Forwarded-For; entries before it
 * are client-supplied and ignored. With TRUST_PROXY=0 the socket address is used.
 */
export function clientIpOf(req, hops = config.trustProxy) {
  const direct = req.socket?.remoteAddress || 'unknown';
  if (!hops) return direct;
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!xff.length) return direct;
  return xff[Math.max(0, xff.length - hops)];
}

let demoCache = { client: null, expires: 0 };
/** The one client flagged isPublicDemo (cached briefly). Null if none or no DB. */
export async function defaultResolveDemoClient() {
  if (demoCache.expires > Date.now()) return demoCache.client;
  const client = await Client.findOne({ isPublicDemo: true });
  demoCache = { client, expires: Date.now() + config.clientCacheTtlMs };
  return client;
}

/**
 * Builds the HTTP + WebSocket server without listening. Dependencies are injectable so
 * the integration tests run offline with mocked STT/TTS/LLM and no MongoDB.
 */
export function createServer({
  resolveApiKey = defaultResolveApiKey,
  resolveDemoClient = defaultResolveDemoClient,
  findLead = defaultFindLead,
  takeAccountCall = defaultTakeAccountCall,
  mongoReady = defaultMongoReady,
  handlerDeps = {},
} = {}) {
  const state = { draining: false, pendingAuth: 0 };
  const handlers = new Set();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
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
          // The server voice's MP3s are played from blob: URLs.
          mediaSrc: ["'self'", 'blob:'],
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

  // Public call page: is there a demo business, and is today's voice budget used up?
  // Never returns an API key — demo calls authenticate as {type:"auth",demo:true}.
  app.get('/demo-config', async (_req, res) => {
    let demo = null;
    try {
      demo = mongoReady() ? await resolveDemoClient() : null;
    } catch {
      demo = null;
    }
    const secondsLeft = demo ? await demoSecondsLeft() : 0;
    const budget = await liveBudgetOk();
    res.json({
      enabled: !!demo,
      businessName: demo?.businessName || null,
      maxCallSeconds: config.demo.maxCallSeconds,
      limitReached: !!demo && (secondsLeft < 15 || !budget.ok),
      minutesLeftToday: Math.floor(secondsLeft / 60),
      videoUrl: config.demo.videoUrl || null,
      requireProfile: config.demo.requireProfile,
      // The demo store with its editable prices (the visitor plays the seller).
      shops: demo ? publicShops() : [],
      // For the page's credit line only; no keys or limits.
      llmModel: config.groq.llmModel.replace(/^.*\//, ''),
    });
  });

  // The visitor's profile before the demo: one account per browser. Returns a token the page
  // keeps; demo calls send it. With the page's current token the same account is updated;
  // without one a new account is made (the mobile number is never a key: nothing verifies it).
  app.post('/demo/lead', async (req, res, next) => {
    try {
      if (!mongoReady()) return res.status(503).json({ error: 'The demo is not available right now.' });
      const b = req.body || {};
      const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      const name = str(b.name, 60);
      const email = str(b.email, 120).toLowerCase();
      const company = str(b.company, 80);
      const phoneRaw = str(b.phone, 20);
      const phone = extractPhone(phoneRaw);
      if (name.length < 2) return res.status(400).json({ error: 'Please enter your name.', field: 'name' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.', field: 'email' });
      if (!phone) return res.status(400).json({ error: 'Please enter your 10-digit mobile number.', field: 'phone' });
      if (!LEAD_ROLES.includes(b.role)) return res.status(400).json({ error: 'Please pick what you do.', field: 'role' });
      if (b.consent !== true) return res.status(400).json({ error: 'Please agree to be contacted about this demo.', field: 'consent' });
      const fields = { name, email, phone, role: b.role, company };
      const current = await findLead(b.token);
      if (current) {
        await Lead.updateOne({ _id: current._id }, { $set: fields });
        return res.status(200).json({ token: b.token, name });
      }
      const token = newLeadToken();
      await Lead.create({ ...fields, tokenHash: hashLeadToken(token) });
      res.status(201).json({ token, name });
    } catch (err) {
      next(err);
    }
  });

  // The latest text-eval report (backend/eval/results.md) for the "How it works" page.
  app.get('/eval/results', (_req, res) => {
    fs.readFile(path.resolve(__dirname, '../eval/results.md'), 'utf8', (err, text) => {
      if (err) return res.status(404).json({ error: 'no eval results yet' });
      res.type('text/plain').send(text);
    });
  });

  // Liveness: the process is up.
  // Liveness also reports MongoDB and whether Groq answers (never fails the check on Groq).
  app.get('/healthz', async (_req, res) =>
    res.json({ ok: true, mongo: mongoReady(), groq: await groqReachable(), providers: config.providers, uptime: process.uptime() }),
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
  // The page is a Vite build (frontend/dist). Without a build, say how to make one.
  if (!fs.existsSync(path.join(frontendDir, 'index.html'))) {
    console.warn(`[voicedesk] no built page at ${frontendDir}: run "npm run build" in frontend/`);
  }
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
   * key never appears in a URL, proxy access log or browser history. The public call page
   * sends {"type":"auth","demo":true} instead and reaches the isPublicDemo client only. Anything else first,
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
    const fail = (code, reason, limit) => {
      finish();
      inc('voicedesk_ws_rejected_total', { reason: limit || reason });
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'error', code, reason, ...(limit ? { limit } : {}) }));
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
      const isDemo = msg?.type === 'auth' && msg.demo === true && msg.apiKey == null;
      let lead = null;
      if (isDemo && config.demo.requireProfile) {
        try {
          lead = await findLead(msg.lead);
        } catch (err) {
          logger.error({ err: err.message }, 'lead lookup failed during ws auth');
          return fail(503, 'auth unavailable');
        }
        if (!lead) return fail(401, 'fill in your profile first', 'no_profile');
      }
      if (!msg || msg.type !== 'auth' || (!isDemo && typeof msg.apiKey !== 'string')) return fail(401, 'auth required');

      let client;
      try {
        client = isDemo ? await resolveDemoClient() : await resolveApiKey(msg.apiKey);
      } catch (err) {
        logger.error({ err: err.message }, 'client lookup failed during ws auth');
        return fail(503, 'auth unavailable');
      }
      if (!client) return fail(401, isDemo ? 'no public demo configured' : 'invalid api key');
      if (ws.readyState !== ws.OPEN) return finish();

      // X-Forwarded-For only from TRUST_PROXY trusted hops (see clientIpOf).
      const ip = clientIpOf(req);
      const clientId = client._id.toString();

      // Public demo: daily voice budget, 2 concurrent calls, N calls per IP per hour —
      // checked before any STT/TTS/LLM work starts.
      let admission = null;
      if (isDemo) {
        // Groq free tier: no new demo call once today's LLM or Whisper budget is used up.
        if (!(await liveBudgetOk()).ok) {
          logger.warn('demo call rejected — groq daily budget used up');
          return fail(429, 'demo limit reached for today', 'daily_limit');
        }
        admission = await admitDemoCall(ip, activeCalls(), { perAccount: !!lead?._id });
        if (!admission.ok) {
          logger.warn({ reason: admission.code }, 'demo call rejected');
          return fail(429, admission.reason, admission.code);
        }
        // Per account (mobile number): N demo calls a day, counted only once the call is admitted.
        if (lead?._id) {
          let ok = false;
          try {
            ok = await takeAccountCall(lead._id, config.demo.callsPerAccountPerDay);
          } catch (err) {
            logger.error({ err: err.message }, 'account call count failed');
          }
          if (!ok) {
            await releaseDemoCall(admission, 0);
            return fail(429, 'demo calls for this number are used up today; try again tomorrow', 'account_daily_limit');
          }
        }
      }
      const slot = await tryAcquireCallSlot(ip, clientId);
      if (!slot.ok) {
        await releaseDemoCall(admission, 0);
        logger.warn({ clientId, reason: slot.reason }, 'call rejected — rate limited');
        return fail(429, slot.reason);
      }
      finish();
      if (ws.readyState !== ws.OPEN) {
        await releaseDemoCall(admission, 0);
        return releaseCallSlot(ip, clientId);
      }
      ws.off('message', buffer);
      // A demo call runs the demo store (an unknown or old shop id gets the default one),
      // with the visitor's own price edits; edits that break a rule are dropped.
      let callConfig = null;
      let shopId = null;
      if (isDemo) {
        shopId = typeof msg.shop === 'string' && SHOP_IDS.includes(msg.shop) ? msg.shop : DEFAULT_SHOP;
        const r = shopConfig(shopId, msg.products, validateProducts);
        callConfig = r.config ?? shopConfig(shopId, [], validateProducts).config;
      }
      if (lead?._id && shopId && mongoReady()) Lead.updateOne({ _id: lead._id }, { $addToSet: { shopsTried: shopId } }).catch(() => {});
      const handler = new CallHandler(
        ws,
        client,
        handlerDeps,
        isDemo
          ? {
              isPublicDemo: true,
              callConfig,
              shopId,
              leadId: lead?._id ?? null,
              // The profile's name and number: the agent greets by name and does not ask again.
              customer: lead ? { name: lead.name, phone: lead.phone } : null,
              maxCallMs: admission.maxCallSeconds * 1000,
              onEnd: ({ durationSec }) => releaseDemoCall(admission, durationSec).catch(() => {}),
            }
          : {},
      );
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
