import { GoogleGenAI, ThinkingLevel, Type, type Content, type FunctionDeclaration } from '@google/genai';
import mongoose from 'mongoose';
import { getEnv } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { getRedis } from '../../config/redis.js';
import { AppError } from '../../middleware/error.js';
import { User } from '../auth/auth.model.js';
import { Order, type OrderDoc } from '../orders/orders.model.js';
import { ORDER_STATUSES, type OrderStatus } from '../orders/orders.stateMachine.js';
import { RIDERS_SEEN_KEY, RIDER_ONLINE_WINDOW_MS } from '../riders/riders.service.js';
import { travelSeconds, type LatLng } from '../tracking/tracking.service.js';
import type { SupportAskInput, SupportAskResponse } from './support.schema.js';

export type DelayReason =
  | 'RESTAURANT_SLOW'
  | 'NO_RIDER_NEARBY'
  | 'RIDER_OFFLINE'
  | 'RIDER_SLOW'
  | 'UNKNOWN';

const PREP_MS = 15 * 60_000;
const WAIT_FOR_RIDER_MS = 5 * 60_000;
const MAX_TOOL_ROUNDS = 3;
const DEFAULT_TIMEOUT_MS = 8_000;

export function computePromisedAt(
  acceptedAt: Date,
  restaurantLocation: LatLng,
  drop: LatLng,
): Date {
  return new Date(
    acceptedAt.getTime() + PREP_MS + travelSeconds(restaurantLocation, drop) * 1000 + WAIT_FOR_RIDER_MS,
  );
}

export interface DelayInfo {
  reason: DelayReason | null;
  minutesLate: number;
}

export function computeDelayInfo(
  order: Pick<OrderDoc, 'status' | 'riderId' | 'acceptedAt' | 'readyAt' | 'promisedAt' | 'drop'>,
  context: {
    restaurantLocation: LatLng;
    riderSeenAtMs: number | null;
    now?: Date;
  },
): DelayInfo {
  const now = context.now ?? new Date();
  const nowMs = now.getTime();
  const promisedAt =
    order.promisedAt ??
    (order.acceptedAt
      ? computePromisedAt(order.acceptedAt, context.restaurantLocation, order.drop)
      : null);
  const minutesLate =
    promisedAt && nowMs > promisedAt.getTime()
      ? Math.max(0, Math.round((nowMs - promisedAt.getTime()) / 60_000))
      : 0;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return { reason: null, minutesLate: 0 };
  }

  // 1. RESTAURANT_SLOW: still ACCEPTED after 15 min, or ready later than 15 min.
  if (order.acceptedAt) {
    if (order.status === 'ACCEPTED' && nowMs - order.acceptedAt.getTime() > PREP_MS) {
      return { reason: 'RESTAURANT_SLOW', minutesLate };
    }
    if (order.readyAt && order.readyAt.getTime() - order.acceptedAt.getTime() > PREP_MS) {
      return { reason: 'RESTAURANT_SLOW', minutesLate };
    }
  }

  // 2. NO_RIDER_NEARBY: READY, no rider for 5 min.
  if (
    order.status === 'READY' &&
    !order.riderId &&
    order.readyAt &&
    nowMs - order.readyAt.getTime() > WAIT_FOR_RIDER_MS
  ) {
    return { reason: 'NO_RIDER_NEARBY', minutesLate };
  }

  // 3. RIDER_OFFLINE: assigned, not seen for 60 s.
  if (
    order.riderId &&
    (order.status === 'READY' || order.status === 'PICKED_UP') &&
    (context.riderSeenAtMs === null || nowMs - context.riderSeenAtMs > RIDER_ONLINE_WINDOW_MS)
  ) {
    return { reason: 'RIDER_OFFLINE', minutesLate };
  }

  // 4. RIDER_SLOW: past promisedAt with rider.
  if (promisedAt && nowMs > promisedAt.getTime() && order.riderId) {
    return { reason: 'RIDER_SLOW', minutesLate };
  }

  // 5. UNKNOWN: past promisedAt, none match.
  if (promisedAt && nowMs > promisedAt.getTime()) {
    return { reason: 'UNKNOWN', minutesLate };
  }

  return { reason: null, minutesLate: 0 };
}

