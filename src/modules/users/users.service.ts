import type { Pool } from 'pg';
import { z } from 'zod';
import { BadRequest, Conflict, NotFound } from '../../lib/errors';
import { offsetOf, paginate, PageParams, Paginated } from '../../lib/pagination';
import { withTransaction } from '../../db/pool';
import { emailSchema, isEmailTaken, usernameSchema } from '../auth/auth.service';
import { Hub, noopHub } from '../notifications/hub';
import { PublicUser, Status, toPublicUser, UserPatch, usersRepo, UsersRepo } from './users.repo';

export const updateUserSchema = z
  .object({
    username: usernameSchema.optional(),
    email: emailSchema.optional(),
    role: z.enum(['super_admin', 'general_user'], { errorMap: () => ({ message: 'must be super_admin or general_user' }) }).optional(),
    status: z.enum(['pending', 'active'], { errorMap: () => ({ message: 'must be pending or active' }) }).optional(),
  })
  .strict();

export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export class UserService {
  constructor(
    private readonly pool: Pool,
    private readonly repo: UsersRepo = usersRepo,
    private readonly hub: Hub = noopHub,
  ) {}

  async list(filter: { status?: Status }, params: PageParams): Promise<Paginated<PublicUser>> {
    const [rows, total] = await Promise.all([
      this.repo.list(this.pool, filter, params.limit, offsetOf(params)),
      this.repo.count(this.pool, filter),
    ]);
    return paginate(rows.map(toPublicUser), total, params);
  }

  async activate(id: string): Promise<PublicUser> {
    return this.update(id, { status: 'active' }, undefined);
  }

  async update(id: string, patch: UserPatch, actorId: string | undefined): Promise<PublicUser> {
    if (actorId === id && patch.status === 'pending') {
      throw new BadRequest('You cannot deactivate your own account');
    }
    try {
      const user = await this.repo.update(this.pool, id, patch);
      if (!user) throw new NotFound('User not found');
      // A pending account can no longer read anything, so its streams end.
      if (user.status !== 'active') this.hub.closeAllForUser(user.id);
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

  /**
   * Deletes the account. Foreign keys remove owned pages (with their blocks and
   * history) and the user's shares. History written by the user on other pages
   * keeps `editor_username` while `editor_id` becomes NULL.
   */
  async delete(id: string, actorId: string): Promise<void> {
    if (id === actorId) throw new BadRequest('You cannot delete your own account');
    const { deleted, ownedPageIds } = await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM pages WHERE owner_id = $1', [id]);
      return { deleted: await this.repo.delete(client, id), ownedPageIds: rows.map((row) => row.id) };
    });
    if (!deleted) throw new NotFound('User not found');
    // The user's pages are gone with them, and so is the user's access to shared pages.
    for (const pageId of ownedPageIds) this.hub.closePage(pageId);
    this.hub.closeAllForUser(id);
  }
}
