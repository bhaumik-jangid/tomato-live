import { useCallback, useEffect, useState } from 'react';
import { ApiError, listAdminDelaysApi, listAdminOrdersApi } from '../api/client';
import type { AdminDelayItem, Order, OrderStatus } from '../api/types';
import { Layout } from '../components/Layout';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PaymentBadge,
  StatusBadge,
} from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

const STATUS_OPTIONS: readonly OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

export function AdminDashboardPage() {
  const { token } = useAuth();

  const [statusFilter, setStatusFilter] = useState<OrderStatus | ''>('');

  const [delays, setDelays] = useState<AdminDelayItem[]>([]);
  const [delaysLoading, setDelaysLoading] = useState(true);
  const [delaysError, setDelaysError] = useState<string | null>(null);

  const [orders, setOrders] = useState<Order[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);

  const loadDelays = useCallback(
    async (showSpinner = false) => {
      if (!token) return;
      if (showSpinner) setDelaysLoading(true);
      try {
        const res = await listAdminDelaysApi(token);
        setDelays(res.delays);
        setDelaysError(null);
      } catch (err) {
        setDelaysError(err instanceof ApiError ? err.message : 'Failed to load delays.');
      } finally {
        setDelaysLoading(false);
      }
    },
    [token],
  );

  const loadOrders = useCallback(
    async (showSpinner = false) => {
      if (!token) return;
      if (showSpinner) setOrdersLoading(true);
      try {
        const res = await listAdminOrdersApi(token, statusFilter || undefined);
        setOrders(res.orders);
        setOrdersError(null);
      } catch (err) {
        setOrdersError(err instanceof ApiError ? err.message : 'Failed to load orders.');
      } finally {
        setOrdersLoading(false);
      }
    },
    [token, statusFilter],
  );

  useEffect(() => {
    void loadDelays(true);
    const timer = setInterval(() => void loadDelays(false), 5_000);
    return () => clearInterval(timer);
  }, [loadDelays]);

  useEffect(() => {
    void loadOrders(true);
    const timer = setInterval(() => void loadOrders(false), 5_000);
    return () => clearInterval(timer);
  }, [loadOrders]);

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>Admin Console</h1>
          <p className="muted" style={{ margin: 0 }}>
            Orders and delays auto-refresh every 5 seconds.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            void loadDelays(true);
            void loadOrders(true);
          }}
        >
          Refresh
        </button>
      </div>

      <div className="stack" style={{ gap: '1.75rem' }}>
        <section className="stack">
          <div className="row-between">
            <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Delayed Orders</h2>
            <span className="muted" style={{ fontSize: '0.82rem' }}>
              {delays.length} delayed
            </span>
          </div>

          {delaysLoading && <LoadingState label="Loading delayed orders…" />}
          {!delaysLoading && delaysError && (
            <ErrorState message={delaysError} onRetry={() => void loadDelays(true)} />
          )}
          {!delaysLoading && !delaysError && delays.length === 0 && (
            <EmptyState title="Nothing delayed" description="All active orders are on schedule." />
          )}
          {!delaysLoading && !delaysError && delays.length > 0 && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Order ID</th>
                    <th>Status</th>
                    <th>Reason</th>
                    <th>Minutes late</th>
                  </tr>
                </thead>
                <tbody>
                  {delays.map((delay) => (
                    <tr key={delay.order_id}>
                      <td className="mono">{delay.order_id}</td>
                      <td>
                        <StatusBadge status={delay.status} />
                      </td>
                      <td>
                        <span className="badge badge-pending">{delay.reason}</span>
                      </td>
                      <td>{delay.minutes_late}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="stack">
          <div className="row-between">
            <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Orders</h2>
            <div className="row" style={{ gap: '0.5rem' }}>
              <label htmlFor="admin-status-filter" className="muted" style={{ fontSize: '0.85rem' }}>
                Status
              </label>
              <select
                id="admin-status-filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as OrderStatus | '')}
                style={{ width: 'auto', minWidth: '150px' }}
              >
                <option value="">All statuses</option>
                {STATUS_OPTIONS.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {ordersLoading && <LoadingState label="Loading orders…" />}
          {!ordersLoading && ordersError && (
            <ErrorState message={ordersError} onRetry={() => void loadOrders(true)} />
          )}
          {!ordersLoading && !ordersError && orders.length === 0 && (
            <EmptyState
              title="No orders found"
              description={
                statusFilter
                  ? `No orders currently have status ${statusFilter}.`
                  : 'No orders have been placed yet.'
              }
            />
          )}
          {!ordersLoading && !ordersError && orders.length > 0 && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Order ID</th>
                    <th>Status</th>
                    <th>Payment</th>
                    <th>Total</th>
                    <th>Rider</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => (
                    <tr key={order.id}>
                      <td className="mono">{order.id}</td>
                      <td>
                        <StatusBadge status={order.status} />
                      </td>
                      <td>
                        <PaymentBadge status={order.payment_status} />
                      </td>
                      <td>{order.total}</td>
                      <td className="mono">{order.rider_id ?? '—'}</td>
                      <td className="muted">{new Date(order.created_at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </Layout>
  );
}
