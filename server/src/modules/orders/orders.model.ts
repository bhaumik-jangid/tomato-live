import mongoose, { type InferSchemaType } from 'mongoose';
import { ORDER_STATUSES, PAYMENT_STATUSES } from './orders.stateMachine.js';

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
    qty: { type: Number, required: true, min: 1, max: 50 },
    price: { type: Number, required: true, min: 0 },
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
      default: null,
    },
    items: {
      type: [orderItemSubSchema],
      required: true,
      validate: {
        validator: (items: unknown[]) => Array.isArray(items) && items.length >= 1 && items.length <= 50,
        message: 'Order must contain between 1 and 50 items',
      },
    },
    total: {
      type: Number,
      required: true,
      min: 0,
    },
    drop: {
      type: locationSubSchema,
      required: true,
    },
    status: {
      type: String,
      enum: ORDER_STATUSES,
      required: true,
      default: 'PLACED',
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      required: true,
      default: 'PENDING',
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 128,
    },
    requestHash: {
      type: String,
      required: true,
    },
    acceptedAt: {
      type: Date,
      required: false,
      default: null,
    },
    readyAt: {
      type: Date,
      required: false,
      default: null,
    },
    pickedUpAt: {
      type: Date,
      required: false,
      default: null,
    },
    deliveredAt: {
      type: Date,
      required: false,
      default: null,
    },
    cancelledAt: {
      type: Date,
      required: false,
      default: null,
    },
    promisedAt: {
      type: Date,
      required: false,
      default: null,
    },
    triedRiderIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'User',
      required: true,
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'orders',
  },
);

orderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
orderSchema.index({ status: 1, riderId: 1 });
orderSchema.index({ restaurantId: 1, createdAt: -1 });
orderSchema.index({ riderId: 1, status: 1 });

export type OrderDoc = InferSchemaType<typeof orderSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const Order = mongoose.model('Order', orderSchema);
