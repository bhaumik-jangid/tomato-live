import { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { AppError } from '../../middleware/error.js';
import { validate } from '../../middleware/validate.js';
import { evalActorsRequestSchema } from './eval.schema.js';
import { createEvalActors } from './eval.service.js';

export function createEvalRouter(): Router {
  const router = Router();

  router.post(
    '/eval/actors',
    (_req, _res, next) => {
      if (!getEnv().EVAL_MODE) {
        next(new AppError(404, 'NOT_FOUND', 'Resource not found'));
        return;
      }
      next();
    },
    validate({ body: evalActorsRequestSchema }),
    async (req, res) => {
      const result = await createEvalActors(req.body);
      res.status(200).json(result);
    },
  );

  return router;
}
