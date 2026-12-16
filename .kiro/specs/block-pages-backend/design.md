# Design Document

## Overview

Block Pages is a Notion-style backend: users own pages, pages contain a tree of typed blocks, and pages can be shared with other users or published to anonymous readers. This document describes the design of the REST API that satisfies `requirements.md`.

### Technology choices

| Concern | Choice | Rationale |
|---|---|---|
| Runtime / HTTP | Node.js 20 LTS, Express 4, TypeScript | Required by the brief. TypeScript makes the block payload types explicit. |
| Database | PostgreSQL 16 | Row-level locking, `COLLATE "C"`, recursive CTEs, partial unique indexes, GIN full-text indexes, JSONB. All are used below. |
| DB access | `pg` driver with hand-written parameterized SQL, `node-pg-migrate` for migrations | Move, restore and search rely on recursive CTEs and conditional updates. A thin SQL layer keeps them visible and avoids ORM surprises (Req 20.2, 21.2). |
| Validation | `zod` | One schema per block type, shared by create and update (Req 11, 20.1). |
| Auth | `jsonwebtoken` (HS256), `bcrypt` (cost 12) | Req 1.6, 2.1. |
| Uploads | `multer` (memory storage, 5 MB limit) and `file-type` | Content-signature sniffing (Req 12.4). |
| Fractional keys | `fractional-indexing` (base62 keys) | Maintained implementation of the Figma/Rocicorp approach. Avoids writing the key algorithm from scratch. Keys are ASCII and sort correctly under a byte-wise collation (Req 14.9). |
| Hardening | `helmet`, `cors` with allow-list, `express-rate-limit` | Req 20.9, 28.6. |
| Logging | `pino` | Structured server-side logs for 500 errors (Req 20.3). |
| Docs | `swagger-ui-express` serving `openapi.yaml` | Req 23. |
| Tests | `vitest`, `supertest`, `fast-check`, real PostgreSQL via Docker/Testcontainers | Req 24. |

### Key design decisions

1. **Layered architecture**: routes, controllers, services, repositories. Permission checks live in one middleware and one service function so no route can skip them (Req 4.1, 4.11).
2. **Fractional position keys** stored per block. A move writes one row (Req 14.5).
3. **Optimistic locking through a conditional `UPDATE ... WHERE version = $n`**, a single atomic statement (Req 15.4, 15.5).
4. **Soft delete with a `deletion_batch_id`**. Restoring undoes exactly the set of blocks deleted by one delete action (Req 17.4).
5. **Search text is denormalized** into `blocks.search_text` at write time and indexed with a generated `tsvector`. Thai text is word-segmented in the application before it is indexed or queried (Req 19.4, 19.11).
6. **Permission filtering is part of the SQL**, for page lists and search, so unauthorized rows are never loaded (Req 19.12).
7. **SSE with an in-process hub**. This is enough for a single API instance. The hub sits behind an interface so a PostgreSQL `LISTEN/NOTIFY` implementation can replace it later.

### Assumptions carried over from the requirements

JWT with 24 h lifetime. Pagination default 20, max 100. Toggle nesting max 3. One owner per page. Images stored on a mounted volume. SSE for notifications.

Additional design-level assumptions:

- Block version is sent in the JSON body field `version` for PATCH and move requests.
- Image upload is scoped to a page (`POST /api/pages/:pageId/uploads`) because Req 12.1 requires edit permission, which only exists relative to a page.
- Block text is stored as plain text and is not HTML-escaped in storage. The API returns `application/json` with `X-Content-Type-Options: nosniff`, and the documentation states that clients must treat all text as plain text (Req 20.8).
- JWTs carry `sub` (user id) and `role`. The role in the token is informational only. The authoritative role and status come from the database on every request (Req 2.7).

## Architecture

### Component view

```mermaid
flowchart LR
    Client[HTTP client / browser] -->|REST + SSE| MW

    subgraph API[Express API]
        MW[Middleware chain<br/>helmet, cors, json 1MB, requestId, rate limit]
        AUTH[authenticate middleware]
        GUARD[Permission_Guard]
        VAL[zod validation]
        RT[Routes / Controllers]
        SVC[Services<br/>Auth, User, Page, Block, Ordering,<br/>Upload, Search, Notification]
        REPO[Repositories - parameterized SQL]
        HUB[SSE Hub]
        JOB[Purge job - setInterval / node-cron]
        ERR[Error handler]
    end

    MW --> AUTH --> GUARD --> VAL --> RT --> SVC --> REPO
    SVC --> HUB
    REPO --> DB[(PostgreSQL)]
    SVC --> FS[(Upload volume)]
    JOB --> REPO
    RT --> ERR
```

### Source layout

```
src/
  app.ts                 # builds the Express app (used by tests)
  server.ts              # runs migrations, starts listening, starts purge job
  config/env.ts          # reads and validates environment variables (zod)
  db/
    pool.ts              # pg Pool, withTransaction(fn)
    migrations/          # node-pg-migrate files
    seed.ts              # idempotent Seed_Script
  middleware/
    authenticate.ts      # JWT -> user row from DB
    requireRole.ts       # super admin guard
    pagePermission.ts    # resolves page + effective role, attaches req.access
    validate.ts          # zod wrapper
    rateLimit.ts
    errorHandler.ts
  modules/
    auth/ users/ pages/ blocks/ uploads/ search/ notifications/ public/
  lib/
    ordering.ts          # wraps fractional-indexing, rebalance
    blockSchemas.ts      # zod schemas per block type
    thai.ts              # Intl.Segmenter-based tokenizer
    errors.ts            # AppError hierarchy
    pagination.ts
  openapi.yaml
```

### Request pipeline

1. `helmet`, `cors` (allow-list from `CORS_ORIGINS`), `express.json({ limit: '1mb' })`. A JSON parse failure maps to 400 (Req 20.4, 20.6).
2. Route-level `authenticate`. The middleware verifies the JWT, then loads the user by id. It returns 401 if the user is missing or `pending` (Req 2.5 to 2.7).
3. `param` validation. Every `:id` is checked as a UUID, otherwise 400 (Req 20.5).
4. `pagePermission` resolves the target page and the requester's effective role. For `/blocks/:blockId` routes it first resolves block to page (Req 4.9).
5. `validate(schema)` for body and query.
6. Controller calls a service. Services open transactions through `withTransaction`.
7. The central `errorHandler` renders `AppError`s as JSON and everything else as a generic 500 (Req 20.1, 20.3).

### Effective role resolution

```mermaid
flowchart TD
    A[user, page] --> B{user.role == super_admin?}
    B -- yes --> ADMIN[admin: read, edit, share, publish, delete]
    B -- no --> C{page.owner_id == user.id?}
    C -- yes --> OWNER[owner: read, edit, share, publish, delete]
    C -- no --> D{row in page_shares?}
    D -- editor --> ED[editor: read, edit]
    D -- viewer --> VW[viewer: read]
    D -- none --> NONE[none: respond 404]
```

Capability matrix, implemented as a constant lookup table in `permissions.ts`:

| Role | read | edit | share | publish | delete page |
|---|---|---|---|---|---|
| admin | yes | yes | yes | yes | yes |
| owner | yes | yes | yes | yes | yes |
| editor | yes | yes | no | no | no |
| viewer | yes | no | no | no | no |
| none | no | no | no | no | no |

