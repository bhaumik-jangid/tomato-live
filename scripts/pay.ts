import { randomUUID } from 'node:crypto';
import { connectDb, disconnectDb } from '../server/src/config/db.js';
import { getEnv } from '../server/src/config/env.js';
import { Order } from '../server/src/modules/orders/orders.model.js';
import { signWebhookPayload } from '../server/src/modules/payments/payments.service.js';

async function main(): Promise<void> {
  const orderId = process.argv[2];
  if (!orderId) {
    console.error('Usage: npm run pay -- <orderId>');
    process.exit(1);
  }

  const env = getEnv();
  await connectDb(env.MONGODB_URI);

  let amount: number;
  try {
    const order = await Order.findById(orderId).select({ total: 1 }).lean().exec();
    if (!order) {
      console.error(`Order not found: ${orderId}`);
      process.exit(1);
    }
    amount = order.total;
  } finally {
    await disconnectDb();
  }

  const rawBody = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: {
      order_id: orderId,
      amount,
    },
  });

  const signature = signWebhookPayload(rawBody, env.PAYMENT_WEBHOOK_SECRET);
  const baseUrl = process.env.API_URL ?? `http://localhost:${env.PORT}`;

  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signature,
    },
    body: rawBody,
  });

  const text = await res.text();
  console.log(text);
  if (!res.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
