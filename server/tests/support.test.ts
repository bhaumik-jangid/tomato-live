import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { resetEnvCache } from '../src/config/env.js';
import { connectRedis, disconnectRedis, getRedis } from '../src/config/redis.js';
import { User } from '../src/modules/auth/auth.model.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { Order } from '../src/modules/orders/orders.model.js';
import { askSupport, type GeminiClientLike } from '../src/modules/support/support.service.js';

const REST_LOC = { lat: 28.6139, lng: 77.209 };
const DROP_LOC = { lat: 28.6239, lng: 77.219 };

async function createActor(role: 'customer' | 'restaurant' | 'rider' | 'admin', name = role) {
  const email = `${role}-${new mongoose.Types.ObjectId().toString()}@test.com`;
  const user = await User.create({
    name,
    email,
    passwordHash: 'not-used',
    role,
    ...(role === 'restaurant' ? { location: REST_LOC } : {}),
    ...(role === 'customer' ? { location: DROP_LOC } : {}),
  });
  const id = user._id.toString();
  return { id, email, name, token: signToken(id, role, '12h') };
}

async function createOrder(
  customerId: string,
  restaurantId: string,
  overrides: Record<string, unknown> = {},
) {
  return Order.create({
    customerId: new mongoose.Types.ObjectId(customerId),
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    riderId: null,
    items: [{ name: 'Idli', qty: 2, price: 60 }],
    total: 120,
    drop: DROP_LOC,
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    idempotencyKey: `idem-${new mongoose.Types.ObjectId().toString()}`,
    requestHash: 'hash',
    acceptedAt: new Date(Date.now() - 20 * 60_000), // 20 min ago -> RESTAURANT_SLOW
    ...overrides,
  });
}

