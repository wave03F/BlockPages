import bcrypt from 'bcrypt';
import fc from 'fast-check';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearer, buildTestApp, createUser, TEST_PASSWORD, tokenFor } from '../helpers/app';
import { exposesCredentials } from '../helpers/assertions';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

const usernameArb = fc.string({ unit: 'grapheme-ascii', minLength: 4, maxLength: 20 });
const passwordArb = fc.string({ unit: 'grapheme-ascii', minLength: 8, maxLength: 60 });
const emailArb = fc.uuid().map((id) => `${id}@example.com`);

async function userCount(): Promise<number> {
  const { rows } = await ctx.pool.query<{ count: string }>('SELECT count(*) FROM users');
  return Number(rows[0]!.count);
}

function register(body: Record<string, unknown>) {
  return request(ctx.app).post('/api/auth/register').send(body);
}

function login(email: string, password: string) {
  return request(ctx.app).post('/api/auth/login').send({ email, password });
}

describe('registration', () => {
  // Feature: block-pages-backend, Property 1: Registration produces a pending general user
  it('creates a pending general user with a verifiable bcrypt hash', async () => {
    await fc.assert(
      fc.asyncProperty(usernameArb, emailArb, passwordArb, async (username, email, password) => {
        const res = await register({ username, email, password, role: 'super_admin', status: 'active' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ username, email, role: 'general_user', status: 'pending' });

        const { rows } = await ctx.pool.query('SELECT password_hash, role, status FROM users WHERE id = $1', [res.body.id]);
        const row = rows[0];
        expect(row.role).toBe('general_user');
        expect(row.status).toBe('pending');
        expect(row.password_hash).not.toBe(password);
        expect(row.password_hash).toMatch(/^\$2[aby]\$/);
        expect(await bcrypt.compare(password, row.password_hash)).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: block-pages-backend, Property 2: Registration rejects invalid fields and names the field
  it('rejects an invalid field with 400 and names it', async () => {
    const invalidArb = fc.oneof(
      fc.record({
        field: fc.constant('username'),
        value: fc.oneof(
          fc.string({ unit: 'grapheme-ascii', minLength: 0, maxLength: 3 }),
          fc.string({ unit: 'grapheme-ascii', minLength: 21, maxLength: 60 }),
        ),
      }),
      fc.record({ field: fc.constant('email'), value: fc.stringMatching(/^[a-z0-9 ]{0,30}$/) }),
      fc.record({
        field: fc.constant('password'),
        value: fc.string({ unit: 'grapheme-ascii', minLength: 0, maxLength: 7 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(usernameArb, emailArb, passwordArb, invalidArb, async (username, email, password, invalid) => {
        const before = await userCount();
        const body: Record<string, unknown> = { username, email, password, [invalid.field]: invalid.value };
        const res = await register(body);

        expect(res.status).toBe(400);
        expect(res.body.details).toEqual(
          expect.arrayContaining([expect.objectContaining({ field: invalid.field })]),
        );
        expect(await userCount()).toBe(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('reports a missing field', async () => {
    const res = await register({ username: 'valid-name' });
    expect(res.status).toBe(400);
    const fields = res.body.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['email', 'password']));
  });

  // Feature: block-pages-backend, Property 3: Email uniqueness ignores case
  it('rejects a duplicate email regardless of letter case', async () => {
    await fc.assert(
      fc.asyncProperty(
        emailArb,
        fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }),
        async (email, mask) => {
          expect((await register({ username: 'first-user', email, password: TEST_PASSWORD })).status).toBe(201);
          const before = await userCount();

          const variation = [...email].map((char, i) => (mask[i] ? char.toUpperCase() : char)).join('');
          const res = await register({ username: 'second-user', email: variation, password: TEST_PASSWORD });

          expect(res.status).toBe(409);
          expect(res.body.details).toEqual([{ field: 'email', rule: expect.any(String) }]);
          expect(await userCount()).toBe(before);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a password longer than bcrypt can use', async () => {
    const res = await register({ username: 'long-pass', email: 'long@example.com', password: 'x'.repeat(73) });
    expect(res.status).toBe(400);
    expect(res.body.details[0].field).toBe('password');
  });
});

describe('credential exposure', () => {
  // Feature: block-pages-backend, Property 4: User responses never expose credentials
  it('never returns a password or hash from any user endpoint', async () => {
    const admin = await createUser(ctx.pool, { role: 'super_admin' });
    const adminToken = tokenFor(ctx.env, admin);

    await fc.assert(
      fc.asyncProperty(usernameArb, emailArb, passwordArb, async (username, email, password) => {
        const registered = await register({ username, email, password });
        expect(exposesCredentials(registered.body)).toBe(false);

        const activated = await request(ctx.app)
          .post(`/api/users/${registered.body.id}/activate`)
          .set(bearer(adminToken));
        expect(exposesCredentials(activated.body)).toBe(false);

        const loggedIn = await login(email, password);
        expect(loggedIn.status).toBe(200);
        expect(exposesCredentials(loggedIn.body)).toBe(false);

        const me = await request(ctx.app).get('/api/auth/me').set(bearer(loggedIn.body.token));
        expect(exposesCredentials(me.body)).toBe(false);

        const list = await request(ctx.app).get('/api/users?limit=100').set(bearer(adminToken));
        expect(list.status).toBe(200);
        expect(exposesCredentials(list.body)).toBe(false);

        const edited = await request(ctx.app)
          .patch(`/api/users/${registered.body.id}`)
          .set(bearer(adminToken))
          .send({ username: 'renamed-user' });
        expect(exposesCredentials(edited.body)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('login', () => {
  // Feature: block-pages-backend, Property 5: Login token content and lifetime
  it('issues a 24 hour token carrying the user id and role', async () => {
    const roleArb = fc.constantFrom('general_user', 'super_admin') as fc.Arbitrary<'general_user' | 'super_admin'>;
    await fc.assert(
      fc.asyncProperty(roleArb, async (role) => {
        const user = await createUser(ctx.pool, { role });
        const res = await login(user.email, TEST_PASSWORD);

        expect(res.status).toBe(200);
        const payload = jwt.verify(res.body.token, ctx.env.JWT_SECRET) as jwt.JwtPayload;
        expect(payload.exp! - payload.iat!).toBe(86_400);
        expect(payload.sub).toBe(user.id);
        expect(payload.role).toBe(role);
        expect(res.body.user.id).toBe(user.id);
        expect(new Date(res.body.expiresAt).getTime()).toBe(payload.exp! * 1000);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('accepts the email in any letter case', async () => {
    const user = await createUser(ctx.pool);
    expect((await login(user.email.toUpperCase(), TEST_PASSWORD)).status).toBe(200);
  });

  // Feature: block-pages-backend, Property 6: Failed logins are indistinguishable
  it('answers unknown emails and wrong passwords identically', async () => {
    const known = await createUser(ctx.pool);
    await fc.assert(
      fc.asyncProperty(emailArb, passwordArb, async (unknownEmail, password) => {
        const unknown = await login(unknownEmail, password);
        const wrong = await login(known.email, `${password}-wrong`);

        expect(unknown.status).toBe(401);
        expect(wrong.status).toBe(401);
        expect(unknown.body).toEqual(wrong.body);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('answers a malformed email as a failed login too', async () => {
    const res = await login('not-an-email', 'whatever-password');
    expect(res.status).toBe(401);
  });
});

describe('token validation', () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

  function replaceChar(token: string, index: number): string {
    const original = token[index]!;
    const replacement = [...alphabet].find((c) => c !== original)!;
    return token.slice(0, index) + replacement + token.slice(index + 1);
  }

  // Feature: block-pages-backend, Property 7: Invalid tokens are rejected
  it('rejects every kind of damaged token with 401', async () => {
    const user = await createUser(ctx.pool);
    const valid = tokenFor(ctx.env, user);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(valid))).status).toBe(200);

    const [header, payload, signature] = valid.split('.') as [string, string, string];
    const mutationArb = fc.oneof(
      fc.constant(() => ''),
      fc.nat({ max: valid.length - 2 }).map((cut) => () => valid.slice(0, cut)),
      fc.nat({ max: header.length - 1 }).map((i) => () => replaceChar(valid, i)),
      fc.nat({ max: payload.length - 2 }).map((i) => () => replaceChar(valid, header.length + 1 + i)),
      // The last signature character carries padding bits, so avoid it.
      fc.nat({ max: signature.length - 2 }).map((i) => () => replaceChar(valid, header.length + payload.length + 2 + i)),
      fc.string({ minLength: 32, maxLength: 64 }).map((secret) => () => tokenFor({ ...ctx.env, JWT_SECRET: secret }, user)),
      fc.constant(() => tokenFor(ctx.env, user, { expiresIn: -10 })),
      fc.constant(() => jwt.sign({ role: user.role }, ctx.env.JWT_SECRET, { subject: user.id, algorithm: 'HS384' })),
    );

    await fc.assert(
      fc.asyncProperty(mutationArb, async (mutate) => {
        const token = mutate();
        const res = await request(ctx.app).get('/api/auth/me').set(token ? bearer(token) : {});
        expect(res.status).toBe(401);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a token whose subject is not a UUID', async () => {
    const token = jwt.sign({ role: 'super_admin' }, ctx.env.JWT_SECRET, { subject: "1' OR '1'='1" });
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });

  it('rejects an Authorization header that is not a bearer token', async () => {
    const res = await request(ctx.app).get('/api/auth/me').set('Authorization', 'Basic abc');
    expect(res.status).toBe(401);
  });
});

describe('auth edge cases', () => {
  it('answers a correct password on a pending account with 403', async () => {
    const user = await createUser(ctx.pool, { status: 'pending' });
    const res = await login(user.email, TEST_PASSWORD);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_PENDING');
  });

  it('answers a wrong password on a pending account with 401, not 403', async () => {
    const user = await createUser(ctx.pool, { status: 'pending' });
    expect((await login(user.email, 'wrong-password')).status).toBe(401);
  });

  it('rejects the token of a user who became pending', async () => {
    const user = await createUser(ctx.pool);
    const token = tokenFor(ctx.env, user);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(200);
    await ctx.pool.query(`UPDATE users SET status = 'pending' WHERE id = $1`, [user.id]);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });

  it('rejects the token of a deleted user', async () => {
    const user = await createUser(ctx.pool);
    const token = tokenFor(ctx.env, user);
    await ctx.pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });

  it('reads the role from the database, not from the token', async () => {
    const user = await createUser(ctx.pool, { role: 'general_user' });
    const forged = jwt.sign({ role: 'super_admin' }, ctx.env.JWT_SECRET, { subject: user.id });
    expect((await request(ctx.app).get('/api/users').set(bearer(forged))).status).toBe(403);

    await ctx.pool.query(`UPDATE users SET role = 'super_admin' WHERE id = $1`, [user.id]);
    const stale = tokenFor(ctx.env, { id: user.id, role: 'general_user' });
    expect((await request(ctx.app).get('/api/users').set(bearer(stale))).status).toBe(200);
  });

  it('answers the 11th failed login from one address with 429', async () => {
    const { app } = buildTestApp(ctx.pool, { LOGIN_RATE_LIMIT: '10' });
    const user = await createUser(ctx.pool);

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await request(app).post('/api/auth/login').send({ email: user.email, password: 'bad-password' });
      expect(res.status).toBe(401);
    }
    const blocked = await request(app).post('/api/auth/login').send({ email: user.email, password: 'bad-password' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
  });

  it('does not count successful logins against the limit', async () => {
    const { app } = buildTestApp(ctx.pool, { LOGIN_RATE_LIMIT: '3' });
    const user = await createUser(ctx.pool);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await request(app).post('/api/auth/login').send({ email: user.email, password: TEST_PASSWORD });
      expect(res.status).toBe(200);
    }
  });
});
