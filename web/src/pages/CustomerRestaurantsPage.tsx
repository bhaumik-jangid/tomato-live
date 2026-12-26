import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { ApiError, createOrderApi, listRestaurantsApi } from '../api/client';
import type { Order, Restaurant } from '../api/types';
import { Layout } from '../components/Layout';
import { EmptyState, ErrorState, LoadingState } from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

interface DraftItem {
  name: string;
  qty: string;
  price: string;
}

function makeKey(): string {
  return `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function CustomerRestaurantsPage() {
  const { token, user } = useAuth();

  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState('');
  const [items, setItems] = useState<DraftItem[]>([{ name: '', qty: '1', price: '100' }]);
  const [dropLat, setDropLat] = useState(user?.location ? String(user.location.lat) : '');
  const [dropLng, setDropLng] = useState(user?.location ? String(user.location.lng) : '');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => makeKey());

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdOrder, setCreatedOrder] = useState<Order | null>(null);

  const loadRestaurants = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await listRestaurantsApi(token);
      setRestaurants(res.restaurants);
      setSelectedId((prev) => prev || res.restaurants[0]?.id || '');
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Failed to load restaurants.');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadRestaurants();
  }, [loadRestaurants]);

  const previewTotal = items.reduce((sum, item) => {
    const q = Number(item.qty);
    const p = Number(item.price);
    return sum + (Number.isFinite(q) && Number.isFinite(p) && q > 0 && p >= 0 ? q * p : 0);
  }, 0);

  const updateItem = (index: number, patch: Partial<DraftItem>) => {
    setItems((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    setIdempotencyKey(makeKey());
  };

  const addItem = () => {
    setItems((prev) => [...prev, { name: '', qty: '1', price: '100' }]);
    setIdempotencyKey(makeKey());
  };

  const removeItem = (index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
    setIdempotencyKey(makeKey());
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    if (!selectedId) {
      setSubmitError('Select a restaurant.');
      return;
    }

    const parsedItems = items.map((i) => ({
      name: i.name.trim(),
      qty: Number(i.qty),
      price: Number(i.price),
    }));
    if (
      parsedItems.length === 0 ||
      parsedItems.some((i) => !i.name || !Number.isInteger(i.qty) || i.qty < 1 || !Number.isInteger(i.price) || i.price < 0)
    ) {
      setSubmitError('Every item needs a name, integer qty (1–50), and integer price (≥ 0).');
      return;
    }

    const hasLat = dropLat.trim().length > 0;
    const hasLng = dropLng.trim().length > 0;
    if (hasLat !== hasLng) {
      setSubmitError('Provide both drop latitude and longitude, or leave both blank.');
      return;
    }

    const drop =
      hasLat && hasLng
        ? { lat: Number(dropLat), lng: Number(dropLng) }
        : undefined;

    setSubmitting(true);
    setSubmitError(null);
    setCreatedOrder(null);
    try {
      const order = await createOrderApi(
        token,
        {
          restaurant_id: selectedId,
          items: parsedItems,
          ...(drop ? { drop } : {}),
        },
        idempotencyKey,
      );
      setCreatedOrder(order);
      setItems([{ name: '', qty: '1', price: '100' }]);
      setIdempotencyKey(makeKey());
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err.message : 'Could not create order.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Layout>
      <div className="page-header">
        <div>
          <h1>Restaurants &amp; New Order</h1>
          <p className="muted" style={{ margin: 0 }}>
            Choose a restaurant and place an order.
          </p>
        </div>
        <Link to="/customer/orders" className="btn btn-secondary btn-sm">
          View My Orders
        </Link>
      </div>

      {loading && <LoadingState label="Loading restaurants…" />}
      {!loading && loadError && <ErrorState message={loadError} onRetry={() => void loadRestaurants()} />}
      {!loading && !loadError && restaurants.length === 0 && (
        <EmptyState
          title="No restaurants yet"
          description="Ask a restaurant account to register first, then retry."
          action={
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadRestaurants()}>
              Refresh
            </button>
          }
        />
      )}

      {!loading && !loadError && restaurants.length > 0 && (
        <div className="grid-2">
          <section className="card stack">
            <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Restaurants ({restaurants.length})</h2>
            <div className="stack" style={{ gap: '0.6rem' }}>
              {restaurants.map((rest) => (
                <button
                  key={rest.id}
                  type="button"
                  className={`restaurant-item${selectedId === rest.id ? ' selected' : ''}`}
                  onClick={() => {
                    setSelectedId(rest.id);
                    setIdempotencyKey(makeKey());
                  }}
                >
                  <strong>{rest.name}</strong>
                  <span className="muted mono">
                    {rest.location.lat.toFixed(4)}, {rest.location.lng.toFixed(4)}
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section className="card stack">
            <h2 style={{ margin: 0, fontSize: '1.1rem' }}>New Order</h2>

            {createdOrder && (
              <div className="banner banner-ok stack" style={{ gap: '0.4rem' }}>
                <strong>Order created!</strong>
                <span>
                  ID: <span className="mono">{createdOrder.id}</span> · Total:{' '}
                  <strong>{createdOrder.total}</strong>
                </span>
                <span className="muted" style={{ fontSize: '0.82rem' }}>
                  To mark paid locally, run: <code className="mono">npm run pay -- {createdOrder.id}</code>
                </span>
                <div>
                  <Link to={`/customer/orders/${createdOrder.id}`} className="btn btn-primary btn-sm">
                    Track Order
                  </Link>
                </div>
              </div>
            )}

            {submitError && (
              <div className="banner banner-error" role="alert">
                {submitError}
              </div>
            )}

            <form className="stack" onSubmit={(e) => void handleSubmit(e)}>
              <div className="stack" style={{ gap: '0.6rem' }}>
                {items.map((item, idx) => (
                  <div key={idx} className="line-item-row">
                    <div className="field">
                      <label htmlFor={`item-name-${idx}`}>Item name</label>
                      <input
                        id={`item-name-${idx}`}
                        type="text"
                        placeholder="Masala Dosa"
                        value={item.name}
                        onChange={(e) => updateItem(idx, { name: e.target.value })}
                        disabled={submitting}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`item-qty-${idx}`}>Qty</label>
                      <input
                        id={`item-qty-${idx}`}
                        type="number"
                        min={1}
                        max={50}
                        value={item.qty}
                        onChange={(e) => updateItem(idx, { qty: e.target.value })}
                        disabled={submitting}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`item-price-${idx}`}>Price</label>
                      <input
                        id={`item-price-${idx}`}
                        type="number"
                        min={0}
                        value={item.price}
                        onChange={(e) => updateItem(idx, { price: e.target.value })}
                        disabled={submitting}
                      />
                    </div>
                    {items.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => removeItem(idx)}
                        disabled={submitting}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                ))}
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={addItem}
                    disabled={submitting}
                  >
                    + Add item
                  </button>
                </div>
              </div>

              <div className="field">
                <label>Drop location (optional if saved on profile)</label>
                <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <input
                    type="number"
                    step="any"
                    placeholder="Lat"
                    value={dropLat}
                    onChange={(e) => {
                      setDropLat(e.target.value);
                      setIdempotencyKey(makeKey());
                    }}
                    disabled={submitting}
                  />
                  <input
                    type="number"
                    step="any"
                    placeholder="Lng"
                    value={dropLng}
                    onChange={(e) => {
                      setDropLng(e.target.value);
                      setIdempotencyKey(makeKey());
                    }}
                    disabled={submitting}
                  />
                </div>
              </div>

              <div className="row-between">
                <span className="muted">
                  Estimated total: <strong style={{ color: 'var(--text)' }}>{previewTotal}</strong>
                </span>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Placing order…' : 'Place Order'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </Layout>
  );
}
