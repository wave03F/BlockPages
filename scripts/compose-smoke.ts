/**
 * Smoke test of the Docker Compose packaging (Req 25.1, 25.2, 25.6, 28.10).
 *
 *   npm run smoke:compose            start, check, tear down (including volumes)
 *   npm run smoke:compose -- --keep  leave the stack running afterwards
 *
 * It runs `docker compose up -d --build` under its own project name, waits for
 * GET /api/health, then logs in with each seeded account. The accounts and the
 * port come from `.env`, or from `.env.example` when there is no `.env`.
 * Needs a running Docker daemon.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const PROJECT = 'blockpages-smoke';
const keep = process.argv.includes('--keep');

function parseEnvFile(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && !line.trimStart().startsWith('#')) values[match[1]!] = match[2]!;
  }
  return values;
}

function compose(...args: string[]): number {
  const result = spawnSync('docker', ['compose', '-p', PROJECT, ...args], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`${baseUrl}/health did not become healthy within ${timeoutMs / 1000}s (${last})`);
}

async function login(baseUrl: string, email: string, password: string) {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { token?: string } };
}

async function main(): Promise<void> {
  const createdEnv = !existsSync(path.join(root, '.env'));
  if (createdEnv) copyFileSync(path.join(root, '.env.example'), path.join(root, '.env'));
  const env = parseEnvFile(path.join(root, '.env'));
  const baseUrl = process.env.API_BASE_URL ?? `http://localhost:${env.PORT ?? '3000'}/api`;

  const failures: string[] = [];
  try {
    if (compose('up', '-d', '--build') !== 0) throw new Error('docker compose up failed');
    await waitForHealth(baseUrl, 180_000);
    console.log(`Healthy: ${baseUrl}/health`);

    const accounts = [
      { name: 'super admin', email: env.SEED_ADMIN_EMAIL, password: env.SEED_ADMIN_PASSWORD, expect: 200 },
      { name: 'general user', email: env.SEED_USER_EMAIL, password: env.SEED_USER_PASSWORD, expect: 200 },
      { name: 'second user', email: env.SEED_USER2_EMAIL, password: env.SEED_USER2_PASSWORD, expect: 200 },
      { name: 'pending user', email: env.SEED_PENDING_EMAIL, password: env.SEED_PENDING_PASSWORD, expect: 403 },
    ];
    for (const account of accounts) {
      if (!account.email || !account.password) {
        failures.push(`${account.name}: SEED_* variables are not set`);
        continue;
      }
      const { status, body } = await login(baseUrl, account.email, account.password);
      const ok = status === account.expect && (account.expect !== 200 || typeof body.token === 'string');
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${account.name}: login answered ${status} (expected ${account.expect})`);
      if (!ok) failures.push(`${account.name}: got ${status}, expected ${account.expect}`);
    }

    const docs = await fetch(`${baseUrl}/docs/`);
    console.log(`${docs.ok ? 'ok  ' : 'FAIL'} docs: GET /docs/ answered ${docs.status}`);
    if (!docs.ok) failures.push(`docs: got ${docs.status}`);
  } catch (error) {
    failures.push((error as Error).message);
    compose('logs', '--tail', '80', 'api');
  } finally {
    if (!keep) compose('down', '-v');
    if (createdEnv && !keep) rmSync(path.join(root, '.env'), { force: true });
  }

  if (failures.length > 0) {
    console.error(`Smoke test failed:\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('Smoke test passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
