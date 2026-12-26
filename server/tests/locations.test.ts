import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, createRedisClient, disconnectRedis, getRedis } from '../src/config/redis.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { User } from '../src/modules/auth/auth.model.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_SEEN_KEY,
  isRiderOnline,
  orderChannel,
  riderOrdersKey,
  sweepStaleRiders,
} from '../src/modules/riders/riders.service.js';

function makeActor(role: 'customer' | 'restaurant' | 'rider' | 'admin') {
  const id = new mongoose.Types.ObjectId().toString();
  return { id, token: signToken(id, role, '12h') };
}

describe('POST /api/riders/:id/location & stale rider sweeper (SPEC §5, §6, §8.3, §10)', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), getRedis().flushdb()]);
    app = createApp();
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), getRedis().flushdb()]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('stores ping in Redis (riders:geo + riders:seen) and never writes to MongoDB', async () => {
    const rider = makeActor('rider');
    const beforeUsers = await User.countDocuments();
    const beforeMs = Date.now();

    const res = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 28.6139, lng: 77.209 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    const pos = await getRedis().geopos(RIDERS_GEO_KEY, rider.id);
    expect(pos[0]).toBeTruthy();
    const [lngStr, latStr] = pos[0] as [string, string];
    expect(Number(latStr)).toBeCloseTo(28.6139, 3);
    expect(Number(lngStr)).toBeCloseTo(77.209, 3);

    const score = await getRedis().zscore(RIDERS_SEEN_KEY, rider.id);
    expect(Number(score)).toBeGreaterThanOrEqual(beforeMs);
    expect(Number(score)).toBeLessThanOrEqual(Date.now());

    // Never writes to MongoDB
    expect(await User.countDocuments()).toBe(beforeUsers);
  });

  it('publishes live location JSON to each active order:{id} channel', async () => {
    const rider = makeActor('rider');
    const orderA = new mongoose.Types.ObjectId().toString();
    const orderB = new mongoose.Types.ObjectId().toString();
    const unrelatedOrder = new mongoose.Types.ObjectId().toString();

    await getRedis().sadd(riderOrdersKey(rider.id), orderA, orderB);

    const sub = createRedisClient();
    await sub.connect();
    const received: Array<{ channel: string; payload: { lat: number; lng: number; at: string } }> =
      [];

    try {
      await sub.subscribe(orderChannel(orderA), orderChannel(orderB), orderChannel(unrelatedOrder));
      const waitForTwo = new Promise<void>((resolve) => {
        sub.on('message', (channel, message) => {
          received.push({ channel, payload: JSON.parse(message) });
          if (received.length >= 2) {
            resolve();
          }
        });
      });

      const res = await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 28.625, lng: 77.215 });
      expect(res.status).toBe(200);

      await Promise.race([
        waitForTwo,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for pub/sub messages')), 2000),
        ),
      ]);

      expect(received.map((r) => r.channel).sort()).toEqual(
        [orderChannel(orderA), orderChannel(orderB)].sort(),
      );
      for (const msg of received) {
        expect(msg.payload.lat).toBe(28.625);
        expect(msg.payload.lng).toBe(77.215);
        expect(typeof msg.payload.at).toBe('string');
      }
    } finally {
      await sub.quit();
    }
  });

  it('marks riders offline after 60 s and sweeps only stale riders from riders:geo', async () => {
    const staleRider = makeActor('rider');
    const freshRider = makeActor('rider');
    const nowMs = Date.now();
    const redis = getRedis();

    await redis.geoadd(RIDERS_GEO_KEY, 77.2, 28.6, staleRider.id);
    await redis.zadd(RIDERS_SEEN_KEY, nowMs - 61_000, staleRider.id);

    await redis.geoadd(RIDERS_GEO_KEY, 77.21, 28.61, freshRider.id);
    await redis.zadd(RIDERS_SEEN_KEY, nowMs - 59_000, freshRider.id);

    expect(await isRiderOnline(staleRider.id, nowMs)).toBe(false);
    expect(await isRiderOnline(freshRider.id, nowMs)).toBe(true);

    const removed = await sweepStaleRiders(nowMs);
    expect(removed).toBe(1);

    const stalePos = await redis.geopos(RIDERS_GEO_KEY, staleRider.id);
    expect(stalePos[0]).toBeNull();

    const freshPos = await redis.geopos(RIDERS_GEO_KEY, freshRider.id);
    expect(freshPos[0]).toBeTruthy();
  });

  it('rejects a rider posting location for another rider with 403 FORBIDDEN', async () => {
    const riderA = makeActor('rider');
    const riderB = makeActor('rider');

    const res = await request(app)
      .post(`/api/riders/${riderB.id}/location`)
      .set('Authorization', `Bearer ${riderA.token}`)
      .send({ lat: 28.61, lng: 77.2 });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');

    const posB = await getRedis().geopos(RIDERS_GEO_KEY, riderB.id);
    expect(posB[0]).toBeNull();
    expect(await getRedis().zscore(RIDERS_SEEN_KEY, riderB.id)).toBeNull();
  });

  it('enforces auth, rider role, and input validation', async () => {
    const rider = makeActor('rider');
    const customer = makeActor('customer');
    const restaurant = makeActor('restaurant');
    const admin = makeActor('admin');

    const unauth = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .send({ lat: 28.61, lng: 77.2 });
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('UNAUTHENTICATED');

    for (const actor of [customer, restaurant, admin]) {
      const res = await request(app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${actor.token}`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }

    const badCoords = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 999, lng: 77.2 });
    expect(badCoords.status).toBe(400);
    expect(badCoords.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('documents POST /api/riders/{id}/location in /docs/openapi.json', async () => {
    const res = await request(app).get('/docs/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.paths['/api/riders/{id}/location']).toBeDefined();
  });
});
