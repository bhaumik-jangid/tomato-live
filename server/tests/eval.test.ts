import './helpers/env.js';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { resetEnvCache } from '../src/config/env.js';
import { connectRedis, disconnectRedis, getRedis } from '../src/config/redis.js';
import { User } from '../src/modules/auth/auth.model.js';

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * s2 * s2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

describe('POST /api/eval/actors', () => {
  const near = { lat: 28.6139, lng: 77.209 };

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await getRedis().flushdb();
    process.env.EVAL_MODE = 'false';
    resetEnvCache();
  });

  afterAll(async () => {
    process.env.EVAL_MODE = 'false';
    resetEnvCache();
    await User.deleteMany({});
    await getRedis().flushdb();
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('returns 404 when EVAL_MODE is false', async () => {
    const app = createApp();
    const res = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('creates actors with exact shape, 24h tokens, and seeded Redis rider locations', async () => {
    process.env.EVAL_MODE = 'true';
    resetEnvCache();
    const app = createApp();

    const res = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 2,
      customers: 4,
      near,
      rider_capacity: 3,
    });

    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(4);

    for (const r of res.body.riders) {
      expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
      expect(r.capacity).toBe(3);
      const decoded = jwt.decode(r.token) as { sub: string; role: string; exp: number; iat: number };
      expect(decoded.sub).toBe(r.id);
      expect(decoded.role).toBe('rider');
      expect(decoded.exp - decoded.iat).toBe(24 * 3600);

      const score = await getRedis().zscore('riders:seen', r.id);
      expect(Number(score)).toBeGreaterThan(Date.now() - 10_000);
      const pos = await getRedis().geopos('riders:geo', r.id);
      expect(pos[0]).toBeTruthy();
      const [lngStr, latStr] = pos[0] as [string, string];
      expect(haversineKm(near, { lat: Number(latStr), lng: Number(lngStr) })).toBeLessThanOrEqual(2.1);
    }

    const restRes = await request(app)
      .get('/api/restaurants')
      .set('Authorization', `Bearer ${res.body.customers[0].token}`);
    expect(restRes.status).toBe(200);
    expect(restRes.body.restaurants).toHaveLength(2);
    for (const restaurant of restRes.body.restaurants) {
      expect(haversineKm(near, restaurant.location)).toBeLessThanOrEqual(1.1);
    }
  });
});
