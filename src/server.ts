import pino from 'pino';
import { createApp } from './app';
import { loadEnv } from './config/env';
import { runMigrations } from './db/migrate';
import { createPool } from './db/pool';
import { checkThaiSegmentation } from './lib/thai';
import { startPurgeJob } from './modules/blocks/purge';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = pino({ level: env.LOG_LEVEL });
  const pool = createPool(env.DATABASE_URL);

  await runMigrations(env.DATABASE_URL);
  logger.info('Migrations applied');

  checkThaiSegmentation(logger);

  const app = createApp({ pool, env, logger });
  const server = app.listen(env.PORT, () => logger.info({ port: env.PORT }, 'API listening'));
  const stopPurge = startPurgeJob(pool, logger);

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    stopPurge();
    // Open event streams would keep server.close() waiting forever.
    server.closeAllConnections();
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('Failed to start', error);
  process.exit(1);
});
