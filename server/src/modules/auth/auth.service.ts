import bcrypt from 'bcryptjs';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { getEnv } from '../../config/env.js';
import { AppError } from '../../middleware/error.js';
import type { UserRole } from '../../middleware/auth.js';
import { User, type UserDoc } from './auth.model.js';
import type { LoginInput, RegisterInput, SerializedUser } from './auth.schema.js';

const BCRYPT_COST = 10;

export function serializeUser(user: UserDoc): SerializedUser {
  const base: SerializedUser = {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
    created_at: user.createdAt.toISOString(),
  };

  if (user.location) {
    base.location = { lat: user.location.lat, lng: user.location.lng };
  }
  if (user.role === 'rider') {
    base.capacity = user.capacity;
    base.load = user.load;
  }

  return base;
}

export function signToken(
  userId: string,
  role: UserRole,
  expiresIn: SignOptions['expiresIn'] = '12h',
): string {
  return jwt.sign({ sub: userId, role }, getEnv().JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn,
  });
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

export async function registerUser(
  input: RegisterInput,
): Promise<{ token: string; user: SerializedUser }> {
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);

  try {
    const user = await User.create({
      name: input.name,
      email: input.email.toLowerCase(),
      passwordHash,
      role: input.role,
      capacity: input.role === 'rider' ? (input.capacity ?? 2) : undefined,
      load: 0,
      location: input.location,
    });

    const token = signToken(user._id.toString(), user.role, '12h');
    return { token, user: serializeUser(user as UserDoc) };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(
  input: LoginInput,
): Promise<{ token: string; user: SerializedUser }> {
  const user = await User.findOne({ email: input.email.toLowerCase() }).exec();
  if (!user) {
    throw new AppError(401, 'BAD_CREDENTIALS', 'Invalid email or password');
  }

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw new AppError(401, 'BAD_CREDENTIALS', 'Invalid email or password');
  }

  const token = signToken(user._id.toString(), user.role, '12h');
  return { token, user: serializeUser(user as UserDoc) };
}

export async function listRestaurants(): Promise<{
  restaurants: Array<{ id: string; name: string; location: { lat: number; lng: number } }>;
}> {
  const docs = await User.find({ role: 'restaurant' })
    .select({ name: 1, location: 1 })
    .sort({ createdAt: 1 })
    .lean()
    .exec();

  const restaurants = docs
    .filter((doc): doc is typeof doc & { location: { lat: number; lng: number } } =>
      Boolean(doc.location),
    )
    .map((doc) => ({
      id: doc._id.toString(),
      name: doc.name,
      location: { lat: doc.location.lat, lng: doc.location.lng },
    }));

  return { restaurants };
}
