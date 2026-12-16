import type { AccessContext } from '../modules/pages/permissions';
import type { UserRow } from '../modules/users/users.repo';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: UserRow;
      access?: AccessContext;
    }
  }
}

export {};
