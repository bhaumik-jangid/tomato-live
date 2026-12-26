import './helpers/env.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis, getRedis } from '../src/config/redis.js';
import { closeQueues } from '../src/jobs/queues.js';
import { User } from '../src/modules/auth/auth.model.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { Offer } from '../src/modules/dispatch/dispatch.model.js';
import { acceptOffer, dispatchOrder } from '../src/modules/dispatch/dispatch.service.js';
import { Order } from '../src/modules/orders/orders.model.js';
import { RIDERS_GEO_KEY, RIDERS_SEEN_KEY, riderOrdersKey } from '../src/modules/riders/riders.service.js';
import { computeEtaSeconds, travelSeconds } from '../src/modules/tracking/tracking.service.js';

const REST_LOC = { lat: 28.6139, lng: 77.209 };
const DROP_LOC = { lat: 28.6339, lng: 77.209 };
const RIDER_FAR = { lat: 28.6039, lng: 77.209 };
const RIDER_NEAR = { lat: 28.6289, lng: 77.209 };

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

async function openSse(baseUrl: string, orderId: string, token: string) {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });

  if (!res.ok || !res.body) {
    return {
      res,
      nextEvent: async () => {
        throw new Error('SSE stream not open');
      },
      waitForClose: async () => {},
      close: () => controller.abort(),
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: ParsedSseEvent[] = [];
  const waiters: Array<(ev: ParsedSseEvent) => void> = [];
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const pump = async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');

          if (!chunk || chunk.startsWith(':')) continue;
          let eventName = 'message';
          let dataLine = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLine = line.slice('data:'.length).trim();
            }
          }
          if (dataLine) {
            const parsed: ParsedSseEvent = {
              event: eventName,
              data: JSON.parse(dataLine) as Record<string, unknown>,
            };
            const waiter = waiters.shift();
            if (waiter) {
              waiter(parsed);
            } else {
              queue.push(parsed);
            }
          }
        }
      }
    } catch {
      // Aborted by test cleanup
    } finally {
      closed = true;
      resolveClosed();
    }
  };
  void pump();

  return {
    res,
    nextEvent: (timeoutMs = 2000) => {
      const buffered = queue.shift();
      if (buffered) return Promise.resolve(buffered);
      return new Promise<ParsedSseEvent>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`)),
          timeoutMs,
        );
        waiters.push((ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });
    },
    waitForClose: (timeoutMs = 2000) =>
      Promise.race([
        closedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for SSE close')), timeoutMs),
        ),
      ]),
    close: () => {
      if (!closed) controller.abort();
    },
  };
}

async function createActor(
  role: 'customer' | 'restaurant' | 'rider' | 'admin',
  extra: Record<string, unknown> = {},
) {
  const user = await User.create({
    name: `${role}-${new mongoose.Types.ObjectId().toString().slice(-4)}`,
    email: `${role}-${new mongoose.Types.ObjectId().toString()}@test.com`,
    passwordHash: 'not-used',
    role,
    ...(role === 'restaurant' ? { location: REST_LOC } : {}),
    ...(role === 'customer' ? { location: DROP_LOC } : {}),
    ...(role === 'rider' ? { capacity: 2, load: 0 } : {}),
    ...extra,
  });
  const id = user._id.toString();
  return { id, token: signToken(id, role, '12h') };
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
    items: [{ name: 'Masala Dosa', qty: 1, price: 150 }],
    total: 150,
    drop: DROP_LOC,
    status: 'PLACED',
    paymentStatus: 'PAID',
    idempotencyKey: `idem-${new mongoose.Types.ObjectId().toString()}`,
    requestHash: 'hash',
    ...overrides,
  });
}

describe('Tracking SSE & ETA (SPEC §6, §8.6, §10)', () => {
  let server: Server;
  let baseUrl: string;
  const openStreams: Array<() => void> = [];

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
    await Promise.all([User.syncIndexes(), Order.syncIndexes(), Offer.syncIndexes()]);
    const app = createApp();
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Offer.deleteMany({}),
      getRedis().flushdb(),
    ]);
  });

  afterEach(() => {
    while (openStreams.length > 0) {
      openStreams.pop()?.();
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeQueues();
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Offer.deleteMany({}),
      getRedis().flushdb(),
    ]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('computes exact ETA values for every status per §8.6', () => {
    const now = new Date('2026-12-26T12:10:00.000Z');
    const acceptedAt = new Date('2026-12-26T12:05:00.000Z'); // 5 min elapsed -> 10 min prep left
    const restToDrop = travelSeconds(REST_LOC, DROP_LOC);
    const riderToRest = travelSeconds(RIDER_FAR, REST_LOC);
    const riderToDrop = travelSeconds(RIDER_NEAR, DROP_LOC);

    expect(
      computeEtaSeconds({
        status: 'PLACED',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: null,
        riderLocation: null,
        now,
      }),
    ).toBeNull();

    expect(
      computeEtaSeconds({
        status: 'ACCEPTED',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: null,
        riderLocation: null,
        acceptedAt,
        now,
      }),
    ).toBe(Math.round(600 + restToDrop));

    expect(
      computeEtaSeconds({
        status: 'READY',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: null,
        riderLocation: null,
        now,
      }),
    ).toBe(Math.round(restToDrop + 300));

    expect(
      computeEtaSeconds({
        status: 'READY',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: 'r1',
        riderLocation: RIDER_FAR,
        now,
      }),
    ).toBe(Math.round(riderToRest + restToDrop));

    expect(
      computeEtaSeconds({
        status: 'PICKED_UP',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: 'r1',
        riderLocation: RIDER_NEAR,
        now,
      }),
    ).toBe(Math.round(riderToDrop));

    expect(
      computeEtaSeconds({
        status: 'DELIVERED',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: 'r1',
        riderLocation: DROP_LOC,
        now,
      }),
    ).toBe(0);

    expect(
      computeEtaSeconds({
        status: 'CANCELLED',
        restaurantLocation: REST_LOC,
        drop: DROP_LOC,
        riderId: null,
        riderLocation: null,
        now,
      }),
    ).toBeNull();
  });

  it('enforces authentication and scoped authorisation on /api/orders/:id/track', async () => {
    const customer = await createActor('customer');
    const otherCustomer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const otherRestaurant = await createActor('restaurant');
    const rider = await createActor('rider');
    const unassignedRider = await createActor('rider');
    const admin = await createActor('admin');

    const order = await createOrder(customer.id, restaurant.id, {
      status: 'READY',
      riderId: new mongoose.Types.ObjectId(rider.id),
    });
    const orderId = order._id.toString();

    const unauth = await fetch(`${baseUrl}/api/orders/${orderId}/track`);
    expect(unauth.status).toBe(401);

    const missing = await fetch(
      `${baseUrl}/api/orders/${new mongoose.Types.ObjectId().toString()}/track`,
      { headers: { Authorization: `Bearer ${admin.token}` } },
    );
    expect(missing.status).toBe(404);

    for (const actor of [otherCustomer, otherRestaurant, unassignedRider]) {
      const denied = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
        headers: { Authorization: `Bearer ${actor.token}` },
      });
      expect(denied.status).toBe(403);
    }

    for (const actor of [customer, restaurant, rider, admin]) {
      const stream = await openSse(baseUrl, orderId, actor.token);
      openStreams.push(stream.close);
      expect(stream.res.status).toBe(200);
      expect(stream.res.headers.get('content-type')).toContain('text/event-stream');
      const snap = await stream.nextEvent();
      expect(snap.event).toBe('snapshot');
      stream.close();
    }
  });

  it('streams snapshot, live location updates with falling ETA, status updates, and closes on DELIVERED', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await createActor('rider');
    const order = await createOrder(customer.id, restaurant.id, {
      status: 'PICKED_UP',
      riderId: new mongoose.Types.ObjectId(rider.id),
    });
    const orderId = order._id.toString();

    await getRedis().geoadd(RIDERS_GEO_KEY, RIDER_FAR.lng, RIDER_FAR.lat, rider.id);
    await getRedis().zadd(RIDERS_SEEN_KEY, Date.now(), rider.id);
    await getRedis().sadd(riderOrdersKey(rider.id), orderId);

    const stream = await openSse(baseUrl, orderId, customer.token);
    openStreams.push(stream.close);

    const snap = await stream.nextEvent();
    expect(snap.event).toBe('snapshot');
    expect(snap.data.status).toBe('PICKED_UP');
    expect(snap.data.rider_location).toBeTruthy();
    const initialEta = snap.data.eta_seconds as number;
    expect(initialEta).toBeGreaterThan(0);

    // Wait briefly so Redis SUBSCRIBE is active before publishing
    await new Promise((r) => setTimeout(r, 50));

    // Rider moves closer to drop -> ETA must decrease
    const midLoc = { lat: 28.622, lng: 77.209 };
    await request(baseUrl)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send(midLoc)
      .expect(200);

    const loc1 = await stream.nextEvent(2000);
    expect(loc1.event).toBe('location');
    expect(loc1.data.lat).toBe(midLoc.lat);
    expect(loc1.data.lng).toBe(midLoc.lng);
    expect(typeof loc1.data.at).toBe('string');
    const eta1 = loc1.data.eta_seconds as number;
    expect(eta1).toBeLessThan(initialEta);

    await request(baseUrl)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send(RIDER_NEAR)
      .expect(200);

    const loc2 = await stream.nextEvent(2000);
    expect(loc2.event).toBe('location');
    const eta2 = loc2.data.eta_seconds as number;
    expect(eta2).toBeLessThan(eta1);

    // Deliver order -> emits status DELIVERED (eta 0) and closes stream
    await request(baseUrl)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' })
      .expect(200);

    const deliveredEvent = await stream.nextEvent(2000);
    expect(deliveredEvent.event).toBe('status');
    expect(deliveredEvent.data).toMatchObject({
      status: 'DELIVERED',
      rider_id: rider.id,
      eta_seconds: 0,
    });

    await stream.waitForClose(2000);
  });

  it('publishes status event when dispatch acceptOffer assigns a rider and closes on CANCELLED', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await createActor('rider');
    const admin = await createActor('admin');

    const order = await createOrder(customer.id, restaurant.id, { status: 'READY' });
    const orderId = order._id.toString();

    await getRedis().geoadd(RIDERS_GEO_KEY, RIDER_FAR.lng, RIDER_FAR.lat, rider.id);
    await getRedis().zadd(RIDERS_SEEN_KEY, Date.now(), rider.id);

    const stream = await openSse(baseUrl, orderId, customer.token);
    openStreams.push(stream.close);

    const snap = await stream.nextEvent();
    expect(snap.event).toBe('snapshot');
    expect(snap.data.status).toBe('READY');
    expect(snap.data.rider_location).toBeNull();

    await new Promise((r) => setTimeout(r, 50));

    const dispatchRes = await dispatchOrder(orderId, { skipEnqueue: true });
    expect(dispatchRes.offered).toBe(true);
    await acceptOffer(rider.id, dispatchRes.offerId!);

    const assignedEvent = await stream.nextEvent(2000);
    expect(assignedEvent.event).toBe('status');
    expect(assignedEvent.data.status).toBe('READY');
    expect(assignedEvent.data.rider_id).toBe(rider.id);
    expect(assignedEvent.data.eta_seconds).toBeGreaterThan(0);

    // Cancel by admin -> emits CANCELLED and closes stream
    await request(baseUrl)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'CANCELLED' })
      .expect(200);

    const cancelEvent = await stream.nextEvent(2000);
    expect(cancelEvent.event).toBe('status');
    expect(cancelEvent.data.status).toBe('CANCELLED');
    expect(cancelEvent.data.eta_seconds).toBeNull();

    await stream.waitForClose(2000);
  });

  it('closes immediately after snapshot for an already DELIVERED order and registers OpenAPI path', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createOrder(customer.id, restaurant.id, { status: 'DELIVERED' });

    const stream = await openSse(baseUrl, order._id.toString(), customer.token);
    const snap = await stream.nextEvent();
    expect(snap.event).toBe('snapshot');
    expect(snap.data).toEqual({
      status: 'DELIVERED',
      rider_location: null,
      eta_seconds: 0,
    });
    await stream.waitForClose(2000);

    const spec = await request(baseUrl).get('/docs/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.paths['/api/orders/{id}/track']).toBeDefined();
  });
});
