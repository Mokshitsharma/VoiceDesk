import pino from 'pino';
import { config } from '../config/index.js';

const isDev = process.env.NODE_ENV !== 'production';

export const logger = pino({
  level: config.logLevel,
  ...(isDev
    ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname' } } }
    : {}),
});

export const childLogger = (bindings) => logger.child(bindings);