export function buildFallbackAnswer(
  status: OrderStatus,
  delayReason: DelayReason | null,
  minutesLate: number,
): string {
  const base = `Your order status is ${status}.`;
  if (!delayReason) {
    return base;
  }
  const lateNote = minutesLate > 0 ? ` (about ${minutesLate} min late)` : '';
  switch (delayReason) {
    case 'RESTAURANT_SLOW':
      return `${base} It is delayed because the restaurant is taking longer than usual to prepare it${lateNote}.`;
    case 'NO_RIDER_NEARBY':
      return `${base} It is delayed because no rider is currently nearby${lateNote}.`;
    case 'RIDER_OFFLINE':
      return `${base} It is delayed because the assigned rider appears offline${lateNote}.`;
    case 'RIDER_SLOW':
      return `${base} It is running behind the promised time with the rider${lateNote}.`;
    case 'UNKNOWN':
      return `${base} It is running behind the promised time${lateNote}.`;
  }
}

export function mentionsWrongStatus(text: string, actualStatus: OrderStatus): boolean {
  const upper = text.toUpperCase();
  for (const status of ORDER_STATUSES) {
    if (status === actualStatus) continue;
    const regex = new RegExp(`\\b${status}\\b`);
    if (regex.test(upper)) {
      return true;
    }
  }
  return false;
}

export interface GeminiGenerateResult {
  candidates?: Array<{
    content?: Content;
  }>;
  functionCalls?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  text?: string;
}

export interface GeminiClientLike {
  generateContent(params: {
    model: string;
    contents: Content[];
    config: {
      systemInstruction: string;
      tools: Array<{ functionDeclarations: FunctionDeclaration[] }>;
      thinkingConfig: { thinkingLevel: ThinkingLevel };
    };
  }): Promise<GeminiGenerateResult>;
}

function createDefaultGeminiClient(apiKey: string): GeminiClientLike {
  const ai = new GoogleGenAI({ apiKey });
  return {
    generateContent: (params) => ai.models.generateContent(params),
  };
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_order_status',
    description: 'Get the current status and payment status of the caller order.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: {
          type: Type.STRING,
          description: 'Optional order id.',
        },
      },
    },
  },
  {
    name: 'get_delay_info',
    description: 'Get the deterministic delay reason and minutes late for the caller order.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: {
          type: Type.STRING,
          description: 'Optional order id.',
        },
      },
    },
  },
];

async function getOrderDelayInfo(order: OrderDoc, now: Date): Promise<DelayInfo> {
  const [restaurant, riderSeenScore] = await Promise.all([
    User.findById(order.restaurantId).select({ location: 1 }).lean().exec(),
    order.riderId ? getRedis().zscore(RIDERS_SEEN_KEY, order.riderId.toString()) : Promise.resolve(null),
  ]);

  const restaurantLocation: LatLng = restaurant?.location
    ? { lat: restaurant.location.lat, lng: restaurant.location.lng }
    : { lat: order.drop.lat, lng: order.drop.lng };

  const riderSeenAtMs =
    riderSeenScore !== null && Number.isFinite(Number(riderSeenScore))
      ? Number(riderSeenScore)
      : null;

  return computeDelayInfo(order, { restaurantLocation, riderSeenAtMs, now });
}

export interface AskSupportOptions {
  geminiClient?: GeminiClientLike;
  timeoutMs?: number;
  now?: Date;
}

