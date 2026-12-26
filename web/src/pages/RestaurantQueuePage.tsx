import { useCallback, useEffect, useState } from 'react';
import { ApiError, listOrdersApi, updateOrderStatusApi } from '../api/client';
import type { Order, OrderStatus } from '../api/types';
import { Layout } from '../components/Layout';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PaymentBadge,
  StatusBadge,
} from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

export function RestaurantQueuePage() {
  const { token } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const loadOrders = useCallback(
    async (showSpinner = false) => {
      if (!token) return;
      if (showSpinner) setLoading(true);
      try {
        const res = await listOrdersApi(token);
        setOrders(res.orders);
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Failed to load restaurant queue.');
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

  const handleTransition = async (orderId: string, nextStatus: OrderStatus) => {
    if (!token) return;
    setPendingId(orderId);
    setActionError(null);
    setActionSuccess(null);
    try {
      const updated = await updateOrderStatusApi(token, orderId, nextStatus);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
      setActionSuccess(`Order ${orderId} updated to ${nextStatus}.`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not update order status.');
    } finally {
      setPendingId(null);
    }
  };

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>Restaurant Queue</h1>
          <p className="muted" style={{ margin: 0 }}>
            Auto-refreshes every 5 seconds. Accept unlocks once payment is PAID.
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOrders(true)}>
          Refresh
        </button>
      </div>

      {actionError && (
        <div className="banner banner-error" role="alert" style={{ marginBottom: '1rem' }}>
          {actionError}
        </div>
      )}
      {actionSuccess && (
        <div className="banner banner-ok" role="status" style={{ marginBottom: '1rem' }}>
          {actionSuccess}
        </div>
      )}

      {loading && <LoadingState label="Loading incoming orders…" />}
      {!loading && error && <ErrorState message={error} onRetry={() => void loadOrders(true)} />}
      {!loading && !error && orders.length === 0 && (
        <EmptyState
          title="No incoming orders"
          description="New customer orders will appear here automatically."
          action={
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOrders(true)}>
              Refresh
            </button>
          }
        />
      )}

      {!loading && !error && orders.length > 0 && (
        <div className="stack">
          {orders.map((order) => {
            const busy = pendingId === order.id;
            const unpaid = order.payment_status !== 'PAID';
            return (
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
                    {new Date(order.created_at).toLocaleString()}
                  </span>
                  <div className="row">
                    {order.status === 'PLACED' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busy || unpaid}
                          title={unpaid ? 'Waiting for payment confirmation' : undefined}
                          onClick={() => void handleTransition(order.id, 'ACCEPTED')}
                        >
                          {busy ? 'Updating…' : 'Accept'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busy}
                          onClick={() => void handleTransition(order.id, 'CANCELLED')}
                        >
                          Reject
                        </button>
                      </>
                    )}
                    {order.status === 'ACCEPTED' && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={() => void handleTransition(order.id, 'READY')}
                      >
                        {busy ? 'Updating…' : 'Ready'}
                      </button>
                    )}
                  </div>
                </div>
                {order.status === 'PLACED' && unpaid && (
                  <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
                    Accept is disabled until payment is PAID (run{' '}
                    <code className="mono">npm run pay -- {order.id}</code>).
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </Layout>
  );
}
