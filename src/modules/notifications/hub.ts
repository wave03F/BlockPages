import { randomUUID } from 'node:crypto';
import type { Response } from 'express';

import type { ChangeKind } from '../blocks/blocks.repo';

export type { ChangeKind };

/** Identifiers and metadata only. Block data never travels in an event (Req 22.3, 22.7). */
export interface PageEvent {
  kind: ChangeKind;
  pageId: string;
  blockId: string;
  version: number;
  editor: string;
  at: string;
}

/**
 * Fan-out of page events to open streams. The interface isolates the
 * in-process implementation, so a LISTEN/NOTIFY backed hub can replace it for
 * several API instances.
 */
export interface Hub {
  /** Registers a stream. Returns a function that removes it. */
  subscribe(pageId: string, userId: string, res: Response): () => void;
  /** Sends the event to every stream of the page except those of `exceptUserId`. */
  publish(pageId: string, event: PageEvent, exceptUserId?: string): void;
  closeUser(pageId: string, userId: string): void;
  closeAllForUser(userId: string): void;
  closePage(pageId: string): void;
}

/** Used when notifications are disabled and in tests that do not care about events. */
export const noopHub: Hub = {
  subscribe: () => () => undefined,
  publish: () => undefined,
  closeUser: () => undefined,
  closeAllForUser: () => undefined,
  closePage: () => undefined,
};

interface Connection {
  id: string;
  userId: string;
  res: Response;
  heartbeat: NodeJS.Timeout;
}

export function formatEvent(event: PageEvent): string {
  return `event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class InProcessHub implements Hub {
  private readonly byPage = new Map<string, Map<string, Connection>>();

  /** `heartbeatMs` must stay at 30 seconds or less (Req 22.6). */
  constructor(private readonly heartbeatMs = 25_000) {}

  subscribe(pageId: string, userId: string, res: Response): () => void {
    const connection: Connection = {
      id: randomUUID(),
      userId,
      res,
      heartbeat: setInterval(() => this.write(pageId, connection, ': ping\n\n'), this.heartbeatMs),
    };
    connection.heartbeat.unref();
    let connections = this.byPage.get(pageId);
    if (!connections) this.byPage.set(pageId, (connections = new Map()));
    connections.set(connection.id, connection);
    return () => this.remove(pageId, connection);
  }

  publish(pageId: string, event: PageEvent, exceptUserId?: string): void {
    const connections = this.byPage.get(pageId);
    if (!connections) return;
    const frame = formatEvent(event);
    for (const connection of [...connections.values()]) {
      if (exceptUserId !== undefined && connection.userId === exceptUserId) continue;
      this.write(pageId, connection, frame);
    }
  }

  closeUser(pageId: string, userId: string): void {
    for (const connection of [...(this.byPage.get(pageId)?.values() ?? [])]) {
      if (connection.userId === userId) this.close(pageId, connection);
    }
  }

  closeAllForUser(userId: string): void {
    for (const [pageId, connections] of [...this.byPage]) {
      for (const connection of [...connections.values()]) {
        if (connection.userId === userId) this.close(pageId, connection);
      }
    }
  }

  closePage(pageId: string): void {
    for (const connection of [...(this.byPage.get(pageId)?.values() ?? [])]) {
      this.close(pageId, connection);
    }
  }

  /** Number of open streams, for diagnostics and tests. */
  connectionCount(pageId?: string): number {
    if (pageId) return this.byPage.get(pageId)?.size ?? 0;
    let total = 0;
    for (const connections of this.byPage.values()) total += connections.size;
    return total;
  }

  /** A failed write drops the connection (design: SSE error handling). */
  private write(pageId: string, connection: Connection, frame: string): void {
    try {
      if (connection.res.writableEnded || connection.res.destroyed) throw new Error('stream closed');
      connection.res.write(frame);
    } catch {
      this.close(pageId, connection);
    }
  }

  private close(pageId: string, connection: Connection): void {
    this.remove(pageId, connection);
    try {
      connection.res.end();
    } catch {
      // The socket is already gone.
    }
  }

  private remove(pageId: string, connection: Connection): void {
    clearInterval(connection.heartbeat);
    const connections = this.byPage.get(pageId);
    connections?.delete(connection.id);
    if (connections && connections.size === 0) this.byPage.delete(pageId);
  }
}
