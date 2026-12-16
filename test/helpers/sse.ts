import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

export interface SseFrame {
  /** The `event:` name, or null for a comment frame. */
  event: string | null;
  data: Record<string, unknown> | null;
  /** The comment text of a `: comment` frame. */
  comment: string | null;
}

export interface SseStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  frames: SseFrame[];
  /** Raw body, for tests that look at the bytes. */
  raw(): string;
  /** Resolves with the first frame (from `fromIndex` on) matching the predicate. */
  waitFor(predicate: (frame: SseFrame) => boolean, timeoutMs?: number): Promise<SseFrame>;
  /** Resolves when the server ends the stream. Rejects after the timeout. */
  closed(timeoutMs?: number): Promise<void>;
  isClosed(): boolean;
  close(): void;
}

function parseFrame(text: string): SseFrame {
  let event: string | null = null;
  let comment: string | null = null;
  const dataLines: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith(':')) comment = line.slice(1).trim();
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  return { event, comment, data: dataLines.length > 0 ? JSON.parse(dataLines.join('\n')) : null };
}

/**
 * Opens a Server-Sent Events stream against a listening server and collects
 * the frames. For non-200 responses `status` is set and the stream is closed.
 */
export function openStream(
  server: Server,
  pathAndQuery: string,
  headers: Record<string, string> = {},
): Promise<SseStream> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathAndQuery, method: 'GET', headers: { Accept: 'text/event-stream', ...headers } },
      (res) => {
        let buffer = '';
        let raw = '';
        let ended = false;
        const frames: SseFrame[] = [];
        const listeners = new Set<() => void>();
        const notify = () => listeners.forEach((listener) => listener());

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          raw += chunk;
          buffer += chunk;
          let index: number;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const text = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            if (text.trim() !== '') frames.push(parseFrame(text));
          }
          notify();
        });
        const finish = () => {
          ended = true;
          notify();
        };
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', finish);

        const waitUntil = <T>(check: () => T | undefined, timeoutMs: number, what: string): Promise<T> =>
          new Promise((resolveWait, rejectWait) => {
            const attempt = () => {
              const found = check();
              if (found !== undefined) {
                cleanup();
                resolveWait(found);
              }
            };
            const timer = setTimeout(() => {
              cleanup();
              rejectWait(new Error(`Timed out waiting for ${what}`));
            }, timeoutMs);
            const cleanup = () => {
              clearTimeout(timer);
              listeners.delete(attempt);
            };
            listeners.add(attempt);
            attempt();
          });

        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          frames,
          raw: () => raw,
          waitFor: (predicate, timeoutMs = 5000) => waitUntil(() => frames.find(predicate), timeoutMs, 'a matching frame'),
          closed: (timeoutMs = 5000) => waitUntil(() => (ended ? true : undefined), timeoutMs, 'the stream to close').then(() => undefined),
          isClosed: () => ended,
          close: () => req.destroy(),
        });
        if (res.statusCode !== 200) res.resume();
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export const isEvent = (kind: string) => (frame: SseFrame) => frame.event === kind;
export const isComment = (frame: SseFrame) => frame.comment !== null && frame.event === null;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
