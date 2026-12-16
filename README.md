# Block Pages Backend

A Notion-style block-based content API. Users register, a Super Admin activates them, and active users create pages made of ordered, nestable blocks (heading, text, post, image, checklist, toggle). Pages can be shared with other users (`editor` or `viewer`) or published for anonymous read access.

Features: JWT authentication, role and share-based permissions, six validated block types, fractional-index ordering, move (including across pages), optimistic locking, soft delete with 7-day restore, per-block edit history, full-text search (Thai aware), image uploads, Server-Sent Events, Swagger UI, Docker Compose.

## Architecture

- **Runtime:** Node.js 22, TypeScript, Express 4.
- **Database:** PostgreSQL 16 through `pg` (plain SQL, no ORM). Migrations are SQL files applied by `node-pg-migrate` before the server starts listening.
- **Layers:** `routes` (HTTP and validation with zod) → `service` (rules, transactions) → `repo` (SQL). Cross-cutting code lives in `src/middleware` (authenticate, page permission, rate limit, error handler), `src/lib` (errors, ordering, block schemas, Thai segmentation) and `src/config` (validated environment).
- **Uploads:** image files on the file system under `UPLOAD_DIR`; metadata in the `uploads` table.
- **Notifications:** an in-process hub fans out Server-Sent Events. It supports a single API instance.
- **Errors:** every error has the shape `{ status, code, message, details? }`.

```
src/
  app.ts            Express app factory (no listen)
  server.ts         migrations, listen, purge job
  config/           environment validation
  db/               pool, migrate, seed, migrations/
  lib/              errors, ordering, blockSchemas, thai, pagination
  middleware/       authenticate, pagePermission, rateLimit, validate, errorHandler
  modules/          auth, users, pages, blocks, uploads, search, notifications, docs
test/               property tests, scenarios, integration tests
scripts/            compose smoke test, deployment verification
```

## Database schema

Defined in `src/db/migrations/001_init.sql`.

| Table | Purpose and key columns |
|---|---|
| `users` | `id`, `username` (4 to 20), `email` (unique on `lower(email)`), `password_hash` (bcrypt), `role` (`super_admin`, `general_user`), `status` (`pending`, `active`) |
| `pages` | `id`, `owner_id` → users (cascade), `title`, `is_published`, `updated_at` |
| `page_shares` | `(page_id, user_id)` primary key, `role` (`editor`, `viewer`); cascades from page and user |
| `blocks` | `id`, `page_id`, `parent_id` (self reference), `type`, `data` (jsonb), `position_key` (`COLLATE "C"`), `version`, `search_text`, generated `search_tsv` (GIN index), `deleted_at`, `deleted_by`, `deletion_batch_id` |
| `block_history` | append-only: `block_id`, `editor_id`, `editor_username`, `kind` (`create`, `update`, `move`, `delete`, `restore`), `data_before`, `data_after`, `version_after` |
| `uploads` | `id`, `page_id`, `uploader_id`, `stored_name`, `content_type` (jpeg, png, webp), `size_bytes` (at most 5 MB) |

Sibling order is guarded by a unique index on `(page_id, COALESCE(parent_id, zero-uuid), position_key)`, which includes soft-deleted rows.

## Technical decisions

**Ordering.** Each block has a `position_key`, a fractional-index string (the `fractional-indexing` library) compared with the `C` collation, so byte order equals sort order. Inserting or moving a block computes one new key between its two neighbours and writes one row. No sibling is renumbered. Neighbour lookup includes soft-deleted siblings, so a restored block never collides. If a key grows beyond 64 characters, the siblings are rebalanced with fresh keys in one transaction. A unique-violation (`23505`) from concurrent inserts is retried.

**Locking.** Updates and moves use optimistic locking. Each block has an integer `version`, starting at 1. The client sends the version it read; the server runs `SELECT ... FOR UPDATE`, then `UPDATE ... WHERE version = $n`. A mismatch returns `409` with the current block. A missing version returns `428`. When two requests race with the same version, exactly one wins. Structural operations that touch a parent lock the parent row first, and cross-page moves lock in a fixed order to avoid deadlocks.

**Soft delete.** `DELETE /blocks/:id` marks the block and its whole subtree with `deleted_at` and a shared `deletion_batch_id`, and raises the version. Deleted blocks are excluded from the page tree, search and public view. `POST /blocks/:id/restore` restores the batch within 7 days (`410` after that, `409` if the parent is still deleted). An hourly job removes blocks deleted more than 7 days ago. History rows are kept until the block is purged. Deleting a page or a user is a hard delete by cascade.

## Run locally

Requirements: Node.js 22 and a PostgreSQL 16 server.

```bash
cp .env.example .env        # then edit DATABASE_URL, JWT_SECRET and the SEED_* passwords
createdb blockpages         # or any database named in DATABASE_URL
npm ci
npm run migrate
npm run seed
npm run dev                 # http://localhost:3000/api/health
```

Production style: `npm run build && npm start`.

## Run with Docker Compose

```bash
cp .env.example .env        # set JWT_SECRET, POSTGRES_PASSWORD and the SEED_* passwords
docker compose up --build
```

