import bcrypt from 'bcryptjs';
import { connectDb, disconnectDb } from '../server/src/config/db.js';
import { getEnv } from '../server/src/config/env.js';
import { logger } from '../server/src/config/logger.js';
import { User } from '../server/src/modules/auth/auth.model.js';

async function main(): Promise<void> {
  const env = getEnv();
  await connectDb(env.MONGODB_URI);

  try {
    const email = env.ADMIN_EMAIL.toLowerCase();
    const existing = await User.findOne({ email }).exec();
    if (existing) {
      logger.info({ email, role: existing.role }, 'Admin user already exists, skipping');
      return;
    }

    const passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, 10);
    const admin = await User.create({
      name: 'Admin',
      email,
      passwordHash,
      role: 'admin',
    });

    logger.info({ id: admin._id.toString(), email }, 'Admin user created');
  } finally {
    await disconnectDb();
  }
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to seed admin user');
  process.exit(1);
});
