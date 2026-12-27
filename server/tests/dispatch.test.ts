import './helpers/env.js';
import type express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis, getRedis } from '../src/config/redis.js';
import { Worker } from 'bullmq';
import {
  DISPATCH_QUEUE_NAME,
  closeQueues,
  createBullMqConnection,
  enqueueDispatch,
  getDispatchQueue,
} from '../src/jobs/queues.js';
import { startDispatchWorkers } from '../src/jobs/dispatch.worker.js';
import { rebuildRiderOrderSets, sweepDispatch } from '../src/jobs/sweeper.js';
import { AppError } from '../src/middleware/error.js';
import { User } from '../src/modules/auth/auth.model.js';
import { signToken } from '../src/modules/auth/auth.service.js';
import { Offer } from '../src/modules/dispatch/dispatch.model.js';
import {
  acceptOffer,
  dispatchOrder,
  expireOffer,
} from '../src/modules/dispatch/dispatch.service.js';
import { Order } from '../src/modules/orders/orders.model.js';
import { RIDERS_GEO_KEY, RIDERS_SEEN_KEY, riderOrdersKey } from '../src/modules/riders/riders.service.js';

const REST_LOC = { lat: 28.6139, lng: 77.209 };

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
    ...(role === 'customer' ? { location: { lat: 28.62, lng: 77.21 } } : {}),
    ...(role === 'rider' ? { capacity: 2, load: 0 } : {}),
    ...extra,
  });
  const id = user._id.toString();
  return { id, token: signToken(id, role, '12h') };
}

async function seedOnlineRider(
  location: { lat: number; lng: number } = REST_LOC,
  capacity = 2,
  seenAtMs: number = Date.now(),
) {
  const rider = await createActor('rider', { capacity, load: 0 });
  const redis = getRedis();
  await redis.geoadd(RIDERS_GEO_KEY, location.lng, location.lat, rider.id);
  await redis.zadd(RIDERS_SEEN_KEY, seenAtMs, rider.id);
  return rider;
}

async function createReadyOrder(customerId: string, restaurantId: string) {
  return Order.create({
    customerId: new mongoose.Types.ObjectId(customerId),
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    riderId: null,
    items: [{ name: 'Chole Bhature', qty: 1, price: 200 }],
    total: 200,
    drop: { lat: 28.62, lng: 77.22 },
    status: 'READY',
    paymentStatus: 'PAID',
    idempotencyKey: `idem-${new mongoose.Types.ObjectId().toString()}`,
    requestHash: 'hash',
    acceptedAt: new Date(),
    readyAt: new Date(),
    triedRiderIds: [],
  });
}

