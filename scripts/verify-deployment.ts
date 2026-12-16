/**
 * Verifies a deployed API (Req 28.4, 28.10).
 *
 *   npm run verify:deployment -- https://your-api.example.com
 *
 * Checks GET /api/health and GET /api/docs/, then logs in with each account and expects a token.
 * Accounts come from the SEED_* environment variables (the same names the seed script uses):
 * SEED_ADMIN_EMAIL/PASSWORD and SEED_USER_EMAIL/PASSWORD are required, SEED_USER2_* is optional,
 * SEED_PENDING_* is optional and must be refused with 403.
 * The base URL may also be passed as API_BASE_URL. A trailing /api is accepted.
 */

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const raw = process.argv[2] ?? process.env.API_BASE_URL;
if (!raw) {
  console.error('Usage: npm run verify:deployment -- <base-url>');
  process.exit(2);
}
const apiUrl = `${raw.replace(/\/+$/, '').replace(/\/api$/, '')}/api`;

const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
};

async function request(path: string, init?: RequestInit): Promise<Response | Error> {
  try {
    return await fetch(`${apiUrl}${path}`, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    return error as Error;
  }
}

async function checkGet(name: string, path: string): Promise<void> {
  const res = await request(path);
  if (res instanceof Error) return record(name, false, res.message);
  record(name, res.ok, `GET ${path} answered ${res.status}`);
}

async function checkLogin(name: string, email: string | undefined, password: string | undefined, expect: number) {
  if (!email || !password) {
    record(name, false, 'credentials are not set in the environment');
    return;
  }
  const res = await request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (res instanceof Error) return record(name, false, res.message);
  const body = (await res.json().catch(() => ({}))) as { token?: unknown };
  const ok = res.status === expect && (expect !== 200 || (typeof body.token === 'string' && body.token.length > 0));
  record(name, ok, `login answered ${res.status} (expected ${expect})`);
}

async function main(): Promise<void> {
  console.log(`Verifying ${apiUrl}`);
  if (!apiUrl.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(apiUrl)) {
    record('https', false, 'the public API base URL must use HTTPS');
  }
  await checkGet('health', '/health');
  await checkGet('docs', '/docs/');

  const e = process.env;
  await checkLogin('super admin login', e.SEED_ADMIN_EMAIL, e.SEED_ADMIN_PASSWORD, 200);
  await checkLogin('general user login', e.SEED_USER_EMAIL, e.SEED_USER_PASSWORD, 200);
  if (e.SEED_USER2_EMAIL) await checkLogin('second user login', e.SEED_USER2_EMAIL, e.SEED_USER2_PASSWORD, 200);
  if (e.SEED_PENDING_EMAIL) await checkLogin('pending user login', e.SEED_PENDING_EMAIL, e.SEED_PENDING_PASSWORD, 403);

  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    console.error(`Deployment verification failed (${failed.length} of ${checks.length} checks)`);
    process.exit(1);
  }
  console.log(`Deployment verification passed (${checks.length} checks)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