describe('Support API & Gemini Guardrails (SPEC §6, §8.7, §9, §10)', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
  });

  beforeEach(async () => {
    delete process.env.GEMINI_API_KEY;
    resetEnvCache();
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), getRedis().flushdb()]);
    app = createApp();
  });

  afterAll(async () => {
    delete process.env.GEMINI_API_KEY;
    resetEnvCache();
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), getRedis().flushdb()]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('returns fallback with exact DB status and delay_reason when GEMINI_API_KEY is missing', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createOrder(customer.id, restaurant.id);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ question: 'Why is my order late?', order_id: order._id.toString() });

    expect(res.status).toBe(200);
    expect(res.body.order_id).toBe(order._id.toString());
    expect(res.body.status).toBe('ACCEPTED');
    expect(res.body.delay_reason).toBe('RESTAURANT_SLOW');
    expect(res.body.source).toBe('fallback');
    expect(typeof res.body.answer).toBe('string');
  });

  it('handles missing order_id by using latest active order, or reporting no active orders', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');

    const emptyRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ question: 'Where is my food?' });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toMatchObject({
      order_id: null,
      status: null,
      delay_reason: null,
      source: 'fallback',
    });

    const active = await createOrder(customer.id, restaurant.id, { status: 'READY' });
    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ question: 'Where is my food?' });
    expect(res.status).toBe(200);
    expect(res.body.order_id).toBe(active._id.toString());
    expect(res.body.status).toBe('READY');
  });

  it('returns grounded llm answer with preserved model content parts and zero PII sent to model', async () => {
    const customer = await createActor('customer', 'Secret Customer Name');
    const restaurant = await createActor('restaurant', 'Secret Restaurant');
    const order = await createOrder(customer.id, restaurant.id, { status: 'ACCEPTED' });
    const orderId = order._id.toString();

    const capturedContents: unknown[] = [];
    const thoughtSignaturePart = {
      functionCall: { name: 'get_delay_info', args: { order_id: orderId } },
      thoughtSignature: 'sig-abc-123',
    };
    let turn = 0;

    const stubClient: GeminiClientLike = {
      generateContent: async ({ contents }) => {
        capturedContents.push(JSON.stringify(contents));
        turn += 1;
        if (turn === 1) {
          return {
            candidates: [{ content: { role: 'model', parts: [thoughtSignaturePart] } }],
            functionCalls: [{ name: 'get_delay_info', args: { order_id: orderId } }],
          };
        }
        return {
          text: 'Your order is currently ACCEPTED and slightly delayed at the restaurant.',
        };
      },
    };

    const result = await askSupport(
      customer.id,
      { question: 'Why is it taking so long?', order_id: orderId },
      { geminiClient: stubClient },
    );

    expect(result).toEqual({
      answer: 'Your order is currently ACCEPTED and slightly delayed at the restaurant.',
      order_id: orderId,
      status: 'ACCEPTED',
      delay_reason: 'RESTAURANT_SLOW',
      source: 'llm',
    });

    // Thought signature part was preserved unchanged between tool turns
    expect(capturedContents[1]).toContain('sig-abc-123');
    // Zero PII (names, emails, or locations) sent to the model
    const allSent = capturedContents.join(' ');
    expect(allSent).not.toContain('Secret Customer Name');
    expect(allSent).not.toContain('Secret Restaurant');
    expect(allSent).not.toContain(customer.email);
    expect(allSent).not.toContain(String(DROP_LOC.lat));
  });

  it('blocks access to another user order both directly (404) and inside model tool calls', async () => {
    const customerA = await createActor('customer');
    const customerB = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const orderA = await createOrder(customerA.id, restaurant.id);
    const orderB = await createOrder(customerB.id, restaurant.id, { status: 'DELIVERED' });

    const directRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerA.token}`)
      .send({ question: 'Status?', order_id: orderB._id.toString() });
    expect(directRes.status).toBe(404);
    expect(directRes.body.error.code).toBe('NOT_FOUND');

    let toolResponseCaptured = '';
    let turn = 0;
    const stubClient: GeminiClientLike = {
      generateContent: async ({ contents }) => {
        turn += 1;
        if (turn === 1) {
          return {
            functionCalls: [{ name: 'get_order_status', args: { order_id: orderB._id.toString() } }],
          };
        }
        toolResponseCaptured = JSON.stringify(contents);
        return { text: 'I could not find that other order, your order is ACCEPTED.' };
      },
    };

    const result = await askSupport(
      customerA.id,
      { question: 'Tell me about that order', order_id: orderA._id.toString() },
      { geminiClient: stubClient },
    );

    expect(toolResponseCaptured).toContain('ORDER_NOT_FOUND');
    expect(toolResponseCaptured).not.toContain('DELIVERED');
    expect(result.status).toBe('ACCEPTED');
  });

  it('falls back when model invents a different status, skips tool call, or times out', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createOrder(customer.id, restaurant.id, { status: 'ACCEPTED' });
    const orderId = order._id.toString();

    // 1. Invented status
    let turn = 0;
    const inventedClient: GeminiClientLike = {
      generateContent: async () => {
        turn += 1;
        if (turn === 1) {
          return { functionCalls: [{ name: 'get_order_status', args: { order_id: orderId } }] };
        }
        return { text: 'Great news! Your order has been DELIVERED.' };
      },
    };
    const invented = await askSupport(
      customer.id,
      { question: 'Is it here?', order_id: orderId },
      { geminiClient: inventedClient },
    );
    expect(invented.source).toBe('fallback');
    expect(invented.status).toBe('ACCEPTED');

    // 2. No tool call
    const noToolClient: GeminiClientLike = {
      generateContent: async () => ({ text: 'Your order is ACCEPTED.' }),
    };
    const noTool = await askSupport(
      customer.id,
      { question: 'Status?', order_id: orderId },
      { geminiClient: noToolClient },
    );
    expect(noTool.source).toBe('fallback');

    // 3. Timeout
    const slowClient: GeminiClientLike = {
      generateContent: () => new Promise(() => {}),
    };
    const timedOut = await askSupport(
      customer.id,
      { question: 'Status?', order_id: orderId },
      { geminiClient: slowClient, timeoutMs: 50 },
    );
    expect(timedOut.source).toBe('fallback');
    expect(timedOut.status).toBe('ACCEPTED');
  });

  it('rate limits /api/support/ask to 10 requests per minute per user and enforces customer role', async () => {
    const customerA = await createActor('customer');
    const customerB = await createActor('customer');
    const rider = await createActor('rider');

    const unauth = await request(app).post('/api/support/ask').send({ question: 'hi' });
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ question: 'hi' });
    expect(forbidden.status).toBe(403);

    for (let i = 0; i < 10; i += 1) {
      const ok = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerA.token}`)
        .send({ question: `question ${i}` });
      expect(ok.status).toBe(200);
    }

    const limited = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerA.token}`)
      .send({ question: 'one too many' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    // Separate user is unaffected
    const otherOk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerB.token}`)
      .send({ question: 'hello' });
    expect(otherOk.status).toBe(200);
  });

  it('documents POST /api/support/ask in /docs/openapi.json', async () => {
    const spec = await request(app).get('/docs/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.paths['/api/support/ask']).toBeDefined();
  });
});
