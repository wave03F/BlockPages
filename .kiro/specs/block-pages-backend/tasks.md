# Implementation Plan: Block Pages Backend

## Overview

The backend is built in TypeScript (Node.js 20, Express 4, PostgreSQL 16), as fixed by the design. Tasks are ordered so the mandatory features of the test brief come first (auth, users, pages, blocks, move, delete/restore, locking, history, search, seed). The optional features follow (SSE notifications, API docs, automated tests, Docker Compose). The plan ends with deployment and submission deliverables (GitHub repository, deployed API base URL, Super Admin and General User seed accounts).

Property-based tests use `fast-check` with at least 100 runs and carry a tag comment `// Feature: block-pages-backend, Property N: <title>`. Database-backed properties run against a real PostgreSQL.

## Tasks

- [x] 1. Project foundation
  - [x] 1.1 Scaffold the TypeScript project and cross-cutting infrastructure
    - Create `package.json`, `tsconfig.json`, `vitest` config and an `npm test` script that runs all tests and exits non-zero on failure
    - Create `src/config/env.ts` (zod-validated environment, exit on missing variable), `src/lib/errors.ts` (AppError hierarchy), `src/middleware/errorHandler.ts`, `validate.ts`, `src/lib/pagination.ts` (page/limit, default 20, max 100)
    - Create `src/app.ts` (helmet, cors allow-list, `express.json({limit:'1mb'})`, requestId, pino, UUID param check) and `src/server.ts`
    - Add `test/model/blockTree.ts` as the in-memory reference model used by later property tests
    - _Requirements: 6.3, 6.5, 20.1, 20.3, 20.4, 20.5, 20.6, 20.7, 24.5, 28.6_

  - [x] 1.2 Create the database layer, migration `001_init`, and health endpoint
    - Create `src/db/pool.ts` with `withTransaction`, and a migration runner that applies pending migrations before `listen`
    - Write migration `001_init` with all tables, enums, `COLLATE "C"` position key, unique/partial/GIN indexes and foreign keys exactly as in the design
    - Create `GET /api/health` (`SELECT 1`, 200 or 503)
    - Create a test helper that provisions a throwaway PostgreSQL database per test file
    - _Requirements: 1.8, 14.1, 14.9, 21.1, 21.2, 21.3, 21.4, 21.5, 21.6, 25.6_

  - [x]* 1.3 Write property test for uniform error shape
    - **Property 46: Error responses have a uniform shape**
    - **Validates: Requirements 20.1, 20.4, 20.5**

  - [x]* 1.4 Write schema and configuration smoke tests
    - Run migrations on an empty database, assert foreign keys, indexes and `C` collation exist via `information_schema` and `pg_indexes`
    - Assert startup exits non-zero when `JWT_SECRET` is missing
    - _Requirements: 14.9, 20.7, 21.2, 21.3, 21.4_

