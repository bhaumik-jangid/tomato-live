import { logger } from '../config/logger.js';
import { sweepStaleRiders } from '../modules/riders/riders.service.js';

export const STALE_RIDER_SWEEP_INTERVAL_MS = 10_000;

export function startStaleRiderSweeper(
  intervalMs: number = STALE_RIDER_SWEEP_INTERVAL_MS,
): () => void {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const removed = await sweepStaleRiders();
      if (removed > 0) {
        logger.info({ removed }, 'Swept stale riders from riders:geo');
      }
    } catch (err) {
      logger.error({ err }, 'Stale rider sweep failed');
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return () => {
    clearInterval(timer);
  };
}
