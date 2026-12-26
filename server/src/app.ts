import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { getMongoStatus } from './config/db.js';
import { logger } from './config/logger.js';
import { buildOpenApiDocument } from './config/openapi.js';
import { getRedisStatus } from './config/redis.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { createAdminRouter } from './modules/admin/admin.routes.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createDispatchRouter } from './modules/dispatch/dispatch.routes.js';
import { createEvalRouter } from './modules/eval/eval.routes.js';
import { createOrdersRouter } from './modules/orders/orders.routes.js';
import { createPaymentsRouter } from './modules/payments/payments.routes.js';
import { createRidersRouter } from './modules/riders/riders.routes.js';
import { createSupportRouter } from './modules/support/support.routes.js';
import { createTrackingRouter } from './modules/tracking/tracking.routes.js';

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

  app.use(createPaymentsRouter());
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

  app.use('/api', createAuthRouter());
  app.use('/api', createEvalRouter());
  app.use('/api', createOrdersRouter());
  app.use('/api', createRidersRouter());
  app.use('/api', createDispatchRouter());
  app.use('/api', createTrackingRouter());
  app.use('/api', createSupportRouter());
  app.use('/api', createAdminRouter());

  const openApiDoc = buildOpenApiDocument();
  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiDoc);
  });
  app.use(
    '/docs',
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https://validator.swagger.io'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
        },
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(openApiDoc),
  );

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
