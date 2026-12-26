import './helpers/env.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';

describe('GET /health', () => {
  const app = createApp();

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
  });

  afterAll(async () => {
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('returns ok with mongo and redis up', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      mongo: 'up',
      redis: 'up',
    });
  });

  it('returns standardized 404 JSON for unknown routes', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found',
        details: [],
      },
    });
  });
});
