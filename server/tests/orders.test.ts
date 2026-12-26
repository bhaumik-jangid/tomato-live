import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';
import type { UserRole } from '../src/middleware/auth.js';
import { AppError } from '../src/middleware/error.js';
import { User } from '../src/modules/auth/auth.model.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { Offer } from '../src/modules/dispatch/dispatch.model.js';
import { Order } from '../src/modules/orders/orders.model.js';
import {
  ORDER_STATUSES,
  TRANSITION_RULES,
  assertTransitionAllowed,
} from '../src/modules/orders/orders.stateMachine.js';

const ALL_ROLES: readonly UserRole[] = ['customer', 'restaurant', 'rider', 'admin'];
const EXPECTED_ORDER_KEYS = [
  'created_at',
  'customer_id',
  'delay_reason',
  'drop',
  'eta_seconds',
  'id',
  'items',
  'payment_status',
  'restaurant_id',
  'rider_id',
  'status',
  'total',
];

async function createActor(
  role: UserRole,
  email: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; token: string }> {
  const user = await User.create({
    name: `${role}-${email}`,
    email,
    passwordHash: 'not-used-in-direct-token-tests',
    role,
    ...(role === 'restaurant' ? { location: { lat: 28.6139, lng: 77.209 } } : {}),
    ...(role === 'rider' ? { capacity: 2, load: 0 } : {}),
    ...extra,
  });
  const id = user._id.toString();
  return { id, token: signToken(id, role, '12h') };
}