export async function askSupport(
  customerId: string,
  input: SupportAskInput,
  options: AskSupportOptions = {},
): Promise<SupportAskResponse> {
  const now = options.now ?? new Date();
  const customerObjectId = new mongoose.Types.ObjectId(customerId);

  let order: OrderDoc | null = null;
  if (input.order_id) {
    order = (await Order.findOne({
      _id: input.order_id,
      customerId: customerObjectId,
    }).exec()) as OrderDoc | null;
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
  } else {
    order = (await Order.findOne({
      customerId: customerObjectId,
      status: { $nin: ['DELIVERED', 'CANCELLED'] },
    })
      .sort({ createdAt: -1, _id: -1 })
      .exec()) as OrderDoc | null;

    if (!order) {
      return {
        answer: 'You do not have any active orders right now.',
        order_id: null,
        status: null,
        delay_reason: null,
        source: 'fallback',
      };
    }
  }

  const orderId = order._id.toString();
  const delayInfo = await getOrderDelayInfo(order, now);
  const fallback = (): SupportAskResponse => ({
    answer: buildFallbackAnswer(order.status, delayInfo.reason, delayInfo.minutesLate),
    order_id: orderId,
    status: order.status,
    delay_reason: delayInfo.reason,
    source: 'fallback',
  });

  const env = getEnv();
  const client =
    options.geminiClient ?? (env.GEMINI_API_KEY ? createDefaultGeminiClient(env.GEMINI_API_KEY) : null);
  if (!client) {
    return fallback();
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runTool = async (
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<Record<string, unknown>> => {
    const requestedId =
      typeof args?.order_id === 'string' && mongoose.isValidObjectId(args.order_id)
        ? args.order_id
        : orderId;

    // Server-side scoping: never allow model-supplied order_id to access another user's order.
    const scopedOrder = (await Order.findOne({
      _id: requestedId,
      customerId: customerObjectId,
    }).exec()) as OrderDoc | null;

    if (!scopedOrder) {
      return { error: 'ORDER_NOT_FOUND' };
    }

    if (name === 'get_order_status') {
      return {
        order_id: scopedOrder._id.toString(),
        status: scopedOrder.status,
        payment_status: scopedOrder.paymentStatus,
      };
    }

    if (name === 'get_delay_info') {
      const info = await getOrderDelayInfo(scopedOrder, now);
      return {
        order_id: scopedOrder._id.toString(),
        status: scopedOrder.status,
        delay_reason: info.reason,
        minutes_late: info.minutesLate,
      };
    }

    return { error: 'UNKNOWN_TOOL' };
  };

  // Send zero PII (no names, emails, or locations) to the model.
  const contents: Content[] = [
    {
      role: 'user',
      parts: [
        {
          text: `Order ID: ${orderId}. Question: ${input.question}`,
        },
      ],
    },
  ];

  const systemInstruction =
    'You are Tomato Live order support. Always call get_order_status or get_delay_info before answering. Only state the exact order status returned by the tool. Keep replies brief and helpful.';

  const runLoop = async (): Promise<SupportAskResponse> => {
    let sawToolCall = false;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const response = await client.generateContent({
        model: env.GEMINI_MODEL,
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });

      const modelContent = response.candidates?.[0]?.content;
      const calls = response.functionCalls ?? [];

      if (calls.length > 0) {
        sawToolCall = true;
        if (modelContent) {
          // Preserve the model's content parts unchanged (thought signatures).
          contents.push(modelContent);
        }

        const responseParts = [];
        for (const call of calls) {
          const toolName = call.name ?? '';
          const toolOutput = await runTool(toolName, call.args);
          responseParts.push({
            functionResponse: {
              name: toolName,
              response: toolOutput,
            },
          });
        }
        contents.push({
          role: 'user',
          parts: responseParts,
        });
        continue;
      }

      const finalText = response.text?.trim() ?? '';
      if (!sawToolCall || !finalText || mentionsWrongStatus(finalText, order.status)) {
        return fallback();
      }

      return {
        answer: finalText,
        order_id: orderId,
        status: order.status,
        delay_reason: delayInfo.reason,
        source: 'llm',
      };
    }

    return fallback();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runLoop(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Gemini support timeout')), timeoutMs);
      }),
    ]);
  } catch (err) {
    logger.warn({ err, orderId }, 'Support LLM failed, using fallback');
    return fallback();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
