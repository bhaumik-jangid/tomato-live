import { connectDb, disconnectDb } from './config/db.js';
import { getEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { startStaleRiderSweeper } from './jobs/sweeper.js';

async function main(): Promise<void> {
  const env = getEnv();

  await Promise.all([connectDb(env.MONGODB_URI), connectRedis(env.REDIS_URL)]);
  const stopSweeper = startStaleRiderSweeper();
  logger.info({ env: env.NODE_ENV }, 'Worker process ready');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down worker process');
    stopSweeper();
    await Promise.all([disconnectDb(), disconnectRedis()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start worker process');
  process.exit(1);
});
