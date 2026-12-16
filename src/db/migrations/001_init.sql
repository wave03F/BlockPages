-- Up Migration

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE user_role   AS ENUM ('super_admin', 'general_user');
CREATE TYPE user_status AS ENUM ('pending', 'active');
CREATE TYPE share_role  AS ENUM ('editor', 'viewer');
CREATE TYPE block_type  AS ENUM ('heading', 'text', 'post', 'image', 'checklist', 'toggle');
CREATE TYPE change_kind AS ENUM ('create', 'update', 'move', 'delete', 'restore');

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
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));

CREATE TABLE pages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title        varchar(200) NOT NULL CHECK (char_length(title) >= 1),
  is_published boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pages_owner_idx   ON pages (owner_id);
CREATE INDEX pages_updated_idx ON pages (updated_at DESC, id DESC);

CREATE TABLE page_shares (
  page_id    uuid        NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       share_role  NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX page_shares_user_idx ON page_shares (user_id);

CREATE TABLE uploads (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id      uuid REFERENCES pages(id) ON DELETE SET NULL,
  uploader_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  stored_name  varchar(80) NOT NULL UNIQUE,
  content_type varchar(50) NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes   integer     NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE blocks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id           uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  parent_id         uuid REFERENCES blocks(id) ON DELETE CASCADE,
  type              block_type NOT NULL,
  data              jsonb NOT NULL,
  position_key      varchar(128) COLLATE "C" NOT NULL,
  version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  search_text       text NOT NULL DEFAULT '',
  search_tsv        tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,
  deleted_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  deletion_batch_id uuid,
  CHECK ((deleted_at IS NULL) = (deletion_batch_id IS NULL))
);

CREATE INDEX blocks_page_parent_pos_idx ON blocks (page_id, parent_id, position_key);

-- Sibling keys are unique, soft-deleted rows included. COALESCE covers the NULL top-level parent.
CREATE UNIQUE INDEX blocks_sibling_key_uq
  ON blocks (page_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), position_key);

CREATE INDEX blocks_search_gin_idx ON blocks USING GIN (search_tsv);
CREATE INDEX blocks_deleted_idx    ON blocks (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX blocks_batch_idx      ON blocks (deletion_batch_id) WHERE deletion_batch_id IS NOT NULL;
CREATE INDEX blocks_image_idx      ON blocks ((data->>'imageId')) WHERE type = 'image';

CREATE TABLE block_history (
  id              bigserial PRIMARY KEY,
  block_id        uuid NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  page_id         uuid NOT NULL,
  editor_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  editor_username varchar(20) NOT NULL,
  kind            change_kind NOT NULL,
  data_before     jsonb,
  data_after      jsonb,
  version_after   integer NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX block_history_block_idx ON block_history (block_id, created_at DESC, id DESC);

-- Down Migration

DROP TABLE block_history;
DROP TABLE blocks;
DROP TABLE uploads;
DROP TABLE page_shares;
DROP TABLE pages;
DROP TABLE users;
DROP TYPE change_kind;
DROP TYPE block_type;
DROP TYPE share_role;
DROP TYPE user_status;
DROP TYPE user_role;