`authorize(role, capability)` throws `NotFound` when the role is `none` (the page's existence is not disclosed, Req 4.6) and `Forbidden` when the role lacks the capability (Req 4.7).

### Move request sequence

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Guard
    participant B as BlockService
    participant DB as PostgreSQL
    participant H as SSE Hub
    C->>G: POST /blocks/:id/move {version, targetPageId, placement}
    G->>DB: resolve block -> source page; check edit on source
    G->>DB: check edit on target page
    G->>B: move(...)
    B->>DB: BEGIN
    B->>DB: SELECT block FOR UPDATE (version check)
    B->>DB: load reference block / parent, siblings keys
    B->>DB: recursive CTE: ancestors, subtree (cycle + depth checks)
    B->>DB: generate key; UPDATE moved block; UPDATE subtree page_id if page changed
    B->>DB: INSERT block_history(kind=move)
    B->>DB: UPDATE pages.updated_at (affected pages)
    B->>DB: COMMIT
    B->>H: publish(pageId, event)
    B-->>C: 200 block
```

## Components and Interfaces

### REST API surface

All paths are under `/api`. `Auth` column: `-` public, `T` token required, `T/-` optional.

| Method and path | Auth | Purpose | Requirements |
|---|---|---|---|
| `POST /auth/register` | - | Register, status `pending` | 1 |
| `POST /auth/login` | - | Returns `{ token, expiresAt, user }` | 2 |
| `GET /auth/me` | T | Current user | 2 |
| `GET /users` | T, admin | List users, `?status=&page=&limit=` | 3.1, 3.2 |
| `PATCH /users/:id` | T, admin | Edit user | 3.4 |
| `POST /users/:id/activate` | T, admin | Activate | 3.3 |
| `DELETE /users/:id` | T, admin | Delete user and owned pages | 3.5 to 3.7 |
| `POST /pages` | T | Create page | 5 |
| `GET /pages` | T | List accessible pages | 6 |
| `GET /pages/:pageId` | T | Page with block tree | 7 |
| `PATCH /pages/:pageId` | T | Rename | 8.1 |
| `DELETE /pages/:pageId` | T | Delete page | 9 |
| `GET /pages/:pageId/shares` | T | Sharing list | 8.10 |
| `PUT /pages/:pageId/shares/:userId` | T | Grant or update `{ role }` | 8.2 |
| `DELETE /pages/:pageId/shares/:userId` | T | Revoke | 8.3 |
| `PUT /pages/:pageId/publish` | T | `{ published: boolean }` | 8.6 |
| `GET /public/pages/:pageId` | - | Published page, read-only | 10 |
| `POST /pages/:pageId/blocks` | T | Create block with placement | 13 |
| `GET /pages/:pageId/blocks/deleted` | T | Deleted blocks in restore window | 17.10 |
| `GET /blocks/:blockId` | T | Single block | 4.9 |
| `PATCH /blocks/:blockId` | T | Update with `version` | 15 |
| `POST /blocks/:blockId/move` | T | Move | 16 |
| `DELETE /blocks/:blockId` | T | Soft delete subtree | 17.1 |
| `POST /blocks/:blockId/restore` | T | Restore | 17.4 |
| `GET /blocks/:blockId/history` | T | Edit history | 18.3 |
| `POST /pages/:pageId/uploads` | T | Upload image | 12 |
| `GET /uploads/:uploadId` | T/- | Serve image | 12.7, 12.8 |
| `GET /search` | T | `?q=&pageId=&page=&limit=` | 19 |
| `GET /pages/:pageId/events` | T | SSE stream | 22 |
| `GET /health` | - | DB reachability | 25.6 |
| `GET /docs` | - | Swagger UI | 23 |

Error status codes per endpoint are listed in `openapi.yaml`. They are derived from the requirements and are not repeated here.

### Core interfaces (TypeScript)

```ts
type Role = 'super_admin' | 'general_user';
type Status = 'pending' | 'active';
type PageRole = 'admin' | 'owner' | 'editor' | 'viewer';
type BlockType = 'heading' | 'text' | 'post' | 'image' | 'checklist' | 'toggle';

type Placement =
  | { type: 'top' }
  | { type: 'after'; referenceBlockId: string }
  | { type: 'inside'; referenceBlockId: string };   // reference must be a toggle

interface BlockDataByType {
  heading:   { level: 1 | 2 | 3; text: string };                     // text <= 200
  text:      { text: string };                                       // <= 10000
  post:      { title: string; body: string; tags: string[];          // tags <= 5
               authorName: string; createdAt: string };              // server-set
  image:     { imageId: string; url: string; alt: string; caption: string };
  checklist: { items: { text: string; done: boolean }[] };           // <= 50
  toggle:    { title: string; collapsed: boolean };
}

interface BlockDTO {
  id: string; pageId: string; parentId: string | null;
  type: BlockType; data: unknown; version: number;
  positionKey: string; children?: BlockDTO[];
  createdAt: string; updatedAt: string;
}

interface AccessContext { user: UserRow; page: PageRow; role: PageRole | 'none'; }
```

### Services

**AuthService**
- `register({ username, email, password })`: validates (username 4 to 20, email syntax, password >= 8), lowercases the email for lookup, hashes with bcrypt, inserts with `role='general_user'`, `status='pending'`. A unique violation on `lower(email)` (SQLSTATE `23505`) maps to 409 with field `email` (Req 1.4, 1.8).
- `login({ email, password })`: loads user by `lower(email)`. When the user is absent, a bcrypt compare against a fixed dummy hash is still executed so response time does not reveal whether the email exists. The password is checked before the status. A wrong password and an unknown email return the same 401. A correct password with a `pending` status returns 403 (Req 2.2, 2.3).
- `verifyToken(token)`: checks the signature and expiry, then loads the user row. The `pending` and missing-user cases return 401 (Req 2.5 to 2.7).
- A DTO mapper (`toPublicUser`) is the only way a user row leaves the service layer, so `password_hash` cannot appear in a response (Req 1.7).

**UserService**
- Admin-only list with a status filter, activation, edit, delete.
- Delete runs in a transaction. Foreign keys do the cascade: `pages.owner_id ON DELETE CASCADE`, `page_shares.user_id ON DELETE CASCADE`. `block_history.editor_id` is `ON DELETE SET NULL` and the denormalized `editor_username` is kept (Req 3.6, 3.7, 18.7). Self-delete or self-deactivate returns 400 (Req 3.9).

**PageService**
- `list(user, {page, limit})`: a single query that computes the requester's role per page, applies visibility in SQL, and orders by `updated_at DESC, id DESC`. A second `COUNT(*)` query provides `total` (Req 6).
- `getWithTree(access)`: two queries regardless of block count. One loads the page and one loads all non-deleted blocks, ordered by `parent_id, position_key COLLATE "C"`. The tree is assembled in memory with a `Map<parentId, BlockDTO[]>` (Req 7.6).
- `publicGet(pageId)`: same tree builder with a `published = true` predicate. It returns a dedicated `PublicPageDTO` with no sharing list, no history and no collaborator email addresses (Req 10).
- `share`, `unshare`, `setPublished`. On `unshare` and on page delete the service calls `hub.closeUser(pageId, userId)` or `hub.closePage(pageId)` after commit (Req 22.5).

**OrderingService** (`lib/ordering.ts`)

```ts
generateBetween(a: string | null, b: string | null): string   // fractional-indexing.generateKeyBetween
generateN(a: string | null, b: string | null, n: number): string[]
needsRebalance(key: string): boolean                           // key.length > 64
rebalance(client, pageId, parentId): Promise<void>             // regenerate keys for all siblings
```

Neighbor lookup for a placement, always inside the transaction and always excluding soft-deleted siblings:

| Placement | `a` (lower key) | `b` (upper key) |
|---|---|---|
| `top` | `null` | key of first top-level sibling |
| `after X` | key of X | key of next sibling after X under X's parent, or `null` |
| `inside T` | `null` | key of first child of T |
| omitted (create only) | key of last top-level sibling | `null` |

Soft-deleted siblings keep their `position_key` and count in the unique index. **Neighbors are therefore chosen among all rows under the parent, deleted or not.** This keeps a new key from colliding with the reserved key of a deleted block. A deleted neighbor only narrows the gap between keys and never changes the visible order. The reference block of a placement must itself be non-deleted.

**BlockService**
- `create(access, { type, data, placement })`
- `update(access, blockId, { data, version })`
- `move(userCtx, blockId, { version, targetPageId?, placement })`
- `softDelete(access, blockId)`
- `restore(access, blockId)`
- `listDeleted(access)`
- `history(access, blockId, {page, limit})`

Each mutating method performs, in one transaction: lock and read, validate, write, write `block_history`, touch `pages.updated_at`. After commit it publishes an SSE event (Req 18.1, 21.6).

**UploadService**: described under Image uploads. **SearchService**: described under Full-text search. **NotificationService**: described under SSE.

## Data Models

### Entity relationship

```mermaid
erDiagram
    users ||--o{ pages : owns
    users ||--o{ page_shares : "has access via"
    pages ||--o{ page_shares : "shared with"
    pages ||--o{ blocks : contains
    blocks ||--o{ blocks : "parent of"
    blocks ||--o{ block_history : "has"
    users ||--o{ block_history : "edited by (nullable)"
    users ||--o{ uploads : uploaded
    pages ||--o{ uploads : "scoped to"
```

### PostgreSQL schema (migration `001_init`)

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;          -- gen_random_uuid()

CREATE TYPE user_role   AS ENUM ('super_admin', 'general_user');
CREATE TYPE user_status AS ENUM ('pending', 'active');
CREATE TYPE share_role  AS ENUM ('editor', 'viewer');
CREATE TYPE block_type  AS ENUM ('heading','text','post','image','checklist','toggle');
CREATE TYPE change_kind AS ENUM ('create','update','move','delete','restore');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username      varchar(20)  NOT NULL CHECK (char_length(username) BETWEEN 4 AND 20),
  email         varchar(320) NOT NULL,
  password_hash varchar(100) NOT NULL,
  role          user_role    NOT NULL DEFAULT 'general_user',
  status        user_status  NOT NULL DEFAULT 'pending',
  created_at    timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));          -- Req 1.8

CREATE TABLE pages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       varchar(200) NOT NULL CHECK (char_length(title) >= 1),
  is_published boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pages_owner_idx   ON pages (owner_id);
CREATE INDEX pages_updated_idx ON pages (updated_at DESC, id DESC);

CREATE TABLE page_shares (
  page_id    uuid       NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  user_id    uuid       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       share_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX page_shares_user_idx ON page_shares (user_id);

CREATE TABLE uploads (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id      uuid REFERENCES pages(id) ON DELETE SET NULL,
  uploader_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  stored_name  varchar(80) NOT NULL UNIQUE,      -- server-generated: <uuid>.<ext>
  content_type varchar(50) NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
  size_bytes   integer     NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE blocks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id            uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  parent_id          uuid REFERENCES blocks(id) ON DELETE CASCADE,
  type               block_type NOT NULL,
  data               jsonb NOT NULL,
  position_key       varchar(128) COLLATE "C" NOT NULL,          -- Req 14.9
  version            integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  search_text        text NOT NULL DEFAULT '',
  search_tsv         tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  deleted_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  deletion_batch_id  uuid,
  CHECK ((deleted_at IS NULL) = (deletion_batch_id IS NULL))
);

-- Sibling order lookups (Req 21.4)
CREATE INDEX blocks_page_parent_pos_idx ON blocks (page_id, parent_id, position_key);

-- Uniqueness of keys among siblings (Req 14.1). COALESCE handles NULL parent.
CREATE UNIQUE INDEX blocks_sibling_key_uq
  ON blocks (page_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), position_key);

CREATE INDEX blocks_search_gin_idx ON blocks USING GIN (search_tsv);
CREATE INDEX blocks_deleted_idx    ON blocks (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX blocks_batch_idx      ON blocks (deletion_batch_id) WHERE deletion_batch_id IS NOT NULL;
CREATE INDEX blocks_image_idx      ON blocks ((data->>'imageId')) WHERE type = 'image';

CREATE TABLE block_history (
  id              bigserial PRIMARY KEY,
  block_id        uuid NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  page_id         uuid NOT NULL,                      -- page at the time of the change
  editor_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  editor_username varchar(20) NOT NULL,               -- retained after user deletion (Req 18.7)
  kind            change_kind NOT NULL,
  data_before     jsonb,                              -- NULL for create
  data_after      jsonb,                              -- NULL for delete
  version_after   integer NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX block_history_block_idx ON block_history (block_id, created_at DESC, id DESC);
```

Notes on the schema:

- **The sibling unique index includes soft-deleted rows.** A deleted block keeps its `position_key`. This gives it a reserved slot, so a restore usually succeeds at the original key (Req 17.5). The generator reads deleted siblings as neighbors, so new keys never land on a reserved one.
- **Cascade on `parent_id`** is only a safety net for page and purge deletes. Application code never deletes a parent without its subtree.
- **`block_history ON DELETE CASCADE`** on `block_id` makes the purge job also remove the history (Req 17.9). Page deletion removes history through the block cascade (Req 9.1).
- **`block_history.page_id`** records where the block was when the change occurred. It has no foreign key so a later page delete does not need it, and it supports the move record (Req 16.10).
- For `move` entries `data_before` and `data_after` hold `{ pageId, parentId, positionKey }`. For all other kinds they hold the block `data` payload.
- **No history write path exists.** No route performs `PUT`, `PATCH` or `DELETE` on history (Req 18.8). Hardening option documented in the README: use a separate database role for the API with only `SELECT, INSERT` on `block_history`. The cascades and the purge job then need a role with delete rights, so this split is optional and not part of the baseline.
- `search_text` is computed by the application so Thai segmentation, which PostgreSQL cannot do natively, is applied once at write time.

### Block payloads and validation

`lib/blockSchemas.ts` holds one strict zod schema per type. Unknown keys are rejected (`.strict()`), except that the `post` schema accepts and discards `authorName` and `createdAt` if a client sends them. The service then fills in the server-owned values (Req 11.10).

| Type | Client-supplied fields | Rules | Server-set |
|---|---|---|---|
| heading | `level`, `text` | `level` integer 1..3, `text` <= 200 | |
| text | `text` | <= 10,000 | |
| post | `title`, `body`, `tags` | `title` non-empty after trim, `tags` array <= 5 | `authorName` = requester username, `createdAt` = now, both preserved on update (Req 11.9, 11.11) |
| image | `imageId`, `alt`, `caption` | `imageId` must exist in `uploads` and the upload must be usable on this page (see below) | `url` derived from `imageId` (Req 11.12, 12.6) |
| checklist | `items[]` | <= 50 items, each `{ text: string, done: boolean }` | |
| toggle | `title`, `collapsed` | `collapsed` boolean | children are rows with `parent_id` |

Validation failures return `{ field, rule }` details with the zod path as the field name (Req 11.20).

**Image reference rule.** An image block may reference an upload when the upload exists. It need not have been uploaded to the same page, so that a block moved across pages stays valid. The URL is never accepted from the client. The server computes `/api/uploads/<imageId>` from `imageId`, so an arbitrary external URL can never be stored (Req 11.12, 12.6).

**Type immutability.** `PATCH` accepts only `data` and `version`. A `type` key in the body returns 400 (Req 11.3).

### Search text extraction

```ts
function extractSearchText(type, data): string {
  switch (type) {
    case 'heading':   return data.text;
    case 'text':      return data.text;
    case 'post':      return [data.title, data.body, ...data.tags].join(' ');
    case 'image':     return [data.alt, data.caption].join(' ');
    case 'checklist': return data.items.map(i => i.text).join(' ');
    case 'toggle':    return data.title;
  }
}
// stored value = thaiSegment(extractSearchText(...))
```

`thaiSegment` uses `Intl.Segmenter('th', { granularity: 'word' })` and joins word-like segments with spaces. Non-Thai text passes through unchanged because the segmenter treats Latin words as words too. The same function processes the user query, so both sides tokenize identically (Req 19.11). The text configuration is `simple`, which means no stemming and no stop words. This is deliberate: it behaves the same for mixed Thai and English content.

### Ordering and move algorithm

**Key generation.** `generateKeyBetween(a, b)` from `fractional-indexing` returns a base62 string strictly between `a` and `b` (`null` means open end). Keys use only `0-9A-Za-z`, whose ASCII order matches `COLLATE "C"` (Req 14.2 to 14.4, 14.9).

**Insert** (create, or the position half of a move):

1. Lock the parent: `SELECT id FROM blocks WHERE id = $parent FOR UPDATE` for a toggle parent, or `SELECT id FROM pages WHERE id = $page FOR UPDATE` for the top level. This serializes concurrent inserts under the same parent, which prevents most key collisions outright.
2. Resolve neighbors `a`, `b` from the placement table.
3. `key = generateBetween(a, b)`.
4. `INSERT` or `UPDATE`. On `23505` from `blocks_sibling_key_uq` (a race that escaped the lock, for example a restore), recompute neighbors and retry up to 3 times (Req 14.7).
5. If `key.length > 64`, call `rebalance` in the same transaction (Req 14.8).

**Rebalance.** Reads all siblings under the parent in key order (including deleted ones, so restore keeps the relative order) and generates `n` fresh keys with `generateNKeysBetween(null, null, n)`. PostgreSQL checks a non-deferrable unique index row by row, so a bulk rewrite can fail on a transient duplicate. Rebalance therefore runs two statements in one transaction. Statement 1 sets every sibling to the temporary key `'~' || id::text` (`~` sorts above all base62 characters and ids are unique). Statement 2 writes the final keys with `UPDATE ... FROM (VALUES ...)`. Rebalance is rare, because a key longer than 64 characters needs many repeated inserts at the same spot. It rewrites the keys of other blocks, which Req 14.8 allows as an exception to Req 14.5.

**Move** (`BlockService.move`), all inside one transaction:

1. `SELECT ... FROM blocks WHERE id = $id FOR UPDATE`. Not found or deleted returns 404 (Req 16.9). Compare `version` with the submitted one. A mismatch returns 409 with the current block (Req 15.9).
2. Resolve the target: the page (`targetPageId` or the current page), the new parent, and the neighbors from the placement.
   - Reference block deleted or missing in the target page returns 404. Reference equal to the moved block returns 422 (Req 16.6).
   - `inside` with a non-toggle reference, or any parent that is not a toggle, returns 400 (Req 16.7).
3. **Cycle check.** Load the ancestor chain of the target parent with a recursive CTE. If the moved block id appears in it, or the target parent is the moved block itself, return 422 (Req 16.5).

```sql
WITH RECURSIVE anc AS (
  SELECT id, parent_id FROM blocks WHERE id = $targetParent
  UNION ALL
  SELECT b.id, b.parent_id FROM blocks b JOIN anc ON b.id = anc.parent_id
)
SELECT 1 FROM anc WHERE id = $movedId LIMIT 1;
```

4. **Depth check** (only when the moved block, or any descendant, is a toggle).
   - `parentLevel` = number of toggle ancestors including the new parent (0 at the top level). This is the length of the ancestor CTE result above, because only toggles can be parents.
   - `subtreeDepth` = the maximum number of toggle levels in the moved subtree, counting the moved block as 1 if it is a toggle. Computed by a downward recursive CTE that carries `depth` and takes `MAX(depth)` over rows with `type = 'toggle'`, where a child toggle's depth is `parent_depth + 1` and a non-toggle block passes its parent's depth through unchanged. Non-toggle blocks cannot have children, so the "pass through" case only concerns the root of the subtree.
   - If `parentLevel + subtreeDepth > 3`, return 422 (Req 11.17, 11.18).
5. Generate the key (Insert algorithm, with the moved block excluded from neighbor lookups).
6. `UPDATE blocks SET parent_id, page_id, position_key, version = version + 1, updated_at = now() WHERE id = $id`. If the page changes, also run one statement for descendants:

```sql
WITH RECURSIVE sub AS (
  SELECT id FROM blocks WHERE parent_id = $id
  UNION ALL
  SELECT b.id FROM blocks b JOIN sub ON b.parent_id = sub.id
)
UPDATE blocks SET page_id = $targetPage WHERE id IN (SELECT id FROM sub);
```

   Descendants keep their `parent_id` and `position_key`, so the relative structure is unchanged (Req 16.4). Descendants' versions are not incremented because their own data did not change. Soft-deleted descendants move along with the subtree.
7. Insert `block_history(kind='move')` with before and after `{pageId, parentId, positionKey}`.
8. Touch `updated_at` on the source and target pages. Commit (Req 16.11, 16.12).

**Locking order.** A cross-page move locks two pages' parent rows. To avoid deadlocks, locks are taken in ascending order of `(page_id, parent_id)`.

**Why a move changes one row (Req 14.5).** Only the moved block's `parent_id` and `position_key` change. Siblings keep their keys. The cross-page `page_id` update on descendants is a structural move of the subtree and does not alter any key.

### Optimistic locking

```sql
UPDATE blocks
   SET data = $data, search_text = $text, version = version + 1, updated_at = now()
 WHERE id = $id AND version = $submitted AND deleted_at IS NULL
RETURNING *;
```

- 1 row: success. Write history with `data_before` taken from a `SELECT ... FOR UPDATE` that ran earlier in the same transaction.
- 0 rows: a follow-up `SELECT` decides between 404 (missing or deleted) and 409. The 409 body includes `{ current: BlockDTO, currentVersion }`. The stored row is untouched and no history is written (Req 15.2, 18.6).
- Missing `version` returns 428 before the database is touched (Req 15.3).
- Two concurrent updates with the same version: PostgreSQL serializes the two `UPDATE`s on the row lock. The second re-evaluates `WHERE version = $submitted` after the first commits, finds no match, and returns 0 rows. Exactly one wins, with no application-level lock (Req 15.5).

The data read for history uses `SELECT ... FOR UPDATE` first, then the conditional `UPDATE`. A transaction that loses the race gets 0 rows from the conditional update and rolls back its history insert.

### Soft delete and restore

**Delete.** In one transaction:

```sql
WITH RECURSIVE sub AS (
  SELECT id FROM blocks WHERE id = $id AND deleted_at IS NULL
  UNION ALL
  SELECT b.id FROM blocks b JOIN sub ON b.parent_id = sub.id WHERE b.deleted_at IS NULL
)
UPDATE blocks
   SET deleted_at = now(), deleted_by = $user, deletion_batch_id = $batch,
       version = CASE WHEN id = $id THEN version + 1 ELSE version END
 WHERE id IN (SELECT id FROM sub);
```

`$batch` is a fresh UUID per delete action. The block keeps `parent_id`, `position_key` and `page_id` (Req 17.2). Descendants that were already deleted earlier keep their own, older batch id, so a later restore of the parent does not resurrect them. One `delete` history entry is written for the root block of the batch.

**Restore.**

1. Lock the root row. It must be deleted, else 404. If `deleted_at < now() - interval '7 days'`, return 410 (Req 17.8).
2. If `parent_id IS NOT NULL` and the parent row is deleted, return 409 with the message "restore the parent first" (Req 17.7).
3. Clear the deletion fields on all rows with the same `deletion_batch_id`.
4. The deleted block's key stays in the unique index, so no other block can have taken it. Collisions are therefore not expected. If one happens anyway (for example after a rebalance changed siblings, `23505`), the service finds the nearest surviving siblings in the original key order and generates a new key between them, which preserves the relative order (Req 17.6).
5. `version = version + 1` on the root. History entry `restore`. Page `updated_at` touched (Req 17.12, 17.13).

**Original page after a move then delete.** The row keeps the `page_id` it had at deletion time, so restore returns it to that page (Req 17.14).

**Purge job.** `setInterval` every hour calls:

```sql
DELETE FROM blocks WHERE deleted_at < now() - interval '7 days';
```

The `parent_id ON DELETE CASCADE` and the `block_history` cascade remove dependents. Every block in a batch has the same `deleted_at` (one `now()` per transaction), so a batch is purged together. A restore request on a purged block returns 404. The job logs the number of removed rows (Req 17.9).

### Edit history

`BlockService` calls `history.record(client, {...})` inside the same transaction as each change, so a rolled-back change leaves no entry (Req 18.1, 18.6). The listing endpoint filters `block_id`, orders by `created_at DESC, id DESC`, and uses the shared pagination helper (Req 18.3). `editor_username` is denormalized at write time.

### Image uploads

`POST /pages/:pageId/uploads` (multipart field `file`):

1. `pagePermission` requires `edit`.
2. `multer` with `limits.fileSize = 5 * 1024 * 1024`. When the limit is hit, return 413 (Req 12.3).
3. Sniff the buffer with `file-type`. Accept only `image/jpeg`, `image/png`, `image/webp`, and require the declared `Content-Type` and the extension to agree with the sniffed type. Otherwise return 415 (Req 12.2, 12.4).
4. Write to `${UPLOAD_DIR}/${uuid}.${ext}` (extension from the sniffed type, never from the client name), insert the `uploads` row with `uploader_id`, return `{ id, url }` (Req 12.1, 12.5, 12.9).

`GET /uploads/:uploadId` with optional authentication:

| Requester | Served when |
|---|---|
| anonymous | a non-deleted image block with `data->>'imageId' = :id` exists on a page with `is_published = true` |
| authenticated | admin, or uploader, or read permission on any page containing a non-deleted block referencing the image |
| otherwise | 404 (Req 12.8) |

The response sets `Content-Type` from the row and `X-Content-Type-Options: nosniff` (Req 12.7).

### Full-text search

```sql
SELECT b.id, b.type, b.page_id, p.title AS page_title,
       ts_headline('simple', b.search_text, q, 'MaxFragments=1,MaxWords=20,MinWords=5') AS snippet,
       ts_rank(b.search_tsv, q) AS rank
  FROM blocks b
  JOIN pages p ON p.id = b.page_id
 CROSS JOIN plainto_tsquery('simple', $segmentedQuery) AS q
 WHERE b.deleted_at IS NULL
   AND b.search_tsv @@ q
   AND ($pageId::uuid IS NULL OR b.page_id = $pageId)
   AND ( $isAdmin
         OR p.owner_id = $userId
         OR EXISTS (SELECT 1 FROM page_shares s WHERE s.page_id = p.id AND s.user_id = $userId) )
 ORDER BY rank DESC, b.id
 LIMIT $limit OFFSET $offset;
```

- The permission predicate is in the query, so rows the requester may not see never leave the database (Req 19.2, 19.12).
- Descendants of soft-deleted blocks are excluded without extra work because a delete marks the whole subtree (Req 19.3).
- Because `search_text` is updated in the same transaction as the block, the next search sees the change. Revoking a share takes effect on the next query because access is evaluated per query (Req 19.9, 19.10).
- A `pageId` filter first runs the normal page read check, returning 404 without read permission (Req 19.8).
- The query is trimmed, must be 1 to 200 characters, otherwise 400 (Req 19.7).
- `ts_headline` returns text with markup tags around matches. Those `<b>` tags are configured with `StartSel`/`StopSel` of non-HTML markers (`[[`, `]]`) so that no HTML is produced from user content (Req 20.8).

### Real-time notifications (SSE)

```ts
interface Hub {
  subscribe(pageId: string, userId: string, res: Response): () => void;
  publish(pageId: string, event: PageEvent, exceptUserConnection?: string): void;
  closeUser(pageId: string, userId: string): void;
  closePage(pageId: string): void;
}
interface PageEvent { kind: ChangeKind; pageId: string; blockId: string;
                      version: number; editor: string; at: string; }
```

- `GET /pages/:pageId/events` goes through `authenticate` and `pagePermission(read)`. Without read permission the response is 404 and no stream opens (Req 22.4). Browsers' `EventSource` cannot set an `Authorization` header, so the endpoint also accepts a `?access_token=` query value, documented as such. Clients using `fetch` streaming use the header.
- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
- The hub holds `Map<pageId, Set<Conn>>`. Each `Conn` has an id, a user id, and the response object. Each connection sends `: ping` every 25 seconds (Req 22.6).
- After a block commit, the service publishes the event to all connections of that page except those with the same user id as the editor (Req 22.2). The payload carries identifiers and metadata only, no block data (Req 22.3, 22.7).
- Share revocation and page deletion call `closeUser` and `closePage` (Req 22.5).
- Events fire after commit, never inside the transaction, so a client never receives an event for a change that was rolled back.
- The feature is toggled by `ENABLE_SSE` (default true).
- **Limit**: the hub is per-process. Running several API instances needs a `LISTEN/NOTIFY` backed hub. The `Hub` interface isolates that change.

### Authentication and permission middleware

```ts
// authenticate.ts
const header = req.headers.authorization;           // "Bearer <jwt>"
const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
const user = await users.findById(payload.sub);     // role/status from DB
if (!user || user.status !== 'active') throw new Unauthorized();
req.user = user;
```

`pagePermission(capability)` is a middleware factory. It reads `pageId` from `req.params`, or, for `/blocks/:blockId` routes, loads the block (including deleted ones for restore and history) and uses its `page_id`. It computes the role with one query:

```sql
SELECT p.*, s.role AS share_role
  FROM pages p LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = $1
 WHERE p.id = $2;
```

then calls `authorize(role, capability)`. For moves, `BlockService.move` calls `authorize` again for the target page (Req 4.10). Anonymous routes are limited to `/public/pages/:id`, `/uploads/:id`, `/health`, `/docs`, and the auth endpoints. Every other route is mounted behind `authenticate`, so an anonymous mutating request returns 401 (Req 10.3).

### Error handling model

```ts
class AppError extends Error { status: number; code: string; details?: unknown }
// subclasses: BadRequest(400) Unauthorized(401) Forbidden(403) NotFound(404)
// Conflict(409) Gone(410) Unprocessable(422) PreconditionRequired(428) TooMany(429)
```

Response body (Req 20.1):

```json
{ "status": 400, "code": "VALIDATION_ERROR", "message": "Validation failed",
  "details": [{ "field": "data.level", "rule": "must be an integer between 1 and 3" }] }
```

The 409 version-conflict body adds `current`. See the Error Handling section below for the mapping table.

### Configuration

All secrets and endpoints come from environment variables validated at startup by zod. The process exits with a clear message when one is missing (Req 20.7).

| Variable | Purpose | Example |
|---|---|---|
| `NODE_ENV` | environment | `production` |
| `PORT` | listen port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://app:pw@db:5432/blockpages` |
| `JWT_SECRET` | HS256 signing key (>= 32 chars) | |
| `JWT_EXPIRES_IN` | token lifetime | `24h` |
| `BCRYPT_COST` | hash cost | `12` |
| `CORS_ORIGINS` | comma-separated allow-list | `https://app.example.com` |
| `UPLOAD_DIR` | image storage path | `/data/uploads` |
| `ENABLE_SSE` | toggle notifications | `true` |
| `LOGIN_RATE_LIMIT` | failed logins per 15 min per IP | `10` |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_USER_EMAIL`, `SEED_USER_PASSWORD` | seed accounts | |

### Docker Compose and deployment

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
    volumes: [pgdata:/var/lib/postgresql/data]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      retries: 10
  api:
    build: .
    env_file: .env
    depends_on:
      db: { condition: service_healthy }
    ports: ["3000:3000"]
    volumes: [uploads:/data/uploads]
    command: ["sh", "-c", "node dist/db/migrate.js && node dist/db/seed.js && node dist/server.js"]
volumes: { pgdata: {}, uploads: {} }
```

- The `Dockerfile` is multi-stage (build with dev dependencies, runtime with production dependencies, non-root user).
- `depends_on: service_healthy` satisfies Req 25.5. Named volumes satisfy Req 25.3. `.env.example` lists every variable above (Req 25.4).
- Migrations run on every start before `listen` (Req 21.5). The seed script is idempotent, using `INSERT ... ON CONFLICT (lower(email)) DO NOTHING`. Sample content is inserted only when the seeded demo page does not exist yet (Req 27.4, 27.7).
- `GET /health` runs `SELECT 1` and returns 200 or 503.

**Public deployment.** Any container host with a managed PostgreSQL and a persistent volume works. The recommended target is a single VM or a platform such as Render, Railway or Fly.io:

1. Provision managed PostgreSQL. Put `DATABASE_URL` and `JWT_SECRET` in the platform's secret store.
2. Deploy the Docker image and mount a persistent disk at `UPLOAD_DIR` (Req 28.5).
3. Terminate TLS at the platform or at a reverse proxy to provide the HTTPS URL (Req 28.1). Set `trust proxy` so rate limiting sees the real client address.
4. Set `CORS_ORIGINS` to the allowed front-end origins (Req 28.6).
5. On start, migrations and the seed run. Verify with `/api/health`, then log in with each seeded account (Req 28.3, 28.10).
6. The delivery message lists the repository URL, the API base URL, the docs URL (`/api/docs`), and the credentials of the Super_Admin and General_User accounts (Req 27.6, 28.7 to 28.9).


## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Reflection on redundancy: the permission criteria (3.8, 4.x, 13.7, 15.6, 16.8, 17.11) collapse into one permission matrix property plus a cross-page move property. Placement (13.1 to 13.4), move placement (16.1 to 16.3) and the ordering invariant (14.6) collapse into one model-based ordering property. Per-type validation criteria collapse into one validation property, with post server-owned fields separate. History criteria (13.9, 16.10, 17.12, 18.1, 18.2, 18.6) collapse into one history property. Version-conflict criteria (15.1, 15.2, 15.9) are one property, and the concurrent case is another because it needs real concurrency. Criteria classified as SMOKE, INTEGRATION or EXAMPLE are covered in the Testing Strategy, not here.

### Property 1: Registration produces a pending general user

*For any* valid username (4 to 20 characters), syntactically valid email and password of at least 8 characters, registering creates a user with role `general_user` and status `pending`, responds 201, and the stored password is a bcrypt/argon2 hash that verifies against the password and differs from it.

**Validates: Requirements 1.1, 1.6, 1.9**

### Property 2: Registration rejects invalid fields and names the field

*For any* registration request in which the username length is outside 4 to 20, or the email is not syntactically valid, or the password is shorter than 8, the response is 400 and its details name the invalid field and create no user.

**Validates: Requirements 1.2, 1.3, 1.5, 20.1**

### Property 3: Email uniqueness ignores case

*For any* registered email and any case variation of it, registering again responds 409 naming the email field, and the number of users does not change.

**Validates: Requirements 1.4, 1.8**

### Property 4: User responses never expose credentials

*For any* user and any endpoint that returns user data (register, login, me, user list, sharing list, edit), the response body contains no `password` or `password_hash` key at any depth.

**Validates: Requirements 1.7**

### Property 5: Login token content and lifetime

*For any* active user with the correct password, login returns 200 and a token whose `exp - iat` equals 86,400 seconds and whose payload contains the user id and the role.

**Validates: Requirements 2.1, 2.4**

### Property 6: Failed logins are indistinguishable

*For any* unknown email, and *for any* known email with a wrong password, the login response has the same status (401) and the same body.

**Validates: Requirements 2.2**

### Property 7: Invalid tokens are rejected

*For any* valid token, and *for any* mutation of it (removed, truncated, a changed character in header, payload or signature, signed with another key, or expired), a request to a protected endpoint responds 401.

**Validates: Requirements 2.5**

### Property 8: User list filtering and pagination

*For any* set of users and any status filter, every returned user has that status, the union of all pages equals the set of matching users with no duplicates, and each user entry includes its status.

**Validates: Requirements 3.1, 3.2**

### Property 9: Deleting a user removes owned content and access

*For any* user who owns pages with blocks and holds shares on other pages, after the user is deleted no page owned by the user, no block of those pages and no share row of that user remains, other users' pages are unchanged, and history entries created by that user remain with their stored username.

**Validates: Requirements 3.5, 3.6, 3.7, 18.7**

### Property 10: Permission matrix

*For any* requester (super admin, owner, editor, viewer, user without access, anonymous) and *for any* page-scoped or block-scoped operation, the response matches the capability table: 401 for anonymous on protected routes, 404 when the requester has no read permission, 403 when the requester can read but lacks the capability, and success otherwise. A block identifier resolves to its page's permissions. A rejected request changes no stored data.

**Validates: Requirements 3.8, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.11, 8.7, 8.8, 9.2, 9.3, 13.7, 15.6, 17.11, 18.4, 19.8, 22.4**

### Property 11: Cross-page move requires edit on both pages

*For any* pair of roles on a source page and a target page, a cross-page move succeeds only when both roles allow edit. Otherwise the request is rejected and both pages' block trees are unchanged.

**Validates: Requirements 4.10, 16.8**

### Property 12: Page creation and title validation

*For any* title, creation succeeds with an empty tree, an empty sharing list, `is_published = false` and the requester as owner when the title has 1 to 200 characters. It responds 400 otherwise and creates no page. The same rule applies on rename.

**Validates: Requirements 5.1, 5.2, 5.3, 8.1**

### Property 13: Page list visibility, role and omitted tree

*For any* set of users, pages and shares, the page list for a user contains exactly the pages the user owns or has a share for (all pages for a super admin), each item carries the requester's role, and no item contains a block tree.

**Validates: Requirements 6.1, 6.2, 6.7, 6.8**

### Property 14: Pagination consistency

*For any* collection and any valid `page` and `limit` (limit <= 100), the response reports `total`, `page`, `limit` and `totalPages = ceil(total / limit)`, items are ordered by `updated_at` descending then id descending, and concatenating all pages yields the full list without duplicates. Any `limit` above 100, or a non-positive-integer parameter, gives 400. This applies to page, user, history and search lists.

**Validates: Requirements 6.3, 6.4, 6.5, 6.6, 18.3, 19.6**

### Property 15: Page tree reflects the live blocks in order

*For any* set of blocks, including soft-deleted ones, the retrieved tree contains exactly the non-deleted blocks whose ancestors are all non-deleted, each with type, data, version and a `children` array, and siblings are sorted ascending by position key.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 17.3**

### Property 16: Share validation

*For any* share request, a role other than `editor` or `viewer`, or a target user who does not exist, is not active, or is the owner, gives 400 and changes no share. A valid request creates or updates exactly one share entry, and the sharing list returns each collaborator with its role.

**Validates: Requirements 8.2, 8.4, 8.5, 8.10**

### Property 17: Revoking a share removes access

*For any* page shared with a user, after the share is removed the user's read of the page responds 404, the page is absent from the user's list, and its blocks are absent from the user's search results.

**Validates: Requirements 8.3, 19.10**

### Property 18: Page deletion removes everything atomically

*For any* page with blocks, history entries and shares, deleting it as owner or admin responds 204 and afterwards no page, block, history or share row for that page remains. If the transaction fails part way, nothing is removed.

**Validates: Requirements 9.1, 9.4, 9.5**

### Property 19: Public access matches the publish flag

*For any* page, an unauthenticated request to the public endpoint returns 200 with the read-only tree when the page is published and 404 otherwise, including immediately after unpublishing. The response contains no soft-deleted blocks, no history, no sharing list and no collaborator emails. Any unauthenticated mutating request responds 401.

**Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7**

### Property 20: Only the six block types are accepted

*For any* type string, creation succeeds only when it is one of `heading`, `text`, `post`, `image`, `checklist`, `toggle`, and otherwise responds 400. *For any* update request that contains a `type` field, the response is 400 and the block is unchanged.

**Validates: Requirements 11.1, 11.2, 11.3**

### Property 21: Per-type validation matches the rules

*For any* block type and any generated payload, create and update accept the payload if and only if it satisfies that type's rules (heading level 1 to 3 and text <= 200, text body <= 10,000, post title non-empty and <= 5 tags, checklist <= 50 items each with a string text and a boolean done, toggle title and boolean collapsed). Rejections respond 400 with the field name and violated rule.

**Validates: Requirements 11.4, 11.5, 11.6, 11.7, 11.8, 11.14, 11.15, 11.16, 11.20, 15.7**

### Property 22: Post author and date are server-owned

*For any* post creation request, whatever `authorName` and `createdAt` the client supplies, the stored values are the requester's username and the server time. *For any* later update, both values are unchanged.

**Validates: Requirements 11.9, 11.10, 11.11**

### Property 23: Image blocks reference only stored uploads

*For any* image block create or update, the request succeeds only if `imageId` refers to an existing upload. The stored URL is derived from the upload and never taken from the client.

**Validates: Requirements 11.12, 12.6**

### Property 24: Parents must be toggles

*For any* create or move whose target parent (an `inside` reference) is not a toggle block, the response is 400 and the tree is unchanged.

**Validates: Requirements 11.19, 13.6, 16.7**

### Property 25: Toggle nesting never exceeds 3

*For any* tree and any create or move of a toggle (or of a block whose subtree contains toggles), the request is rejected with 422 if and only if the resulting maximum toggle nesting would exceed 3. After any sequence of operations, every toggle's nesting level is at most 3.

**Validates: Requirements 11.17, 11.18**

### Property 26: Upload validation by content

*For any* uploaded file, the upload succeeds only if the sniffed content signature is JPEG, PNG or WebP, the declared content type and extension agree with it, and the size is at most 5,242,880 bytes. A disallowed type responds 415 and an oversize file responds 413. The stored file name is server-generated and never equals the client-supplied name.

**Validates: Requirements 12.2, 12.3, 12.4, 12.5**

### Property 27: Anonymous image access follows publication

*For any* upload referenced only by blocks of unpublished pages, an unauthenticated request responds 404. If any non-deleted image block of a published page references it, the request responds 200 with the stored content type.

**Validates: Requirements 12.7, 12.8**

### Property 28: Placement and ordering invariant

*For any* list of siblings and any sequence of create and move operations with placements `top`, `after X`, `inside T` or omitted, the siblings sorted by position key equal the order produced by applying the same operations to a plain in-memory array, and every sibling key is unique.

**Validates: Requirements 13.1, 13.2, 13.3, 13.4, 14.1, 14.6, 16.1, 16.2, 16.3**

### Property 29: Generated key lies strictly between its neighbors

*For any* pair of keys `a < b` (or open ends) produced by the generator, `generateBetween(a, b)` is strictly greater than `a` and strictly less than `b` under byte-wise comparison, and it is not equal to any existing key.

**Validates: Requirements 14.2, 14.3, 14.4, 14.9**

### Property 30: A move changes only the moved block's order data

*For any* valid move within a page, the position keys of all blocks other than the moved block are unchanged, and the set of non-deleted block ids is the same before and after the move.

**Validates: Requirements 14.5, 16.13**

### Property 31: Key rebalance preserves order and bounds length

*For any* sibling list built by repeated insertion at the same position until a key would exceed 64 characters, the rebalance leaves the sibling order unchanged and all keys at most 64 characters, in one transaction.

**Validates: Requirements 14.8**

### Property 32: Concurrent inserts keep keys unique

*For any* set of concurrent insert operations under the same parent and placement, every operation succeeds or fails cleanly, and the resulting keys are unique.

**Validates: Requirements 14.1, 14.7**

### Property 33: Optimistic locking on update

*For any* block and any submitted version, the update applies and raises the version by exactly 1 if the version equals the stored version. Otherwise the response is 409 with the current block and version and the stored block is unchanged. A missing version gives 428.

**Validates: Requirements 15.1, 15.2, 15.3, 15.9**

### Property 34: Concurrent updates have exactly one winner

*For any* number N >= 2 of concurrent updates carrying the same version, exactly one responds 200 and the other N-1 respond 409, and the stored version is the original plus 1.

**Validates: Requirements 15.4, 15.5**

### Property 35: Versions and timestamps follow mutations

*For any* block mutation, creation sets version 1, update, move, delete and restore each raise the block's version by 1, and every affected page's `updated_at` is not earlier than before the mutation.

**Validates: Requirements 13.8, 13.10, 15.8, 15.10, 17.13, 8.9, 16.12**

### Property 36: Cross-page move carries the subtree

*For any* block subtree moved to another page, the moved block and all its descendants have the target page id, every descendant keeps its parent and its position key, and the relative order is unchanged.

**Validates: Requirements 16.4**

### Property 37: Cycles and self-references are rejected

*For any* tree and any move whose target parent is the block itself or one of its descendants, or whose reference block is the moved block, the response is 422 and the tree is unchanged.

**Validates: Requirements 16.5, 16.6**

### Property 38: Failed operations leave no partial state

*For any* create, move, delete or restore where a failure is injected after the first write, the database state, including block history, is the same as before the call.

**Validates: Requirements 16.11, 17.15, 18.1, 21.6**

### Property 39: Delete then restore returns the original state

*For any* tree and any block, deleting the block and then restoring it within 7 days yields a tree equal to the original, with the block under its original page and parent and in the same relative position. Descendants deleted in the same action return. Descendants deleted by an earlier, separate action stay deleted.

**Validates: Requirements 17.1, 17.2, 17.4, 17.5, 17.6, 17.14**

### Property 40: Restore window and parent rules

*For any* deleted block, a restore after more than 7 days responds 410. A restore whose original parent is still deleted responds 409. In both cases the block remains deleted.

**Validates: Requirements 17.7, 17.8**

### Property 41: Deleted list and purge follow the 7-day window

*For any* set of soft-deleted blocks with random deletion ages, the deleted list contains exactly those within 7 days, and after the purge job runs, exactly those older than 7 days (with their history) are gone.

**Validates: Requirements 17.9, 17.10**

### Property 42: One history entry per successful change

*For any* sequence of operations, each successful create, update, move, delete and restore produces exactly one history entry holding block id, editor id and username, timestamp, kind, before data, after data and version after. A move entry records previous and new page, parent and key. A create entry has empty before data. A rejected request adds no entry. Entries are listed newest first.

**Validates: Requirements 13.9, 16.10, 17.12, 18.1, 18.2, 18.3, 18.6**

### Property 43: Search finds exactly the visible live blocks

*For any* set of blocks and requesting user, a search for a term contained in an indexed field of a block returns that block if and only if the block is not deleted, no ancestor is deleted, and the user owns the page, has a share, or is a super admin. Each result has block id, type, snippet, page id and page title. A `pageId` filter restricts results to that page. A search after any create, update, move or restore reflects the change.

**Validates: Requirements 19.1, 19.2, 19.3, 19.4, 19.5, 19.8, 19.9, 19.12, 17.3**

### Property 44: Search query bounds

*For any* query string that is empty (after trimming) or longer than 200 characters, search responds 400.

**Validates: Requirements 19.7**

### Property 45: Thai segmentation round trip for search

*For any* sequence of Thai words, indexing text that contains the sequence and searching for any one of its words returns the block, and segmentation of the same text is deterministic.

**Validates: Requirements 19.11**

### Property 46: Error responses have a uniform shape

*For any* failing request (validation, authentication, permission, not found, conflict, malformed JSON, malformed identifier), the body is JSON containing `status` equal to the HTTP status, a `code` and a `message`, and for validation errors a `details` list. Any non-UUID path identifier gives 400.

**Validates: Requirements 20.1, 20.4, 20.5**

### Property 47: Request text is treated as data

*For any* string, including SQL metacharacters and HTML, used as a title, block text or search query, the request does not break the query, and block text is returned byte-for-byte as stored.

**Validates: Requirements 20.2, 20.8**

### Property 48: Notification payload exposes metadata only

*For any* block change, the SSE event contains exactly the event kind, page id, block id, new version, editor username and timestamp, with no block data content.

**Validates: Requirements 22.3, 22.7**

### Property 49: Seed is idempotent

*For any* number N >= 1 of consecutive seed runs, the database holds one super admin, the same general users and the same sample content as after the first run, and existing accounts are unchanged.

**Validates: Requirements 27.4**

## Error Handling

All errors pass through the central handler and use the shape in the Components section. Mapping:

| Situation | Status | `code` |
|---|---|---|
| Body, query or path validation failure | 400 | `VALIDATION_ERROR` |
| Malformed JSON, non-UUID id | 400 | `BAD_REQUEST` |
| Missing, invalid or expired token; pending or deleted user | 401 | `UNAUTHORIZED` |
| Login for a pending account | 403 | `ACCOUNT_PENDING` |
| Capability missing but page readable | 403 | `FORBIDDEN` |
| Page, block, user or upload absent, or no read permission | 404 | `NOT_FOUND` |
| Duplicate email, version conflict, parent deleted on restore | 409 | `CONFLICT`, `VERSION_CONFLICT`, `PARENT_DELETED` |
| Restore window elapsed | 410 | `RESTORE_EXPIRED` |
| Body over 1 MB, upload over 5 MB | 413 | `PAYLOAD_TOO_LARGE` |
| Unsupported image type | 415 | `UNSUPPORTED_MEDIA_TYPE` |
| Toggle depth exceeded, cycle, self-reference | 422 | `UNPROCESSABLE` |
| Missing `version` | 428 | `VERSION_REQUIRED` |
| Failed login limit exceeded | 429 | `RATE_LIMITED` |
| Unexpected error | 500 | `INTERNAL_ERROR` with a generic message |

Handling rules:

- **Transactions.** `withTransaction` rolls back on any thrown error and releases the client in `finally`. History rows and SSE events are tied to commit success.
- **Database errors.** `23505` on `users_email_lower_uq` maps to 409 on `email`. `23505` on `blocks_sibling_key_uq` triggers the retry loop. `23503` and `22P02` are not expected from validated input, and if one occurs it is a 500 with the details logged.
- **Not found versus forbidden.** The guard returns 404 when the requester has no read permission, in every endpoint, so the existence of a page or block is never disclosed. For blocks, the guard resolves block to page before deciding.
- **Version conflicts.** The 409 body contains `current` (the block as stored) so a client can merge or retry without a second request.
- **Login enumeration.** The same message is used for unknown email and wrong password, and a dummy hash comparison equalizes timing.
- **Rate limit.** `express-rate-limit` on `POST /auth/login` counts failed attempts only (`skipSuccessfulRequests: true`), keyed by source address (Req 20.9).
- **Logging.** The 500 path logs the error, stack and request id with `pino`. The response carries only the request id.
- **Upload failures.** A partially written file is deleted if the database insert fails.
- **SSE.** A write error on a connection removes it from the hub. Heartbeat failures close it.
- **Startup.** Migration failure or missing environment variable stops the process with a non-zero exit code before it accepts requests.

## Testing Strategy

### Approach

Property-based testing applies to this feature. The core logic (ordering, tree transforms, depth and cycle checks, validation, permission evaluation, version checks, restore) is deterministic with large input spaces. The I/O boundaries are different and use other test styles:

- **Pure logic (no I/O)**: `ordering`, `blockSchemas`, `authorize`, `extractSearchText`, `thaiSegment`, tree builder, depth and cycle helpers. Tested with property tests against in-memory models.
- **Service and API behavior on a real PostgreSQL**: tested through `supertest` against `createApp()` with a throwaway database per test file. Properties that depend on SQL behavior (unique index, `FOR UPDATE`, recursive CTEs, `COLLATE "C"`, full-text) use real PostgreSQL, since a mock would not exercise the behavior being verified. These run fewer iterations (see below) because each iteration costs database round trips.
- **Infrastructure and delivery**: smoke and integration checks, not property tests.

### Libraries

- `vitest` as runner. `fast-check` for all property tests. No property-testing code is written from scratch.
- `supertest` for HTTP. PostgreSQL 16 via Testcontainers locally, or the compose `db` service in CI.
- A reference model in `test/model/blockTree.ts` implements the block tree with plain arrays. It acts as the oracle for the ordering, move, delete and restore properties.

### Property test configuration

- Each correctness property above is implemented by **one** property-based test.
- Pure-logic properties run at least 100 iterations (`fc.assert(..., { numRuns: 100 })` or more).
- Database-backed properties run at least 100 iterations when the cost allows. Heavy ones (34, 38, 41) run 100 with small generated sizes. Reducing below 100 is not allowed. Raise the per-test timeout instead.
- Each test carries a tag comment in this format:

```ts
// Feature: block-pages-backend, Property 28: Placement and ordering invariant
```

- Generators: users, role personas, block trees (bounded depth and width, toggles only as parents), operation sequences (`create`, `move`, `delete`, `restore`, `update`), payloads per block type (valid and invalid), Thai word lists, token mutations.

### Unit and example tests

Examples cover the criteria that are not universal:

- 2.3 pending login 403. 2.6 and 2.7 token for a user who is later set pending or deleted, and role read from the DB after a role change.
- 3.3, 3.4, 3.9, 3.10 activation, edit, self-delete 400, missing user 404.
- 7.6 query count for 10 and for 1,000 blocks is the same.
- 13.5 reference block missing 404. 16.9 deleted block move 404. 12.7 content type of a served image. 12.9 uploader recorded. 11.13 image fields.
- 20.3 forced internal error gives 500 and a generic body. 20.6 a body over 1 MB gives 413. 20.9 the 11th failed login in the window gives 429.
- 18.5 history survives soft delete. 18.8 no mutation route for history exists (router inspection).
- 27.1 to 27.3, 27.5, 27.7 seed content and hashing.

### Required scenario tests (Req 24)

Besides the property tests, explicit tests cover the cases the brief names:

1. Ordering: insert at top, between, at end, repeated insertion at one spot, key uniqueness.
2. Move: reorder, into a toggle, out of a toggle, to another page with descendants, into own descendant rejected.
3. Concurrency: stale version rejected, and two simultaneous updates with one winner (using `Promise.all` on two connections).
4. Permissions: owner, editor, viewer, super admin, user without access, anonymous on each endpoint group.
5. `npm test` runs everything and exits non-zero on any failure (Req 24.5).

### Smoke and integration tests

- **Schema (21.x)**: run migrations on an empty database, then query `information_schema` and `pg_indexes` for the foreign keys and indexes. Check `position_key` uses collation `C` (14.9).
- **SSE (22.x)**: open streams with two users, mutate a block, assert the event reaches the other user and not the editor. Revoke a share, assert the stream closes. A short heartbeat interval is configured for the test. A user without read permission gets 404.
- **Docs (23.x)**: `GET /docs` returns 200. The `openapi.yaml` validates with an OpenAPI validator and contains an example for each block type.
- **Docker (25.x, 28.x)**: in CI, `docker compose up -d`, wait for `/api/health`, log in as each seeded account. After deployment, the same login check runs against the public URL.
- **Config (20.7)**: starting with a missing `JWT_SECRET` exits non-zero.

### Traceability

Every requirement from 1 to 21 is covered by at least one property, example or smoke test above. Requirements 22 to 28 are covered by the integration and smoke tests. The optional requirements 22 to 25 are included in the plan so the submission can claim them.

### Open risks

- **Thai segmentation depends on the Node ICU build.** Official Node 20 images ship full ICU. A startup self-check asserts that `Intl.Segmenter('th')` splits a known Thai phrase into more than one word and logs a warning otherwise.
- **SSE across several instances** is not supported by the in-process hub. Single-instance deployment is the documented baseline.
- **`EventSource` token transport** through a query parameter can appear in access logs. The log serializer redacts `access_token`.