- [x] 2. Authentication
  - [x] 2.1 Implement registration, login and rate limiting
    - Create `AuthService.register` (username 4 to 20, email syntax, password >= 8, bcrypt cost 12, role `general_user`, status `pending`, 23505 to 409 on email) and `login` (dummy-hash compare, same 401 for unknown email and wrong password, 403 for pending, JWT HS256 24 h with `sub` and `role`)
    - Create `toPublicUser` mapper so no password or hash is returned
    - Add `POST /auth/register`, `POST /auth/login` with failed-attempt rate limit returning 429
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.1, 2.2, 2.3, 2.4, 20.9_

  - [x] 2.2 Implement `authenticate` and `requireRole` middleware and `GET /auth/me`
    - Verify JWT, load user from the database, return 401 when missing, pending or deleted, read role and status from the database
    - Add `requireRole('super_admin')` returning 403
    - _Requirements: 2.5, 2.6, 2.7, 3.8_

  - [x]* 2.3 Write property test for registration
    - **Property 1: Registration produces a pending general user**
    - **Validates: Requirements 1.1, 1.6, 1.9**

  - [x]* 2.4 Write property test for registration validation
    - **Property 2: Registration rejects invalid fields and names the field**
    - **Validates: Requirements 1.2, 1.3, 1.5, 20.1**

  - [x]* 2.5 Write property test for email uniqueness
    - **Property 3: Email uniqueness ignores case**
    - **Validates: Requirements 1.4, 1.8**

  - [x]* 2.6 Write property test for credential exposure
    - **Property 4: User responses never expose credentials**
    - **Validates: Requirements 1.7**

  - [x]* 2.7 Write property test for token content and lifetime
    - **Property 5: Login token content and lifetime**
    - **Validates: Requirements 2.1, 2.4**

  - [x]* 2.8 Write property test for indistinguishable login failures
    - **Property 6: Failed logins are indistinguishable**
    - **Validates: Requirements 2.2**

  - [x]* 2.9 Write property test for token rejection
    - **Property 7: Invalid tokens are rejected**
    - **Validates: Requirements 2.5**

  - [x]* 2.10 Write example tests for auth edge cases
    - Pending login 403, token of a user later set pending or deleted gives 401, role change read from the database, 11th failed login gives 429
    - _Requirements: 2.3, 2.6, 2.7, 20.9_

- [x] 3. Super Admin user management
  - [x] 3.1 Implement UserService and `/users` routes
    - `GET /users` with status filter and pagination, `PATCH /users/:id` (same validation as registration), `POST /users/:id/activate`, `DELETE /users/:id`
    - Reject self-delete and self-deactivate with 400, missing target with 404
    - Rely on foreign-key cascades for owned pages and shares, keep history rows with `editor_username`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 18.7_

  - [x]* 3.2 Write property test for user list filtering and pagination
    - **Property 8: User list filtering and pagination**
    - **Validates: Requirements 3.1, 3.2**

  - [x]* 3.3 Write property test for user deletion
    - **Property 9: Deleting a user removes owned content and access**
    - **Validates: Requirements 3.5, 3.6, 3.7, 18.7**

- [x] 4. Permissions and pages
  - [x] 4.1 Implement permission evaluation and `pagePermission` middleware
    - Create `permissions.ts` (capability table, `authorize(role, capability)` throwing 404 for `none` and 403 for missing capability)
    - Create `pagePermission(capability)` that resolves the page, or block to page, and attaches `req.access`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.11_

  - [x] 4.2 Implement PageService CRUD, list and tree builder
    - `POST /pages`, `GET /pages` (visibility and role in SQL, stable order `updated_at DESC, id DESC`, pagination metadata, no tree), `GET /pages/:pageId` (constant query count tree build, sibling order by key, exclude deleted), `PATCH /pages/:pageId`, `DELETE /pages/:pageId` (single transaction, 204)
    - _Requirements: 5.1, 5.2, 5.3, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 8.1, 8.9, 9.1, 9.2, 9.3, 9.4, 9.5_

  - [x] 4.3 Implement sharing, publishing and the public page endpoint
    - `GET/PUT/DELETE /pages/:pageId/shares[/:userId]` with role and target validation, `PUT /pages/:pageId/publish`
    - `GET /public/pages/:pageId` with a dedicated read-only DTO (no deleted blocks, history, sharing list or emails)
    - _Requirements: 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.10, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7_

  - [x]* 4.4 Write property test for page creation and title validation
    - **Property 12: Page creation and title validation**
    - **Validates: Requirements 5.1, 5.2, 5.3, 8.1**

  - [x]* 4.5 Write property test for page list visibility
    - **Property 13: Page list visibility, role and omitted tree**
    - **Validates: Requirements 6.1, 6.2, 6.7, 6.8**

  - [x]* 4.6 Write property test for pagination consistency
    - **Property 14: Pagination consistency**
    - **Validates: Requirements 6.3, 6.4, 6.5, 6.6, 18.3, 19.6**

  - [x]* 4.7 Write property test for share validation
    - **Property 16: Share validation**
    - **Validates: Requirements 8.2, 8.4, 8.5, 8.10**

  - [x]* 4.8 Write property test for atomic page deletion
    - **Property 18: Page deletion removes everything atomically**
    - **Validates: Requirements 9.1, 9.4, 9.5**

  - [x]* 4.9 Write property test for public access
    - **Property 19: Public access matches the publish flag**
    - **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7**

