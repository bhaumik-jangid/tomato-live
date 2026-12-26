import type { UserRole } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';

export const ORDER_STATUSES = [
  'PENDING_PAYMENT',
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'ASSIGNED',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'DELIVERED',
  'CANCELLED',
]);

export const TRANSITION_RULES: Record<
  OrderStatus,
  Partial<Record<OrderStatus, readonly UserRole[]>>
> = {
  PENDING_PAYMENT: {
    PLACED: ['admin'],
    CANCELLED: ['customer', 'admin'],
  },
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    PREPARING: ['restaurant', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PREPARING: {
    READY_FOR_PICKUP: ['restaurant', 'admin'],
  },
  READY_FOR_PICKUP: {
    ASSIGNED: ['admin'],
  },
  ASSIGNED: {
    PICKED_UP: ['rider', 'admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function assertTransitionAllowed(from: OrderStatus, to: OrderStatus, role: UserRole): void {
  const allowedRoles = TRANSITION_RULES[from][to];
  if (!allowedRoles) {
    throw new AppError(409, 'INVALID_TRANSITION', `Cannot transition order from ${from} to ${to}`);
  }
  if (!allowedRoles.includes(role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${role}' is not allowed to transition order from ${from} to ${to}`,
    );
  }
}
