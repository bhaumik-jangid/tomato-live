import { Redis } from 'ioredis';
import { getEnv } from './env.js';
import { logger } from './logger.js';

let redisClient: Redis | null = null;

export function createRedisClient(url: string = getEnv().REDIS_URL): Redis {
  const client = new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  client.on('error', (err) => {
    logger.error({ err: err.message }, 'Redis client error');
  });

  return client;
}

export function getRedis(): Redis {
  if (!redisClient) {
    redisClient = createRedisClient();
  }
  return redisClient;
}

export async function connectRedis(url: string = getEnv().REDIS_URL): Promise<Redis> {
  const client = redisClient ?? createRedisClient(url);
  redisClient = client;
  if (client.status === 'wait') {
    await client.connect();
  }
  await client.ping();
  logger.info('Redis connected');
  return client;
}

export async function disconnectRedis(): Promise<void> {
  if (redisClient) {
    const client = redisClient;
    redisClient = null;
    try {
      await client.quit();
    } catch {
      client.disconnect();
    }
    logger.info('Redis disconnected');
  }
}

export async function getRedisStatus(): Promise<'up' | 'down'> {
  try {
    if (!redisClient || redisClient.status !== 'ready') {
      return 'down';
    }
    const res = await redisClient.ping();
    return res === 'PONG' ? 'up' : 'down';
  } catch {
    return 'down';
  }
}