- [x] 5. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Block foundations
  - [x] 6.1 Implement block schemas, search text extraction and Thai segmentation
    - `lib/blockSchemas.ts`: strict zod schema per block type with field and rule details, post schema discards client `authorName` and `createdAt`
    - `extractSearchText` per type and `lib/thai.ts` using `Intl.Segmenter('th')` with a startup self-check
    - _Requirements: 11.1, 11.4, 11.5, 11.6, 11.7, 11.8, 11.13, 11.14, 11.15, 11.16, 11.20, 19.4, 19.11_

  - [x] 6.2 Implement the OrderingService
    - `lib/ordering.ts` wrapping `fractional-indexing`: `generateBetween`, `generateN`, `needsRebalance` (> 64), neighbor lookup per placement including soft-deleted siblings, `rebalance` using temporary `~` keys in one transaction, and a retry on `23505`
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.7, 14.8, 14.9_

  - [x]* 6.3 Write property test for key generation
    - **Property 29: Generated key lies strictly between its neighbors**
    - **Validates: Requirements 14.2, 14.3, 14.4, 14.9**

  - [x]* 6.4 Write property test for per-type validation
    - **Property 21: Per-type validation matches the rules**
    - **Validates: Requirements 11.4, 11.5, 11.6, 11.7, 11.8, 11.14, 11.15, 11.16, 11.20, 15.7**

  - [x]* 6.5 Write property test for Thai search segmentation
    - **Property 45: Thai segmentation round trip for search**
    - **Validates: Requirements 19.11**

  - [x]* 6.6 Write property test for key rebalance
    - **Property 31: Key rebalance preserves order and bounds length**
    - **Validates: Requirements 14.8**

- [x] 7. Image uploads
  - [x] 7.1 Implement UploadService and upload routes
    - `POST /pages/:pageId/uploads` (edit permission, multer 5 MB limit giving 413, `file-type` sniffing with declared type and extension agreement giving 415, server-generated name, uploader recorded, cleanup on DB failure)
    - `GET /uploads/:uploadId` with optional auth (anonymous only for published pages, otherwise 404) and correct `Content-Type` with `nosniff`
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.7, 12.8, 12.9_

  - [x]* 7.2 Write property test for upload validation
    - **Property 26: Upload validation by content**
    - **Validates: Requirements 12.2, 12.3, 12.4, 12.5**

