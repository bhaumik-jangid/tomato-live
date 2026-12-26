import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  acceptOfferApi,
  listOrdersApi,
  listRestaurantsApi,
  listRiderOffersApi,
  pingRiderLocationApi,
  updateOrderStatusApi,
} from '../api/client';
import type { LatLng, OfferItem, Order, OrderStatus, Restaurant } from '../api/types';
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
const STEP_METERS = 100;
const KM_PER_DEG_LAT = 111.32;

function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function stepToward(current: LatLng, target: LatLng, stepMeters: number = STEP_METERS): LatLng {
  const dist = distanceMeters(current, target);
  if (dist <= stepMeters) {
    return { lat: target.lat, lng: target.lng };
  }
  const fraction = stepMeters / dist;
  return {
    lat: current.lat + (target.lat - current.lat) * fraction,
    lng: current.lng + (target.lng - current.lng) * fraction,
  };
}

interface ActiveTarget {
  order: Order;
  target: LatLng;
  label: string;
}

function pickActiveTarget(orders: Order[], restaurants: Restaurant[]): ActiveTarget | null {
  const byOldest = (a: Order, b: Order) => Date.parse(a.created_at) - Date.parse(b.created_at);

  const pickedUp = orders.filter((o) => o.status === 'PICKED_UP').sort(byOldest)[0];
  if (pickedUp) {
    return {
      order: pickedUp,
      target: pickedUp.drop,
      label: `Heading to drop for ${pickedUp.id}`,
    };
  }

  const ready = orders.filter((o) => o.status === 'READY').sort(byOldest)[0];
  if (ready) {
    const rest = restaurants.find((r) => r.id === ready.restaurant_id);
    if (!rest) return null;
    return {
      order: ready,
      target: rest.location,
      label: `Heading to restaurant (${rest.name}) for ${ready.id}`,
    };
  }

  return null;
}

interface StoredSimState {
  running: boolean;
  lat: number;
  lng: number;
  pingCount: number;
}

function simStorageKey(riderId: string): string {
  return `tomato_live_rider_sim:${riderId}`;
}

