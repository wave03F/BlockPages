# Block Pages – ระบบจัดการเนื้อหาแบบ Block

REST API สำหรับระบบเนื้อหาแบบ Block คล้าย Notion ผู้ใช้สมัครสมาชิกแล้วรอ Super Admin อนุมัติ จากนั้นสร้าง Page ที่ประกอบด้วย Block 6 ชนิดซ้อนเป็น Tree ได้ แชร์ให้คนอื่นเป็น Editor หรือ Viewer หรือ Publish ให้คนทั่วไปอ่านโดยไม่ต้อง login

![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Tests](https://img.shields.io/badge/tests-232%20passing-brightgreen)
![Docker](https://img.shields.io/badge/Docker%20Compose-ready-2496ED?logo=docker&logoColor=white)

**Tech stack:** Node.js 22, TypeScript, Express 4, PostgreSQL 16, `pg` (SQL เขียนเอง ไม่ใช้ ORM), `node-pg-migrate`, `zod`, JWT (HS256), bcrypt, Vitest + fast-check, Docker Compose

---

## 1. Submission Info

| รายการ | ค่า |
|---|---|
| GitHub Repository | https://github.com/wave03F/BlockPages |
| API Base URL | https://blockpages-q3mh.onrender.com/api |
| Swagger UI | https://blockpages-q3mh.onrender.com/api/docs/ |
| OpenAPI spec | https://blockpages-q3mh.onrender.com/api/openapi.yaml |
| Health check | https://blockpages-q3mh.onrender.com/api/health |

**บัญชีทดสอบ** (สร้างโดย seed script ใช้ทดสอบเท่านั้น ไม่มีข้อมูลจริง)

| Role | Email | Password | หมายเหตุ |
|---|---|---|---|
| Super Admin | `admin@example.com` | `ChangeMe-Admin-1` | จัดการ User และทุก Page |
| General User | `user@example.com` | `ChangeMe-User-1` | เจ้าของ Page ตัวอย่าง "Welcome to Block Pages" (มี Block ครบ 6 ชนิด) |
| General User | `user2@example.com` | `ChangeMe-User2-1` | เป็น Editor ของ Page ตัวอย่าง |
| General User (pending) | `pending@example.com` | `ChangeMe-Pending-1` | ยังไม่ Active, login ได้ 403 จนกว่า Super Admin จะ Active |

> ⏱️ Deploy บน Render แผนฟรี service จะหลับเมื่อไม่มีคนใช้ request แรกอาจใช้เวลาราว 50 วินาที

**ลองเร็วที่สุด:** เปิด Swagger UI → `POST /auth/login` ด้วยบัญชีด้านบน → คัดลอก `token` → กด **Authorize** → เรียก `GET /pages`

---

## 2. Requirement Checklist

สถานะ: ✅ ทำแล้ว / ⚠️ ทำบางส่วน / ❌ ยังไม่ทำ
ทุกข้อด้านล่างทดสอบด้วยการยิง API จริงกับระบบที่ Deploy แล้ว และมี automated test (ดู [Testing](#9-testing))

### Required

| # | ข้อกำหนด | สถานะ | Endpoint / ไฟล์ |
|---|---|---|---|
| 1.1 | Register: username 4–20, email ไม่ซ้ำ (ไม่สนตัวพิมพ์), password ≥ 8 และเก็บแบบ bcrypt hash | ✅ | `POST /auth/register` · `src/modules/auth/auth.service.ts` · unique index `lower(email)` |
| 1.2 | สมัครแล้วสถานะ `pending` ต้องรอ Super Admin Active | ✅ | `POST /users/{id}/activate` · `src/modules/users/users.service.ts` |
| 2.1 | Login ด้วย email + password ได้ JWT | ✅ | `POST /auth/login` |
| 2.2 | User ที่ยังไม่ Active login ไม่ได้ | ✅ | 403 `ACCOUNT_PENDING` · token ของ user ที่ถูกปิดภายหลังก็ใช้ไม่ได้ทันที (อ่านสถานะจาก DB ทุก request) |
| 3.1 | Super Admin: Active / แก้ไข / ลบ User | ✅ | `GET/PATCH/DELETE /users/{id}` · `requireRole('super_admin')` |
| 3.2 | Super Admin จัดการ Page ได้ทุกหน้า | ✅ | role `admin` ใน `src/modules/pages/permissions.ts` |
| 3.3 | General User สร้าง/จัดการ Page ของตัวเอง แชร์เป็น Editor หรือ Viewer | ✅ | `PUT/DELETE /pages/{id}/shares/{userId}` |
| 3.4 | ตรวจสิทธิ์ที่ Backend ทุก API, คนไม่มีสิทธิ์ต้องไม่เห็นข้อมูล | ✅ | `src/middleware/pagePermission.ts` · ไม่มีสิทธิ์อ่านได้ **404** (ไม่บอกว่า Page มีอยู่) · มีสิทธิ์อ่านแต่ทำ action ไม่ได้ได้ **403** |
| 4.1 | Create Page | ✅ | `POST /pages` |
| 4.2 | Read: รายการ Page ที่เข้าถึงได้ แบ่งหน้า | ✅ | `GET /pages?page=&limit=` (default 20, max 100) |
| 4.3 | Read by ID: Page พร้อม Block ทั้งหมดเป็น Tree เรียงลำดับแล้ว | ✅ | `GET /pages/{id}` · query เดียวต่อหน้า แล้วประกอบ Tree ใน memory |
| 4.4 | Update: ชื่อ, แชร์, Publish | ✅ | `PATCH /pages/{id}` · `PUT /pages/{id}/shares/{userId}` · `PUT /pages/{id}/publish` |
| 4.5 | Delete เฉพาะเจ้าของและ Super Admin | ✅ | `DELETE /pages/{id}` · Editor/Viewer ได้ 403 |
| 4.6 | Page ที่ Publish อ่านได้โดยไม่ login (read-only) | ✅ | `GET /public/pages/{id}` · ไม่ส่งรายชื่อผู้ที่ได้รับแชร์ ประวัติ หรือ Block ที่ถูกลบ |
| 5.1 | heading: level 1–3, text ≤ 200 | ✅ | `src/lib/blockSchemas.ts` |
| 5.2 | text: ≤ 10,000 ตัวอักษร | ✅ | 〃 (นับเป็น code point ตรงกับ `char_length` ของ PostgreSQL) |
| 5.3 | post: title บังคับ, tags ≤ 5, ระบบบันทึกผู้เขียนและวันที่เอง | ✅ | 〃 · `authorName`/`createdAt` ที่ client ส่งมาถูกละทิ้ง และคงค่าเดิมเมื่อแก้ไข |
| 5.4 | image: อัปโหลดผ่านระบบ jpg/png/webp ≤ 5 MB, มี url/alt/caption | ✅ | `POST /pages/{id}/uploads` · ตรวจ magic bytes ของไฟล์จริง · `url` สร้างจาก `imageId` ฝั่ง server |
| 5.5 | checklist: ≤ 50 รายการ (text, done) | ✅ | `src/lib/blockSchemas.ts` |
| 5.6 | toggle: มี Block ลูก ซ้อนสูงสุด 3 ชั้น | ✅ | เกินได้ 422 · Block ที่ไม่ใช่ toggle มีลูกไม่ได้ (400) |
| 6.1 | Create Block: บนสุด / ต่อจาก Block / ภายใน toggle | ✅ | `POST /pages/{id}/blocks` `placement.type = top \| after \| inside` |
| 6.2 | Update Block เฉพาะเจ้าของ Page และ Editor | ✅ | `PATCH /blocks/{id}` (Super Admin ทำได้ด้วย) |
| 6.3 | Move: ย้ายลำดับ, เข้า/ออก toggle, ข้าม Page (ลูกย้ายตาม) | ✅ | `POST /blocks/{id}/move` (`targetPageId` สำหรับข้าม Page) |
| 6.4 | ห้ามย้าย Block เข้าไปใน Block ลูกของตัวเอง | ✅ | recursive CTE `ancestry()` ใน `blocks.repo.ts` ได้ 422 |
| 6.5 | ย้าย 1 ครั้งไม่แก้ลำดับของทุก Block | ✅ | Fractional indexing: `UPDATE` แถวเดียว ([รายละเอียด](#81-การเรียงลำดับ-block)) |
| 6.6 | Delete รวม Block ลูก กู้คืนได้ใน 7 วันที่ตำแหน่งเดิม | ✅ | `DELETE /blocks/{id}` · `POST /blocks/{id}/restore` · `GET /pages/{id}/blocks/deleted` |
| 7 | แก้ไขพร้อมกันต้องไม่ทับกันโดยไม่รู้ตัว | ✅ | Optimistic locking ด้วย `version` ได้ **409 `VERSION_CONFLICT`** พร้อมข้อมูลปัจจุบัน |
| 8 | ประวัติแก้ไขต่อ Block: ใคร, เมื่อไร, ก่อน/หลัง | ✅ | `GET /blocks/{id}/history` · ตาราง `block_history` (append-only) |
| 9 | Search ข้อความใน Block ทุก Page ที่มีสิทธิ์ ไม่รวมที่ถูกลบ | ✅ | `GET /search?q=` · PostgreSQL full-text + GIN index · รองรับภาษาไทย |
| 10 | Deploy + GitHub + API URL + บัญชีทดสอบ ≥ 2 | ✅ | [Submission Info](#1-submission-info) |

### Optional

| ข้อกำหนด | สถานะ | Endpoint / ไฟล์ |
|---|---|---|
| Real-time notification เมื่อมีคนแก้ Page ที่เปิดอยู่ | ✅ SSE | `GET /pages/{id}/events` · `src/modules/notifications/hub.ts` (ไม่ได้ทำ WebSocket) |
| เอกสาร API | ✅ Swagger/OpenAPI | `/api/docs/` · `openapi.yaml` (ไม่ได้ทำ Postman Collection) |
| Unit test: การเรียงลำดับ, การย้าย, การแก้ไขพร้อมกัน | ✅ | `test/scenarios/ordering.scenarios.test.ts`, `block-move.scenarios.test.ts`, `concurrent-editing.scenarios.test.ts` และ property tests |
| Docker Compose รันทั้งระบบด้วยคำสั่งเดียว | ✅ | `docker-compose.yml` |

---

## 3. Quick Start

### Docker Compose (แนะนำ)

```bash
cp .env.example .env          # ค่าตัวอย่างใช้รันในเครื่องได้ทันที
docker compose up --build
```

Container `api` จะรัน migration → seed บัญชีทดสอบ → start server โดยอัตโนมัติ จากนั้นเปิด http://localhost:3000/api/docs/

### Manual

ต้องมี Node.js 22+ และ PostgreSQL 16+

```bash
npm ci
cp .env.example .env          # แก้ DATABASE_URL ให้ชี้ไปที่ database ของคุณ
createdb blockpages
npm run migrate               # สร้าง schema (server ก็รัน migration ทุกครั้งที่ start)
npm run seed                  # สร้าง Super Admin, General User 3 บัญชี และ Page ตัวอย่าง
npm run dev                   # http://localhost:3000/api/health
```

Production build: `npm run build && npm start`

**Seed:** สร้างบัญชีจาก `SEED_*` ใน env (Super Admin ตัวแรกมาจาก `SEED_ADMIN_EMAIL`/`SEED_ADMIN_PASSWORD`) รันซ้ำได้โดยไม่สร้างซ้ำ (`ON CONFLICT DO NOTHING` + advisory lock)

### รัน Test

```bash
export TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
npm test              # 29 ไฟล์, 232 tests, ประมาณ 4–5 นาที
npm run typecheck
```

`TEST_DATABASE_URL` ต้องเป็น role ที่ `CREATE DATABASE` ได้ แต่ละไฟล์ test สร้างและลบ database ของตัวเอง จึงไม่แตะข้อมูลเดิม

### Environment Variables

| Variable | หน้าที่ | Default |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string (**บังคับ**) | – |
| `JWT_SECRET` | key สำหรับ sign JWT อย่างน้อย 32 ตัวอักษร (**บังคับ**) | – |
| `JWT_EXPIRES_IN` | อายุ token | `24h` |
| `BCRYPT_COST` | cost ของ bcrypt (4–15) | `12` |
| `PORT` | HTTP port | `3000` |
| `NODE_ENV` | `development` / `test` / `production` | `development` |
| `CORS_ORIGINS` | origin ของ browser ที่อนุญาต คั่นด้วย comma | ว่าง |
| `UPLOAD_DIR` | โฟลเดอร์เก็บไฟล์รูป | `./uploads` |
| `ENABLE_SSE` | เปิด Server-Sent Events | `true` |
| `SSE_HEARTBEAT_MS` | ช่วง heartbeat ของ SSE (≤ 30000) | `25000` |
| `LOGIN_RATE_LIMIT` | จำนวน login ที่ล้มเหลวต่อ IP ใน 15 นาทีก่อนได้ 429 | `10` |
| `TRUST_PROXY` | `true` เมื่ออยู่หลัง reverse proxy เพื่อให้ rate limit เห็น IP จริง | `false` |
| `LOG_LEVEL` | log level ของ pino | `info` |
| `SEED_ADMIN_*`, `SEED_USER_*`, `SEED_USER2_*`, `SEED_PENDING_*` | email/password ของบัญชี seed | – |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | ตั้งค่า database container (Compose เท่านั้น) | – |
| `TEST_DATABASE_URL` | server สำหรับ test | `postgres://postgres:postgres@localhost:5432/postgres` |

ถ้าค่าบังคับขาดหรือผิดรูปแบบ server จะแจ้งทุกปัญหาแล้วหยุดทำงานตั้งแต่ตอน start (`src/config/env.ts`)

---

## 4. Architecture & Project Structure

```
src/
  app.ts                  ประกอบ Express app (helmet, cors, JSON 1 MB, request id, log, routes)
  server.ts               migration → listen → purge job ทุกชั่วโมง → graceful shutdown
  config/env.ts           validate environment ด้วย zod
  db/                     pool + withTransaction, migrate, seed, migrations/001_init.sql
  middleware/
    authenticate.ts       ตรวจ JWT แล้วโหลด user จาก DB (ต้อง active)
    pagePermission.ts     หา role ของ user บน Page (ทั้งจาก pageId และ blockId) แล้วตรวจ capability
    validate.ts           validate body/query ด้วย zod และตรวจรูปแบบ UUID ของ path param
    rateLimit.ts          จำกัด login ที่ล้มเหลว
    errorHandler.ts       แปลงทุก error เป็นรูปแบบเดียวกัน
  lib/
    blockSchemas.ts       schema แยกตามชนิด Block + ดึงข้อความสำหรับ search
    ordering.ts           fractional key, หาเพื่อนบ้าน, retry เมื่อ key ชน, rebalance
    thai.ts               ตัดคำภาษาไทยด้วย Intl.Segmenter
    errors.ts             คลาส error พร้อม HTTP status และ code
  modules/<feature>/
    *.routes.ts           HTTP: middleware chain + validate → เรียก service
    *.service.ts          business rule + transaction
    *.repo.ts             SQL แบบ parameterized ทั้งหมด
    (auth, users, pages, blocks, uploads, search, notifications, docs)
test/                     property, scenario และ integration tests (PostgreSQL จริง)
scripts/                  compose smoke test, ตรวจระบบที่ deploy แล้ว
```

**Request pipeline** (ตัวอย่าง `PATCH /blocks/{id}`)

```mermaid
flowchart LR
    A[Request] --> B["uuidParams<br/>ตรวจรูปแบบ id"]
    B --> C["authenticate<br/>verify JWT + โหลด user จาก DB"]
    C -->|ไม่มี/ผิด/ไม่ active| X1[401]
    C --> D["pagePermission<br/>block → page → role → capability"]
    D -->|อ่านไม่ได้| X2[404]
    D -->|อ่านได้แต่ไม่มีสิทธิ์| X3[403]
    D --> E["validate<br/>zod schema"]
    E -->|ผิด| X4["400 VALIDATION_ERROR"]
    E --> F["Service<br/>transaction + lock"]
    F --> G[("PostgreSQL")]
    G --> F
    F --> H["Response JSON"]
    F -.->|หลัง commit| I["SSE hub"]
```

ตรวจสิทธิ์**ก่อน** validate body เสมอ คนที่ไม่มีสิทธิ์จึงได้ 404 แม้ body จะผิด ไม่มีทางรู้ได้ว่า Page นั้นมีอยู่

---

## 5. Database Design

Schema อยู่ที่ `src/db/migrations/001_init.sql`

```mermaid
erDiagram
    USERS ||--o{ PAGES : owns
    USERS ||--o{ PAGE_SHARES : "is shared"
    PAGES ||--o{ PAGE_SHARES : has
    PAGES ||--o{ BLOCKS : contains
    BLOCKS ||--o{ BLOCKS : "parent of"
    BLOCKS ||--o{ BLOCK_HISTORY : records
    PAGES ||--o{ UPLOADS : "uploaded to"
    USERS ||--o{ UPLOADS : uploads

    USERS {
        uuid id PK
        varchar username "4-20 chars, CHECK"
        varchar email UK "unique on lower(email)"
        varchar password_hash "bcrypt"
        enum role "super_admin | general_user"
        enum status "pending | active"
        timestamptz created_at
        timestamptz updated_at
    }
    PAGES {
        uuid id PK
        uuid owner_id FK "ON DELETE CASCADE"
        varchar title "1-200 chars"
        boolean is_published
        timestamptz created_at
        timestamptz updated_at "index (updated_at DESC, id DESC)"
    }
    PAGE_SHARES {
        uuid page_id PK,FK
        uuid user_id PK,FK
        enum role "editor | viewer"
        timestamptz created_at
    }
    BLOCKS {
        uuid id PK
        uuid page_id FK
        uuid parent_id FK "self reference, null = top level"
        enum type "6 block types"
        jsonb data "validated per type"
        varchar position_key "COLLATE C, fractional index"
        int version "optimistic locking"
        text search_text "segmented text"
        tsvector search_tsv "generated, GIN index"
        timestamptz deleted_at "soft delete"
        uuid deleted_by FK
        uuid deletion_batch_id "one id per delete action"
        uuid created_by FK
        timestamptz created_at
        timestamptz updated_at
    }
    BLOCK_HISTORY {
        bigserial id PK
        uuid block_id FK "ON DELETE CASCADE"
        uuid page_id "no FK, page at write time"
        uuid editor_id FK "ON DELETE SET NULL"
        varchar editor_username "kept after user delete"
        enum kind "create | update | move | delete | restore"
        jsonb data_before
        jsonb data_after
        int version_after
        timestamptz created_at
    }
    UPLOADS {
        uuid id PK
        uuid page_id FK "ON DELETE SET NULL"
        uuid uploader_id FK "ON DELETE SET NULL"
        varchar stored_name UK "server generated"
        varchar content_type "jpeg | png | webp CHECK"
        int size_bytes "1 to 5242880 CHECK"
        timestamptz created_at
    }
```

**Index สำคัญ**

| Index | ใช้ทำอะไร |
|---|---|
| `blocks_sibling_key_uq` UNIQUE `(page_id, COALESCE(parent_id, zero-uuid), position_key)` | key ไม่ซ้ำในกลุ่มพี่น้อง **รวมแถวที่ถูก soft delete** จึงสงวนตำแหน่งเดิมไว้ให้ restore |
| `blocks_page_parent_pos_idx (page_id, parent_id, position_key)` | หาเพื่อนบ้านตอน insert/move และโหลด Tree เรียงลำดับ |
| `blocks_search_gin_idx` GIN `(search_tsv)` | full-text search |
| `blocks_deleted_idx`, `blocks_batch_idx` (partial) | รายการที่ถูกลบ, restore ทั้ง batch, purge |
| `users_email_lower_uq` UNIQUE `lower(email)` | email ไม่ซ้ำแบบไม่สนตัวพิมพ์ ระดับ DB |
| `page_shares` PK `(page_id, user_id)` + index `user_id` | แชร์ได้ครั้งเดียวต่อคน และหา Page ที่ถูกแชร์ให้ user |
| `block_history_block_idx (block_id, created_at DESC, id DESC)` | อ่านประวัติล่าสุดก่อน |

**เหตุผลของการออกแบบ**
- **`data` เป็น `jsonb` ตารางเดียว** ไม่แยกตารางต่อชนิด เพราะ 6 ชนิดมี field ต่างกันแต่มีพฤติกรรมเรื่อง Tree, ลำดับ, version และ soft delete เหมือนกัน จึงเขียน query ของ Tree ชุดเดียว ส่วนความถูกต้องของ `data` ใช้ zod schema แบบ strict คุมที่ชั้น application
- **`search_text` แยกจาก `data`** เก็บข้อความที่ตัดคำแล้วของแต่ละชนิด ทำให้ `search_tsv` เป็น generated column และใช้ GIN index ได้ตรง ๆ
- **ประวัติเก็บ `editor_username` ซ้ำไว้** เพื่อให้ยังรู้ว่าใครแก้ แม้ user คนนั้นถูกลบไปแล้ว

---

## 6. Sequence Diagrams

### 6.1 Register → Super Admin Active → Login

```mermaid
sequenceDiagram
    actor U as User
    actor A as Super Admin
    participant API
    participant DB as PostgreSQL

    U->>API: POST /auth/register (username, email, password)
    API->>API: zod: username 4-20, email, password 8+ chars
    alt ข้อมูลผิด
        API-->>U: 400 VALIDATION_ERROR (field, rule)
    else email ซ้ำ (unique lower(email))
        API->>DB: INSERT users
        DB-->>API: 23505 unique violation
        API-->>U: 409 CONFLICT field email
    else สำเร็จ
        API->>API: bcrypt.hash(password, cost 12)
        API->>DB: INSERT users status=pending
        API-->>U: 201 user status pending
    end

    U->>API: POST /auth/login
    API->>DB: SELECT user by lower(email)
    API->>API: bcrypt.compare (ใช้ dummy hash ถ้าไม่พบ email)
    alt email ไม่พบ หรือ password ผิด
        API-->>U: 401 Invalid email or password (ข้อความเดียวกัน)
    else status = pending
        API-->>U: 403 ACCOUNT_PENDING
    end

    A->>API: POST /users/{id}/activate (Bearer admin token)
    API->>API: authenticate + requireRole super_admin
    API->>DB: UPDATE users SET status=active
    API-->>A: 200 user status active

    U->>API: POST /auth/login
    API->>DB: SELECT user
    API->>API: bcrypt.compare ok, status active
    API-->>U: 200 token (JWT sub, role, exp 24h)
```

### 6.2 Read Page พร้อมการตรวจสิทธิ์ และ Public read

```mermaid
sequenceDiagram
    actor C as Client
    participant MW as authenticate + pagePermission
    participant S as PageService
    participant DB as PostgreSQL

    C->>MW: GET /pages/{id} (Bearer token)
    MW->>DB: SELECT user WHERE id = sub (ต้อง active)
    MW->>DB: SELECT page LEFT JOIN page_shares ของ user (1 query)
    MW->>MW: resolveRole: super_admin=admin, owner, editor, viewer, none
    alt ไม่พบ Page หรือ role = none
        MW-->>C: 404 NOT_FOUND (ไม่เปิดเผยว่า Page มีอยู่)
    else role มีสิทธิ์ read (admin, owner, editor, viewer)
        MW->>S: getWithTree(access)
        S->>DB: SELECT blocks WHERE page_id AND deleted_at IS NULL ORDER BY position_key COLLATE C
        S->>S: buildBlockTree ใน memory O(n)
        S-->>C: 200 page + role + blocks (children ซ้อน)
    end

    C->>MW: DELETE /pages/{id} ในฐานะ editor
    MW-->>C: 403 FORBIDDEN (อ่านได้ แต่ไม่มี capability delete)

    C->>S: GET /public/pages/{id} (ไม่มี token)
    S->>DB: SELECT page WHERE id AND is_published = true
    alt ยังไม่ Publish
        S-->>C: 404 NOT_FOUND
    else Publish แล้ว
        S->>DB: SELECT live blocks
        S-->>C: 200 id, title, blocks (ไม่มี shares, history, email)
    end
```

### 6.3 Create Block (top / after / inside) พร้อม validate และความลึก toggle

```mermaid
sequenceDiagram
    actor E as Owner or Editor
    participant API
    participant S as BlockService
    participant DB as PostgreSQL

    E->>API: POST /pages/{pageId}/blocks (type, data, placement)
    API->>API: authenticate + pagePermission edit
    API->>S: create
    S->>S: parseBlockData(type, data) ด้วย strict zod schema
    alt data ผิดเงื่อนไขของชนิด
        S-->>E: 400 VALIDATION_ERROR เช่น data.level, data.tags
    end
    S->>DB: BEGIN, SELECT pages FOR UPDATE
    alt placement = top
        S->>S: parent = null, slot = first
    else placement = after X
        S->>DB: SELECT X (live, same page)
        S->>S: parent = X.parent, slot = after X.key
    else placement = inside T
        S->>DB: SELECT T (live, same page)
        alt T ไม่ใช่ toggle
            S-->>E: 400 must reference a toggle block
        end
        S->>S: parent = T, slot = first
    else ไม่ระบุ
        S->>S: parent = null, slot = last
    end
    opt type = toggle และมี parent
        S->>DB: recursive CTE นับ toggle จาก parent ขึ้นไปถึง root
        alt level + 1 มากกว่า 3
            S-->>E: 422 UNPROCESSABLE nesting เกิน 3 ชั้น
        end
    end
    S->>S: post: authorName = username, createdAt = now
    S->>DB: image: SELECT uploads WHERE id = imageId (ไม่พบได้ 400)
    S->>DB: SELECT key ของเพื่อนบ้าน 2 ตัว (รวมแถวที่ถูกลบ)
    S->>S: generateBetween(a, b)
    S->>DB: SAVEPOINT, INSERT block version 1
    alt key ชนกับ request อื่นพร้อมกัน (23505)
        S->>DB: ROLLBACK TO SAVEPOINT แล้วสร้าง key ใหม่ (สูงสุด 3 ครั้ง)
    end
    S->>DB: INSERT block_history kind=create, UPDATE pages.updated_at, COMMIT
    S-->>E: 201 block
    S--)S: SSE publish create ไปยังคนอื่นที่เปิด Page
```

### 6.4 Move Block (ภายใน Page / เข้า-ออก toggle / ข้าม Page)

```mermaid
sequenceDiagram
    actor E as Editor
    participant S as BlockService
    participant DB as PostgreSQL

    E->>S: POST /blocks/{id}/move (version, placement, targetPageId?)
    S->>DB: BEGIN, SELECT page_id ของ block
    opt ข้าม Page
        S->>DB: ตรวจสิทธิ์ edit บน Page ปลายทาง (ไม่มีได้ 404 หรือ 403)
    end
    S->>DB: SELECT pages WHERE id IN (source, target) ORDER BY id FOR UPDATE
    Note over S,DB: lock Page เรียงตาม id เสมอ จึงไม่เกิด deadlock
    S->>DB: SELECT block FOR UPDATE
    alt block ถูกลบแล้ว
        S-->>E: 404 NOT_FOUND
    else version ไม่ตรง
        S-->>E: 409 VERSION_CONFLICT + current block
    end
    S->>S: resolvePlacement บน Page ปลายทาง
    opt มี parent ใหม่ (ย้ายเข้า toggle)
        S->>DB: recursive CTE ไล่จาก parent ใหม่ขึ้นไปถึง root
        alt พบ block ที่กำลังย้ายบนเส้นทาง
            S-->>E: 422 ห้ามย้ายเข้า Block ลูกของตัวเอง
        end
        S->>DB: recursive CTE หาความลึก toggle ใต้ block ที่ย้าย
        alt level + depth มากกว่า 3
            S-->>E: 422 nesting เกิน 3 ชั้น
        end
    end
    S->>DB: SELECT key ของเพื่อนบ้าน 2 ตัวที่ตำแหน่งใหม่
    S->>DB: UPDATE blocks SET page_id, parent_id, position_key, version+1 WHERE id AND version
    Note over S,DB: เขียนลำดับแค่ 1 แถว ไม่แตะ position_key ของ Block อื่น
    opt ข้าม Page
        S->>DB: recursive CTE UPDATE page_id ของลูกหลานทั้งหมด (parent และ key คงเดิม)
    end
    S->>DB: INSERT block_history kind=move (ตำแหน่งก่อน/หลัง), touch pages, COMMIT
    S-->>E: 200 block (version ใหม่)
```

### 6.5 Update Block + Optimistic Locking

```mermaid
sequenceDiagram
    actor A as User A
    actor B as User B
    participant S as BlockService
    participant DB as PostgreSQL

    A->>S: GET /blocks/{id}
    S-->>A: version 3
    B->>S: GET /blocks/{id}
    S-->>B: version 3

    par แก้พร้อมกัน
        A->>S: PATCH data, version 3
    and
        B->>S: PATCH data, version 3
    end

    S->>DB: (A) BEGIN, lock page, SELECT block FOR UPDATE
    S->>S: (A) validate data ตาม type เดิม (ห้ามส่ง type)
    S->>DB: (A) UPDATE blocks SET data, version = version+1 WHERE id AND version = 3
    DB-->>S: 1 row, version 4
    S->>DB: (A) INSERT block_history kind=update, data_before, data_after, COMMIT
    S-->>A: 200 version 4

    Note over S,DB: B รอ lock จนกว่า A จะ commit
    S->>DB: (B) SELECT block FOR UPDATE ได้ version 4
    S->>DB: (B) UPDATE ... WHERE version = 3
    DB-->>S: 0 rows
    S-->>B: 409 VERSION_CONFLICT + current (version 4) + currentVersion
    Note over B: B โหลดข้อมูลล่าสุด รวมการแก้ แล้วส่งใหม่ด้วย version 4

    alt ไม่ส่ง version
        S-->>B: 428 VERSION_REQUIRED
    end
```

### 6.6 Delete (soft, รวมลูก) และ Restore ภายใน 7 วัน

```mermaid
sequenceDiagram
    actor E as Editor
    participant S as BlockService
    participant DB as PostgreSQL
    participant J as Purge job (ทุกชั่วโมง)

    E->>S: DELETE /blocks/{id}
    S->>DB: BEGIN, lock page, SELECT block FOR UPDATE
    S->>DB: recursive CTE: UPDATE ตัวเองและลูกหลานที่ยังไม่ถูกลบ SET deleted_at, deletion_batch_id = batch ใหม่
    Note over S,DB: position_key ไม่เปลี่ยน และยังอยู่ใน unique index จึงไม่มีใครได้ตำแหน่งนี้ไป
    S->>DB: INSERT block_history kind=delete, COMMIT
    S-->>E: 200 deletedCount, deletionBatchId

    E->>S: GET /pages/{pageId}/blocks/deleted
    S-->>E: รายการที่ลบใน 7 วัน + restorableUntil

    E->>S: POST /blocks/{id}/restore
    S->>DB: BEGIN, lock page, SELECT block FOR UPDATE
    alt ยังไม่ถูกลบ
        S-->>E: 404 NOT_FOUND
    else ลบมาเกิน 7 วัน
        S-->>E: 410 RESTORE_EXPIRED
    else parent ยังถูกลบอยู่
        S-->>E: 409 PARENT_DELETED (ให้ restore parent ก่อน)
    else กู้คืนได้
        S->>DB: UPDATE blocks SET deleted_at = NULL WHERE deletion_batch_id = batch
        Note over S,DB: ได้ parent และ key เดิม จึงกลับตำแหน่งเดิมพร้อมลูก
        S->>DB: INSERT block_history kind=restore, COMMIT
        S-->>E: 200 block
    end

    J->>DB: DELETE FROM blocks WHERE deleted_at < now() - 7 days
```

### 6.7 Search ตามสิทธิ์

```mermaid
sequenceDiagram
    actor U as User
    participant S as SearchService
    participant DB as PostgreSQL

    U->>S: GET /search?q=คำค้น&page=1&limit=20
    alt q ว่าง หรือยาวเกิน 200 ตัวอักษร
        S-->>U: 400 VALIDATION_ERROR
    end
    S->>S: thaiSegment(q) ด้วย Intl.Segmenter
    alt ไม่มีคำที่ค้นได้ เช่นมีแต่เครื่องหมาย
        S-->>U: 200 items ว่าง
    end
    S->>DB: blocks JOIN pages, search_tsv @@ plainto_tsquery(simple, q)
    Note over S,DB: WHERE deleted_at IS NULL และ (super admin หรือ owner = user หรือ EXISTS page_shares) อยู่ใน SQL เดียว
    DB-->>S: ts_rank DESC + ts_headline snippet ครอบคำด้วย [[ ]]
    S-->>U: 200 items (blockId, type, snippet, pageId, pageTitle) + total, totalPages
```

### 6.8 Real-time notification (SSE)

```mermaid
sequenceDiagram
    actor V as Viewer เปิด Page อยู่
    actor E as Editor
    participant API
    participant H as InProcessHub

    V->>API: GET /pages/{id}/events?access_token=JWT
    API->>API: authenticate + pagePermission read (ไม่มีสิทธิ์ได้ 404)
    API->>H: subscribe(pageId, userId, response)
    API-->>V: 200 text/event-stream ตามด้วย ": connected"
    loop ทุก 25 วินาที
        H-->>V: ": ping" (heartbeat)
    end

    E->>API: PATCH /blocks/{blockId}
    API->>API: transaction COMMIT
    API->>H: publish(pageId, event, ยกเว้น connection ของ editor เอง)
    H-->>V: event: update + data: kind, pageId, blockId, version, editor, at
    Note over V: event มีแค่ metadata ไม่มีเนื้อหา Block ฝั่ง client ต้อง GET ใหม่ผ่านการตรวจสิทธิ์

    E->>API: DELETE /pages/{id}/shares/{viewerId} (โดย owner)
    API->>H: closeUser(pageId, viewerId)
    H-->>V: ปิด stream ทันที
```

### 6.9 Image upload

```mermaid
sequenceDiagram
    actor E as Editor
    participant API
    participant FS as File system
    participant DB as PostgreSQL

    E->>API: POST /pages/{pageId}/uploads (multipart field file)
    API->>API: authenticate + pagePermission edit
    API->>API: multer memory storage limit 5 MB
    alt ไฟล์ใหญ่เกิน 5 MB
        API-->>E: 413 PAYLOAD_TOO_LARGE
    end
    API->>API: file-type ตรวจ magic bytes ของไฟล์จริง
    alt ไม่ใช่ jpeg, png, webp หรือ content-type/นามสกุลไม่ตรงกับเนื้อไฟล์
        API-->>E: 415 UNSUPPORTED_MEDIA_TYPE
    end
    API->>FS: เขียนไฟล์ชื่อ uuid.ext ที่ server สร้าง (ไม่ใช้ชื่อจาก client)
    API->>DB: INSERT uploads (uploader_id, content_type, size_bytes)
    alt INSERT ล้มเหลว
        API->>FS: ลบไฟล์ทิ้ง
    end
    API-->>E: 201 id, url /api/uploads/{id}
    E->>API: POST /pages/{pageId}/blocks type image, data imageId, alt, caption
    API->>DB: ตรวจว่า imageId มีอยู่ใน uploads แล้วกำหนด url ฝั่ง server
    API-->>E: 201 image block
```

---

## 7. Key Design Decisions

### 7.1 การเรียงลำดับ Block

**ปัญหา:** โจทย์กำหนดว่าย้าย 1 ครั้งต้องไม่แก้ลำดับของทุก Block ถ้าเก็บลำดับเป็นเลข 1, 2, 3 การแทรกตรงกลางต้องเลื่อนเลขทุกแถวที่อยู่ถัดไป

**ตัวเลือก:** เลขจำนวนเต็มเว้นช่อง (gap numbering) ช่องหมดเร็วเมื่อแทรกจุดเดิมซ้ำ ต้อง renumber บ่อย · linked list (`prev_id`) ย้ายต้องแก้ 3 แถว และอ่านลำดับต้องไล่ทีละแถวหรือใช้ recursive query · **fractional indexing (string key)** หา key ใหม่ระหว่าง key ของเพื่อนบ้าน 2 ตัวได้เสมอ

**สิ่งที่เลือก:** `position_key` แบบ fractional index (ไลบรารี `fractional-indexing`) ภายในกลุ่มพี่น้อง (parent เดียวกัน) เรียงด้วย `COLLATE "C"` เพื่อให้ลำดับใน PostgreSQL ตรงกับลำดับ byte ใน JavaScript

**เหตุผล:** insert หรือ move ใช้ `SELECT` เพื่อนบ้าน 2 ตัวผ่าน index แล้ว `UPDATE`/`INSERT` แค่ 1 แถว อ่าน Tree เรียงลำดับได้ด้วย `ORDER BY` ตรง ๆ test `Property 30` ยืนยันว่าการย้ายเปลี่ยน key ของ Block ที่ย้ายเท่านั้น

**Trade-off:** key ยาวขึ้นเมื่อแทรกจุดเดิมซ้ำมาก ๆ ถ้า key ยาวเกิน 64 ตัวอักษร ระบบจะ rebalance key ของพี่น้อง**เฉพาะใต้ parent นั้น**ใน transaction เดียว ซึ่งนาน ๆ จะเกิดครั้ง · request 2 ตัวที่แทรกจุดเดียวกันพร้อมกันอาจได้ key เดียวกัน unique index จะจับได้ แล้วระบบ retry ด้วย savepoint (สูงสุด 3 ครั้ง)

### 7.2 การเก็บ Tree และการ query

เลือก **adjacency list** (`parent_id`) แทน closure table หรือ materialized path เพราะโจทย์ต้องย้าย subtree บ่อย ถ้าใช้ closure table หรือ path การย้ายต้องเขียนแถวของลูกหลานทั้งหมด แต่ adjacency list ย้ายภายใน Page ได้ด้วยการแก้แถวเดียว ส่วนการอ่านทั้ง Page ใช้ **query เดียว** (`WHERE page_id = $1 AND deleted_at IS NULL ORDER BY position_key`) แล้วประกอบ Tree ใน memory แบบ O(n) จำนวน query จึงไม่โตตามจำนวน Block (มี test ยืนยัน) ส่วน query ที่ต้องเดิน Tree (หา ancestor, ลูกหลาน) ใช้ recursive CTE ซึ่งลึกไม่มาก เพราะ toggle ซ้อนได้แค่ 3 ชั้น

**Trade-off:** การย้ายข้าม Page ต้อง `UPDATE page_id` ของลูกหลานทุกแถว เพราะเก็บ `page_id` ไว้ทุกแถวเพื่อให้โหลด Page และตรวจสิทธิ์ได้เร็ว แต่ยังไม่แก้ `position_key` ของแถวใดนอกจาก Block ที่ย้าย

### 7.3 ตรวจ Cycle และความลึกสูงสุด 3 ชั้น

ก่อนย้ายเข้า parent ใหม่ ระบบใช้ recursive CTE ไล่จาก parent ใหม่ขึ้นไปถึง root ในครั้งเดียวได้ 2 ค่า
1. **มี Block ที่กำลังย้ายอยู่บนเส้นทางไหม** ถ้ามี แปลว่ากำลังย้ายเข้าลูกหลานของตัวเอง ระบบตอบ 422
2. **จำนวน toggle บนเส้นทาง** (`level`)

จากนั้นหา **ความลึก toggle ใต้ Block ที่ย้าย** (`depth`) ถ้า `level + depth > 3` ระบบตอบ 422 การนับรวมลูกหลานที่ถูกลบด้วย เพราะ restore ภายหลังจะไม่ตรวจความลึกซ้ำ ทั้งหมดทำหลัง lock แถวแล้ว จึงไม่มี request อื่นแทรกระหว่างตรวจกับเขียน

### 7.4 Concurrency control

**ตัวเลือก:** last-write-wins (ไม่ตรงโจทย์) · pessimistic lock ค้างไว้ระหว่างผู้ใช้แก้ (ไม่เหมาะกับ HTTP แบบ stateless) · ETag/`If-Match` · **`version` column + optimistic locking**

**สิ่งที่เลือก:** client ส่ง `version` ที่อ่านไปใน body แล้ว server ทำ `UPDATE ... WHERE id = $1 AND version = $2` การเทียบกับการเขียนจึงเป็น statement เดียวที่ atomic ถ้าได้ 0 แถว ระบบตอบ `409 VERSION_CONFLICT` พร้อม Block ปัจจุบัน client จึงรวมการแก้ได้โดยไม่ต้องยิงซ้ำ ไม่ส่ง version ได้ `428` การ move ใช้ version เดียวกันนี้ด้วย

**เพิ่มเติม:** ทุกการเขียน Block lock แถว `pages` (เรียงตาม id) ก่อน แล้วจึง lock แถว Block จึงไม่เกิด deadlock แม้มีการย้ายข้าม Page พร้อมกัน

**Trade-off:** การเขียนภายใน Page เดียวกันทำทีละ request (serialize) ยอมรับได้สำหรับ editor ที่มีคนแก้ไม่กี่คนพร้อมกัน · ใช้ version ใน body แทน ETag เพราะ client อ่านและส่งง่ายกว่า และใช้ได้ทั้ง update และ move

### 7.5 Soft delete และ Restore กลับตำแหน่งเดิม

ลบโดยตั้ง `deleted_at` และ `deletion_batch_id` เดียวกันให้ Block และลูกหลานที่ยังไม่ถูกลบ โดย**ไม่แก้ `parent_id` และ `position_key`** และเพราะ unique index ของพี่น้องรวมแถวที่ถูกลบด้วย (และการหาเพื่อนบ้านก็รวมแถวที่ถูกลบ) จึงไม่มี Block ใหม่ได้ key นั้นไป ตอน restore ระบบล้าง `deleted_at` ของ batch นั้น Block จึงกลับไปอยู่ใต้ parent เดิมและลำดับ key เดิม

**กรณีตำแหน่งเดิมเปลี่ยนไปแล้ว**
- **มี Block ใหม่แทรกเข้ามาใกล้ตำแหน่งเดิม:** Block ที่กู้คืนจะกลับไปตาม key เดิม และเรียงกับ Block ใหม่ตามค่า key
- **parent ยังถูกลบอยู่:** ระบบตอบ `409 PARENT_DELETED` ให้ restore parent ก่อน
- **ลบมาเกิน 7 วัน:** ระบบตอบ `410 RESTORE_EXPIRED`
- **ลูกที่ถูกลบแยกไว้ก่อนหน้า:** เป็นคนละ batch จึงยังถูกลบอยู่ ไม่ฟื้นกลับมาเองโดยไม่ได้ตั้งใจ

**Trade-off:** แถวที่ถูกลบยังอยู่ใน table และใน index จนกว่า purge job (ทุกชั่วโมง) จะลบแถวที่เกิน 7 วันออกถาวร

### 7.6 Block history

ใช้ตาราง `block_history` แบบ append-only (ไม่มี endpoint ใดแก้หรือลบ) เขียน**ใน transaction เดียวกับการเปลี่ยนแปลง** ถ้าการเขียนล้ม ประวัติก็ไม่เกิด และไม่มีการเปลี่ยนแปลงที่ไม่มีประวัติ เก็บ `kind` (create, update, move, delete, restore), `data_before`, `data_after`, `editor_username` และ `version_after` สำหรับ move ก่อน/หลังคือตำแหน่ง (page, parent, key) เลือกเขียนประวัติใน application แทน DB trigger เพราะต้องรู้ว่าใครเป็นผู้แก้ และให้ test ตรวจได้ตรง ๆ

### 7.7 การตรวจสิทธิ์แบบรวมศูนย์

สิทธิ์ทั้งหมดอยู่ในตาราง capability เดียว (`src/modules/pages/permissions.ts`)

| Role บน Page | read | edit | share | publish | delete |
|---|---|---|---|---|---|
| admin (Super Admin) | ✅ | ✅ | ✅ | ✅ | ✅ |
| owner | ✅ | ✅ | ✅ | ✅ | ✅ |
| editor | ✅ | ✅ | – | – | – |
| viewer | ✅ | – | – | – | – |
| none | – | – | – | – | – |

ทุก route ที่เกี่ยวกับ Page/Block/Upload/History/SSE ใช้ middleware `pagePermission(capability)` ตัวเดียวกัน middleware นี้หา Page จาก `pageId` หรือจาก `blockId` แล้วอ่าน owner กับ share role ใน query เดียว การย้ายข้าม Page ตรวจสิทธิ์ edit บน**ทั้งสอง** Page ภายใน transaction ส่วน search ใส่เงื่อนไขสิทธิ์ไว้ใน SQL ตรง ๆ ไม่ได้กรองทีหลัง และ `authenticate` อ่าน role กับ status จาก DB ทุก request ถ้า user ถูกปิดหรือถูกลด role จะมีผลทันที ไม่ต้องรอ token หมดอายุ

### 7.8 การ validate ตามชนิด Block

แต่ละชนิดมี zod schema แบบ `strict` (field ที่ไม่รู้จักได้ 400) และ error บอกชื่อ field กับกฎที่ผิด เช่น `data.tags: must have at most 5 tags` field ที่ server เป็นเจ้าของ (post `authorName`/`createdAt`, image `url`) รับได้แต่ถูกละทิ้ง แล้ว server เป็นผู้กำหนดค่าเอง ความยาวนับเป็น Unicode code point และปฏิเสธ NUL กับ lone surrogate ที่ PostgreSQL เก็บไม่ได้ ฐานข้อมูลมี `CHECK` ซ้อนอีกชั้นในส่วนที่ทำได้ (ความยาว username, title, ชนิดและขนาดไฟล์)

### 7.9 Search

ใช้ **PostgreSQL full-text** (`tsvector` generated column + GIN index + `plainto_tsquery('simple')`) แทน `LIKE '%q%'` เพราะ LIKE ใช้ index ปกติไม่ได้และต้อง scan ทั้งตาราง ภาษาไทยไม่มีช่องว่างระหว่างคำ ระบบจึงตัดคำด้วย `Intl.Segmenter('th')` ทั้งตอนบันทึก (`search_text`) และตอนค้น ผลลัพธ์เรียงด้วย `ts_rank` และมี snippet จาก `ts_headline`

**ข้อจำกัด:** ค้นเป็น "คำ" ไม่ใช่ substring (ค้น `plan` ไม่เจอ `planning`) · config `simple` ไม่ทำ stemming · คุณภาพการตัดคำไทยขึ้นกับ dictionary ของ ICU ใน Node

---

## 8. API Reference

ทุก path ขึ้นต้นด้วย `/api` เอกสารเต็มพร้อมตัวอย่างของทั้ง 6 ชนิด Block อยู่ที่ [Swagger UI](https://blockpages-q3mh.onrender.com/api/docs/)

| Method | Path | Auth / สิทธิ์ | คำอธิบาย |
|---|---|---|---|
| GET | `/health` | – | ตรวจ DB (200 หรือ 503) |
| POST | `/auth/register` | – | สมัคร (status pending) |
| POST | `/auth/login` | – | รับ JWT (rate limited) |
| GET | `/auth/me` | user | ข้อมูลตัวเอง |
| GET | `/users?status=&page=&limit=` | super_admin | รายการ User |
| PATCH | `/users/{userId}` | super_admin | แก้ username, email, role, status |
| POST | `/users/{userId}/activate` | super_admin | Active user |
| DELETE | `/users/{userId}` | super_admin | ลบ user (Page ของเขาถูกลบตาม) |
| POST | `/pages` | user | สร้าง Page |
| GET | `/pages?page=&limit=` | user | Page ที่เข้าถึงได้ พร้อม `role` |
| GET | `/pages/{pageId}` | read | Page + Block Tree |
| PATCH | `/pages/{pageId}` | edit | เปลี่ยนชื่อ |
| DELETE | `/pages/{pageId}` | delete (owner, admin) | ลบ Page |
| GET | `/pages/{pageId}/shares` | share | รายชื่อผู้ได้รับแชร์ |
| PUT | `/pages/{pageId}/shares/{userId}` | share | แชร์หรือเปลี่ยนเป็น `editor`/`viewer` |
| DELETE | `/pages/{pageId}/shares/{userId}` | share | ยกเลิกการแชร์ |
| PUT | `/pages/{pageId}/publish` | publish | ตั้งค่า Publish |
| GET | `/public/pages/{pageId}` | – | อ่าน Page ที่ Publish |
| POST | `/pages/{pageId}/blocks` | edit | สร้าง Block |
| GET | `/pages/{pageId}/blocks/deleted` | edit | Block ที่ลบใน 7 วัน |
| GET | `/blocks/{blockId}` | read | Block เดียว |
| PATCH | `/blocks/{blockId}` | edit | แก้ `data` (ต้องส่ง `version`) |
| POST | `/blocks/{blockId}/move` | edit (ทั้งสอง Page) | ย้าย (ต้องส่ง `version`) |
| DELETE | `/blocks/{blockId}` | edit | soft delete รวมลูก |
| POST | `/blocks/{blockId}/restore` | edit | กู้คืน |
| GET | `/blocks/{blockId}/history` | read | ประวัติ ใหม่สุดก่อน |
| POST | `/pages/{pageId}/uploads` | edit | อัปโหลดรูป (multipart `file`) |
| GET | `/uploads/{uploadId}` | optional | ไฟล์รูป (ไม่ login ได้เฉพาะรูปบน Page ที่ Publish) |
| GET | `/search?q=&pageId=&page=&limit=` | user | ค้นหา |
| GET | `/pages/{pageId}/events` | read | SSE (`?access_token=` ได้) |
| GET | `/docs/` · `/openapi.yaml` | – | เอกสาร API |

### ตัวอย่าง request

**Create Block ทั้ง 6 ชนิด** (`POST /pages/{pageId}/blocks`)

```jsonc
{ "type": "heading",   "data": { "level": 1, "text": "Project plan" }, "placement": { "type": "top" } }
{ "type": "text",      "data": { "text": "Hello" }, "placement": { "type": "after", "referenceBlockId": "<blockId>" } }
{ "type": "post",      "data": { "title": "Release", "body": "Notes", "tags": ["news", "v1"] } }
{ "type": "image",     "data": { "imageId": "<uploadId>", "alt": "Logo", "caption": "Our logo" } }
{ "type": "checklist", "data": { "items": [{ "text": "Write tests", "done": true }, { "text": "Deploy", "done": false }] } }
{ "type": "toggle",    "data": { "title": "Details", "collapsed": false } }
{ "type": "text",      "data": { "text": "Inside the toggle" }, "placement": { "type": "inside", "referenceBlockId": "<toggleId>" } }
```

ไม่ระบุ `placement` = ต่อท้ายระดับบนสุด · post response จะมี `authorName` และ `createdAt` ที่ระบบเติมให้

**Move** (`POST /blocks/{blockId}/move`)

```json
{ "version": 1, "placement": { "type": "inside", "referenceBlockId": "<toggleId>" } }
{ "version": 2, "placement": { "type": "top" }, "targetPageId": "<otherPageId>" }
```

**Update ที่เกิด 409** (`PATCH /blocks/{blockId}` ด้วย version เก่า)

```json
{ "version": 1, "data": { "text": "stale edit" } }
```

```json
{
  "status": 409,
  "code": "VERSION_CONFLICT",
  "message": "The block was changed by someone else; reload it and retry",
  "current": { "id": "…", "type": "text", "data": { "text": "latest" }, "version": 2, "…": "…" },
  "currentVersion": 2
}
```

### Error format และ status code

ทุก error มีรูปแบบ `{ status, code, message, details? }` ส่วน validation error จะมี `details: [{ field, rule }]`

```json
{ "status": 400, "code": "VALIDATION_ERROR", "message": "Validation failed",
  "details": [{ "field": "data.level", "rule": "must be an integer between 1 and 3" }] }
```

| Status | Code | เมื่อไร |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `BAD_REQUEST`, `INVALID_SHARE_TARGET` | ข้อมูลผิด, id ผิดรูปแบบ, แชร์ให้คนที่ไม่มีอยู่/ไม่ active/เจ้าของ |
| 401 | `UNAUTHORIZED` | ไม่มี token, token ผิดหรือหมดอายุ, login ผิด |
| 403 | `FORBIDDEN`, `ACCOUNT_PENDING` | มีสิทธิ์อ่านแต่ทำ action นั้นไม่ได้, บัญชียังไม่ Active |
| 404 | `NOT_FOUND` | ไม่พบ **หรือไม่มีสิทธิ์อ่าน** |
| 409 | `VERSION_CONFLICT`, `CONFLICT`, `PARENT_DELETED`, `CONCURRENT_MOVE`, `POSITION_CONFLICT` | แก้ชนกัน, email ซ้ำ, restore ใต้ parent ที่ถูกลบ |
| 410 | `RESTORE_EXPIRED` | restore หลัง 7 วัน |
| 413 | `PAYLOAD_TOO_LARGE` | รูปเกิน 5 MB หรือ JSON เกิน 1 MB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | ไฟล์ไม่ใช่ jpeg/png/webp จริง |
| 422 | `UNPROCESSABLE` | ย้ายเข้าลูกหลานตัวเอง, toggle ซ้อนเกิน 3 ชั้น |
| 428 | `VERSION_REQUIRED` | update/move โดยไม่ส่ง `version` |
| 429 | `RATE_LIMITED` | login ล้มเหลวเกินกำหนด |
| 500 | `INTERNAL_ERROR` | ข้อผิดพลาดภายใน (ตอบข้อความกลาง ๆ พร้อม `requestId` รายละเอียดอยู่ใน log ฝั่ง server เท่านั้น) |

---

## 9. Testing

```bash
npm test     # ต้องตั้ง TEST_DATABASE_URL (ดู Quick Start)
```

ผลล่าสุด: **29 ไฟล์, 232 tests ผ่านทั้งหมด** ทุก test รันกับ PostgreSQL จริง (แต่ละไฟล์สร้าง database ของตัวเอง) ไม่ได้ mock DB เพราะสิ่งที่ต้องพิสูจน์ คือ lock, unique index, recursive CTE และ collation อยู่ใน DB ทั้งหมด CI (`.github/workflows/ci.yml`) รัน typecheck, build และ test กับ PostgreSQL 16

| หัวข้อ | ไฟล์ | ตรวจอะไร |
|---|---|---|
| การเรียงลำดับ | `test/scenarios/ordering.scenarios.test.ts`, `test/blocks/ordering.test.ts`, `test/lib/ordering.test.ts` | แทรกบนสุด/ระหว่าง/ท้าย, แทรกจุดเดิม 60+ ครั้ง, key ไม่ซ้ำ, rebalance คงลำดับ, insert พร้อมกันไม่ได้ key ซ้ำ |
| การย้าย Block | `test/scenarios/block-move.scenarios.test.ts`, `test/blocks/move.test.ts` | ย้ายลำดับ, เข้า/ออก toggle, ข้าม Page พร้อมลูก, ย้ายเข้าลูกตัวเองได้ 422, สิทธิ์บนทั้งสอง Page, **move แก้ key แค่แถวเดียว** |
| การแก้ไขพร้อมกัน | `test/scenarios/concurrent-editing.scenarios.test.ts`, `test/blocks/locking.test.ts` | version เก่าได้ 409, ยิง N request พร้อมกันด้วย `Promise.all` แล้วชนะได้**ตัวเดียว**, ไม่ส่ง version ได้ 428 |
| สิทธิ์ | `test/scenarios/permissions.scenarios.test.ts`, `test/blocks/access.test.ts` | ตาราง 6 ผู้เรียก (owner, editor, viewer, admin, ไม่มีสิทธิ์, anonymous) × ทุกกลุ่ม endpoint และข้อมูลต้องไม่เปลี่ยนเมื่อถูกปฏิเสธ |
| อื่น ๆ | `test/auth`, `users`, `pages`, `blocks/validation`, `blocks/deleteRestore`, `blocks/history`, `uploads`, `search`, `notifications`, `seed`, `docs` | ครอบคลุมทุก requirement |

นอกจาก scenario test ยังมี **property-based test 49 ข้อ** (fast-check, ข้อละ ≥ 100 รอบ) ที่สุ่มลำดับการ insert, move, delete และ restore แล้วเทียบผลกับ in-memory model (`test/model/blockTree.ts`)

---

## 10. Deployment

| ส่วน | ใช้อะไร |
|---|---|
| API | Render **Web Service** (Docker, แผน Free) build จาก `Dockerfile` ของ repo |
| Database | Render **PostgreSQL** (แผน Free) เชื่อมด้วย Internal Database URL |
| Start command | `CMD` ใน Dockerfile: migrate → seed (idempotent) → server |
| HTTPS / proxy | Render ทำ TLS ให้ ตั้ง `TRUST_PROXY=true` |

`render.yaml` เป็น Blueprint สำหรับแผนเสียเงินที่มี persistent disk สำหรับรูป แต่ระบบที่ส่งงานนี้สร้างผ่าน dashboard ด้วยแผน Free (ดูข้อจำกัดใน [หัวข้อ 11](#11-limitations--future-improvements))

**ลองยิง API ที่ Deploy แล้ว** (ต้องมี `curl` และ `jq`)

```bash
API=https://blockpages-q3mh.onrender.com/api
J='Content-Type: application/json'

# 1) Login
TOKEN=$(curl -s -X POST $API/auth/login -H "$J" \
  -d '{"email":"user@example.com","password":"ChangeMe-User-1"}' | jq -r .token)
AUTH="Authorization: Bearer $TOKEN"

# 2) สร้าง Page
PAGE=$(curl -s -X POST $API/pages -H "$AUTH" -H "$J" -d '{"title":"Grader demo"}' | jq -r .id)

# 3) สร้าง heading ไว้บนสุด และ toggle
H=$(curl -s -X POST $API/pages/$PAGE/blocks -H "$AUTH" -H "$J" \
  -d '{"type":"heading","data":{"level":1,"text":"Hello"},"placement":{"type":"top"}}' | jq -r .id)
T=$(curl -s -X POST $API/pages/$PAGE/blocks -H "$AUTH" -H "$J" \
  -d '{"type":"toggle","data":{"title":"Folder"}}' | jq -r .id)

# 4) ย้าย heading เข้าไปใน toggle (version 1 → 2)
curl -s -X POST $API/blocks/$H/move -H "$AUTH" -H "$J" \
  -d "{\"version\":1,\"placement\":{\"type\":\"inside\",\"referenceBlockId\":\"$T\"}}" | jq '{id, parentId, version}'

# 5) ดู Tree
curl -s $API/pages/$PAGE -H "$AUTH" | jq '.blocks'

# 6) แก้ด้วย version เก่า → 409 VERSION_CONFLICT
curl -s -X PATCH $API/blocks/$H -H "$AUTH" -H "$J" \
  -d '{"version":1,"data":{"level":2,"text":"stale"}}' | jq '{status, code, currentVersion}'

# 7) ลบ Page ทดสอบ
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE $API/pages/$PAGE -H "$AUTH"
```

ตรวจระบบทั้งหมดอัตโนมัติ: `SEED_ADMIN_EMAIL=… SEED_ADMIN_PASSWORD=… SEED_USER_EMAIL=… SEED_USER_PASSWORD=… npm run verify:deployment -- https://blockpages-q3mh.onrender.com`

---

## 11. Limitations & Future Improvements

**ข้อจำกัดที่รู้อยู่**

| ข้อจำกัด | ผลกระทบ | ถ้ามีเวลาจะทำ |
|---|---|---|
| Render แผน Free ไม่มี persistent disk | ไฟล์รูปที่อัปโหลดหายเมื่อ service restart หรือ redeploy (record ใน DB ยังอยู่ จึงได้ 404 ตอนเปิดรูป) · service หลับเมื่อไม่มีคนใช้ | เก็บรูปใน object storage (S3/R2) ผ่าน interface เดิมของ `UploadService` |
| SSE hub และ rate limiter อยู่ใน memory ของ process | รองรับ API instance เดียว ถ้า scale หลายตัว event จะไม่ข้าม instance | ใช้ Redis pub/sub หรือ PostgreSQL `LISTEN/NOTIFY` และ rate-limit store กลาง |
| การเขียน Block ใน Page เดียวกัน serialize ด้วย lock แถว `pages` | throughput ต่อ Page จำกัด (กันเรื่อง deadlock และ `updated_at`) | lock ที่ระดับ parent แทน Page |
| `DELETE /blocks/{id}` ไม่ต้องส่ง `version` | การลบไม่ตรวจว่ามีคนเพิ่งแก้ (แต่กู้คืนได้ใน 7 วันและมีประวัติ) | รองรับ `version` แบบ optional ใน delete |
| แชร์ต้องใช้ `userId` และ General User ไม่มี endpoint ค้นหา user | ผู้ใช้ทั่วไปหา id ของคนที่จะแชร์ให้เองไม่ได้ (Super Admin ดูได้จาก `GET /users`) | `PUT /pages/{id}/shares` ที่รับ email |
| Search เป็น word match, config `simple` | ไม่รองรับ substring/prefix และ stemming | prefix query (`:*`) หรือ `pg_trgm` |
| ช่วงหลัง 7 วันถึงรอบ purge ถัดไป (≤ 1 ชั่วโมง) ได้ 410 หลัง purge ได้ 404 | status ต่างกันเล็กน้อยตามเวลา | – |
| ไฟล์ที่อัปโหลดแต่ไม่มี Block อ้างถึงไม่ถูกลบ | กินพื้นที่ disk | job ลบ upload ที่ไม่มีการอ้างถึงหลัง N วัน |
| ไม่มี refresh token / logout | token ใช้ได้จนหมดอายุ 24 ชม. (แต่ถูกปิดทันทีถ้า user ถูก deactivate หรือลบ) | refresh token + revocation list |
| ไม่มี Postman Collection และ WebSocket | ใช้ Swagger และ SSE แทน (โจทย์กำหนดให้เลือกอย่างใดอย่างหนึ่ง) | – |

**สมมติฐานที่ใช้** (โจทย์ไม่ได้กำหนด): JWT อายุ 24 ชม. · pagination default 20 / สูงสุด 100 · toggle ระดับบนสุดนับเป็นชั้นที่ 1 · Page มีเจ้าของคนเดียว (ไม่มีการโอน) · Editor เปลี่ยนชื่อ Page ได้ แต่แชร์/Publish/ลบไม่ได้ · ไม่มีสิทธิ์อ่านได้ 404 (ไม่ใช่ 403) เพื่อไม่เปิดเผยว่า Page มีอยู่