- [x] 8. Block operations
  - [x] 8.1 Implement block creation with placement
    - `POST /pages/:pageId/blocks` with `top`, `after`, `inside` and omitted placement, parent lock, key generation, parent must be a toggle, nesting level <= 3 (422), image URL derived from `imageId`, post author and date set by the server, version 1, history `create`, page `updated_at`
    - Wire block validation into the page tree response
    - _Requirements: 11.2, 11.9, 11.10, 11.12, 11.17, 11.19, 12.6, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 13.9, 13.10, 14.1_

  - [x] 8.2 Implement block update with optimistic locking
    - `PATCH /blocks/:blockId` accepting only `data` and `version`, 428 when version is missing, 400 when `type` is present, `SELECT ... FOR UPDATE` then conditional `UPDATE ... WHERE version = $n`, 409 with current block, history `update`, post author and date preserved, `search_text` refreshed
    - _Requirements: 11.3, 11.11, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7, 15.10, 18.6_

  - [x] 8.3 Implement block move
    - `POST /blocks/:blockId/move` with version check, target resolution, cycle check and depth check via recursive CTEs, single-row key write, descendant `page_id` update on cross-page moves, ordered locks, edit check on both pages, history `move`, touch both pages
    - _Requirements: 4.10, 11.17, 11.18, 14.5, 15.8, 15.9, 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7, 16.8, 16.9, 16.10, 16.11, 16.12_

  - [x] 8.4 Implement soft delete, restore, deleted list and purge job
    - `DELETE /blocks/:blockId` (subtree with `deletion_batch_id`, version +1, history `delete`), `POST /blocks/:blockId/restore` (410 after 7 days, 409 when parent deleted, batch restore, key collision fallback, version +1, history `restore`), `GET /pages/:pageId/blocks/deleted`
    - Hourly purge job removing blocks deleted more than 7 days ago, started from `server.ts`
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5, 17.6, 17.7, 17.8, 17.9, 17.10, 17.11, 17.12, 17.13, 17.14, 17.15_

  - [x] 8.5 Implement edit history endpoint and finish block route wiring
    - `GET /blocks/:blockId/history` (newest first, paginated, 404 without read permission), `GET /blocks/:blockId`
    - Confirm no route mutates history
    - _Requirements: 4.9, 18.1, 18.2, 18.3, 18.4, 18.5, 18.8_

  - [x]* 8.6 Write property test for accepted block types
    - **Property 20: Only the six block types are accepted**
    - **Validates: Requirements 11.1, 11.2, 11.3**

  - [x]* 8.7 Write property test for server-owned post fields
    - **Property 22: Post author and date are server-owned**
    - **Validates: Requirements 11.9, 11.10, 11.11**

  - [x]* 8.8 Write property test for image references
    - **Property 23: Image blocks reference only stored uploads**
    - **Validates: Requirements 11.12, 12.6**

  - [x]* 8.9 Write property test for toggle parents
    - **Property 24: Parents must be toggles**
    - **Validates: Requirements 11.19, 13.6, 16.7**

  - [x]* 8.10 Write property test for toggle nesting limit
    - **Property 25: Toggle nesting never exceeds 3**
    - **Validates: Requirements 11.17, 11.18**

  - [x]* 8.11 Write property test for placement and ordering
    - **Property 28: Placement and ordering invariant**
    - **Validates: Requirements 13.1, 13.2, 13.3, 13.4, 14.1, 14.6, 16.1, 16.2, 16.3**

  - [x]* 8.12 Write property test for single-block move effect
    - **Property 30: A move changes only the moved block's order data**
    - **Validates: Requirements 14.5, 16.13**

  - [x]* 8.13 Write property test for concurrent inserts
    - **Property 32: Concurrent inserts keep keys unique**
    - **Validates: Requirements 14.1, 14.7**

  - [x]* 8.14 Write property test for optimistic locking
    - **Property 33: Optimistic locking on update**
    - **Validates: Requirements 15.1, 15.2, 15.3, 15.9**

  - [x]* 8.15 Write property test for concurrent updates
    - **Property 34: Concurrent updates have exactly one winner**
    - **Validates: Requirements 15.4, 15.5**

  - [x]* 8.16 Write property test for versions and timestamps
    - **Property 35: Versions and timestamps follow mutations**
    - **Validates: Requirements 8.9, 13.8, 13.10, 15.8, 15.10, 16.12, 17.13**

  - [x]* 8.17 Write property test for cross-page subtree move
    - **Property 36: Cross-page move carries the subtree**
    - **Validates: Requirements 16.4**

  - [x]* 8.18 Write property test for cycle rejection
    - **Property 37: Cycles and self-references are rejected**
    - **Validates: Requirements 16.5, 16.6**

  - [x]* 8.19 Write property test for atomic failure
    - **Property 38: Failed operations leave no partial state**
    - **Validates: Requirements 16.11, 17.15, 18.1, 21.6**

  - [x]* 8.20 Write property test for delete then restore
    - **Property 39: Delete then restore returns the original state**
    - **Validates: Requirements 17.1, 17.2, 17.4, 17.5, 17.6, 17.14**

  - [x]* 8.21 Write property test for restore window and parent rules
    - **Property 40: Restore window and parent rules**
    - **Validates: Requirements 17.7, 17.8**

  - [x]* 8.22 Write property test for deleted list and purge
    - **Property 41: Deleted list and purge follow the 7-day window**
    - **Validates: Requirements 17.9, 17.10**

  - [x]* 8.23 Write property test for edit history entries
    - **Property 42: One history entry per successful change**
    - **Validates: Requirements 13.9, 16.10, 17.12, 18.1, 18.2, 18.3, 18.6**

  - [x]* 8.24 Write property test for cross-page move permissions
    - **Property 11: Cross-page move requires edit on both pages**
    - **Validates: Requirements 4.10, 16.8**

  - [x]* 8.25 Write property test for the permission matrix
    - **Property 10: Permission matrix**
    - **Validates: Requirements 3.8, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.11, 8.7, 8.8, 9.2, 9.3, 13.7, 15.6, 17.11, 18.4, 19.8, 22.4**

  - [x]* 8.26 Write property test for the page tree
    - **Property 15: Page tree reflects the live blocks in order**
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.4, 17.3**

  - [x]* 8.27 Write property test for anonymous image access
    - **Property 27: Anonymous image access follows publication**
    - **Validates: Requirements 12.7, 12.8**

  - [x]* 8.28 Write property test for text treated as data
    - **Property 47: Request text is treated as data**
    - **Validates: Requirements 20.2, 20.8**

  - [x]* 8.29 Write example tests for block edge cases
    - Reference block missing 404, deleted block move 404, history survives soft delete, no history mutation route, page tree query count equal for 10 and 1,000 blocks
    - _Requirements: 7.6, 13.5, 16.9, 18.5, 18.8_

