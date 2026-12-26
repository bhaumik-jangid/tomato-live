import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, getOrderApi, listRestaurantsApi } from '../api/client';
import type { LatLng, Order } from '../api/types';
import { Layout } from '../components/Layout';
import { ErrorState, LoadingState, PaymentBadge, StatusBadge } from '../components/StateViews';
import { SupportBox } from '../components/SupportBox';
import { TrackingMap } from '../components/TrackingMap';
import { useAuth } from '../hooks/useAuth';
import { useOrderStream } from '../hooks/useOrderStream';

function formatEta(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds <= 0) return 'Arrived';
  const mins = Math.ceil(seconds / 60);
  return `${mins} min`;
}

export function CustomerTrackingPage() {
  const { id } = useParams<{ id: string }>();
  const { token } = useAuth();

  const [order, setOrder] = useState<Order | null>(null);
  const [restaurantLocation, setRestaurantLocation] = useState<LatLng | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOrder = useCallback(async () => {
    if (!token || !id) return;
    setLoading(true);
    setError(null);
    try {
      const [orderRes, restRes] = await Promise.all([
        getOrderApi(token, id),
        listRestaurantsApi(token),
      ]);
      setOrder(orderRes);
      const rest = restRes.restaurants.find((r) => r.id === orderRes.restaurant_id);
      setRestaurantLocation(rest?.location ?? null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load order details.');
    } finally {
      setLoading(false);
    }
  }, [token, id]);

  useEffect(() => {
    void loadOrder();
  }, [loadOrder]);

  const stream = useOrderStream(order ? order.id : undefined, token);
  const currentStatus = stream.status ?? order?.status ?? 'PLACED';
  const currentRiderId = stream.riderId ?? order?.rider_id ?? null;
  const currentEta = stream.etaSeconds ?? order?.eta_seconds ?? null;

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>Track Order</h1>
          {id && (
            <p className="muted mono" style={{ margin: 0 }}>
              {id}
            </p>
          )}
        </div>
        <Link to="/customer/orders" className="btn btn-secondary btn-sm">
          Back to My Orders
        </Link>
      </div>

      {loading && <LoadingState label="Loading order tracking…" />}
      {!loading && error && <ErrorState message={error} onRetry={() => void loadOrder()} />}

      {!loading && !error && order && token && (
        <div className="stack">
          {stream.reconnecting && (
            <div className="banner banner-warn" role="status">
              Live connection interrupted — reconnecting…
            </div>
          )}

          {!currentRiderId && currentStatus !== 'DELIVERED' && currentStatus !== 'CANCELLED' && (
            <div className="banner banner-warn">
              Waiting for a rider to be assigned. Updates will appear automatically.
            </div>
          )}

          <div className="metric-grid">
            <div className="metric">
              <div className="metric-label">Status</div>
              <div className="metric-value">
                <StatusBadge status={currentStatus} />
              </div>
            </div>
            <div className="metric">
              <div className="metric-label">ETA</div>
              <div className="metric-value">{formatEta(currentEta)}</div>
            </div>
            <div className="metric">
              <div className="metric-label">Payment</div>
              <div className="metric-value">
                <PaymentBadge status={order.payment_status} />
              </div>
            </div>
          </div>

          <div className="grid-tracking">
            <section className="card stack">
              <div className="row-between">
                <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Live Map</h2>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  {stream.ended
                    ? 'Order complete'
                    : stream.connected
                      ? 'Live connected'
                      : 'Connecting…'}
                </span>
              </div>
              <TrackingMap
                drop={order.drop}
                restaurantLocation={restaurantLocation}
                riderLocation={stream.riderLocation}
              />
              <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                Items: {order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')} · Total:{' '}
                <strong>{order.total}</strong>
              </p>
            </section>

            <SupportBox token={token} orderId={order.id} />
          </div>
        </div>
      )}
    </Layout>
  );
}
