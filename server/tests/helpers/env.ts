import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_DOTENV_KEYS = new Set(['MONGO_PORT', 'TEST_MONGODB_URI', 'TEST_REDIS_URL']);

function readTestDotEnv(): Record<string, string> {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');
  if (!existsSync(envPath)) {
    return {};
  }
  const values: Record<string, string> = {};
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!ALLOWED_DOTENV_KEYS.has(key)) continue;
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
    if (val) values[key] = val;
  }
  return values;
}

const dotEnv = readTestDotEnv();
const mongoPort = process.env.MONGO_PORT ?? dotEnv.MONGO_PORT ?? '27017';

process.env.NODE_ENV = 'test';
process.env.PORT = process.env.PORT ?? '3000';
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI ??
  process.env.MONGODB_URI ??
  dotEnv.TEST_MONGODB_URI ??
  `mongodb://localhost:${mongoPort}/tomato_live_test?replicaSet=rs0`;
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL ??
  process.env.REDIS_URL ??
  dotEnv.TEST_REDIS_URL ??
  'redis://localhost:6379/1';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret-must-be-at-least-32-chars-long';
process.env.PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_test_secret';
process.env.EVAL_MODE = process.env.EVAL_MODE ?? 'false';
process.env.GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@tomato.test';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'AdminPass123!';
process.env.LOG_LEVEL = 'silent';
process.env.DOMAIN = 'localhost';