- [x] 9. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Full-text search
  - [x] 10.1 Implement SearchService and `GET /search`
    - Segment query with `thaiSegment`, `plainToTsquery` on `search_tsv`, permission predicate inside the SQL, exclude deleted, optional `pageId` filter with read check, 400 for empty or > 200 characters, pagination, `ts_headline` with `[[` `]]` markers
    - Keep `search_text` updated in block create, update, move and restore transactions
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 19.5, 19.6, 19.7, 19.8, 19.9, 19.10, 19.11, 19.12_

  - [x]* 10.2 Write property test for search visibility
    - **Property 43: Search finds exactly the visible live blocks**
    - **Validates: Requirements 19.1, 19.2, 19.3, 19.4, 19.5, 19.8, 19.9, 19.12, 17.3**

  - [x]* 10.3 Write property test for search query bounds
    - **Property 44: Search query bounds**
    - **Validates: Requirements 19.7**

  - [x]* 10.4 Write property test for share revocation
    - **Property 17: Revoking a share removes access**
    - **Validates: Requirements 8.3, 19.10**

- [x] 11. Seed script
  - [x] 11.1 Implement the idempotent seed script
    - `src/db/seed.ts`: one active Super_Admin, one active General_User, one pending General_User, second active user, hashed with bcrypt, `ON CONFLICT (lower(email)) DO NOTHING`
    - Sample page with one block of each type, shared with a second account, created only when absent
    - Credentials read from `SEED_*` environment variables
    - _Requirements: 27.1, 27.2, 27.3, 27.4, 27.5, 27.7_

  - [x]* 11.2 Write property test for seed idempotence
    - **Property 49: Seed is idempotent**
    - **Validates: Requirements 27.4**

