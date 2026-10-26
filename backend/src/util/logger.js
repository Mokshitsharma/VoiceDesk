import pino from 'pino';
import { config } from '../config/index.js';
import { redactDeep, redactPii } from './redact.js';

const env = process.env.NODE_ENV;
const isDev = env !== 'production' && env !== 'test';

/** Pino options, exported so tests can build a logger on a capture stream. */
export const loggerOptions = {
  level: env === 'test' ? process.env.LOG_LEVEL || 'silent' : config.logLevel,
  // API keys never reach logs; phone / card numbers and emails are masked in every field.
  redact: { paths: ['apiKey', '*.apiKey', 'headers["x-api-key"]', '*.headers["x-api-key"]'], censor: '[REDACTED]' },
  formatters: { log: (obj) => redactDeep(obj) },
  hooks: {
    logMethod(args, method) {
      method.apply(
        this,
        args.map((a) => (typeof a === 'string' ? redactPii(a) : a)),
      );
    },
  },
};

export const logger = pino({
  ...loggerOptions,
  ...(isDev
    ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname' } } }
    : {}),
});

export const childLogger = (bindings) => logger.child(bindings);
