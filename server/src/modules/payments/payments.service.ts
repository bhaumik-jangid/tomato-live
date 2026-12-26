import { createHmac, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import { getEnv } from '../../config/env.js';
import { AppError } from '../../middleware/error.js';
import { Order } from '../orders/orders.model.js';
import { PaymentEvent } from './payments.model.js';
import {
  paymentSucceededDataSchema,
  paymentWebhookEnvelopeSchema,
  type PaymentWebhookResponse,
} from './payments.schema.js';

const SIGNATURE_MAX_AGE_SECONDS = 300;
const SIGNATURE_HEADER_RE = /^t=(\d+),\s*v1=([0-9a-fA-F]+)$/;

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

export function signWebhookPayload(
  rawBody: string | Buffer,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const sig = createHmac('sha256', secret).update(`${timestampSeconds}.${bodyStr}`).digest('hex');
  return `t=${timestampSeconds},v1=${sig}`;
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  if (!signatureHeader) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Missing X-Signature header');
  }

  const match = SIGNATURE_HEADER_RE.exec(signatureHeader.trim());
  if (!match || !match[1] || !match[2]) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestamp = Number.parseInt(match[1], 10);
  if (!Number.isFinite(timestamp)) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Invalid signature timestamp');
  }

  const providedHex = match[2].toLowerCase();
  const expectedHex = createHmac('sha256', secret)
    .update(`${match[1]}.${rawBody.toString('utf8')}`)
    .digest('hex');

  const providedBuf = Buffer.from(providedHex, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Invalid webhook signature');
  }

  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_MAX_AGE_SECONDS) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Webhook signature timestamp is outside allowed window');
  }
}

export async function handlePaymentWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
): Promise<PaymentWebhookResponse> {
  verifyWebhookSignature(rawBody, signatureHeader, getEnv().PAYMENT_WEBHOOK_SECRET);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Malformed JSON body');
  }

  const envelope = paymentWebhookEnvelopeSchema.parse(parsedJson);

  if (envelope.type !== 'payment.succeeded') {
    return { received: true };
  }

  const data = paymentSucceededDataSchema.parse(envelope.data);

  const existing = await PaymentEvent.findOne({ eventId: envelope.id }).select({ _id: 1 }).lean().exec();
  if (existing) {
    return { received: true, duplicate: true };
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(data.order_id).session(session).exec();
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }

      if (data.amount !== order.total) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total');
      }

      await PaymentEvent.create(
        [
          {
            eventId: envelope.id,
            orderId: order._id,
            amount: data.amount,
            receivedAt: new Date(),
          },
        ],
        { session },
      );

      const nextPaymentStatus = order.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      await Order.updateOne(
        { _id: order._id },
        { $set: { paymentStatus: nextPaymentStatus } },
        { session },
      ).exec();
    });

    return { received: true };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return { received: true, duplicate: true };
    }
    throw err;
  } finally {
    await session.endSession();
  }
}
