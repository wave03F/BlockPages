import path from 'node:path';
import { runner } from 'node-pg-migrate';

/** Applies every pending migration. Safe to call on each start. */
export async function runMigrations(databaseUrl: string): Promise<void> {
  await runner({
    databaseUrl,
    dir: path.join(__dirname, 'migrations'),
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => undefined,
  });
}

if (require.main === module) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  runMigrations(databaseUrl)
    .then(() => console.log('Migrations applied'))
    .catch((error) => {
      console.error('Migration failed', error);
      process.exit(1);
    });
}
