import { Queryable } from '../../db/pool';

export type Role = 'super_admin' | 'general_user';
export type Status = 'pending' | 'active';

export interface UserRow {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  role: Role;
  status: Status;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicUser {
  id: string;
  username: string;
  email: string;
  role: Role;
  status: Status;
  createdAt: string;
  updatedAt: string;
}

/** The only way a user leaves the service layer, so the hash can never leak. */
export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

const COLUMNS = `id, username, email, password_hash AS "passwordHash", role, status,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export interface NewUser {
  username: string;
  email: string;
  passwordHash: string;
  role?: Role;
  status?: Status;
}

export interface UserPatch {
  username?: string;
  email?: string;
  role?: Role;
  status?: Status;
}

const PATCH_COLUMNS: Record<keyof UserPatch, string> = {
  username: 'username',
  email: 'email',
  role: 'role',
  status: 'status',
};

export const usersRepo = {  async findById(db: Queryable, id: string): Promise<UserRow | null> {
    const { rows } = await db.query<UserRow>(`SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
    return rows[0] ?? null;
  },

  async findByEmail(db: Queryable, email: string): Promise<UserRow | null> {
    const { rows } = await db.query<UserRow>(
      `SELECT ${COLUMNS} FROM users WHERE lower(email) = lower($1)`,
      [email],
    );
    return rows[0] ?? null;
  },

  async insert(db: Queryable, user: NewUser): Promise<UserRow> {
    const { rows } = await db.query<UserRow>(
      `INSERT INTO users (username, email, password_hash, role, status)
       VALUES ($1, $2, $3, COALESCE($4::user_role, 'general_user'), COALESCE($5::user_status, 'pending'))
       RETURNING ${COLUMNS}`,
      [user.username, user.email, user.passwordHash, user.role ?? null, user.status ?? null],
    );
    return rows[0]!;
  },

  async list(
    db: Queryable,
    filter: { status?: Status },
    limit: number,
    offset: number,
  ): Promise<UserRow[]> {
    const { rows } = await db.query<UserRow>(
      `SELECT ${COLUMNS} FROM users
        WHERE ($1::user_status IS NULL OR status = $1::user_status)
        ORDER BY created_at ASC, id ASC
        LIMIT $2 OFFSET $3`,
      [filter.status ?? null, limit, offset],
    );
    return rows;
  },

  async count(db: Queryable, filter: { status?: Status }): Promise<number> {
    const { rows } = await db.query<{ count: string }>(
      `SELECT count(*) FROM users WHERE ($1::user_status IS NULL OR status = $1::user_status)`,
      [filter.status ?? null],
    );
    return Number(rows[0]!.count);
  },

  /** Applies the given fields. Column names come from a fixed map, values are bound. */
  async update(db: Queryable, id: string, patch: UserPatch): Promise<UserRow | null> {
    const entries = (Object.keys(PATCH_COLUMNS) as (keyof UserPatch)[]).filter(
      (key) => patch[key] !== undefined,
    );
    if (entries.length === 0) return usersRepo.findById(db, id);
    const assignments = entries.map((key, index) => `${PATCH_COLUMNS[key]} = $${index + 2}`);
    const values = entries.map((key) => patch[key]);
    const { rows } = await db.query<UserRow>(
      `UPDATE users SET ${assignments.join(', ')}, updated_at = now()
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, ...values],
    );
    return rows[0] ?? null;
  },

  async delete(db: Queryable, id: string): Promise<boolean> {
    const { rowCount } = await db.query('DELETE FROM users WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  },
};

export type UsersRepo = typeof usersRepo;
