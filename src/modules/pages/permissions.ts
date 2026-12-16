import { Forbidden, NotFound } from '../../lib/errors';
import type { UserRow } from '../users/users.repo';
import type { PageRow } from './pages.repo';

export type PageRole = 'admin' | 'owner' | 'editor' | 'viewer';
export type EffectiveRole = PageRole | 'none';
export type Capability = 'read' | 'edit' | 'share' | 'publish' | 'delete';

const CAPABILITIES: Record<EffectiveRole, ReadonlySet<Capability>> = {
  admin: new Set<Capability>(['read', 'edit', 'share', 'publish', 'delete']),
  owner: new Set<Capability>(['read', 'edit', 'share', 'publish', 'delete']),
  editor: new Set<Capability>(['read', 'edit']),
  viewer: new Set<Capability>(['read']),
  none: new Set<Capability>(),
};

export interface AccessContext {
  user: UserRow;
  page: PageRow;
  role: EffectiveRole;
}

/** Resolves the requester's role on a page. A super admin outranks ownership. */
export function resolveRole(
  user: Pick<UserRow, 'id' | 'role'>,
  page: Pick<PageRow, 'ownerId'>,
  shareRole: 'editor' | 'viewer' | null,
): EffectiveRole {
  if (user.role === 'super_admin') return 'admin';
  if (page.ownerId === user.id) return 'owner';
  return shareRole ?? 'none';
}

export function can(role: EffectiveRole, capability: Capability): boolean {
  return CAPABILITIES[role].has(capability);
}

/**
 * Throws 404 when the requester cannot read the page (its existence is not
 * disclosed) and 403 when the role lacks the capability.
 */
export function authorize(role: EffectiveRole, capability: Capability): void {
  if (!can(role, 'read')) throw new NotFound('Page not found');
  if (!can(role, capability)) throw new Forbidden();
}
