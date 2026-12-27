import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../server/src/config/db.js';
import { getEnv } from '../server/src/config/env.js';
import { User } from '../server/src/modules/auth/auth.model.js';
import { Offer } from '../server/src/modules/dispatch/dispatch.model.js';
import { Order } from '../server/src/modules/orders/orders.model.js';
import { signWebhookPayload } from '../server/src/modules/payments/payments.service.js';

interface LatLng {
  lat: number;
  lng: number;
}

interface EvalRider {
  id: string;
  token: string;
  capacity: number;
}

interface EvalRestaurant {
  id: string;
  token: string;
  location: LatLng;
}

interface EvalCustomer {
  id: string;
  token: string;
}

interface TrackedRiderOrder {
  orderId: string;
  status: 'READY' | 'PICKED_UP';
  ticksInStatus: number;
  restaurantLocation: LatLng;
  drop: LatLng;
}

function parseIntFlag(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const val = Number.parseInt(raw, 10);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Invalid --${name} value: ${raw}`);
  }
  return val;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function stepToward(current: LatLng, target: LatLng, stepMeters: number): LatLng {
  const dist = distanceMeters(current, target);
  if (dist <= stepMeters) return target;
  const fraction = stepMeters / dist;
  return {
    lat: current.lat + (target.lat - current.lat) * fraction,
    lng: current.lng + (target.lng - current.lng) * fraction,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] ?? 0);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      orders: { type: 'string' },
      riders: { type: 'string' },
      restaurants: { type: 'string' },
      customers: { type: 'string' },
      duration: { type: 'string' },
      capacity: { type: 'string' },
      url: { type: 'string' },
    },
  });

  const env = getEnv();
  const numOrders = parseIntFlag(values.orders, 200, 'orders');
  const numRiders = parseIntFlag(values.riders, 100, 'riders');
  const numRestaurants = parseIntFlag(values.restaurants, 10, 'restaurants');
  const numCustomers = parseIntFlag(values.customers, 50, 'customers');
  const durationSec = parseIntFlag(values.duration, 120, 'duration');
  const riderCapacity = Math.min(5, parseIntFlag(values.capacity, 2, 'capacity'));
  const baseUrl = (values.url ?? process.env.API_URL ?? `http://localhost:${env.PORT}`).replace(
    /\/+$/,
    '',
  );

  // Pick a fresh random city center so repeated runs don't collide with old riders in Redis.
  const near: LatLng = {
    lat: 15 + Math.random() * 15,
    lng: 72 + Math.random() * 10,
  };

  console.log(
    `Starting simulation against ${baseUrl}: orders=${numOrders}, riders=${numRiders}, restaurants=${numRestaurants}, customers=${numCustomers}, duration=${durationSec}s, capacity=${riderCapacity}`,
  );

  let errors = 0;
  const apiJson = async (
    path: string,
    options: {
      method?: 'GET' | 'POST';
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      body = { raw: text };
    }
    return { status: res.status, body };
  };

  // 1. Provision actors via eval endpoint
  const actorsRes = await apiJson('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: numRiders,
      restaurants: numRestaurants,
      customers: numCustomers,
      near,
      rider_capacity: riderCapacity,
    },
  });
  if (actorsRes.status !== 200) {
    throw new Error(
      `POST /api/eval/actors failed (${actorsRes.status}): ${JSON.stringify(actorsRes.body)}. Ensure EVAL_MODE=true on the running API server.`,
    );
  }

  const riders = actorsRes.body.riders as EvalRider[];
  const rawRestaurants = actorsRes.body.restaurants as Array<{ id: string; token: string }>;
  const customers = actorsRes.body.customers as EvalCustomer[];

  // 2. Fetch restaurant coordinates via GET /api/restaurants
  const restListRes = await apiJson('/api/restaurants', { token: customers[0]!.token });
  if (restListRes.status !== 200) {
    throw new Error(`GET /api/restaurants failed (${restListRes.status})`);
  }
  const restLocMap = new Map<string, LatLng>();
  for (const r of restListRes.body.restaurants as Array<{ id: string; location: LatLng }>) {
    restLocMap.set(r.id, r.location);
  }
  const restaurants: EvalRestaurant[] = rawRestaurants.map((r) => ({
    ...r,
    location: restLocMap.get(r.id) ?? near,
  }));

  const readyAtByOrder = new Map<string, number>();
  const orderMeta = new Map<string, { restaurantLocation: LatLng; drop: LatLng }>();
  const firstOfferLatencyByOrder = new Map<string, number>();
  const createdOrderIds: string[] = [];
  let ordersCreated = 0;

  // Per-rider local state for movement & delivery progression
  const riderPositions = new Map<string, LatLng>();
  const riderActiveOrders = new Map<string, TrackedRiderOrder[]>();
  for (const rider of riders) {
    riderPositions.set(rider.id, { ...near });
    riderActiveOrders.set(rider.id, []);
  }

  let running = true;
  const runRiderTick = async (rider: EvalRider): Promise<void> => {
    try {
      const pos = riderPositions.get(rider.id) ?? near;
      const active = riderActiveOrders.get(rider.id) ?? [];

      // Choose movement target: PICKED_UP (drop) oldest first, then READY (restaurant) oldest first
      const targetOrder =
        active.find((o) => o.status === 'PICKED_UP') ?? active.find((o) => o.status === 'READY');
      const nextPos = targetOrder
        ? stepToward(
            pos,
            targetOrder.status === 'PICKED_UP' ? targetOrder.drop : targetOrder.restaurantLocation,
            250,
          )
        : pos;
      riderPositions.set(rider.id, nextPos);

      // Ping location (every 5 s)
      const pingRes = await apiJson(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: nextPos,
      });
      if (pingRes.status !== 200) {
        errors += 1;
      }

      // Poll & accept pending offers
      const offersRes = await apiJson(`/api/riders/${rider.id}/offers`, { token: rider.token });
      if (offersRes.status !== 200) {
        errors += 1;
      } else {
        const offers = (offersRes.body.offers as Array<{ offer_id: string; order_id: string }>) ?? [];
        for (const offer of offers) {
          const readyAt = readyAtByOrder.get(offer.order_id);
          if (readyAt !== undefined && !firstOfferLatencyByOrder.has(offer.order_id)) {
            firstOfferLatencyByOrder.set(offer.order_id, Date.now() - readyAt);
          }

          const acceptRes = await apiJson(
            `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', token: rider.token, body: {} },
          );
          if (acceptRes.status === 200) {
            const meta = orderMeta.get(offer.order_id);
            if (meta && !active.some((o) => o.orderId === offer.order_id)) {
              active.push({
                orderId: offer.order_id,
                status: 'READY',
                ticksInStatus: 0,
                restaurantLocation: meta.restaurantLocation,
                drop: meta.drop,
              });
            }
          } else if (acceptRes.status !== 409) {
            errors += 1;
          }
        }
      }

      // Advance assigned orders: READY -> PICKED_UP -> DELIVERED
      const remaining: TrackedRiderOrder[] = [];
      for (const order of active) {
        order.ticksInStatus += 1;
        if (order.status === 'READY' && order.ticksInStatus >= 1) {
          const res = await apiJson(`/api/orders/${order.orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'PICKED_UP' },
          });
          if (res.status === 200) {
            order.status = 'PICKED_UP';
            order.ticksInStatus = 0;
            remaining.push(order);
          } else if (res.status !== 409) {
            errors += 1;
            remaining.push(order);
          }
        } else if (order.status === 'PICKED_UP' && order.ticksInStatus >= 1) {
          const res = await apiJson(`/api/orders/${order.orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'DELIVERED' },
          });
          if (res.status !== 200 && res.status !== 409) {
            errors += 1;
            remaining.push(order);
          }
        } else {
          remaining.push(order);
        }
      }
      riderActiveOrders.set(rider.id, remaining);
    } catch {
      errors += 1;
    }
  };

  // Start rider loop every 5 s
  const riderLoopPromise = (async () => {
    while (running) {
      const tickStart = Date.now();
      await Promise.all(riders.map((rider) => runRiderTick(rider)));
      const elapsed = Date.now() - tickStart;
      if (running) {
        await sleep(Math.max(100, 5_000 - elapsed));
      }
    }
  })();

  // Seed initial rider pings so dispatch immediately sees all riders online
  await sleep(1_000);

  // 3. Generate orders spread across (durationSec - 15) s, leaving 15 s drain window
  const spawnWindowMs = Math.max(10_000, (durationSec - 15) * 1000);
  const intervalMs = spawnWindowMs / numOrders;
  const startMs = Date.now();

  const progressTimer = setInterval(() => {
    const elapsedSec = Math.round((Date.now() - startMs) / 1000);
    console.log(
      `[t=${elapsedSec}s] orders_created=${ordersCreated}/${numOrders} offers_seen=${firstOfferLatencyByOrder.size} errors=${errors}`,
    );
  }, 15_000);
  progressTimer.unref();

  const spawnOrder = async (index: number): Promise<void> => {
    try {
      const customer = customers[index % customers.length]!;
      const restaurant = restaurants[index % restaurants.length]!;
      const drop: LatLng = {
        lat: restaurant.location.lat + (Math.random() - 0.5) * 0.02,
        lng: restaurant.location.lng + (Math.random() - 0.5) * 0.02,
      };
      const total = 150;

      const createRes = await apiJson('/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': `sim-${randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          items: [{ name: 'Sim Meal', qty: 1, price: total }],
          drop,
        },
      });
      if (createRes.status !== 201 && createRes.status !== 200) {
        errors += 1;
        return;
      }

      const orderId = createRes.body.id as string;
      createdOrderIds.push(orderId);
      orderMeta.set(orderId, { restaurantLocation: restaurant.location, drop });

      // Signed payment webhook
      const rawBody = JSON.stringify({
        id: `evt_sim_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      const sig = signWebhookPayload(rawBody, env.PAYMENT_WEBHOOK_SECRET);
      const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': sig,
        },
        body: rawBody,
      });
      if (!payRes.ok) {
        errors += 1;
        return;
      }

      // Restaurant ACCEPTED -> READY
      const acceptRes = await apiJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (acceptRes.status !== 200) {
        errors += 1;
        return;
      }

      const readyRes = await apiJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'READY' },
      });
      if (readyRes.status !== 200) {
        errors += 1;
        return;
      }

      readyAtByOrder.set(orderId, Date.now());
      ordersCreated += 1;
    } catch {
      errors += 1;
    }
  };

  const spawnTasks: Array<Promise<void>> = [];
  for (let i = 0; i < numOrders; i += 1) {
    const targetTime = startMs + i * intervalMs;
    const delay = targetTime - Date.now();
    if (delay > 0) await sleep(delay);
    spawnTasks.push(spawnOrder(i));
  }
  await Promise.all(spawnTasks);

  // Drain window so final orders can be offered, accepted, picked up, and delivered
  const drainMs = Math.max(15_000, durationSec * 1000 - (Date.now() - startMs));
  console.log(`All ${ordersCreated} orders spawned; draining for ${Math.round(drainMs / 1000)}s...`);
  await sleep(drainMs);

  running = false;
  clearInterval(progressTimer);
  await riderLoopPromise;

  // 4. Verify invariants directly from MongoDB server data
  await connectDb(env.MONGODB_URI);
  let doubleAssignments = 0;
  let overCapacity = 0;
  let unassignedOrders = 0;
  let deliveredOrders = 0;
  let serverLatencies: number[] = [];

  try {
    const orderObjectIds = createdOrderIds.map((id) => new mongoose.Types.ObjectId(id));
    const riderObjectIds = riders.map((r) => new mongoose.Types.ObjectId(r.id));

    const doubleAgg = await Offer.aggregate([
      { $match: { orderId: { $in: orderObjectIds }, status: 'ACCEPTED' } },
      { $group: { _id: '$orderId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $count: 'total' },
    ]).exec();
    doubleAssignments = (doubleAgg[0] as { total?: number } | undefined)?.total ?? 0;

    const riderDocs = await User.find({ _id: { $in: riderObjectIds } })
      .select({ load: 1, capacity: 1 })
      .lean()
      .exec();

    const activeByRider = await Order.aggregate([
      {
        $match: {
          riderId: { $in: riderObjectIds },
          status: { $in: ['READY', 'PICKED_UP'] },
        },
      },
      { $group: { _id: '$riderId', active: { $sum: 1 } } },
    ]).exec();
    const activeMap = new Map<string, number>();
    for (const row of activeByRider as Array<{ _id: mongoose.Types.ObjectId; active: number }>) {
      activeMap.set(row._id.toString(), row.active);
    }

    for (const r of riderDocs) {
      const activeCount = activeMap.get(r._id.toString()) ?? 0;
      if (r.load > r.capacity || activeCount > r.capacity) {
        overCapacity += 1;
      }
    }

    const [unassignedCount, deliveredCount] = await Promise.all([
      Order.countDocuments({ _id: { $in: orderObjectIds }, status: 'READY', riderId: null }),
      Order.countDocuments({ _id: { $in: orderObjectIds }, status: 'DELIVERED' }),
    ]);
    unassignedOrders = unassignedCount;
    deliveredOrders = deliveredCount;

    // Server-side offer latency: min(offer.createdAt) - order.readyAt
    const serverLatencyAgg = await Offer.aggregate([
      { $match: { orderId: { $in: orderObjectIds } } },
      { $group: { _id: '$orderId', firstOfferAt: { $min: '$createdAt' } } },
      {
        $lookup: {
          from: 'orders',
          localField: '_id',
          foreignField: '_id',
          as: 'order',
        },
      },
      { $unwind: '$order' },
      { $match: { 'order.readyAt': { $ne: null } } },
      {
        $project: {
          latencyMs: { $subtract: ['$firstOfferAt', '$order.readyAt'] },
        },
      },
    ]).exec();
    serverLatencies = (serverLatencyAgg as Array<{ latencyMs: number }>)
      .map((row) => Math.max(0, Math.round(row.latencyMs)))
      .sort((a, b) => a - b);
  } finally {
    await disconnectDb();
  }

  const latencies = [...firstOfferLatencyByOrder.values()].sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = latencies.length > 0 ? Math.round(latencies[latencies.length - 1]!) : 0;

  const sP50 = percentile(serverLatencies, 50);
  const sP95 = percentile(serverLatencies, 95);
  const sMax =
    serverLatencies.length > 0 ? Math.round(serverLatencies[serverLatencies.length - 1]!) : 0;

  console.log('\n=== Simulation Summary ===');
  console.log(`orders_created=${ordersCreated}`);
  console.log(`delivered_orders=${deliveredOrders}`);
  console.log(`unassigned_orders=${unassignedOrders}`);
  console.log(`double_assignments=${doubleAssignments}`);
  console.log(`over_capacity=${overCapacity}`);
  console.log(`errors=${errors}`);
  console.log(`offer_latency_samples=${latencies.length}`);
  console.log(`offer_latency_p50_ms=${p50}`);
  console.log(`offer_latency_p95_ms=${p95}`);
  console.log(`offer_latency_max_ms=${max}`);
  console.log(`server_offer_latency_samples=${serverLatencies.length}`);
  console.log(`server_offer_latency_p50_ms=${sP50}`);
  console.log(`server_offer_latency_p95_ms=${sP95}`);
  console.log(`server_offer_latency_max_ms=${sMax}`);

  if (doubleAssignments > 0 || overCapacity > 0 || errors > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
