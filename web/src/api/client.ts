import type {
  AdminDelayItem,
  ApiErrorBody,
  ApiErrorDetail,
  AuthResponse,
  LatLng,
  OfferItem,
  Order,
  OrderItem,
  OrderStatus,
  Restaurant,
  SupportResponse,
} from './types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details: ApiErrorDetail[];

  constructor(status: number, code: string, message: string, details: ApiErrorDetail[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
}

async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!res.ok) {
    let parsed: ApiErrorBody | null = null;
    try {
      parsed = (await res.json()) as ApiErrorBody;
    } catch {
      parsed = null;
    }
    if (parsed?.error) {
      throw new ApiError(res.status, parsed.error.code, parsed.error.message, parsed.error.details);
    }
    throw new ApiError(res.status, 'REQUEST_FAILED', `Request failed with status ${res.status}`);
  }

  return (await res.json()) as T;
}

export function loginApi(email: string, password: string): Promise<AuthResponse> {
  return apiRequest<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
}

export interface RegisterPayload {
  name: string;
  email: string;
  password: string;
  role: 'customer' | 'restaurant' | 'rider';
  location?: LatLng;
  capacity?: number;
}

export function registerApi(payload: RegisterPayload): Promise<AuthResponse> {
  return apiRequest<AuthResponse>('/api/auth/register', {
    method: 'POST',
    body: payload,
  });
}

export function listRestaurantsApi(token: string): Promise<{ restaurants: Restaurant[] }> {
  return apiRequest<{ restaurants: Restaurant[] }>('/api/restaurants', { token });
}

export function createOrderApi(
  token: string,
  payload: { restaurant_id: string; items: OrderItem[]; drop?: LatLng },
  idempotencyKey: string,
): Promise<Order> {
  return apiRequest<Order>('/api/orders', {
    method: 'POST',
    token,
    body: payload,
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

export function listOrdersApi(token: string): Promise<{ orders: Order[] }> {
  return apiRequest<{ orders: Order[] }>('/api/orders', { token });
}

export function getOrderApi(token: string, orderId: string): Promise<Order> {
  return apiRequest<Order>(`/api/orders/${orderId}`, { token });
}

export function cancelOrderApi(token: string, orderId: string): Promise<Order> {
  return apiRequest<Order>(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token,
    body: { status: 'CANCELLED' },
  });
}

export function askSupportApi(
  token: string,
  question: string,
  orderId?: string,
): Promise<SupportResponse> {
  return apiRequest<SupportResponse>('/api/support/ask', {
    method: 'POST',
    token,
    body: { question, ...(orderId ? { order_id: orderId } : {}) },
  });
}

export function updateOrderStatusApi(
  token: string,
  orderId: string,
  status: OrderStatus,
): Promise<Order> {
  return apiRequest<Order>(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token,
    body: { status },
  });
}

export function listRiderOffersApi(
  token: string,
  riderId: string,
): Promise<{ offers: OfferItem[] }> {
  return apiRequest<{ offers: OfferItem[] }>(`/api/riders/${riderId}/offers`, { token });
}

export function acceptOfferApi(
  token: string,
  riderId: string,
  offerId: string,
): Promise<OfferItem> {
  return apiRequest<OfferItem>(`/api/riders/${riderId}/offers/${offerId}/accept`, {
    method: 'POST',
    token,
  });
}

export function pingRiderLocationApi(
  token: string,
  riderId: string,
  location: LatLng,
): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>(`/api/riders/${riderId}/location`, {
    method: 'POST',
    token,
    body: location,
  });
}

export function listAdminOrdersApi(
  token: string,
  status?: OrderStatus,
): Promise<{ orders: Order[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return apiRequest<{ orders: Order[] }>(`/api/admin/orders${qs}`, { token });
}

export function listAdminDelaysApi(token: string): Promise<{ delays: AdminDelayItem[] }> {
  return apiRequest<{ delays: AdminDelayItem[] }>('/api/admin/delays', { token });
}
