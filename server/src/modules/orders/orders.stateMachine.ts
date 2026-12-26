import type { UserRole } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'REFUND_PENDING'] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const TRANSITION_RULES: Record<
  OrderStatus,
  Partial<Record<OrderStatus, readonly UserRole[]>>
> = {
  PLACED: {
    ACCEPTED: ['restaurant'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant'],
    CANCELLED: ['admin'],
  },
  READY: {
    PICKED_UP: ['rider'],
    CANCELLED: ['admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function assertTransitionAllowed(from: OrderStatus, to: OrderStatus, role: UserRole): void {
  const allowedRoles = TRANSITION_RULES[from][to];
  if (!allowedRoles) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${from} to ${to}`);
  }
  if (!allowedRoles.includes(role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${role}' is not allowed to transition order from ${from} to ${to}`,
    );
  }
}
