import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { getEnv } from '../src/config/env.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';
import { User } from '../src/modules/auth/auth.model.js';
import { Order } from '../src/modules/orders/orders.model.js';
import { PaymentEvent } from '../src/modules/payments/payments.model.js';
import { signWebhookPayload } from '../src/modules/payments/payments.service.js';

async function seedOrder(overrides: Record<string, unknown> = {}) {
  const customer = await User.create({
    name: 'Pay Customer',
    email: `cust-${new mongoose.Types.ObjectId().toString()}@test.com`,
    passwordHash: 'not-used',
    role: 'customer',
    location: { lat: 28.61, lng: 77.2 },
  });
  const restaurant = await User.create({
    name: 'Pay Restaurant',
    email: `rest-${new mongoose.Types.ObjectId().toString()}@test.com`,
    passwordHash: 'not-used',
    role: 'restaurant',
    location: { lat: 28.62, lng: 77.21 },
  });
  const order = await Order.create({
    customerId: customer._id,
    restaurantId: restaurant._id,
    riderId: null,
    items: [{ name: 'Paneer Tikka', qty: 2, price: 250 }],
    total: 500,
    drop: { lat: 28.61, lng: 77.2 },
    status: 'PLACED',
    paymentStatus: 'PENDING',
    idempotencyKey: `idem-${new mongoose.Types.ObjectId().toString()}`,
    requestHash: 'hash',
    ...overrides,
  });
  return { customer, restaurant, order };
}

describe('POST /api/payments/webhook (SPEC §5, §6, §8.5)', () => {
  let app: express.Express;
  let secret: string;

  beforeAll(async () => {
    secret = getEnv().PAYMENT_WEBHOOK_SECRET;
    await Promise.all([connectDb(), connectRedis()]);
    await Promise.all([User.syncIndexes(), Order.syncIndexes(), PaymentEvent.syncIndexes()]);
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), PaymentEvent.deleteMany({})]);
    app = createApp();
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), PaymentEvent.deleteMany({})]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('has a unique index on paymentevents.eventId', async () => {
    const indexes = await PaymentEvent.collection.indexes();
    const eventIdIdx = indexes.find((idx) => idx.key.eventId === 1 && idx.unique === true);
    expect(eventIdIdx).toBeDefined();
  });

  it('processes a valid signed webhook, stores PaymentEvent, and marks order PAID', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const sig = signWebhookPayload(rawBody, secret);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });

    const updatedOrder = await Order.findById(order._id).lean().exec();
    expect(updatedOrder?.paymentStatus).toBe('PAID');

    const storedEvent = await PaymentEvent.findOne({ eventId: 'evt_valid_1' }).lean().exec();
    expect(storedEvent).toMatchObject({
      eventId: 'evt_valid_1',
      amount: 500,
    });
    expect(storedEvent?.orderId.toString()).toBe(order._id.toString());
    expect(storedEvent?.receivedAt).toBeInstanceOf(Date);
  });

  it('marks an already CANCELLED order as REFUND_PENDING when payment arrives late', async () => {
    const { order } = await seedOrder({ status: 'CANCELLED', cancelledAt: new Date() });
    const rawBody = JSON.stringify({
      id: 'evt_late_cancel_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, secret))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });

    const updatedOrder = await Order.findById(order._id).lean().exec();
    expect(updatedOrder?.paymentStatus).toBe('REFUND_PENDING');
    expect(await PaymentEvent.countDocuments()).toBe(1);
  });

  it('rejects missing, malformed, and forged signatures with 401 BAD_SIGNATURE', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_forged_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });

    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('BAD_SIGNATURE');

    const malformed = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', 'not-a-valid-header')
      .send(rawBody);
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe('BAD_SIGNATURE');

    const wrongSecret = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, 'wrong_secret_value'))
      .send(rawBody);
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.error.code).toBe('BAD_SIGNATURE');

    const tamperedBody = JSON.stringify({
      id: 'evt_forged_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 1 },
    });
    const tampered = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, secret))
      .send(tamperedBody);
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('BAD_SIGNATURE');

    const untouchedOrder = await Order.findById(order._id).lean().exec();
    expect(untouchedOrder?.paymentStatus).toBe('PENDING');
    expect(await PaymentEvent.countDocuments()).toBe(0);
  });

  it('rejects stale signatures (>300s past or future) with 401 STALE_SIGNATURE', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_stale_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    const oldSig = signWebhookPayload(rawBody, secret, nowSec - 301);
    const oldRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', oldSig)
      .send(rawBody);
    expect(oldRes.status).toBe(401);
    expect(oldRes.body.error.code).toBe('STALE_SIGNATURE');

    const futureSig = signWebhookPayload(rawBody, secret, nowSec + 301);
    const futureRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', futureSig)
      .send(rawBody);
    expect(futureRes.status).toBe(401);
    expect(futureRes.body.error.code).toBe('STALE_SIGNATURE');

    const untouchedOrder = await Order.findById(order._id).lean().exec();
    expect(untouchedOrder?.paymentStatus).toBe('PENDING');
    expect(await PaymentEvent.countDocuments()).toBe(0);
  });

  it('acknowledges replayed event ids with 200 {received:true, duplicate:true} and no side effects', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_replay_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const sig = signWebhookPayload(rawBody, secret);

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true });

    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ received: true, duplicate: true });

    expect(await PaymentEvent.countDocuments()).toBe(1);
  });

  it('rejects wrong payment amounts with 422 AMOUNT_MISMATCH and writes nothing', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_bad_amount_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 499 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, secret))
      .send(rawBody);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');

    const untouchedOrder = await Order.findById(order._id).lean().exec();
    expect(untouchedOrder?.paymentStatus).toBe('PENDING');
    expect(await PaymentEvent.countDocuments()).toBe(0);
  });

  it('acknowledges unknown event types with 200 and changes nothing', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_unknown_1',
      type: 'payment.created',
      data: { order_id: order._id.toString(), amount: 500 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, secret))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });

    const untouchedOrder = await Order.findById(order._id).lean().exec();
    expect(untouchedOrder?.paymentStatus).toBe('PENDING');
    expect(await PaymentEvent.countDocuments()).toBe(0);
  });

  it('returns 404 NOT_FOUND for unknown order_id', async () => {
    const missingId = new mongoose.Types.ObjectId().toString();
    const rawBody = JSON.stringify({
      id: 'evt_missing_order_1',
      type: 'payment.succeeded',
      data: { order_id: missingId, amount: 500 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(rawBody, secret))
      .send(rawBody);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(await PaymentEvent.countDocuments()).toBe(0);
  });

  it('handles 10 parallel duplicate webhooks with exactly 1 PaymentEvent and 1 non-duplicate response', async () => {
    const { order } = await seedOrder();
    const rawBody = JSON.stringify({
      id: 'evt_parallel_1',
      type: 'payment.succeeded',
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const sig = signWebhookPayload(rawBody, secret);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', sig)
          .send(rawBody),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body.received).toBe(true);
    }

    const fresh = responses.filter((res) => !res.body.duplicate);
    const dupes = responses.filter((res) => res.body.duplicate === true);
    expect(fresh).toHaveLength(1);
    expect(dupes).toHaveLength(9);

    expect(await PaymentEvent.countDocuments({ eventId: 'evt_parallel_1' })).toBe(1);
    const updatedOrder = await Order.findById(order._id).lean().exec();
    expect(updatedOrder?.paymentStatus).toBe('PAID');
  });

  it('documents POST /api/payments/webhook in /docs/openapi.json', async () => {
    const res = await request(app).get('/docs/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.paths['/api/payments/webhook']).toBeDefined();
  });
});
