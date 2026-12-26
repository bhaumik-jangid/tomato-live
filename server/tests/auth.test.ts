import './helpers/env.js';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';
import { requireAuth, requireRole, requireSelfParam } from '../src/middleware/auth.js';
import { errorHandler } from '../src/middleware/error.js';
import { User } from '../src/modules/auth/auth.model.js';

describe('Auth API & RBAC', () => {
  let app: express.Express;

  beforeAll(async () => {
    await Promise.all([connectDb(), connectRedis()]);
    await User.syncIndexes();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    app = createApp();
  });

  afterAll(async () => {
    await User.deleteMany({});
    await Promise.all([disconnectDb(), disconnectRedis()]);
  });

  it('registers customer, restaurant, and rider without leaking passwordHash', async () => {
    const cust = await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'Alice@Example.com',
      password: 'password123',
      role: 'customer',
      location: { lat: 28.61, lng: 77.21 },
    });
    expect(cust.status).toBe(201);
    expect(cust.body.token).toBeTypeOf('string');
    expect(cust.body.user.email).toBe('alice@example.com');
    expect(cust.body.user.role).toBe('customer');
    expect(cust.body.user.passwordHash).toBeUndefined();
    expect(cust.body.user.password_hash).toBeUndefined();

    const rest = await request(app).post('/api/auth/register').send({
      name: 'Spice House',
      email: 'spice@example.com',
      password: 'password123',
      role: 'restaurant',
      location: { lat: 28.62, lng: 77.22 },
    });
    expect(rest.status).toBe(201);
    expect(rest.body.user.location).toEqual({ lat: 28.62, lng: 77.22 });

    const rider = await request(app).post('/api/auth/register').send({
      name: 'Bob',
      email: 'bob@example.com',
      password: 'password123',
      role: 'rider',
      capacity: 4,
    });
    expect(rider.status).toBe(201);
    expect(rider.body.user.capacity).toBe(4);
    expect(rider.body.user.load).toBe(0);
  });

  it('rejects admin self-registration and invalid inputs with 400 VALIDATION_ERROR', async () => {
    const adminRes = await request(app).post('/api/auth/register').send({
      name: 'Eve',
      email: 'eve@example.com',
      password: 'password123',
      role: 'admin',
    });
    expect(adminRes.status).toBe(400);
    expect(adminRes.body.error.code).toBe('VALIDATION_ERROR');

    const noLocRest = await request(app).post('/api/auth/register').send({
      name: 'NoLoc',
      email: 'noloc@example.com',
      password: 'password123',
      role: 'restaurant',
    });
    expect(noLocRest.status).toBe(400);
    expect(noLocRest.body.error.code).toBe('VALIDATION_ERROR');

    const shortPw = await request(app).post('/api/auth/register').send({
      name: 'Short',
      email: 'short@example.com',
      password: '123',
      role: 'customer',
    });
    expect(shortPw.status).toBe(400);
    expect(shortPw.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 409 EMAIL_TAKEN on duplicate email registration', async () => {
    const payload = {
      name: 'Alice',
      email: 'dup@example.com',
      password: 'password123',
      role: 'customer',
    };
    const first = await request(app).post('/api/auth/register').send(payload);
    expect(first.status).toBe(201);

    const second = await request(app).post('/api/auth/register').send(payload);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('logs in with valid credentials and rejects invalid credentials with 401', async () => {
    await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'login@example.com',
      password: 'password123',
      role: 'customer',
    });

    const ok = await request(app).post('/api/auth/login').send({
      email: 'LOGIN@example.com',
      password: 'password123',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTypeOf('string');
    const decoded = jwt.decode(ok.body.token) as { sub: string; role: string; exp: number; iat: number };
    expect(decoded.role).toBe('customer');
    expect(decoded.sub).toBe(ok.body.user.id);
    expect(decoded.exp - decoded.iat).toBe(12 * 3600);

    const badPw = await request(app).post('/api/auth/login').send({
      email: 'login@example.com',
      password: 'wrongpassword',
    });
    expect(badPw.status).toBe(401);
    expect(badPw.body.error.code).toBe('BAD_CREDENTIALS');

    const badEmail = await request(app).post('/api/auth/login').send({
      email: 'missing@example.com',
      password: 'password123',
    });
    expect(badEmail.status).toBe(401);
    expect(badEmail.body.error.code).toBe('BAD_CREDENTIALS');
  });

  it('lists restaurants only for authenticated users', async () => {
    const unauth = await request(app).get('/api/restaurants');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('UNAUTHENTICATED');

    const invalid = await request(app)
      .get('/api/restaurants')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(invalid.status).toBe(401);
    expect(invalid.body.error.code).toBe('UNAUTHENTICATED');

    const cust = await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'c1@example.com',
      password: 'password123',
      role: 'customer',
    });
    await request(app).post('/api/auth/register').send({
      name: 'Curry Lab',
      email: 'r1@example.com',
      password: 'password123',
      role: 'restaurant',
      location: { lat: 28.6139, lng: 77.209 },
    });

    const res = await request(app)
      .get('/api/restaurants')
      .set('Authorization', `Bearer ${cust.body.token}`);
    expect(res.status).toBe(200);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.restaurants[0]).toMatchObject({
      name: 'Curry Lab',
      location: { lat: 28.6139, lng: 77.209 },
    });
    expect(res.body.restaurants[0].id).toBeTypeOf('string');
  });

  it('enforces role and self-param checks with 403 FORBIDDEN', async () => {
    const testApp = express();
    testApp.get('/admin-only', requireAuth, requireRole('admin'), (_req, res) => {
      res.json({ ok: true });
    });
    testApp.get('/riders/:id/self', requireAuth, requireRole('rider'), requireSelfParam('id'), (_req, res) => {
      res.json({ ok: true });
    });
    testApp.use(errorHandler);

    const rider = await request(app).post('/api/auth/register').send({
      name: 'Rider One',
      email: 'rider1@example.com',
      password: 'password123',
      role: 'rider',
    });

    const adminRes = await request(testApp)
      .get('/admin-only')
      .set('Authorization', `Bearer ${rider.body.token}`);
    expect(adminRes.status).toBe(403);
    expect(adminRes.body.error.code).toBe('FORBIDDEN');

    const selfOk = await request(testApp)
      .get(`/riders/${rider.body.user.id}/self`)
      .set('Authorization', `Bearer ${rider.body.token}`);
    expect(selfOk.status).toBe(200);

    const otherId = '000000000000000000000001';
    const selfDenied = await request(testApp)
      .get(`/riders/${otherId}/self`)
      .set('Authorization', `Bearer ${rider.body.token}`);
    expect(selfDenied.status).toBe(403);
    expect(selfDenied.body.error.code).toBe('FORBIDDEN');
  });

  it('rate limits auth endpoints to 10 requests per minute per IP', async () => {
    let lastStatus = 0;
    let lastBody: { error?: { code?: string } } = {};
    for (let i = 0; i < 11; i += 1) {
      const res = await request(app).post('/api/auth/login').send({
        email: 'nobody@example.com',
        password: 'password123',
      });
      lastStatus = res.status;
      lastBody = res.body;
    }
    expect(lastStatus).toBe(429);
    expect(lastBody.error?.code).toBe('RATE_LIMITED');
  });

  it('serves OpenAPI spec at /docs/openapi.json', async () => {
    const res = await request(app).get('/docs/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    expect(res.body.paths['/api/auth/register']).toBeDefined();
    expect(res.body.paths['/api/auth/login']).toBeDefined();
    expect(res.body.paths['/api/restaurants']).toBeDefined();
    expect(res.body.paths['/api/eval/actors']).toBeDefined();
    expect(res.body.paths['/health']).toBeDefined();
  });
});