- [x] 12. Checkpoint - Mandatory features complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 13. Real-time notifications (optional feature)
  - [x] 13.1 Implement the SSE hub and events endpoint
    - `Hub` interface and in-process implementation (`subscribe`, `publish`, `closeUser`, `closePage`), `GET /pages/:pageId/events` with read permission (404 otherwise), `access_token` query fallback, 25 s heartbeat, `ENABLE_SSE` toggle, redact `access_token` in logs
    - _Requirements: 22.1, 22.4, 22.6_

  - [x] 13.2 Publish events from services after commit
    - Publish metadata-only events (kind, pageId, blockId, version, editor, timestamp) for block create, update, move, delete, restore, excluding the editor's connections
    - Call `closeUser` on share revoke and `closePage` on page delete
    - _Requirements: 22.2, 22.3, 22.5, 22.7_

  - [x]* 13.3 Write property test for event payload
    - **Property 48: Notification payload exposes metadata only**
    - **Validates: Requirements 22.3, 22.7**

  - [x]* 13.4 Write SSE integration tests
    - Two users, event reaches the other user and not the editor, stream closes on revoke and page delete, heartbeat arrives, no-permission user gets 404
    - _Requirements: 22.1, 22.2, 22.4, 22.5, 22.6_

- [x] 14. API documentation (optional feature)
  - [x] 14.1 Write `openapi.yaml` and serve Swagger UI at `/api/docs`
    - Describe every endpoint with method, path, auth, request and response schemas, error codes
    - Include request examples for all six block types and a section on authenticating with a token and the seeded accounts
    - _Requirements: 23.1, 23.2, 23.3, 23.4, 23.5_

  - [x]* 14.2 Write documentation tests
    - `GET /api/docs` returns 200, `openapi.yaml` passes an OpenAPI validator and contains examples for each block type
    - _Requirements: 23.1, 23.3, 23.4_

- [x] 15. Automated test suites required by the brief (optional feature)
  - [x]* 15.1 Write ordering scenario tests
    - Insert at top, between, at end, repeated insertion at one spot, key uniqueness
    - _Requirements: 24.1_

  - [x]* 15.2 Write block move scenario tests
    - Reorder, into a toggle, out of a toggle, to another page with descendants, into own descendant rejected
    - _Requirements: 24.2_

  - [x]* 15.3 Write concurrent editing scenario tests
    - Stale version rejected with 409, two simultaneous updates via `Promise.all` with exactly one winner
    - _Requirements: 24.3_

  - [x]* 15.4 Write permission scenario tests
    - Owner, editor, viewer, super admin, user without access and anonymous on each endpoint group
    - _Requirements: 24.4_

  - [x]* 15.5 Write remaining example tests
    - Forced internal error returns generic 500, body over 1 MB returns 413, seed content and hashing, uploader recorded
    - _Requirements: 12.9, 20.3, 20.6, 27.1, 27.2, 27.3, 27.5, 27.7_

- [x] 16. Docker Compose packaging (optional feature)
  - [x] 16.1 Create Dockerfile, `docker-compose.yml` and `.env.example`
    - Multi-stage non-root Dockerfile, compose with `db` (healthcheck) and `api` (`depends_on: service_healthy`), named volumes `pgdata` and `uploads`
    - API command runs migrations, seed, then server; compiled `migrate.js` and `seed.js` entry points
    - `.env.example` lists every variable from the design
    - _Requirements: 25.1, 25.2, 25.3, 25.4, 25.5, 25.6_

  - [x]* 16.2 Write a Compose smoke script
    - Run `docker compose up -d`, wait for `/api/health`, log in as each seeded account
    - _Requirements: 25.1, 25.2, 25.6, 28.10_

