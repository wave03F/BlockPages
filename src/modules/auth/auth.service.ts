import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Env } from '../../config/env';
import { Conflict, Forbidden, Unauthorized } from '../../lib/errors';
import { boundedText, charLength, isStorableText, isUuid } from '../../lib/text';
import { PublicUser, toPublicUser, UserRow, usersRepo, UsersRepo } from '../users/users.repo';

const MAX_PASSWORD_BYTES = 72; // bcrypt ignores everything past 72 bytes

export const usernameSchema = boundedText(4, 20, 'username');

export const emailSchema = z
  .string({ required_error: 'is required', invalid_type_error: 'must be a string' })
  .max(320, 'must be at most 320 characters')
  .email('must be a valid email address')
  .refine(isStorableText, 'contains characters that cannot be stored')
  .transform((email) => email.toLowerCase());

export const passwordSchema = z
  .string({ required_error: 'is required', invalid_type_error: 'must be a string' })
  .refine((value) => charLength(value) >= 8, 'must be at least 8 characters')
  .refine(
    (value) => Buffer.byteLength(value, 'utf8') <= MAX_PASSWORD_BYTES,
    `must be at most ${MAX_PASSWORD_BYTES} bytes`,
  )
  .refine((value) => !value.includes('\u0000'), 'must not contain NUL characters');

export const registerSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  password: passwordSchema,
});

/** Login is lenient on format so a malformed email is just another failed login. */
export const loginSchema = z.object({
  email: z.string({ required_error: 'is required', invalid_type_error: 'must be a string' }).max(320),
  password: z.string({ required_error: 'is required', invalid_type_error: 'must be a string' }).max(1000),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export interface LoginResult {
  token: string;
  expiresAt: string;
  user: PublicUser;
}

const EMAIL_UNIQUE_INDEX = 'users_email_lower_uq';

export function isEmailTaken(error: unknown): boolean {
  const pgError = error as { code?: string; constraint?: string } | null;
  return pgError?.code === '23505' && pgError.constraint === EMAIL_UNIQUE_INDEX;
}

export class AuthService {
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly env: Pick<Env, 'JWT_SECRET' | 'JWT_EXPIRES_IN' | 'BCRYPT_COST'>,
    private readonly users: UsersRepo = usersRepo,
  ) {}

  async register(input: RegisterInput): Promise<PublicUser> {
    const passwordHash = await bcrypt.hash(input.password, this.env.BCRYPT_COST);
    try {
      const user = await this.users.insert(this.pool, {
        username: input.username,
        email: input.email,
        passwordHash,
        role: 'general_user',
        status: 'pending',
      });
      return toPublicUser(user);
    } catch (error) {
      if (isEmailTaken(error)) {
        throw new Conflict('Email is already registered', 'CONFLICT', [
          { field: 'email', rule: 'must be unique' },
        ]);
      }
      throw error;
    }
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const user = await this.users.findByEmail(this.pool, input.email);
    // Compare against a dummy hash for unknown emails so timing does not reveal them.
    const hash = user ? user.passwordHash : await this.getDummyHash();
    const matches = await bcrypt.compare(input.password, hash);
    if (!user || !matches) throw new Unauthorized('Invalid email or password');
    if (user.status !== 'active') {
      throw new Forbidden('Your account is awaiting activation', 'ACCOUNT_PENDING');
    }

    const token = jwt.sign({ role: user.role }, this.env.JWT_SECRET, {
      algorithm: 'HS256',
      subject: user.id,
      expiresIn: this.env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    });
    const { exp } = jwt.decode(token) as { exp: number };
    return { token, expiresAt: new Date(exp * 1000).toISOString(), user: toPublicUser(user) };
  }

  /** Verifies the token, then reads the authoritative user row from the database. */
  async verifyToken(token: string): Promise<UserRow> {
    let subject: string;
    try {
      const payload = jwt.verify(token, this.env.JWT_SECRET, { algorithms: ['HS256'] });
      if (typeof payload === 'string' || typeof payload.sub !== 'string') throw new Error('no subject');
      subject = payload.sub;
    } catch {
      throw new Unauthorized('Invalid or expired token');
    }
    // A subject that is not a UUID cannot belong to a user (and would make PostgreSQL throw).
    const user = isUuid(subject) ? await this.users.findById(this.pool, subject) : null;
    if (!user || user.status !== 'active') throw new Unauthorized('Invalid or expired token');
    return user;
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= bcrypt.hash('dummy-password-for-timing', this.env.BCRYPT_COST);
    return this.dummyHash;
  }
}
