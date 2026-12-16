import type { Pool } from 'pg';
import { withTransaction } from '../../db/pool';
import { BadRequest, NotFound } from '../../lib/errors';
import { offsetOf, paginate, PageParams, Paginated } from '../../lib/pagination';
import { BlockDTO, blocksRepo, buildBlockTree } from '../blocks/blocks.repo';
import { Hub, noopHub } from '../notifications/hub';
import type { UserRow } from '../users/users.repo';
import { usersRepo } from '../users/users.repo';
import { PageListRow, PageRow, pagesRepo, PagesRepo } from './pages.repo';
import type { AccessContext, PageRole } from './permissions';

export interface PageDTO {
  id: string;
  ownerId: string;
  title: string;
  isPublished: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PageListItem extends PageDTO {
  role: PageRole;
}

export interface PageWithTreeDTO extends PageDTO {
  role: AccessContext['role'];
  blocks: BlockDTO[];
}

/** What an anonymous visitor sees: no owner, sharing list, role or history. */
export interface PublicPageDTO {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  blocks: BlockDTO[];
}

export interface ShareDTO {
  userId: string;
  username: string;
  email: string;
  role: 'editor' | 'viewer';
  createdAt: string;
}

export function toPageDTO(page: PageRow): PageDTO {
  return {
    id: page.id,
    ownerId: page.ownerId,
    title: page.title,
    isPublished: page.isPublished,
    createdAt: page.createdAt.toISOString(),
    updatedAt: page.updatedAt.toISOString(),
  };
}

export class PageService {
  constructor(
    private readonly pool: Pool,
    private readonly repo: PagesRepo = pagesRepo,
    private readonly hub: Hub = noopHub,
  ) {}

  async create(user: UserRow, title: string): Promise<PageDTO> {
    return toPageDTO(await this.repo.insert(this.pool, user.id, title));
  }

  async list(user: UserRow, params: PageParams): Promise<Paginated<PageListItem>> {
    const requester = { id: user.id, isAdmin: user.role === 'super_admin' };
    const [rows, total] = await Promise.all([
      this.repo.listAccessible(this.pool, requester, params.limit, offsetOf(params)),
      this.repo.countAccessible(this.pool, requester),
    ]);
    const items = rows.map((row: PageListRow) => ({ ...toPageDTO(row), role: row.role }));
    return paginate(items, total, params);
  }

  /** The page row is already loaded by the permission guard, so only the blocks cost a query. */
  async getWithTree(access: AccessContext): Promise<PageWithTreeDTO> {
    const rows = await blocksRepo.listLiveByPage(this.pool, access.page.id);
    return { ...toPageDTO(access.page), role: access.role, blocks: buildBlockTree(rows) };
  }

  async getPublic(pageId: string): Promise<PublicPageDTO> {
    const page = await this.repo.findPublished(this.pool, pageId);
    if (!page) throw new NotFound('Page not found');
    const rows = await blocksRepo.listLiveByPage(this.pool, page.id);
    return {
      id: page.id,
      title: page.title,
      createdAt: page.createdAt.toISOString(),
      updatedAt: page.updatedAt.toISOString(),
      blocks: buildBlockTree(rows),
    };
  }

  async rename(pageId: string, title: string): Promise<PageDTO> {
    return toPageDTO(await this.repo.updateTitle(this.pool, pageId, title));
  }

  async setPublished(pageId: string, published: boolean): Promise<PageDTO> {
    return toPageDTO(await this.repo.setPublished(this.pool, pageId, published));
  }

  async delete(pageId: string): Promise<void> {
    await withTransaction(this.pool, (client) => this.repo.delete(client, pageId));
    this.hub.closePage(pageId);
  }

  async listShares(pageId: string): Promise<ShareDTO[]> {
    const rows = await this.repo.listShares(this.pool, pageId);
    return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  async share(access: AccessContext, targetUserId: string, role: 'editor' | 'viewer'): Promise<ShareDTO> {
    const target = await usersRepo.findById(this.pool, targetUserId);
    if (!target) throw new BadRequest('The target user does not exist', 'INVALID_SHARE_TARGET');
    if (target.status !== 'active') {
      throw new BadRequest('The target user is not active', 'INVALID_SHARE_TARGET');
    }
    if (target.id === access.page.ownerId) {
      throw new BadRequest('The page owner cannot be a collaborator', 'INVALID_SHARE_TARGET');
    }
    await this.repo.upsertShare(this.pool, access.page.id, target.id, role);
    const shares = await this.repo.listShares(this.pool, access.page.id);
    const created = shares.find((share) => share.userId === target.id)!;
    return { ...created, createdAt: created.createdAt.toISOString() };
  }

  async unshare(pageId: string, userId: string): Promise<void> {
    const removed = await this.repo.deleteShare(this.pool, pageId, userId);
    if (!removed) throw new NotFound('Share not found');
    this.hub.closeUser(pageId, userId);
  }
}
