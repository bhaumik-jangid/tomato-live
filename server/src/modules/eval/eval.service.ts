import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getRedis } from '../../config/redis.js';
import { User } from '../auth/auth.model.js';
import { signToken } from '../auth/auth.service.js';
import type { EvalActorsInput, EvalActorsResponse } from './eval.schema.js';

const KM_PER_DEG_LAT = 111.32;

function randomPointWithinKm(
  near: { lat: number; lng: number },
  radiusKm: number,
): { lat: number; lng: number } {
  const distKm = radiusKm * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  const dLat = (distKm * Math.cos(angle)) / KM_PER_DEG_LAT;
  const cosLat = Math.max(Math.cos((near.lat * Math.PI) / 180), 0.01);
  const dLng = (distKm * Math.sin(angle)) / (KM_PER_DEG_LAT * cosLat);
  return {
    lat: near.lat + dLat,
    lng: near.lng + dLng,
  };
}

export async function createEvalActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
  const passwordHash = await bcrypt.hash(randomBytes(16).toString('hex'), 10);
  const batchId = randomUUID().slice(0, 8);

  const riderDocs = Array.from({ length: input.riders }, (_, i) => ({
    name: `Eval Rider ${batchId}-${i + 1}`,
    email: `eval-rider-${batchId}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
    passwordHash,
    role: 'rider' as const,
    capacity: input.rider_capacity,
    load: 0,
    location: randomPointWithinKm(input.near, 2),
  }));

  const restaurantDocs = Array.from({ length: input.restaurants }, (_, i) => ({
    name: `Eval Restaurant ${batchId}-${i + 1}`,
    email: `eval-restaurant-${batchId}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
    passwordHash,
    role: 'restaurant' as const,
    location: randomPointWithinKm(input.near, 1),
  }));

  const customerDocs = Array.from({ length: input.customers }, (_, i) => ({
    name: `Eval Customer ${batchId}-${i + 1}`,
    email: `eval-customer-${batchId}-${i}-${randomUUID().slice(0, 6)}@tomato.test`,
    passwordHash,
    role: 'customer' as const,
    location: randomPointWithinKm(input.near, 3),
  }));

  const [createdRiders, createdRestaurants, createdCustomers] = await Promise.all([
    riderDocs.length > 0 ? User.insertMany(riderDocs) : Promise.resolve([]),
    restaurantDocs.length > 0 ? User.insertMany(restaurantDocs) : Promise.resolve([]),
    customerDocs.length > 0 ? User.insertMany(customerDocs) : Promise.resolve([]),
  ]);

  if (createdRiders.length > 0) {
    const redis = getRedis();
    const nowMs = Date.now();
    const pipeline = redis.pipeline();
    for (let i = 0; i < createdRiders.length; i += 1) {
      const rider = createdRiders[i];
      const doc = riderDocs[i];
      if (!rider || !doc) continue;
      const riderId = rider._id.toString();
      pipeline.geoadd('riders:geo', doc.location.lng, doc.location.lat, riderId);
      pipeline.zadd('riders:seen', nowMs, riderId);
    }
    await pipeline.exec();
  }

  return {
    riders: createdRiders.map((rider) => {
      const id = rider._id.toString();
      return {
        id,
        token: signToken(id, 'rider', '24h'),
        capacity: rider.capacity,
      };
    }),
    restaurants: createdRestaurants.map((restaurant) => {
      const id = restaurant._id.toString();
      return {
        id,
        token: signToken(id, 'restaurant', '24h'),
      };
    }),
    customers: createdCustomers.map((customer) => {
      const id = customer._id.toString();
      return {
        id,
        token: signToken(id, 'customer', '24h'),
      };
    }),
  };
}
