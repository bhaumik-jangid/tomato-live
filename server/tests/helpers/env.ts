process.env.NODE_ENV = 'test';
process.env.PORT = process.env.PORT ?? '3000';
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI ??
  process.env.MONGODB_URI ??
  'mongodb://localhost:27017/tomato_live_test?replicaSet=rs0';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret-must-be-at-least-32-chars-long';
process.env.PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_test_secret';
process.env.EVAL_MODE = process.env.EVAL_MODE ?? 'false';
process.env.GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@tomato.test';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'AdminPass123!';
process.env.LOG_LEVEL = 'silent';
process.env.DOMAIN = 'localhost';
