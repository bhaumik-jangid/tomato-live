import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis, getRedis } from '../src/config/redis.js';
import { User } from '../src/modules/auth/auth.model.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { Order } from '../src/modules/orders/orders.model.js';
import { RIDERS_SEEN_KEY } from '../src/modules/riders/riders.service.js';

const REST_LOC = { lat: 28.6139, lng: 77.209 };
const DROP_LOC = { lat: 28.6239, lng: 77.219 };

async function createActor(role: 'customer' | 'restaurant' | 'rider' | 'admin') {
  const user = await User.create({
    name: role,
    email: `${role}-${new mongoose.Types.ObjectId().toString()}@test.com`,
    passwordHash: 'not-used',
    role,
    ...(role === 'restaurant' ? { location: REST_LOC } : {}),
    ...(role === 'customer' ? { location: DROP_LOC } : {}),
  });
  const id = user._id.toString();
  return { id, token: signToken(id, role, '12h') };
}

describe('Admin Orders & Delays API (SPEC §6, §8.7)', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), getRedis().flushdb()]);
    app = createApp();
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), getRedis().flushdb()]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('enforces admin role on /api/admin/orders and /api/admin/delays', async () => {
    const customer = await createActor('customer');

    expect((await request(app).get('/api/admin/orders')).status).toBe(401);
    expect((await request(app).get('/api/admin/delays')).status).toBe(401);

    expect(
      (await request(app).get('/api/admin/orders').set('Authorization', `Bearer ${customer.token}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/admin/delays').set('Authorization', `Bearer ${customer.token}`))
        .status,
    ).toBe(403);
  });

  it('lists orders with optional status filter', async () => {
    const admin = await createActor('admin');
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');

    const base = {
      customerId: customer.id,
      restaurantId: restaurant.id,
      riderId: null,
      items: [{ name: 'Tea', qty: 1, price: 20 }],
      total: 20,
      drop: DROP_LOC,
      paymentStatus: 'PAID',
      requestHash: 'hash',
    };

    await Order.create({ ...base, status: 'PLACED', idempotencyKey: 'a1' });
    await Order.create({ ...base, status: 'READY', idempotencyKey: 'a2' });

    const all = await request(app)
      .get('/api/admin/orders')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(all.status).toBe(200);
    expect(all.body.orders).toHaveLength(2);

    const readyOnly = await request(app)
      .get('/api/admin/orders?status=READY')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(readyOnly.status).toBe(200);
    expect(readyOnly.body.orders).toHaveLength(1);
    expect(readyOnly.body.orders[0].status).toBe('READY');
  });

  it('detects all delay reasons deterministically and ignores on-time orders', async () => {
    const admin = await createActor('admin');
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const onlineRider = await createActor('rider');
    const offlineRider = await createActor('rider');
    const nowMs = Date.now();

    await getRedis().zadd(RIDERS_SEEN_KEY, nowMs, onlineRider.id);
    await getRedis().zadd(RIDERS_SEEN_KEY, nowMs - 120_000, offlineRider.id);

    const base = {
      customerId: customer.id,
      restaurantId: restaurant.id,
      items: [{ name: 'Rice', qty: 1, price: 100 }],
      total: 100,
      drop: DROP_LOC,
      paymentStatus: 'PAID',
      requestHash: 'hash',
    };

    const onTime = await Order.create({
      ...base,
      status: 'ACCEPTED',
      idempotencyKey: 'd0',
      acceptedAt: new Date(nowMs - 5 * 60_000),
      promisedAt: new Date(nowMs + 20 * 60_000),
    });
    const restSlow = await Order.create({
      ...base,
      status: 'ACCEPTED',
      idempotencyKey: 'd1',
      acceptedAt: new Date(nowMs - 20 * 60_000),
    });
    const noRider = await Order.create({
      ...base,
      status: 'READY',
      riderId: null,
      idempotencyKey: 'd2',
      acceptedAt: new Date(nowMs - 15 * 60_000),
      readyAt: new Date(nowMs - 6 * 60_000),
    });
    const riderOffline = await Order.create({
      ...base,
      status: 'PICKED_UP',
      riderId: offlineRider.id,
      idempotencyKey: 'd3',
      acceptedAt: new Date(nowMs - 10 * 60_000),
      readyAt: new Date(nowMs - 5 * 60_000),
      promisedAt: new Date(nowMs + 10 * 60_000),
    });
    const riderSlow = await Order.create({
      ...base,
      status: 'PICKED_UP',
      riderId: onlineRider.id,
      idempotencyKey: 'd4',
      acceptedAt: new Date(nowMs - 40 * 60_000),
      readyAt: new Date(nowMs - 30 * 60_000),
      promisedAt: new Date(nowMs - 10 * 60_000),
    });
    const unknown = await Order.create({
      ...base,
      status: 'READY',
      riderId: null,
      idempotencyKey: 'd5',
      acceptedAt: new Date(nowMs - 10 * 60_000),
      readyAt: new Date(nowMs - 2 * 60_000),
      promisedAt: new Date(nowMs - 5 * 60_000),
    });

    const res = await request(app)
      .get('/api/admin/delays')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(res.status).toBe(200);

    const byId = new Map<string, { reason: string; minutes_late: number }>(
      res.body.delays.map((d: { order_id: string; reason: string; minutes_late: number }) => [
        d.order_id,
        d,
      ]),
    );
    expect(byId.has(onTime._id.toString())).toBe(false);
    expect(byId.get(restSlow._id.toString())?.reason).toBe('RESTAURANT_SLOW');
    expect(byId.get(noRider._id.toString())?.reason).toBe('NO_RIDER_NEARBY');
    expect(byId.get(riderOffline._id.toString())?.reason).toBe('RIDER_OFFLINE');
    expect(byId.get(riderSlow._id.toString())?.reason).toBe('RIDER_SLOW');
    expect(byId.get(riderSlow._id.toString())?.minutes_late).toBeGreaterThanOrEqual(9);
    expect(byId.get(unknown._id.toString())?.reason).toBe('UNKNOWN');

    const spec = await request(app).get('/docs/openapi.json');
    expect(spec.body.paths['/api/admin/orders']).toBeDefined();
    expect(spec.body.paths['/api/admin/delays']).toBeDefined();
  });
});