The `db` service must report healthy before `api` starts. The API container runs the migrations, the idempotent seed, then the server. Data lives in the named volumes `pgdata` and `uploads`. The API is on `http://localhost:3000/api`, documentation on `http://localhost:3000/api/docs`. `npm run smoke:compose` starts the stack, logs in with each seeded account and tears it down.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `NODE_ENV` | `development`, `production` or `test` | `development` |
| `PORT` | HTTP port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string (required) | none |
| `JWT_SECRET` | HS256 signing key, at least 32 characters (required) | none |
| `JWT_EXPIRES_IN` | Token lifetime | `24h` |
| `BCRYPT_COST` | bcrypt cost factor | `12` |
| `CORS_ORIGINS` | Comma-separated list of allowed browser origins | none |
| `UPLOAD_DIR` | Directory for uploaded images | `./uploads` |
| `ENABLE_SSE` | Enable Server-Sent Events | `true` |
| `SSE_HEARTBEAT_MS` | Event stream heartbeat in ms (at most 30000) | `25000` |
| `LOGIN_RATE_LIMIT` | Failed logins per address per 15 minutes before `429` | `10` |
| `LOG_LEVEL` | pino log level | `info` |
| `TRUST_PROXY` | Set `true` behind a reverse proxy or load balancer so rate limiting sees the real client address | `false` |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | Super Admin seed account | none |
| `SEED_USER_EMAIL`, `SEED_USER_PASSWORD` | Active General User seed account | none |
| `SEED_USER2_EMAIL`, `SEED_USER2_PASSWORD` | Second active user, receives the sample page share | none |
| `SEED_PENDING_EMAIL`, `SEED_PENDING_PASSWORD` | Pending General User, for testing activation | none |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Database container settings (Compose only) | none |
| `TEST_DATABASE_URL` | Server where tests create throwaway databases (tests only) | `postgres://postgres:postgres@localhost:5432/postgres` |

The server exits at startup with a message if a required variable is missing or invalid. Check `.env.example` for the full list. Never commit `.env`.

## Tests

```bash
export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
npm test            # vitest run: property tests (fast-check), scenarios, integration
npm run typecheck   # tsc --noEmit
npm run build
```

`TEST_DATABASE_URL` must point to a server whose role may `CREATE DATABASE`. Each test file creates and drops its own database, so no existing data is touched. On Windows PowerShell use `$env:TEST_DATABASE_URL = "postgres://..."`. The full suite takes a few minutes.

CI (`.github/workflows/ci.yml`) runs `npm ci`, `tsc`, the build and `npm test` against a PostgreSQL service container.

## API usage examples

```bash
API=http://localhost:3000/api

# Register (the account is pending until a Super Admin activates it)
curl -X POST $API/auth/register -H 'Content-Type: application/json' \
  -d '{"username":"carol","email":"carol@example.com","password":"a-long-password"}'

# Log in with a seeded account and keep the token
TOKEN=$(curl -s -X POST $API/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"ChangeMe-User-1"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

# Create a page
curl -X POST $API/pages -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"My page"}'
PAGE=<id from the response>

# Add a heading block, then a text block after it
curl -X POST $API/pages/$PAGE/blocks -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"heading","data":{"level":1,"text":"Project plan"}}'
curl -X POST $API/pages/$PAGE/blocks -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"text","data":{"text":"Hello"},"placement":{"type":"top"}}'

# Read the page with its block tree
curl $API/pages/$PAGE -H "Authorization: Bearer $TOKEN"

# Update a block (send the version you read; a stale version gives 409)
curl -X PATCH $API/blocks/$BLOCK -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"version":1,"data":{"text":"Hello again"}}'

# Move a block to the top
curl -X POST $API/blocks/$BLOCK/move -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"version":2,"placement":{"type":"top"}}'

# Delete, then restore within 7 days
curl -X DELETE $API/blocks/$BLOCK -H "Authorization: Bearer $TOKEN"
curl -X POST $API/blocks/$BLOCK/restore -H "Authorization: Bearer $TOKEN"

# Share with another user, publish, search
curl -X PUT $API/pages/$PAGE/shares/$USER_ID -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"role":"viewer"}'
curl -X PUT $API/pages/$PAGE/publish -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"published":true}'
curl "$API/search?q=plan" -H "Authorization: Bearer $TOKEN"
curl $API/public/pages/$PAGE
```

All endpoints, request bodies for the six block types and error codes are in Swagger UI at `/api/docs` and in `openapi.yaml`.

## Deployment

`render.yaml` is a Render Blueprint: a Docker web service, a managed PostgreSQL database, and a persistent disk mounted at `UPLOAD_DIR` (`/data/uploads`). The container command runs migrations, the seed and the server. Secrets (`JWT_SECRET`, `CORS_ORIGINS`, `SEED_*`) use `sync: false`, so you enter them in the Render dashboard. Render provides HTTPS and sits behind a proxy, so `TRUST_PROXY=true` makes Express trust one proxy hop (`app.set('trust proxy', 1)`). Without it, rate limiting would see the proxy address instead of the client. Persistent disks need a paid instance type, and the disk is mounted for a single instance only. The disk mount may be owned by root; if uploads fail with a permission error, check the disk ownership for the `node` user the image runs as.

After deploying, verify it:

```bash
SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... SEED_USER_EMAIL=... SEED_USER_PASSWORD=... \
  npm run verify:deployment -- https://your-service.onrender.com
```

Fill in `SUBMISSION.md` with the repository link, base URL and accounts at delivery.

## Assumptions

- Tokens are JWTs with a 24-hour lifetime.
- Pagination defaults to 20 items per page, with a maximum of 100.
- A toggle at the top level of a page has nesting level 1. A toggle directly inside another toggle is one level deeper. The maximum is 3.
- A page has exactly one owner (its creator). Ownership transfer is out of scope.
- Images are stored on the file system or a mounted volume. Object storage is out of scope.
- Real-time notifications use Server-Sent Events from a single API instance.
- Newly registered users are `pending` and cannot log in until a Super Admin activates them.
- Seed passwords come from environment variables. The sample values in `.env.example` are for local use only.
