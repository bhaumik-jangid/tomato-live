import mongoose from 'mongoose';
import { getEnv } from './env.js';
import { logger } from './logger.js';

export async function connectDb(uri: string = getEnv().MONGODB_URI): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  logger.info('MongoDB connected');
  return mongoose;
}

export async function disconnectDb(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info('MongoDB disconnected');
  }
}

export async function getMongoStatus(): Promise<'up' | 'down'> {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return 'down';
    }
    await mongoose.connection.db.admin().ping();
    return 'up';
  } catch {
    return 'down';
  }
}
