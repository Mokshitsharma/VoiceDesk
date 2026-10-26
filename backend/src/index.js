import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { WebSocketServer } from 'ws';

import { config } from './config/index.js';
import { logger } from './util/logger.js';
import { connectMongo, getRedis, mongoReady } from './config/db.js';
import { clientsRouter } from './api/clients.js';
import { CallHandler } from './ws/callHandler.js';
import { tryAcquireCallSlot, releaseCallSlot } from './ws/callLimiter.js';
import { resolveApiKey } from './middleware/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '../../frontend');

async function main() {
  await connectMongo();
  getRedis();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Lets the public demo page prefill the demo business's key. Returns null outside demo mode.
  app.get('/demo-config', (_req, res) => res.json({ apiKey: config.demoApiKey || null }));

  app.get('/healthz', (_req, res) =>
    res.json({ ok: true, mongo: mongoReady(), providers: config.providers, uptime: process.uptime() }),
  );

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api/', apiLimiter);
  app.use('/api/clients', clientsRouter);
  app.use(express.static(frontendDir));

  app.use((err, _req, res, _next) => {
    logger.error({ err: err.message }, 'request error');
    res.status(500).json({ error: 'internal error' });
  });

  const server = http.createServer(app);
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error({ port: config.port }, `port ${config.port} is already in use — set PORT in .env or stop the other process`);
      process.exit(1);
    }
    throw err;
  });
  const wss = new WebSocketServer({ noServer: true });

  // Rejects an upgrade with a real HTTP status BEFORE the WebSocket handshake
  // completes — the socket is still a plain HTTP connection at this point.
  const rejectUpgrade = (socket, status, message) => {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', async (req, socket, head) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname !== '/call/connect') {
      socket.destroy();
      return;
    }

    // Fail fast, matching the REST API's requireDb check — without this,
    // resolveApiKey's query would sit in Mongoose's command buffer and only
    // time out (MongooseError, ~10s default) once Mongo never connects,
    // stalling the whole handshake instead of rejecting immediately.
    if (!mongoReady()) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    // Auth happens here, at the upgrade stage, before wss.handleUpgrade is
    // ever called — an unauthenticated/misauthenticated request never
    // becomes a WebSocket connection and CallHandler never sees it (spec §2).
    //
    // Judgment call: API key travels as a query param (?apiKey=...), not a
    // WebSocket subprotocol header. A browser WebSocket client can't set
    // arbitrary headers on the handshake at all, which leaves only these two
    // options. Subprotocol keeps the key out of the URL/access-logs, but
    // requires the server to correctly echo a matching Sec-WebSocket-Protocol
    // back or some browsers refuse the connection — fiddlier to get right
    // and harder to verify here than a query param, which works identically
    // in curl, a Node ws client, and the browser. Flagging this as the one
    // part of this design worth a second opinion.
    let client;
    try {
      client = await resolveApiKey(searchParams.get('apiKey'));
    } catch (err) {
      logger.error({ err: err.message }, 'api key lookup failed during upgrade');
      rejectUpgrade(socket, 500, 'Internal Server Error');
      return;
    }
    if (!client) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    // Direct remote address only — NOT X-Forwarded-For, which a client can
    // set to any value itself and trivially spoof past a per-IP limit.
    const ip = req.socket.remoteAddress || 'unknown';
    const clientId = client._id.toString();
    const slot = await tryAcquireCallSlot(ip, clientId);
    if (!slot.ok) {
      logger.warn({ ip, clientId, reason: slot.reason }, 'call rejected — rate limited');
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('close', () => releaseCallSlot(ip, clientId));
      new CallHandler(ws, client);
    });
  });

  server.listen(config.port, () => {
    logger.info(
      { port: config.port, ws: '/call/connect', demo: `http://localhost:${config.port}/` },
      'VoiceDesk backend listening',
    );
  });

  const shutdown = () => {
    logger.info('shutting down');
    wss.clients.forEach((ws) => ws.close());
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal startup error');
  process.exit(1);
});
