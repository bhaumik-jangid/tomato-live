import { useEffect, useState } from 'react';
import type { LatLng, OrderStatus } from '../api/types';

export interface OrderStreamState {
  connected: boolean;
  reconnecting: boolean;
  ended: boolean;
  error: string | null;
  status: OrderStatus | null;
  riderId: string | null;
  riderLocation: LatLng | null;
  etaSeconds: number | null;
  lastUpdatedAt: string | null;
}

const TERMINAL_STATUSES = new Set<OrderStatus>(['DELIVERED', 'CANCELLED']);

export function useOrderStream(orderId: string | undefined, token: string | null): OrderStreamState {
  const [state, setState] = useState<OrderStreamState>({
    connected: false,
    reconnecting: false,
    ended: false,
    error: null,
    status: null,
    riderId: null,
    riderLocation: null,
    etaSeconds: null,
    lastUpdatedAt: null,
  });

  useEffect(() => {
    if (!orderId || !token) return;

    let cancelled = false;
    let currentController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let terminalReached = false;

    const connect = async (isRetry: boolean) => {
      if (cancelled || terminalReached) return;
      currentController = new AbortController();

      if (isRetry) {
        setState((prev) => ({ ...prev, connected: false, reconnecting: true }));
      }

      try {
        const res = await fetch(`/api/orders/${orderId}/track`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: currentController.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`Tracking stream returned ${res.status}`);
        }

        if (cancelled) return;
        setState((prev) => ({ ...prev, connected: true, reconnecting: false, error: null }));

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const chunk = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf('\n\n');

            if (!chunk || chunk.startsWith(':')) continue;

            let eventName = 'message';
            let dataLine = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice('event:'.length).trim();
              } else if (line.startsWith('data:')) {
                dataLine = line.slice('data:'.length).trim();
              }
            }
            if (!dataLine) continue;

            try {
              const payload = JSON.parse(dataLine) as Record<string, unknown>;
              if (eventName === 'snapshot') {
                const status = payload.status as OrderStatus;
                const riderLocation = (payload.rider_location as LatLng | null) ?? null;
                const etaSeconds =
                  typeof payload.eta_seconds === 'number' ? payload.eta_seconds : null;
                if (TERMINAL_STATUSES.has(status)) {
                  terminalReached = true;
                }
                setState((prev) => ({
                  ...prev,
                  status,
                  riderLocation,
                  etaSeconds,
                  ended: TERMINAL_STATUSES.has(status),
                  reconnecting: false,
                  lastUpdatedAt: new Date().toISOString(),
                }));
              } else if (eventName === 'status') {
                const status = payload.status as OrderStatus;
                const riderId =
                  typeof payload.rider_id === 'string'
                    ? payload.rider_id
                    : payload.rider_id === null
                      ? null
                      : undefined;
                const etaSeconds =
                  typeof payload.eta_seconds === 'number' ? payload.eta_seconds : null;
                if (TERMINAL_STATUSES.has(status)) {
                  terminalReached = true;
                }
                setState((prev) => ({
                  ...prev,
                  status,
                  riderId: riderId === undefined ? prev.riderId : riderId,
                  etaSeconds,
                  ended: TERMINAL_STATUSES.has(status),
                  lastUpdatedAt: new Date().toISOString(),
                }));
              } else if (eventName === 'location') {
                const lat = payload.lat;
                const lng = payload.lng;
                if (typeof lat === 'number' && typeof lng === 'number') {
                  const etaSeconds =
                    typeof payload.eta_seconds === 'number' ? payload.eta_seconds : null;
                  const at = typeof payload.at === 'string' ? payload.at : new Date().toISOString();
                  setState((prev) => ({
                    ...prev,
                    riderLocation: { lat, lng },
                    etaSeconds,
                    lastUpdatedAt: at,
                  }));
                }
              }
            } catch {
              // Ignore malformed SSE event payload
            }
          }
        }

        if (!cancelled && !terminalReached) {
          setState((prev) => ({ ...prev, connected: false, reconnecting: true }));
          reconnectTimer = setTimeout(() => void connect(true), 2000);
        }
      } catch (err) {
        if (cancelled || terminalReached) return;
        const message = err instanceof Error ? err.message : 'Live stream disconnected';
        setState((prev) => ({
          ...prev,
          connected: false,
          reconnecting: true,
          error: message,
        }));
        reconnectTimer = setTimeout(() => void connect(true), 2000);
      }
    };

    void connect(false);

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      currentController?.abort();
    };
  }, [orderId, token]);

  return state;
}
