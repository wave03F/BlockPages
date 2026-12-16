import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { blocksRepo } from './blocks.repo';

export const PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Deletes blocks whose restore window has elapsed. History and children go by cascade (Req 17.9). */
export async function purgeExpiredBlocks(pool: Pool): Promise<number> {
  return blocksRepo.purgeExpired(pool);
}

/**
 * Runs the purge once at start and then every hour. The timer is unref'd so
 * it never keeps the process alive. Returns a function that stops the job.
 */
export function startPurgeJob(pool: Pool, logger: Logger, intervalMs = PURGE_INTERVAL_MS): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const removed = await purgeExpiredBlocks(pool);
      logger.info({ removed }, 'Purged expired soft-deleted blocks');
    } catch (error) {
      logger.error({ err: error }, 'Purge of expired blocks failed');
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
