import { connectDb, disconnectDb } from './config/db.js';
import { getEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { startDispatchWorkers } from './jobs/dispatch.worker.js';
import { closeQueues } from './jobs/queues.js';
import {
  rebuildRiderOrderSets,
  startDispatchSweeper,
  startStaleRiderSweeper,
} from './jobs/sweeper.js';

async function main(): Promise<void> {
  const env = getEnv();

  await Promise.all([connectDb(env.MONGODB_URI), connectRedis(env.REDIS_URL)]);

  const rebuiltOrders = await rebuildRiderOrderSets();
  logger.info({ rebuiltOrders }, 'Rebuilt rider active order sets in Redis');

  const dispatchWorkers = startDispatchWorkers();
  const stopStaleRiderSweeper = startStaleRiderSweeper();
  const stopDispatchSweeper = startDispatchSweeper();
  logger.info({ env: env.NODE_ENV }, 'Worker process ready');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down worker process');
    stopStaleRiderSweeper();
    stopDispatchSweeper();
    await dispatchWorkers.stop();
    await closeQueues();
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
