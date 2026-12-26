import mongoose, { type InferSchemaType } from 'mongoose';
import { ORDER_STATUSES } from './orders.stateMachine.js';

const locationSubSchema = new mongoose.Schema(
  {
    lat: { type: Number, required: true, min: -90, max: 90 },
    lng: { type: Number, required: true, min: -180, max: 180 },
  },
  { _id: false },
);

const orderItemSubSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
    qty: { type: Number, required: true, min: 1, max: 100 },
    unitPriceCents: { type: Number, required: true, min: 1 },
  },
  { _id: false },
);

const orderSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    restaurantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    riderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
    items: {
      type: [orderItemSubSchema],
      required: true,
      validate: {
        validator: (items: unknown[]) => Array.isArray(items) && items.length > 0,
        message: 'Order must contain at least one item',
      },
    },
    totalCents: {
      type: Number,
      required: true,
      min: 1,
    },
    dropoff: {
      type: locationSubSchema,
      required: true,
    },
    status: {
      type: String,
      enum: ORDER_STATUSES,
      required: true,
      default: 'PENDING_PAYMENT',
    },
    version: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    idempotencyKey: {
      type: String,
      required: false,
      trim: true,
      minlength: 1,
      maxlength: 128,
    },
    requestHash: {
      type: String,
      required: false,
    },
    cancelReason: {
      type: String,
      required: false,
      trim: true,
      maxlength: 280,
    },
  },
  {
    timestamps: true,
    collection: 'orders',
  },
);

orderSchema.index(
  { customerId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
orderSchema.index({ riderId: 1, status: 1, createdAt: -1 });

export type OrderDoc = InferSchemaType<typeof orderSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const Order = mongoose.model('Order', orderSchema);

const orderEventSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
    from: {
      type: String,
      enum: ORDER_STATUSES,
      required: false,
      default: null,
    },
    to: {
      type: String,
      enum: ORDER_STATUSES,
      required: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    actorRole: {
      type: String,
      enum: ['customer', 'restaurant', 'rider', 'admin'],
      required: true,
    },
    reason: {
      type: String,
      required: false,
      trim: true,
      maxlength: 280,
    },
    createdAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
  },
  {
    versionKey: false,
    collection: 'order_events',
  },
);

orderEventSchema.index({ orderId: 1, createdAt: 1 });

export type OrderEventDoc = InferSchemaType<typeof orderEventSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const OrderEvent = mongoose.model('OrderEvent', orderEventSchema);
