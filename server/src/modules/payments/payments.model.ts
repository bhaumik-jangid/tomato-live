import mongoose, { type InferSchemaType } from 'mongoose';

const paymentEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 128,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    receivedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
  },
  {
    timestamps: true,
    collection: 'paymentevents',
  },
);

paymentEventSchema.index({ eventId: 1 }, { unique: true });

export type PaymentEventDoc = InferSchemaType<typeof paymentEventSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const PaymentEvent = mongoose.model('PaymentEvent', paymentEventSchema);
