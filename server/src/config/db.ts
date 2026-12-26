import mongoose from 'mongoose';
import { getEnv } from './env.js';
import { logger } from './logger.js';

function redactMongoUri(uri: string): string {
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)([^@/]+@)/, '$1***@');
}

export async function connectDb(uri: string = getEnv().MONGODB_URI): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }
  mongoose.set('strictQuery', true);
  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: process.env.NODE_ENV === 'test' ? 5000 : 10000,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to connect to MongoDB at ${redactMongoUri(uri)}: ${message}. Ensure MongoDB is running as replica set rs0 and MONGO_PORT matches your .env.`,
    );
  }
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
