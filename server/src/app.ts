import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { getMongoStatus } from './config/db.js';
import { getRedisStatus } from './config/redis.js';
import { logger } from './config/logger.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';

export function createApp(): express.Express {
  const app = express();

  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https://*.tile.openstreetmap.org'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
        },
      },
    }),
  );

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => {
        const header = req.headers['x-request-id'];
        if (typeof header === 'string' && header.trim().length > 0) {
          return header.trim();
        }
        return randomUUID();
      },
    }),
  );

  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (_req, res) => {
    const [mongo, redis] = await Promise.all([getMongoStatus(), getRedisStatus()]);
    const ok = mongo === 'up' && redis === 'up';
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded',
      mongo,
      redis,
    });
  });

  const webDist = resolve(process.cwd(), '../web/dist');
  const altWebDist = resolve(process.cwd(), 'web/dist');
  const staticDir = existsSync(webDist) ? webDist : existsSync(altWebDist) ? altWebDist : null;

  if (staticDir) {
    app.use(express.static(staticDir));
    app.get(/^(?!\/api\/|\/health$|\/docs).*/, (_req, res) => {
      res.sendFile(resolve(staticDir, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
