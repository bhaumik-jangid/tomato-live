import mongoose, { type InferSchemaType } from 'mongoose';

export const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED'] as const;

export type OfferStatus = (typeof OFFER_STATUSES)[number];

const offerSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
    riderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: OFFER_STATUSES,
      required: true,
      default: 'PENDING',
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
    collection: 'offers',
  },
);

offerSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
    name: 'offers_order_pending_unique',
  },
);
offerSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'ACCEPTED' },
    name: 'offers_order_accepted_unique',
  },
);
offerSchema.index({ riderId: 1, status: 1 });
offerSchema.index({ status: 1, expiresAt: 1 });

export type OfferDoc = InferSchemaType<typeof offerSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const Offer = mongoose.model('Offer', offerSchema);
