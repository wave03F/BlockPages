import bcrypt from 'bcrypt';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createPool } from './pool';
import { emailSchema, passwordSchema } from '../modules/auth/auth.service';
import { BlockService } from '../modules/blocks/blocks.service';
import { pagesRepo } from '../modules/pages/pages.repo';
import { UploadService } from '../modules/uploads/uploads.service';
import type { Role, Status, UserRow } from '../modules/users/users.repo';
import { usersRepo } from '../modules/users/users.repo';

/** Title that marks the sample page, so a second run can tell it already exists. */
export const SAMPLE_PAGE_TITLE = 'Welcome to Block Pages';

/** Arbitrary key for the advisory lock that serializes concurrent seed runs. */
const SEED_LOCK_KEY = 727_001;

const seedEnvSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(12),
  UPLOAD_DIR: z.string().min(1).default('./uploads'),
  SEED_ADMIN_EMAIL: emailSchema,
  SEED_ADMIN_PASSWORD: passwordSchema,
  SEED_USER_EMAIL: emailSchema,
  SEED_USER_PASSWORD: passwordSchema,
  SEED_USER2_EMAIL: emailSchema,
  SEED_USER2_PASSWORD: passwordSchema,
  SEED_PENDING_EMAIL: emailSchema,
  SEED_PENDING_PASSWORD: passwordSchema,
});

export type SeedEnv = z.infer<typeof seedEnvSchema>;

export function parseSeedEnv(source: Record<string, string | undefined>): SeedEnv {
  return seedEnvSchema.parse(source);
}

interface SeedAccount {
  username: string;
  email: string;
  password: string;
  role: Role;
  status: Status;
}

export interface SeedResult {
  createdUsers: string[];
  samplePageCreated: boolean;
}

// 1x1 transparent PNG, the image of the sample page.
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function accountsOf(env: SeedEnv): SeedAccount[] {
  return [
    { username: 'superadmin', email: env.SEED_ADMIN_EMAIL, password: env.SEED_ADMIN_PASSWORD, role: 'super_admin', status: 'active' },
    { username: 'alice_user', email: env.SEED_USER_EMAIL, password: env.SEED_USER_PASSWORD, role: 'general_user', status: 'active' },
    { username: 'bob_editor', email: env.SEED_USER2_EMAIL, password: env.SEED_USER2_PASSWORD, role: 'general_user', status: 'active' },
    { username: 'carol_pending', email: env.SEED_PENDING_EMAIL, password: env.SEED_PENDING_PASSWORD, role: 'general_user', status: 'pending' },
  ];
}

/** Inserts the account unless its email exists; an existing account is never touched (Req 27.4). */
async function insertAccount(pool: Pool, account: SeedAccount, cost: number): Promise<boolean> {
  const passwordHash = await bcrypt.hash(account.password, cost);
  const { rowCount } = await pool.query(
    `INSERT INTO users (username, email, password_hash, role, status)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (lower(email)) DO NOTHING`,
    [account.username, account.email, passwordHash, account.role, account.status],
  );
  return (rowCount ?? 0) > 0;
}

/** One page with a block of each type, shared with the second account as editor (Req 27.7). */
async function createSamplePage(pool: Pool, owner: UserRow, collaborator: UserRow, uploadDir: string): Promise<void> {
  const page = await pagesRepo.insert(pool, owner.id, SAMPLE_PAGE_TITLE);
  try {
    const access = { user: owner, page, role: 'owner' as const };
    const blocks = new BlockService(pool);
    const upload = await new UploadService(pool, uploadDir).store(access, {
      buffer: SAMPLE_PNG,
      mimetype: 'image/png',
      originalname: 'welcome.png',
      size: SAMPLE_PNG.length,
    });

    await blocks.create(access, { type: 'heading', data: { level: 1, text: 'Welcome to Block Pages' } });
    await blocks.create(access, { type: 'text', data: { text: 'This sample page has one block of every type.' } });
    await blocks.create(access, {
      type: 'post',
      data: { title: 'A first post', body: 'Posts record their author and creation date.', tags: ['welcome', 'sample'] },
    });
    await blocks.create(access, {
      type: 'image',
      data: { imageId: upload.id, alt: 'A single pixel', caption: 'Sample image' },
    });
    await blocks.create(access, {
      type: 'checklist',
      data: {
        items: [
          { text: 'Log in with a seeded account', done: true },
          { text: 'Try moving a block', done: false },
        ],
      },
    });
    const toggle = await blocks.create(access, { type: 'toggle', data: { title: 'Open me', collapsed: false } });
    await blocks.create(access, {
      type: 'text',
      data: { text: 'Toggles can hold other blocks.' },
      placement: { type: 'inside', referenceBlockId: toggle.id },
    });

    await pagesRepo.upsertShare(pool, page.id, collaborator.id, 'editor');
  } catch (error) {
    // Remove the half-built page so the next run starts the sample content again.
    await pagesRepo.delete(pool, page.id);
    throw error;
  }
}

/**
 * Creates the seed accounts and the sample page. Safe to run any number of
 * times: accounts are inserted with ON CONFLICT DO NOTHING and the sample page
 * only when the owner has none with the sample title.
 */
export async function runSeed(pool: Pool, env: SeedEnv): Promise<SeedResult> {
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);

    const result: SeedResult = { createdUsers: [], samplePageCreated: false };
    for (const account of accountsOf(env)) {
      if (await insertAccount(pool, account, env.BCRYPT_COST)) result.createdUsers.push(account.email);
    }

    const owner = await usersRepo.findByEmail(pool, env.SEED_USER_EMAIL);
    const collaborator = await usersRepo.findByEmail(pool, env.SEED_USER2_EMAIL);
    if (owner && collaborator) {
      const { rowCount } = await pool.query('SELECT 1 FROM pages WHERE owner_id = $1 AND title = $2', [
        owner.id,
        SAMPLE_PAGE_TITLE,
      ]);
      if ((rowCount ?? 0) === 0) {
        await createSamplePage(pool, owner, collaborator, env.UPLOAD_DIR);
        result.samplePageCreated = true;
      }
    }
    return result;
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]).catch(() => undefined);
    lock.release();
  }
}

async function main(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    console.error(`Invalid seed configuration:\n${problems.join('\n')}`);
    process.exit(1);
  }
  const pool = createPool(parsed.data.DATABASE_URL, 4);
  try {
    const result = await runSeed(pool, parsed.data);
    console.log(
      `Seed complete: ${result.createdUsers.length} account(s) created, sample page ${
        result.samplePageCreated ? 'created' : 'already present'
      }`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Seed failed', error);
    process.exit(1);
  });
}
