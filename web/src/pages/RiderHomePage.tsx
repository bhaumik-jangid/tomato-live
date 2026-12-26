import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  acceptOfferApi,
  listOrdersApi,
  listRiderOffersApi,
  pingRiderLocationApi,
  updateOrderStatusApi,
} from '../api/client';
import type { LatLng, OfferItem, Order, OrderStatus } from '../api/types';
import { Layout } from '../components/Layout';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PaymentBadge,
  StatusBadge,
} from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

const OFFER_TTL_SECONDS = 30;

export function RiderHomePage() {
  const { token, user } = useAuth();
  const riderId = user?.id ?? '';

  const [offers, setOffers] = useState<OfferItem[]>([]);
  const [offersLoading, setOffersLoading] = useState(true);
  const [offersError, setOffersError] = useState<string | null>(null);
  const [firstSeenMap, setFirstSeenMap] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [orders, setOrders] = useState<Order[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);

  const [pendingOfferId, setPendingOfferId] = useState<string | null>(null);
  const [pendingOrderId, setPendingOrderId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Simulated movement state
  const [simRunning, setSimRunning] = useState(false);
  const [simLat, setSimLat] = useState('28.6139');
  const [simLng, setSimLng] = useState('77.2090');
  const [pingCount, setPingCount] = useState(0);
  const [lastPing, setLastPing] = useState<{ lat: number; lng: number; at: string } | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const simPosRef = useRef<LatLng>({ lat: 28.6139, lng: 77.209 });
  const activeOrderRef = useRef<Order | null>(null);

  const activeOrder =
    orders.find((o) => o.status === 'READY' || o.status === 'PICKED_UP') ?? null;

  useEffect(() => {
    activeOrderRef.current = activeOrder;
  }, [activeOrder]);

  const loadOffers = useCallback(
    async (showSpinner = false) => {
      if (!token || !riderId) return;
      if (showSpinner) setOffersLoading(true);
      try {
        const res = await listRiderOffersApi(token, riderId);
        setOffers(res.offers);
        setOffersError(null);
        const now = Date.now();
        setFirstSeenMap((prev) => {
          const next: Record<string, number> = {};
          for (const item of res.offers) {
            next[item.offer_id] = prev[item.offer_id] ?? now;
          }
          return next;
        });
      } catch (err) {
        setOffersError(err instanceof ApiError ? err.message : 'Failed to load offers.');
      } finally {
        setOffersLoading(false);
      }
    },
    [token, riderId],
  );

  const loadOrders = useCallback(
    async (showSpinner = false) => {
      if (!token) return;
      if (showSpinner) setOrdersLoading(true);
      try {
        const res = await listOrdersApi(token);
        setOrders(res.orders);
        setOrdersError(null);
      } catch (err) {
        setOrdersError(err instanceof ApiError ? err.message : 'Failed to load assigned orders.');
      } finally {
        setOrdersLoading(false);
      }
    },
    [token],
  );

  // Poll offers every 3 s and orders every 5 s per SPEC §7
  useEffect(() => {
    void loadOffers(true);
    void loadOrders(true);
    const offersTimer = setInterval(() => void loadOffers(false), 3_000);
    const ordersTimer = setInterval(() => void loadOrders(false), 5_000);
    const clockTimer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => {
      clearInterval(offersTimer);
      clearInterval(ordersTimer);
      clearInterval(clockTimer);
    };
  }, [loadOffers, loadOrders]);

  // Simulated movement loop: ping every 2 s
  useEffect(() => {
    if (!simRunning || !token || !riderId) return;

    let cancelled = false;
    const stepAndPing = async () => {
      if (cancelled) return;
      const current = simPosRef.current;
      const target = activeOrderRef.current?.drop;
      let nextPos: LatLng;
      if (target) {
        nextPos = {
          lat: current.lat + (target.lat - current.lat) * 0.2,
          lng: current.lng + (target.lng - current.lng) * 0.2,
        };
      } else {
        nextPos = {
          lat: current.lat + 0.0005,
          lng: current.lng + 0.0005,
        };
      }
      simPosRef.current = nextPos;
      setSimLat(nextPos.lat.toFixed(5));
      setSimLng(nextPos.lng.toFixed(5));

      try {
        await pingRiderLocationApi(token, riderId, nextPos);
        if (!cancelled) {
          setPingCount((c) => c + 1);
          setLastPing({ ...nextPos, at: new Date().toLocaleTimeString() });
          setSimError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setSimError(err instanceof ApiError ? err.message : 'Location ping failed.');
        }
      }
    };

    void stepAndPing();
    const timer = setInterval(() => void stepAndPing(), 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [simRunning, token, riderId]);

  const toggleSimulation = () => {
    if (simRunning) {
      setSimRunning(false);
      return;
    }
    const lat = Number(simLat);
    const lng = Number(simLng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      setSimError('Enter valid starting latitude (-90..90) and longitude (-180..180).');
      return;
    }
    setSimError(null);
    simPosRef.current = { lat, lng };
    setSimRunning(true);
  };

  const handleAcceptOffer = async (offer: OfferItem) => {
    if (!token || !riderId) return;
    setPendingOfferId(offer.offer_id);
    setActionError(null);
    setActionSuccess(null);
    try {
      await acceptOfferApi(token, riderId, offer.offer_id);
      setActionSuccess(`Accepted order ${offer.order_id}.`);
      setOffers((prev) => prev.filter((o) => o.offer_id !== offer.offer_id));
      void loadOrders(false);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not accept offer.');
      void loadOffers(false);
    } finally {
      setPendingOfferId(null);
    }
  };

  const handleOrderTransition = async (orderId: string, status: OrderStatus) => {
    if (!token) return;
    setPendingOrderId(orderId);
    setActionError(null);
    setActionSuccess(null);
    try {
      const updated = await updateOrderStatusApi(token, orderId, status);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
      setActionSuccess(`Order ${orderId} marked ${status}.`);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Could not update order.');
    } finally {
      setPendingOrderId(null);
    }
  };

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>Rider Home</h1>
          <p className="muted" style={{ margin: 0 }}>
            Offers poll every 3 s · Active orders poll every 5 s.
          </p>
        </div>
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

      <div className="stack" style={{ gap: '1.5rem' }}>
        <section className="card stack">
          <div className="row-between">
            <div>
              <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Simulated Movement</h2>
              <p className="muted" style={{ margin: '0.2rem 0 0', fontSize: '0.82rem' }}>
                Pings <code className="mono">POST /api/riders/:id/location</code> every 2 s toward
                your active drop.
              </p>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${simRunning ? 'btn-danger' : 'btn-primary'}`}
              onClick={toggleSimulation}
            >
              {simRunning ? 'Stop simulated movement' : 'Start simulated movement'}
            </button>
          </div>

          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="sim-lat">Latitude</label>
              <input
                id="sim-lat"
                type="number"
                step="any"
                value={simLat}
                onChange={(e) => setSimLat(e.target.value)}
                disabled={simRunning}
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="sim-lng">Longitude</label>
              <input
                id="sim-lng"
                type="number"
                step="any"
                value={simLng}
                onChange={(e) => setSimLng(e.target.value)}
                disabled={simRunning}
              />
            </div>
          </div>

          {simError && (
            <div className="banner banner-error" role="alert">
              {simError}
            </div>
          )}

          {lastPing && (
            <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
              Last ping (#{pingCount}):{' '}
              <span className="mono">
                {lastPing.lat.toFixed(5)}, {lastPing.lng.toFixed(5)}
              </span>{' '}
              at {lastPing.at}
            </p>
          )}
        </section>

        <section className="stack">
          <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Pending Offers</h2>
          {offersLoading && <LoadingState label="Checking for offers…" />}
          {!offersLoading && offersError && (
            <ErrorState message={offersError} onRetry={() => void loadOffers(true)} />
          )}
          {!offersLoading && !offersError && offers.length === 0 && (
            <EmptyState
              title="No offers"
              description="Start simulated movement so dispatch can locate you nearby."
            />
          )}
          {!offersLoading && !offersError && offers.length > 0 && (
            <div className="stack">
              {offers.map((offer) => {
                const seenAt = firstSeenMap[offer.offer_id] ?? nowMs;
                const remaining = Math.max(
                  0,
                  OFFER_TTL_SECONDS - Math.floor((nowMs - seenAt) / 1000),
                );
                const busy = pendingOfferId === offer.offer_id;
                return (
                  <article key={offer.offer_id} className="order-card">
                    <div className="row-between">
                      <div>
                        <strong>Order</strong> <span className="mono">{offer.order_id}</span>
                        <div className="muted mono" style={{ fontSize: '0.78rem' }}>
                          Offer: {offer.offer_id}
                        </div>
                      </div>
                      <div className="row">
                        <span
                          className={`badge ${remaining <= 10 ? 'badge-cancelled' : 'badge-pending'}`}
                          title="Local 30 s countdown; server enforces exact expiry"
                        >
                          {remaining}s left
                        </span>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busy || remaining <= 0}
                          onClick={() => void handleAcceptOffer(offer)}
                        >
                          {busy ? 'Accepting…' : 'Accept'}
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section className="stack">
          <h2 style={{ margin: 0, fontSize: '1.2rem' }}>My Assigned Orders</h2>
          {ordersLoading && <LoadingState label="Loading assigned orders…" />}
          {!ordersLoading && ordersError && (
            <ErrorState message={ordersError} onRetry={() => void loadOrders(true)} />
          )}
          {!ordersLoading && !ordersError && orders.length === 0 && (
            <EmptyState
              title="No assigned orders"
              description="Accept an offer above to begin a delivery."
            />
          )}
          {!ordersLoading && !ordersError && orders.length > 0 && (
            <div className="stack">
              {orders.map((order) => {
                const busy = pendingOrderId === order.id;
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
                      Drop:{' '}
                      <span className="mono">
                        {order.drop.lat.toFixed(4)}, {order.drop.lng.toFixed(4)}
                      </span>
                    </p>
                    <div className="row-between">
                      <span className="muted" style={{ fontSize: '0.8rem' }}>
                        {order.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}
                      </span>
                      <div className="row">
                        {order.status === 'READY' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => void handleOrderTransition(order.id, 'PICKED_UP')}
                          >
                            {busy ? 'Updating…' : 'Picked up'}
                          </button>
                        )}
                        {order.status === 'PICKED_UP' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => void handleOrderTransition(order.id, 'DELIVERED')}
                          >
                            {busy ? 'Updating…' : 'Delivered'}
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </Layout>
  );
}