function readStoredSim(riderId: string): StoredSimState | null {
  if (!riderId) return null;
  try {
    const raw = sessionStorage.getItem(simStorageKey(riderId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSimState>;
    if (
      typeof parsed.running === 'boolean' &&
      typeof parsed.lat === 'number' &&
      Number.isFinite(parsed.lat) &&
      parsed.lat >= -90 &&
      parsed.lat <= 90 &&
      typeof parsed.lng === 'number' &&
      Number.isFinite(parsed.lng) &&
      parsed.lng >= -180 &&
      parsed.lng <= 180
    ) {
      return {
        running: parsed.running,
        lat: parsed.lat,
        lng: parsed.lng,
        pingCount: typeof parsed.pingCount === 'number' && parsed.pingCount >= 0 ? parsed.pingCount : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredSim(riderId: string, state: StoredSimState | null): void {
  if (!riderId) return;
  try {
    if (!state) {
      sessionStorage.removeItem(simStorageKey(riderId));
    } else {
      sessionStorage.setItem(simStorageKey(riderId), JSON.stringify(state));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function parseCoords(latStr: string, lngStr: string): LatLng | null {
  if (!latStr.trim() || !lngStr.trim()) return null;
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (
    !Number.isFinite(lat) ||
    lat < -90 ||
    lat > 90 ||
    !Number.isFinite(lng) ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }
  return { lat, lng };
}

export function RiderHomePage() {
  const { token, user } = useAuth();
  const riderId = user?.id ?? '';

  const initialSim = readStoredSim(riderId);

  const [offers, setOffers] = useState<OfferItem[]>([]);
  const [offersLoading, setOffersLoading] = useState(true);
  const [offersError, setOffersError] = useState<string | null>(null);
  const [firstSeenMap, setFirstSeenMap] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [orders, setOrders] = useState<Order[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);

  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [selectedRestaurantId, setSelectedRestaurantId] = useState('');

  const [pendingOfferId, setPendingOfferId] = useState<string | null>(null);
  const [pendingOrderId, setPendingOrderId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Simulated movement state (restored from sessionStorage; no hardcoded fallback coords)
  const [simRunning, setSimRunning] = useState<boolean>(initialSim?.running ?? false);
  const [simLat, setSimLat] = useState<string>(initialSim ? initialSim.lat.toFixed(5) : '');
  const [simLng, setSimLng] = useState<string>(initialSim ? initialSim.lng.toFixed(5) : '');
  const [pingCount, setPingCount] = useState<number>(initialSim?.pingCount ?? 0);
  const [lastPing, setLastPing] = useState<{ lat: number; lng: number; at: string } | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const simPosRef = useRef<LatLng | null>(
    initialSim ? { lat: initialSim.lat, lng: initialSim.lng } : null,
  );
  const pingCountRef = useRef<number>(initialSim?.pingCount ?? 0);
  const activeTargetRef = useRef<ActiveTarget | null>(null);

  const validCoords = parseCoords(simLat, simLng);
  const activeTarget = pickActiveTarget(orders, restaurants);

  useEffect(() => {
    activeTargetRef.current = activeTarget;
  }, [activeTarget]);

  useEffect(() => {
    pingCountRef.current = pingCount;
  }, [pingCount]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    listRestaurantsApi(token)
      .then((res) => {
        if (!cancelled) setRestaurants(res.restaurants);
      })
      .catch(() => {
        // Non-blocking: rider can still enter lat/lng manually
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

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

  // Simulated movement loop: ping every 2 s (hold position when idle with no assigned order)
  useEffect(() => {
    if (!simRunning || !token || !riderId || !simPosRef.current) return;

    let cancelled = false;
    const stepAndPing = async () => {
      if (cancelled || !simPosRef.current) return;
      const current = simPosRef.current;
      const target = activeTargetRef.current?.target;
      const nextPos: LatLng = target ? stepToward(current, target, STEP_METERS) : current;

      simPosRef.current = nextPos;
      setSimLat(nextPos.lat.toFixed(5));
      setSimLng(nextPos.lng.toFixed(5));

      try {
        await pingRiderLocationApi(token, riderId, nextPos);
        if (!cancelled) {
          const nextCount = pingCountRef.current + 1;
          pingCountRef.current = nextCount;
          setPingCount(nextCount);
          setLastPing({ ...nextPos, at: new Date().toLocaleTimeString() });
          setSimError(null);
          writeStoredSim(riderId, {
            running: true,
            lat: nextPos.lat,
            lng: nextPos.lng,
            pingCount: nextCount,
          });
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

  const handleRestaurantPick = (restaurantId: string) => {
    setSelectedRestaurantId(restaurantId);
    const chosen = restaurants.find((r) => r.id === restaurantId);
    if (!chosen) return;
    // Start ~1 km north of the selected restaurant (well within the 5 km dispatch radius).
    const startPos: LatLng = {
      lat: chosen.location.lat + 1 / KM_PER_DEG_LAT,
      lng: chosen.location.lng,
    };
    setSimLat(startPos.lat.toFixed(5));
    setSimLng(startPos.lng.toFixed(5));
    setSimError(null);
    simPosRef.current = startPos;
    writeStoredSim(riderId, {
      running: false,
      lat: startPos.lat,
      lng: startPos.lng,
      pingCount: pingCountRef.current,
    });
  };

  const handleCoordChange = (nextLat: string, nextLng: string) => {
    setSimLat(nextLat);
    setSimLng(nextLng);
    setSelectedRestaurantId('');
    const parsed = parseCoords(nextLat, nextLng);
    if (parsed) {
      simPosRef.current = parsed;
      writeStoredSim(riderId, {
        running: false,
        lat: parsed.lat,
        lng: parsed.lng,
        pingCount: pingCountRef.current,
      });
    } else {
      simPosRef.current = null;
      writeStoredSim(riderId, null);
    }
  };

  const toggleSimulation = () => {
    if (simRunning) {
      setSimRunning(false);
      if (simPosRef.current) {
        writeStoredSim(riderId, {
          running: false,
          lat: simPosRef.current.lat,
          lng: simPosRef.current.lng,
          pingCount: pingCountRef.current,
        });
      }
      return;
    }

    const parsed = parseCoords(simLat, simLng);
    if (!parsed) {
      setSimError('Set valid starting latitude (-90..90) and longitude (-180..180) first.');
      return;
    }
    setSimError(null);
    simPosRef.current = parsed;
    writeStoredSim(riderId, {
      running: true,
      lat: parsed.lat,
      lng: parsed.lng,
      pingCount: pingCountRef.current,
    });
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
                Pings <code className="mono">POST /api/riders/:id/location</code> every 2 s (~100 m
                per ping). {activeTarget ? activeTarget.label : 'Holding position (idle).' }
              </p>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${simRunning ? 'btn-danger' : 'btn-primary'}`}
              disabled={!simRunning && !validCoords}
              onClick={toggleSimulation}
            >
              {simRunning ? 'Stop simulated movement' : 'Start simulated movement'}
            </button>
          </div>

          <div className="field">
            <label htmlFor="sim-restaurant">Fill coordinates from restaurant</label>
            <select
              id="sim-restaurant"
              value={selectedRestaurantId}
              onChange={(e) => handleRestaurantPick(e.target.value)}
              disabled={simRunning || restaurants.length === 0}
            >
              <option value="">
                {restaurants.length === 0 ? 'No restaurants loaded' : 'Choose a restaurant…'}
              </option>
              {restaurants.map((rest) => (
                <option key={rest.id} value={rest.id}>
                  {rest.name} ({rest.location.lat.toFixed(4)}, {rest.location.lng.toFixed(4)})
                </option>
              ))}
            </select>
          </div>

          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="sim-lat">Start Latitude</label>
              <input
                id="sim-lat"
                type="number"
                step="any"
                placeholder="e.g. 30.9"
                value={simLat}
                onChange={(e) => handleCoordChange(e.target.value, simLng)}
                disabled={simRunning}
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="sim-lng">Start Longitude</label>
              <input
                id="sim-lng"
                type="number"
                step="any"
                placeholder="e.g. 75.85"
                value={simLng}
                onChange={(e) => handleCoordChange(simLat, e.target.value)}
                disabled={simRunning}
              />
            </div>
          </div>

          {!simRunning && !validCoords && (
            <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
              Enter valid latitude (-90..90) and longitude (-180..180), or choose a restaurant
              above, to enable Start.
            </p>
          )}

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
              description="Start simulated movement near the restaurant so dispatch can locate you."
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
