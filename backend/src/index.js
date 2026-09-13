import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';

import { config } from './config/index.js';
import { logger } from './util/logger.js';
import { connectMongo, getRedis, mongoReady } from './config/db.js';
import { clientsRouter } from './api/clients.js';
import { CallHandler } from './ws/callHandler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, '../../frontend');

async function main() {
  await connectMongo();
  getRedis();

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) =>
    res.json({ ok: true, mongo: mongoReady(), providers: config.providers, uptime: process.uptime() }),
  );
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

  server.on('upgrade', (req, socket, head) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname !== '/call/connect') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      new CallHandler(ws, { clientId: searchParams.get('clientId') || null });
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