describe('Dispatch, Offers & Race Safety (SPEC §5, §6, §8.4, §10)', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
    await Promise.all([User.syncIndexes(), Order.syncIndexes(), Offer.syncIndexes()]);
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Offer.deleteMany({}),
      getRedis().flushdb(),
    ]);
    app = createApp();
  });

  afterAll(async () => {
    await closeQueues();
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Offer.deleteMany({}),
      getRedis().flushdb(),
    ]);
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('50 parallel dispatch jobs on 1 order create exactly 1 offer and reserve 1 slot', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider1 = await seedOnlineRider({ lat: 28.614, lng: 77.209 }, 2);
    const rider2 = await seedOnlineRider({ lat: 28.615, lng: 77.209 }, 2);
    const order = await createReadyOrder(customer.id, restaurant.id);

    await Promise.all(
      Array.from({ length: 50 }, () => dispatchOrder(order._id.toString(), { skipEnqueue: true })),
    );

    const offers = await Offer.find({ orderId: order._id }).lean().exec();
    expect(offers).toHaveLength(1);
    expect(offers[0]?.status).toBe('PENDING');

    const riders = await User.find({ _id: { $in: [rider1.id, rider2.id] } }).lean().exec();
    const totalLoad = riders.reduce((sum, r) => sum + r.load, 0);
    expect(totalLoad).toBe(1);
  });

  it('concurrent dispatch for many orders never exceeds rider capacity', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const riders = await Promise.all([
      seedOnlineRider({ lat: 28.614, lng: 77.209 }, 2),
      seedOnlineRider({ lat: 28.615, lng: 77.209 }, 2),
      seedOnlineRider({ lat: 28.616, lng: 77.209 }, 2),
    ]);

    const orders = await Promise.all(
      Array.from({ length: 20 }, () => createReadyOrder(customer.id, restaurant.id)),
    );

    await Promise.all(
      orders.map((order) => dispatchOrder(order._id.toString(), { skipEnqueue: true })),
    );

    const riderDocs = await User.find({ _id: { $in: riders.map((r) => r.id) } }).lean().exec();
    let totalLoad = 0;
    for (const r of riderDocs) {
      expect(r.load).toBeGreaterThanOrEqual(0);
      expect(r.load).toBeLessThanOrEqual(r.capacity);
      totalLoad += r.load;
    }

    const offerCount = await Offer.countDocuments({ status: 'PENDING' });
    expect(offerCount).toBe(totalLoad);
    expect(offerCount).toBeLessThanOrEqual(6);
    expect(offerCount).toBe(6);
  });

  it('parallel accepts assign the order once, keep load unchanged, and block other riders', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await seedOnlineRider(REST_LOC, 2);
    const otherRider = await seedOnlineRider({ lat: 28.616, lng: 77.209 }, 2);
    const order = await createReadyOrder(customer.id, restaurant.id);

    const dispatchRes = await dispatchOrder(order._id.toString(), { skipEnqueue: true });
    expect(dispatchRes.offered).toBe(true);
    const offerId = dispatchRes.offerId!;

    // Other rider cannot accept someone else's offer
    const forbidden = await request(app)
      .post(`/api/riders/${otherRider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${otherRider.token}`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    // Multiple parallel accepts by the owning rider all succeed idempotently
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        offer_id: offerId,
        order_id: order._id.toString(),
      });
    }

    const updatedOrder = await Order.findById(order._id).lean().exec();
    expect(updatedOrder?.riderId?.toString()).toBe(rider.id);

    const updatedRider = await User.findById(rider.id).lean().exec();
    expect(updatedRider?.load).toBe(1);

    const activeOrders = await getRedis().smembers(riderOrdersKey(rider.id));
    expect(activeOrders).toContain(order._id.toString());
  });

  it('handles accept vs expiry race strictly without double assignment or negative load', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await seedOnlineRider(REST_LOC, 2);
    const order = await createReadyOrder(customer.id, restaurant.id);

    const t0 = new Date();
    const dispatchRes = await dispatchOrder(order._id.toString(), { now: t0, skipEnqueue: true });
    const offerId = dispatchRes.offerId!;

    // Move offer expiresAt to right before `now` so accept sees expired or expiry races accept
    const boundary = new Date(t0.getTime() + 30_000);
    await Offer.updateOne({ _id: offerId }, { $set: { expiresAt: boundary } });

    const [acceptOutcome, expireOutcome] = await Promise.allSettled([
      acceptOffer(rider.id, offerId, new Date(boundary.getTime() - 1)),
      expireOffer(offerId, new Date(boundary.getTime() + 1), true),
    ]);

    const finalOffer = await Offer.findById(offerId).lean().exec();
    const finalOrder = await Order.findById(order._id).lean().exec();
    const finalRider = await User.findById(rider.id).lean().exec();

    if (finalOffer?.status === 'ACCEPTED') {
      expect(acceptOutcome.status).toBe('fulfilled');
      expect(expireOutcome.status === 'fulfilled' && expireOutcome.value === false).toBe(true);
      expect(finalOrder?.riderId?.toString()).toBe(rider.id);
      expect(finalRider?.load).toBe(1);
    } else {
      expect(finalOffer?.status).toBe('EXPIRED');
      expect(finalOrder?.riderId).toBeNull();
      expect(finalRider?.load).toBe(0);
    }
  });

  it('rejects late accept with 409 OFFER_EXPIRED', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await seedOnlineRider(REST_LOC, 2);
    const order = await createReadyOrder(customer.id, restaurant.id);

    const dispatchRes = await dispatchOrder(order._id.toString(), { skipEnqueue: true });
    const offerId = dispatchRes.offerId!;
    await Offer.updateOne({ _id: offerId }, { $set: { expiresAt: new Date(Date.now() - 1_000) } });

    const res = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');

    // Direct call also throws AppError(409, OFFER_EXPIRED)
    await expect(acceptOffer(rider.id, offerId)).rejects.toMatchObject<Partial<AppError>>({
      status: 409,
      code: 'OFFER_EXPIRED',
    });
  });

  it('never offers orders to a silent/offline rider (>60 s)', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    await seedOnlineRider(REST_LOC, 2, Date.now() - 61_000);
    const order = await createReadyOrder(customer.id, restaurant.id);

    const res = await dispatchOrder(order._id.toString(), { skipEnqueue: true });
    expect(res).toEqual({ offered: false, reason: 'no_candidate' });
    expect(await Offer.countDocuments()).toBe(0);
  });

  it('lists only pending unexpired offers for the authenticated rider and documents OpenAPI paths', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await seedOnlineRider(REST_LOC, 2);
    const otherRider = await seedOnlineRider(REST_LOC, 2);
    const order1 = await createReadyOrder(customer.id, restaurant.id);
    const order2 = await createReadyOrder(customer.id, restaurant.id);

    const activeOffer = await Offer.create({
      orderId: order1._id,
      riderId: rider.id,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 30_000),
    });
    await Offer.create({
      orderId: order2._id,
      riderId: rider.id,
      status: 'PENDING',
      expiresAt: new Date(Date.now() - 5_000),
    });

    const denied = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${otherRider.token}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');

    const res = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      offers: [{ offer_id: activeOffer._id.toString(), order_id: order1._id.toString() }],
    });

    const spec = await request(app).get('/docs/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.paths['/api/riders/{id}/offers']).toBeDefined();
    expect(spec.body.paths['/api/riders/{id}/offers/{offerId}/accept']).toBeDefined();
  });

  it('sweeper expires overdue offers, releases load, and rebuildRiderOrderSets restores Redis state', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const rider = await seedOnlineRider(REST_LOC, 2);
    const order = await createReadyOrder(customer.id, restaurant.id);

    const dispatchRes = await dispatchOrder(order._id.toString(), { skipEnqueue: true });
    const offerId = dispatchRes.offerId!;
    await Offer.updateOne({ _id: offerId }, { $set: { expiresAt: new Date(Date.now() - 1_000) } });

    const sweep = await sweepDispatch(new Date(), true);
    expect(sweep.expiredCount).toBe(1);
    expect(sweep.requeuedCount).toBe(1);

    const expiredOffer = await Offer.findById(offerId).lean().exec();
    expect(expiredOffer?.status).toBe('EXPIRED');
    const riderAfterExpiry = await User.findById(rider.id).lean().exec();
    expect(riderAfterExpiry?.load).toBe(0);

    // Assign order directly to simulate active delivery after Redis restart
    await Order.updateOne({ _id: order._id }, { $set: { riderId: rider.id, status: 'PICKED_UP' } });
    await getRedis().del(riderOrdersKey(rider.id));

    const rebuilt = await rebuildRiderOrderSets();
    expect(rebuilt).toBe(1);
    expect(await getRedis().smembers(riderOrdersKey(rider.id))).toEqual([order._id.toString()]);
  });

  it('keeps at most one waiting/delayed dispatch job per unassignable order across sweeps and worker cycles', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createReadyOrder(customer.id, restaurant.id);
    const orderId = order._id.toString();

    const queue = getDispatchQueue();
    const workers = startDispatchWorkers();
    try {
      await enqueueDispatch(orderId);
      // Wait for worker to process the job and move it to delayed
      await new Promise((r) => setTimeout(r, 400));

      // Run multiple sweeps while the job is delayed
      for (let i = 0; i < 4; i += 1) {
        await sweepDispatch(new Date());
      }

      const jobs = await queue.getJobs(['waiting', 'delayed', 'active']);
      const forOrder = jobs.filter((j) => j.data.orderId === orderId);
      expect(forOrder).toHaveLength(1);
      expect(forOrder[0]?.id).toBe(`dispatch-${orderId}`);
      expect(await forOrder[0]?.getState()).toBe('delayed');
    } finally {
      await workers.stop();
    }
  });

  it('recovers a lost dispatch job when sweepDispatch runs', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createReadyOrder(customer.id, restaurant.id);
    const orderId = order._id.toString();

    const queue = getDispatchQueue();
    await enqueueDispatch(orderId);
    const job = await queue.getJob(`dispatch-${orderId}`);
    expect(job).toBeDefined();
    await job!.remove();

    expect(await queue.getJob(`dispatch-${orderId}`)).toBeUndefined();

    const sweep = await sweepDispatch(new Date());
    expect(sweep.requeuedCount).toBe(1);

    const recovered = await queue.getJob(`dispatch-${orderId}`);
    expect(recovered).toBeDefined();
    expect(recovered?.data.orderId).toBe(orderId);
  });

  it('removes a failed dispatch job (removeOnFail: true) so sweepDispatch can re-enqueue it', async () => {
    const customer = await createActor('customer');
    const restaurant = await createActor('restaurant');
    const order = await createReadyOrder(customer.id, restaurant.id);
    const orderId = order._id.toString();

    const queue = getDispatchQueue();
    const failConn = createBullMqConnection();
    const failWorker = new Worker(
      DISPATCH_QUEUE_NAME,
      async () => {
        throw new Error('Forced dispatch failure');
      },
      { connection: failConn, concurrency: 1 },
    );

    try {
      const failedPromise = new Promise<void>((resolve) => {
        failWorker.once('failed', () => resolve());
      });

      await enqueueDispatch(orderId);
      await failedPromise;
      await new Promise((r) => setTimeout(r, 100));

      // Because removeOnFail: true, the failed job no longer blocks dispatch-${orderId}
      expect(await queue.getJob(`dispatch-${orderId}`)).toBeUndefined();

      const sweep = await sweepDispatch(new Date());
      expect(sweep.requeuedCount).toBe(1);

      const requeued = await queue.getJob(`dispatch-${orderId}`);
      expect(requeued).toBeDefined();
      expect(requeued?.data.orderId).toBe(orderId);
    } finally {
      await failWorker.close();
      await failConn.quit();
    }
  });
});
