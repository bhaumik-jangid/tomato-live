import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, cancelOrderApi, listOrdersApi } from '../api/client';
import type { Order } from '../api/types';
import { Layout } from '../components/Layout';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PaymentBadge,
  StatusBadge,
} from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

export function CustomerOrdersPage() {
  const { token } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadOrders = useCallback(
    async (showSpinner = false) => {
      if (!token) return;
      if (showSpinner) setLoading(true);
      try {
        const res = await listOrdersApi(token);
        setOrders(res.orders);
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Failed to load orders.');
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void loadOrders(true);
    const interval = setInterval(() => {
      void loadOrders(false);
    }, 5_000);
    return () => clearInterval(interval);
  }, [loadOrders]);

  const handleCancel = async (orderId: string) => {
    if (!token) return;
    setCancellingId(orderId);
    setActionError(null);
    try {
      const updated = await cancelOrderApi(token, orderId);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not cancel order.');
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>My Orders</h1>
          <p className="muted" style={{ margin: 0 }}>
            Auto-refreshes every 5 seconds.
          </p>
        </div>
        <Link to="/customer" className="btn btn-primary btn-sm">
          New Order
        </Link>
      </div>

      {actionError && (
        <div className="banner banner-error" role="alert" style={{ marginBottom: '1rem' }}>
          {actionError}
        </div>
      )}

      {loading && <LoadingState label="Loading your orders…" />}
      {!loading && error && <ErrorState message={error} onRetry={() => void loadOrders(true)} />}
      {!loading && !error && orders.length === 0 && (
        <EmptyState
          title="No orders yet"
          description="Place your first order from a local restaurant."
          action={
            <Link to="/customer" className="btn btn-primary btn-sm">
              Browse Restaurants
            </Link>
          }
        />
      )}

      {!loading && !error && orders.length > 0 && (
        <div className="stack">
          {orders.map((order) => (
            <article key={order.id} className="order-card">
              <div className="row-between">
                <div className="row">
                  <span className="mono">{order.id}</span>
                  <StatusBadge status={order.status} />
                  <PaymentBadge status={order.payment_status} />
                </div>
                <strong>Total: {order.total}</strong>
              </div>
              <p className="muted" style={{ margin: 0 }}>
                {order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}
              </p>
              <div className="row-between">
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  Placed {new Date(order.created_at).toLocaleString()}
                </span>
                <div className="row">
                  {order.status === 'PLACED' && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void handleCancel(order.id)}
                      disabled={cancellingId === order.id}
                    >
                      {cancellingId === order.id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  )}
                  <Link to={`/customer/orders/${order.id}`} className="btn btn-secondary btn-sm">
                    Track
                  </Link>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </Layout>
  );
}