- [x] 17. Checkpoint - Optional features complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 18. Deployment and submission deliverables
  - [x] 18.1 Write the README
    - Project description, architecture, database schema, technical decisions (ordering, locking, soft delete), local and Docker run instructions, environment variable table, assumptions list from the requirements
    - _Requirements: 26.2, 26.3, 26.4_

  - [x] 18.2 Prepare the GitHub repository
    - `.gitignore` (env files, uploads, `node_modules`, `dist`), confirm no secrets committed, add repository-ready CI workflow running `npm test`
    - _Requirements: 26.1, 26.5_

  - [x] 18.3 Add deployment configuration
    - Platform config (for example `render.yaml` or `fly.toml`) with managed PostgreSQL, persistent disk at `UPLOAD_DIR`, HTTPS, `trust proxy`, `CORS_ORIGINS`, and migrations plus seed on start
    - _Requirements: 28.1, 28.2, 28.3, 28.4, 28.5, 28.6_

  - [x] 18.4 Write a deployment verification script
    - `scripts/verify-deployment.ts` takes the API base URL, checks `/api/health` and `/api/docs`, then logs in with each seeded account and expects a token
    - _Requirements: 28.4, 28.10_

  - [x] 18.5 Write the submission template
    - `SUBMISSION.md` with fields for the GitHub repository link, deployed API base URL, documentation URL, and the Super Admin and General User seed credentials (placeholders only, filled in at delivery)
    - _Requirements: 27.6, 28.7, 28.8, 28.9_

- [x] 19. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional test sub-tasks and can be skipped for a faster MVP, although the brief's optional unit tests (task 15) and the property tests are recommended
- Each task references specific requirements for traceability
- Property tests validate the 49 correctness properties from the design, one test per property
- Real credentials and secrets must never be committed. The seeded passwords come from environment variables
- Publishing the repository, deploying and filling in `SUBMISSION.md` with real URLs and credentials are manual steps performed by the candidate after these coding tasks are done

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3", "1.4", "2.1"] },
    { "id": 3, "tasks": ["2.2"] },
    { "id": 4, "tasks": ["2.3", "2.4", "2.5", "2.6", "2.7", "2.8", "2.9", "2.10", "3.1", "4.1"] },
    { "id": 5, "tasks": ["3.2", "3.3", "4.2"] },
    { "id": 6, "tasks": ["4.3"] },
    { "id": 7, "tasks": ["4.4", "4.5", "4.6", "4.7", "4.8", "4.9"] },
    { "id": 8, "tasks": ["5"] },
    { "id": 9, "tasks": ["6.1", "6.2"] },
    { "id": 10, "tasks": ["6.3", "6.4", "6.5", "6.6", "7.1"] },
    { "id": 11, "tasks": ["7.2", "8.1"] },
    { "id": 12, "tasks": ["8.2"] },
    { "id": 13, "tasks": ["8.3"] },
    { "id": 14, "tasks": ["8.4"] },
    { "id": 15, "tasks": ["8.5"] },
    { "id": 16, "tasks": ["8.6", "8.7", "8.8", "8.9", "8.10", "8.11", "8.12", "8.13", "8.14", "8.15", "8.16", "8.17", "8.18", "8.19", "8.20", "8.21", "8.22", "8.23", "8.24", "8.25", "8.26", "8.27", "8.28", "8.29"] },
    { "id": 17, "tasks": ["9"] },
    { "id": 18, "tasks": ["10.1", "11.1"] },
    { "id": 19, "tasks": ["10.2", "10.3", "10.4", "11.2"] },
    { "id": 20, "tasks": ["12"] },
    { "id": 21, "tasks": ["13.1", "14.1", "15.1", "15.2", "15.3", "15.4", "15.5", "16.1"] },
    { "id": 22, "tasks": ["13.2", "14.2", "16.2"] },
    { "id": 23, "tasks": ["13.3", "13.4"] },
    { "id": 24, "tasks": ["17"] },
    { "id": 25, "tasks": ["18.1", "18.2", "18.3", "18.4", "18.5"] },
    { "id": 26, "tasks": ["19"] }
  ]
}
```
