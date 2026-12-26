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
import { Order, OrderEvent } from '../src/modules/orders/orders.model.js';
import {
  ORDER_STATUSES,
  TRANSITION_RULES,
  assertTransitionAllowed,
} from '../src/modules/orders/orders.stateMachine.js';

const ALL_ROLES: readonly UserRole[] = ['customer', 'restaurant', 'rider', 'admin'];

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

describe('Orders API, State Machine & Idempotency', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
    await Promise.all([User.syncIndexes(), Order.syncIndexes(), OrderEvent.syncIndexes()]);
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), OrderEvent.deleteMany({})]);
    app = createApp();
  });

  afterAll(async () => {
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), OrderEvent.deleteMany({})]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  describe('Order state transition matrix (all 9 x 9 pairs x 4 roles)', () => {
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
              expect(appErr.code).toBe('INVALID_TRANSITION');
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

  describe('Creation & validation', () => {
    it('creates an order with server-computed total_cents and initial OrderEvent', async () => {
      const customer = await createActor('customer', 'cust@test.com');
      const restaurant = await createActor('restaurant', 'rest@test.com');

      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          items: [
            { name: 'Margherita', qty: 2, unit_price_cents: 45000 },
            { name: 'Garlic Bread', qty: 1, unit_price_cents: 15000 },
          ],
          dropoff: { lat: 28.62, lng: 77.22 },
        });

      expect(res.status).toBe(201);
      expect(res.body.customer_id).toBe(customer.id);
      expect(res.body.restaurant_id).toBe(restaurant.id);
      expect(res.body.rider_id).toBeNull();
      expect(res.body.total_cents).toBe(105000);
      expect(res.body.status).toBe('PENDING_PAYMENT');
      expect(res.body.version).toBe(1);

      const events = await OrderEvent.find({ orderId: res.body.id }).lean().exec();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        from: null,
        to: 'PENDING_PAYMENT',
        actorRole: 'customer',
      });
    });

    it('rejects non-customer order creation, missing restaurants, and invalid payloads', async () => {
      const restaurant = await createActor('restaurant', 'rest@test.com');
      const rider = await createActor('rider', 'rider@test.com');
      const admin = await createActor('admin', 'admin@test.com');
      const customer = await createActor('customer', 'cust@test.com');

      for (const actor of [restaurant, rider, admin]) {
        const res = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${actor.token}`)
          .send({
            restaurant_id: restaurant.id,
            items: [{ name: 'Item', qty: 1, unit_price_cents: 1000 }],
            dropoff: { lat: 28.62, lng: 77.22 },
          });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }

      const missingRest = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: new mongoose.Types.ObjectId().toString(),
          items: [{ name: 'Item', qty: 1, unit_price_cents: 1000 }],
          dropoff: { lat: 28.62, lng: 77.22 },
        });
      expect(missingRest.status).toBe(404);
      expect(missingRest.body.error.code).toBe('RESTAURANT_NOT_FOUND');

      const emptyItems = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          items: [],
          dropoff: { lat: 28.62, lng: 77.22 },
        });
      expect(emptyItems.status).toBe(400);
      expect(emptyItems.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('Ownership, listing, and end-to-end transitions', () => {
    it('walks the full happy path and records every OrderEvent', async () => {
      const customer = await createActor('customer', 'c1@test.com');
      const restaurant = await createActor('restaurant', 'r1@test.com');
      const rider = await createActor('rider', 'd1@test.com');
      const admin = await createActor('admin', 'a1@test.com');
      const otherCustomer = await createActor('customer', 'c2@test.com');

      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Biryani', qty: 1, unit_price_cents: 32000 }],
          dropoff: { lat: 28.63, lng: 77.21 },
        });
      expect(created.status).toBe(201);
      const orderId = created.body.id as string;

      // Unrelated customer cannot view the order
      const forbiddenGet = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${otherCustomer.token}`);
      expect(forbiddenGet.status).toBe(403);
      expect(forbiddenGet.body.error.code).toBe('FORBIDDEN');

      const steps: Array<{ actor: { token: string }; to: string; rider_id?: string }> = [
        { actor: admin, to: 'PLACED' },
        { actor: restaurant, to: 'ACCEPTED' },
        { actor: restaurant, to: 'PREPARING' },
        { actor: restaurant, to: 'READY_FOR_PICKUP' },
        { actor: admin, to: 'ASSIGNED', rider_id: rider.id },
        { actor: rider, to: 'PICKED_UP' },
        { actor: rider, to: 'DELIVERED' },
      ];

      let expectedVersion = 1;
      for (const step of steps) {
        expectedVersion += 1;
        const res = await request(app)
          .post(`/api/orders/${orderId}/transition`)
          .set('Authorization', `Bearer ${step.actor.token}`)
          .send({
            to: step.to,
            ...(step.rider_id ? { rider_id: step.rider_id } : {}),
          });
        expect(res.status).toBe(200);
        expect(res.body.status).toBe(step.to);
        expect(res.body.version).toBe(expectedVersion);
      }

      // Terminal state rejects further transitions
      const afterDelivered = await request(app)
        .post(`/api/orders/${orderId}/transition`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ to: 'CANCELLED' });
      expect(afterDelivered.status).toBe(409);
      expect(afterDelivered.body.error.code).toBe('INVALID_TRANSITION');

      const fetched = await request(app)
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${customer.token}`);
      expect(fetched.status).toBe(200);
      expect(fetched.body.rider_id).toBe(rider.id);
      expect(fetched.body.events.map((e: { to: string }) => e.to)).toEqual([
        'PENDING_PAYMENT',
        'PLACED',
        'ACCEPTED',
        'PREPARING',
        'READY_FOR_PICKUP',
        'ASSIGNED',
        'PICKED_UP',
        'DELIVERED',
      ]);

      // Role-scoped listing
      const custList = await request(app)
        .get('/api/orders?status=DELIVERED')
        .set('Authorization', `Bearer ${customer.token}`);
      expect(custList.status).toBe(200);
      expect(custList.body.orders).toHaveLength(1);

      const otherList = await request(app)
        .get('/api/orders')
        .set('Authorization', `Bearer ${otherCustomer.token}`);
      expect(otherList.status).toBe(200);
      expect(otherList.body.orders).toHaveLength(0);
    });

    it('allows only one winner on concurrent competing transitions from PLACED', async () => {
      const customer = await createActor('customer', 'c@test.com');
      const restaurant = await createActor('restaurant', 'r@test.com');
      const admin = await createActor('admin', 'a@test.com');

      const created = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .send({
          restaurant_id: restaurant.id,
          items: [{ name: 'Dosa', qty: 1, unit_price_cents: 12000 }],
          dropoff: { lat: 28.62, lng: 77.22 },
        });
      const orderId = created.body.id as string;

      await request(app)
        .post(`/api/orders/${orderId}/transition`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ to: 'PLACED' });

      const [acceptRes, cancelRes] = await Promise.all([
        request(app)
          .post(`/api/orders/${orderId}/transition`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ to: 'ACCEPTED' }),
        request(app)
          .post(`/api/orders/${orderId}/transition`)
          .set('Authorization', `Bearer ${customer.token}`)
          .send({ to: 'CANCELLED', reason: 'Changed my mind' }),
      ]);

      const statuses = [acceptRes.status, cancelRes.status].sort();
      expect(statuses[0]).toBe(200);
      // If restaurant wins first (PLACED -> ACCEPTED), customer cancel sees ACCEPTED where customer is 403;
      // if customer wins first (PLACED -> CANCELLED), restaurant accept sees terminal CANCELLED (409).
      expect([403, 409]).toContain(statuses[1]);

      const events = await OrderEvent.find({ orderId }).lean().exec();
      expect(events).toHaveLength(3); // PENDING_PAYMENT -> PLACED -> (ACCEPTED or CANCELLED)
    });
  });

  describe('Idempotency on POST /api/orders', () => {
    it('replays identical order on duplicate Idempotency-Key and rejects mismatched payload', async () => {
      const customer = await createActor('customer', 'c1@test.com');
      const otherCustomer = await createActor('customer', 'c2@test.com');
      const restaurant = await createActor('restaurant', 'r1@test.com');

      const payload = {
        restaurant_id: restaurant.id,
        items: [{ name: 'Pasta', qty: 2, unit_price_cents: 25000 }],
        dropoff: { lat: 28.62, lng: 77.22 },
      };

      const first = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send(payload);
      expect(first.status).toBe(201);
      expect(first.headers['idempotency-replayed']).toBeUndefined();

      const replay = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send(payload);
      expect(replay.status).toBe(200);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body.id).toBe(first.body.id);

      const conflict = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'idem-key-1')
        .send({
          ...payload,
          items: [{ name: 'Pasta', qty: 3, unit_price_cents: 25000 }],
        });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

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

    it('creates exactly one order under 5 concurrent identical requests with the same Idempotency-Key', async () => {
      const customer = await createActor('customer', 'c@test.com');
      const restaurant = await createActor('restaurant', 'r@test.com');

      const payload = {
        restaurant_id: restaurant.id,
        items: [{ name: 'Burger', qty: 1, unit_price_cents: 18000 }],
        dropoff: { lat: 28.61, lng: 77.21 },
      };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${customer.token}`)
            .set('Idempotency-Key', 'concurrent-key-1')
            .send(payload),
        ),
      );

      for (const res of responses) {
        expect([200, 201]).toContain(res.status);
      }
      const uniqueIds = new Set(responses.map((res) => res.body.id as string));
      expect(uniqueIds.size).toBe(1);
      expect(await Order.countDocuments()).toBe(1);
      expect(await OrderEvent.countDocuments()).toBe(1);
    });
  });

  describe('OpenAPI registration', () => {
    it('documents all Phase 2 order endpoints in /docs/openapi.json', async () => {
      const res = await request(app).get('/docs/openapi.json');
      expect(res.status).toBe(200);
      expect(res.body.paths['/api/orders']).toBeDefined();
      expect(res.body.paths['/api/orders/{id}']).toBeDefined();
      expect(res.body.paths['/api/orders/{id}/transition']).toBeDefined();
    });
  });
});