describe('Orders API, State Machine & Idempotency (SPEC §5, §6, §8.2)', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
    await Promise.all([User.syncIndexes(), Order.syncIndexes(), Offer.syncIndexes()]);
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), Offer.deleteMany({})]);
    app = createApp();
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), Offer.deleteMany({})]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  describe('Order state transition matrix (all 6 x 6 pairs x 4 roles)', () => {
    it('enforces every valid and invalid (from, to) pair and role rule', () => {
      let checked = 0;

      for (const from of ORDER_STATUSES) {
        for (const to of ORDER_STATUSES) {
          const allowedRoles = TRANSITION_RULES[from][to];

          for (const role of ALL_ROLES) {
            checked += 1;
            if (!allowedRoles) {
              let caught: unknown;
              try {
                assertTransitionAllowed(from, to, role);
              } catch (err) {
                caught = err;
              }
              expect(caught).toBeInstanceOf(AppError);
              const appErr = caught as AppError;
              expect(appErr.status).toBe(409);
              expect(appErr.code).toBe('ILLEGAL_TRANSITION');
            } else if (allowedRoles.includes(role)) {
              expect(() => assertTransitionAllowed(from, to, role)).not.toThrow();
            } else {
              let caught: unknown;
              try {
                assertTransitionAllowed(from, to, role);
              } catch (err) {
                caught = err;
              }
              expect(caught).toBeInstanceOf(AppError);
              const appErr = caught as AppError;
              expect(appErr.status).toBe(403);
              expect(appErr.code).toBe('FORBIDDEN');
            }
          }
        }
      }

      expect(checked).toBe(ORDER_STATUSES.length * ORDER_STATUSES.length * ALL_ROLES.length);
    });
  });

  describe('Database indexes (§5)', () => {
    it('creates distinct partial unique indexes on offers and required indexes on orders', async () => {
      const orderIndexes = await Order.collection.indexes();
      const orderKeys = orderIndexes.map((idx) => idx.key);
      expect(orderKeys).toEqual(
        expect.arrayContaining([
          { customerId: 1, idempotencyKey: 1 },
          { status: 1, riderId: 1 },
          { restaurantId: 1, createdAt: -1 },
          { riderId: 1, status: 1 },
        ]),
      );

      const uniqueIdemIdx = orderIndexes.find(
        (idx) =>
          idx.key.customerId === 1 && idx.key.idempotencyKey === 1 && idx.unique === true,
      );
      expect(uniqueIdemIdx).toBeDefined();

      const offerIndexes = await Offer.collection.indexes();
      const pendingIdx = offerIndexes.find(
        (idx) =>
          idx.name === 'offers_order_pending_unique' &&
          idx.unique === true &&
          (idx.partialFilterExpression as { status?: string } | undefined)?.status === 'PENDING',
      );
      const acceptedIdx = offerIndexes.find(
        (idx) =>
          idx.name === 'offers_order_accepted_unique' &&
          idx.unique === true &&
          (idx.partialFilterExpression as { status?: string } | undefined)?.status === 'ACCEPTED',
      );
      expect(pendingIdx).toBeDefined();
      expect(acceptedIdx).toBeDefined();
    });
  });

  describe('Creation, validation & drop fallback', () => {
    it('creates an order with exact SPEC JSON shape and server-computed total', async () => {
      const customer = await createActor('customer', 'cust@test.com');
      const restaurant = await createActor('restaurant', 'rest@test.com');

      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'order-create-1')
        .send({
          restaurant_id: restaurant.id,
          items: [
            { name: 'Margherita', qty: 2, price: 450 },
            { name: 'Garlic Bread', qty: 1, price: 150 },
          ],
          drop: { lat: 28.62, lng: 77.22 },
        });

      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(EXPECTED_ORDER_KEYS);
      expect(res.body).toMatchObject({
        status: 'PLACED',
        total: 1050,
        payment_status: 'PENDING',
        restaurant_id: restaurant.id,
        customer_id: customer.id,
        rider_id: null,
        items: [
          { name: 'Margherita', qty: 2, price: 450 },
          { name: 'Garlic Bread', qty: 1, price: 150 },
        ],
        drop: { lat: 28.62, lng: 77.22 },
        eta_seconds: null,
        delay_reason: null,
      });
    });

    it('falls back to customer stored location when drop is omitted, and returns 422 DROP_REQUIRED when neither exists', async () => {
      const custWithLoc = await createActor('customer', 'withloc@test.com', {
        location: { lat: 28.61, lng: 77.2 },
      });
      const custNoLoc = await createActor('customer', 'noloc@test.com');
      const restaurant = await createActor('restaurant', 'rest@test.com');

      const fallback = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custWithLoc.token}`)
        .set('Idempotency-Key', 'drop-fallback-1')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Chai', qty: 1, price: 40 }],
        });
      expect(fallback.status).toBe(201);
      expect(fallback.body.drop).toEqual({ lat: 28.61, lng: 77.2 });

      const missingDrop = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custNoLoc.token}`)
        .set('Idempotency-Key', 'drop-missing-1')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Chai', qty: 1, price: 40 }],
        });
      expect(missingDrop.status).toBe(422);
      expect(missingDrop.body.error.code).toBe('DROP_REQUIRED');
    });

    it('requires Idempotency-Key, rejects non-customers, missing restaurants, and invalid payloads', async () => {
      const restaurant = await createActor('restaurant', 'rest@test.com');
      const rider = await createActor('rider', 'rider@test.com');
      const admin = await createActor('admin', 'admin@test.com');
      const customer = await createActor('customer', 'cust@test.com');

      const missingKey = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Item', qty: 1, price: 100 }],
          drop: { lat: 28.62, lng: 77.22 },
        });
      expect(missingKey.status).toBe(400);
      expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');

      for (const actor of [restaurant, rider, admin]) {
        const res = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${actor.token}`)
          .set('Idempotency-Key', `role-${actor.id}`)
          .send({
            restaurant_id: restaurant.id,
            items: [{ name: 'Item', qty: 1, price: 100 }],
            drop: { lat: 28.62, lng: 77.22 },
          });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }

      const missingRest = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'missing-rest')
        .send({
          restaurant_id: new mongoose.Types.ObjectId().toString(),
          items: [{ name: 'Item', qty: 1, price: 100 }],
          drop: { lat: 28.62, lng: 77.22 },
        });
      expect(missingRest.status).toBe(404);
      expect(missingRest.body.error.code).toBe('NOT_FOUND');

      const badQty = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'bad-qty')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Item', qty: 51, price: 100 }],
          drop: { lat: 28.62, lng: 77.22 },
        });
      expect(badQty.status).toBe(400);
      expect(badQty.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('Status transitions, PAYMENT_REQUIRED, ownership & side effects (§8.2)', () => {
    it('enforces PAYMENT_REQUIRED on PLACED -> ACCEPTED and walks full lifecycle to DELIVERED', async () => {
      const customer = await createActor('customer', 'c1@test.com');
      const otherCustomer = await createActor('customer', 'c2@test.com');
      const restaurant = await createActor('restaurant', 'r1@test.com');
      const rider = await createActor('rider', 'd1@test.com');

      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'happy-1')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Biryani', qty: 1, price: 320 }],
          drop: { lat: 28.63, lng: 77.21 },
        });
      expect(created.status).toBe(201);
      const orderId = created.body.id as string;

      // Unrelated customer cannot view the order
      const forbiddenGet = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${otherCustomer.token}`);
      expect(forbiddenGet.status).toBe(403);
      expect(forbiddenGet.body.error.code).toBe('FORBIDDEN');

      // Cannot accept while paymentStatus === 'PENDING'
      const unpaidAccept = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' });
      expect(unpaidAccept.status).toBe(409);
      expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

      // Mark order PAID (simulates Phase 3 webhook)
      await Order.updateOne({ _id: orderId }, { $set: { paymentStatus: 'PAID' } });

      // Restaurant accepts -> ACCEPTED
      const accepted = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' });
      expect(accepted.status).toBe(200);
      expect(accepted.body.status).toBe('ACCEPTED');

      // Repeating current status is 409 ILLEGAL_TRANSITION
      const repeat = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' });
      expect(repeat.status).toBe(409);
      expect(repeat.body.error.code).toBe('ILLEGAL_TRANSITION');

      // Restaurant marks READY
      const ready = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' });
      expect(ready.status).toBe(200);
      expect(ready.body.status).toBe('READY');

      // Assign rider and reserve slot (simulates Phase 5 dispatch accept)
      await Order.updateOne({ _id: orderId }, { $set: { riderId: rider.id } });
      await User.updateOne({ _id: rider.id }, { $set: { load: 1 } });
      await Offer.create({
        orderId,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      });

      const pickedUp = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'PICKED_UP' });
      expect(pickedUp.status).toBe(200);
      expect(pickedUp.body.status).toBe('PICKED_UP');

      const delivered = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'DELIVERED' });
      expect(delivered.status).toBe(200);
      expect(delivered.body.status).toBe('DELIVERED');
      expect(delivered.body.eta_seconds).toBe(0);

      // Delivery releases rider slot and cancels any remaining PENDING offers
      const riderAfter = await User.findById(rider.id).lean().exec();
      expect(riderAfter?.load).toBe(0);
      const offerAfter = await Offer.findOne({ orderId }).lean().exec();
      expect(offerAfter?.status).toBe('CANCELLED');

      const storedOrder = await Order.findById(orderId).lean().exec();
      expect(storedOrder?.acceptedAt).toBeInstanceOf(Date);
      expect(storedOrder?.readyAt).toBeInstanceOf(Date);
      expect(storedOrder?.pickedUpAt).toBeInstanceOf(Date);
      expect(storedOrder?.deliveredAt).toBeInstanceOf(Date);

      // Terminal state rejects further transitions
      const afterDelivered = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'CANCELLED' });
      expect(afterDelivered.status).toBe(409);
      expect(afterDelivered.body.error.code).toBe('ILLEGAL_TRANSITION');
    });

    it('sets REFUND_PENDING when cancelling a PAID order, releases rider load (never below 0), and cancels pending offers', async () => {
      const customer = await createActor('customer', 'c@test.com');
      const restaurant = await createActor('restaurant', 'r@test.com');
      const rider = await createActor('rider', 'd@test.com', { load: 0 });
      const admin = await createActor('admin', 'a@test.com');

      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'cancel-paid-1')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Dosa', qty: 1, price: 120 }],
          drop: { lat: 28.62, lng: 77.22 },
        });
      const orderId = created.body.id as string;

      // PAID + READY with assigned rider whose load is already 0 (edge case: never below 0)
      await Order.updateOne(
        { _id: orderId },
        {
          $set: {
            paymentStatus: 'PAID',
            status: 'READY',
            riderId: rider.id,
          },
        },
      );
      await Offer.create({
        orderId,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 30_000),
      });

      const cancelled = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ status: 'CANCELLED' });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe('CANCELLED');
      expect(cancelled.body.payment_status).toBe('REFUND_PENDING');

      const riderAfter = await User.findById(rider.id).lean().exec();
      expect(riderAfter?.load).toBe(0);

      const offerAfter = await Offer.findOne({ orderId }).lean().exec();
      expect(offerAfter?.status).toBe('CANCELLED');

      const stored = await Order.findById(orderId).lean().exec();
      expect(stored?.cancelledAt).toBeInstanceOf(Date);
    });

    it('lists newest 50 role-scoped orders in GET /api/orders', async () => {
      const customer = await createActor('customer', 'c1@test.com');
      const otherCustomer = await createActor('customer', 'c2@test.com');
      const restaurant = await createActor('restaurant', 'r1@test.com');

      const docs = Array.from({ length: 52 }, (_, i) => ({
        customerId: new mongoose.Types.ObjectId(customer.id),
        restaurantId: new mongoose.Types.ObjectId(restaurant.id),
        riderId: null,
        items: [{ name: `Item ${i}`, qty: 1, price: 100 }],
        total: 100,
        drop: { lat: 28.62, lng: 77.22 },
        status: 'PLACED',
        paymentStatus: 'PENDING',
        idempotencyKey: `list-key-${i}`,
        requestHash: `hash-${i}`,
      }));
      await Order.insertMany(docs);

      const custList = await request(app)
        .get('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`);
      expect(custList.status).toBe(200);
      expect(Object.keys(custList.body)).toEqual(['orders']);
      expect(custList.body.orders).toHaveLength(50);

      const otherList = await request(app)
        .get('/api/orders')
        .set('Authorization', `Bearer ${otherCustomer.token}`);
      expect(otherList.status).toBe(200);
      expect(otherList.body.orders).toHaveLength(0);
    });

    it('allows only one winner on concurrent competing transitions from PLACED', async () => {
      const customer = await createActor('customer', 'c@test.com');
      const restaurant = await createActor('restaurant', 'r@test.com');

      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'race-status-1')
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Idli', qty: 1, price: 80 }],
          drop: { lat: 28.62, lng: 77.22 },
        });
      const orderId = created.body.id as string;
      await Order.updateOne({ _id: orderId }, { $set: { paymentStatus: 'PAID' } });

      const [acceptRes, cancelRes] = await Promise.all([
        request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' }),
        request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${customer.token}`)
          .send({ status: 'CANCELLED' }),
      ]);

      const statuses = [acceptRes.status, cancelRes.status].sort();
      expect(statuses[0]).toBe(200);
      expect([403, 409]).toContain(statuses[1]);
    });
  });

  describe('Idempotency on POST /api/orders (§8.2)', () => {
    it('replays 200 same order on duplicate key and returns 422 IDEMPOTENCY_KEY_REUSED on different payload', async () => {
      const customer = await createActor('customer', 'c1@test.com');
      const otherCustomer = await createActor('customer', 'c2@test.com');
      const restaurant = await createActor('restaurant', 'r1@test.com');

      const payload = {
        restaurant_id: restaurant.id,
        items: [{ name: 'Pasta', qty: 2, price: 250 }],
        drop: { lat: 28.62, lng: 77.22 },
      };

      const first = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send(payload);
      expect(first.status).toBe(201);

      const replay = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send(payload);
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);

      const conflict = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send({
          ...payload,
          items: [{ name: 'Pasta', qty: 3, price: 250 }],
        });
      expect(conflict.status).toBe(422);
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

      // Same Idempotency-Key for a different customer is isolated
      const other = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${otherCustomer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send(payload);
      expect(other.status).toBe(201);
      expect(other.body.id).not.toBe(first.body.id);

      expect(await Order.countDocuments()).toBe(2);
    });

    it('creates exactly 1 order under 20 parallel creates with one Idempotency-Key', async () => {
      const customer = await createActor('customer', 'c@test.com');
      const restaurant = await createActor('restaurant', 'r@test.com');

      const payload = {
        restaurant_id: restaurant.id,
        items: [{ name: 'Burger', qty: 1, price: 180 }],
        drop: { lat: 28.61, lng: 77.21 },
      };

      const responses = await Promise.all(
        Array.from({ length: 20 }, () =>
          request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${customer.token}`)
            .set('Idempotency-Key', 'parallel-20-key')
            .send(payload),
        ),
      );

      for (const res of responses) {
        expect([200, 201]).toContain(res.status);
      }
      const uniqueIds = new Set(responses.map((res) => res.body.id as string));
      expect(uniqueIds.size).toBe(1);
      expect(await Order.countDocuments()).toBe(1);
    });
  });

  describe('OpenAPI registration', () => {
    it('documents all Phase 2 order endpoints in /docs/openapi.json', async () => {
      const res = await request(app).get('/docs/openapi.json');
      expect(res.status).toBe(200);
      expect(res.body.paths['/api/orders']).toBeDefined();
      expect(res.body.paths['/api/orders/{id}']).toBeDefined();
      expect(res.body.paths['/api/orders/{id}/status']).toBeDefined();
    });
  });
});
