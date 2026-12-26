export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUND_PENDING';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  location?: LatLng;
  capacity?: number;
  load?: number;
  created_at: string;
}

export interface AuthResponse {
  token: string;
  user: User;
}

export interface Restaurant {
  id: string;
  name: string;
  location: LatLng;
}

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface Order {
  id: string;
  status: OrderStatus;
  total: number;
  payment_status: PaymentStatus;
  restaurant_id: string;
  customer_id: string;
  rider_id: string | null;
  items: OrderItem[];
  drop: LatLng;
  eta_seconds: number | null;
  delay_reason: string | null;
  created_at: string;
}

export interface SupportResponse {
  answer: string;
  order_id: string | null;
  status: OrderStatus | null;
  delay_reason: string | null;
  source: 'llm' | 'fallback';
}

export interface OfferItem {
  offer_id: string;
  order_id: string;
}

export interface AdminDelayItem {
  order_id: string;
  status: OrderStatus;
  reason: string;
  minutes_late: number;
}

export interface ApiErrorDetail {
  path?: string;
  message: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details: ApiErrorDetail[];
  };
}
