import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import type { Pool } from 'pg';
import { NotFound, UnsupportedMediaType, ValidationError } from '../../lib/errors';
import type { AccessContext } from '../pages/permissions';
import type { UserRow } from '../users/users.repo';
import { uploadUrl } from '../blocks/blocks.service';
import { ImageContentType, UploadRow, uploadsRepo, UploadsRepo } from './uploads.repo';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Accepted types and the file extensions that may declare them. */
const ALLOWED: Record<ImageContentType, { ext: string; extensions: string[] }> = {
  'image/jpeg': { ext: 'jpg', extensions: ['jpg', 'jpeg'] },
  'image/png': { ext: 'png', extensions: ['png'] },
  'image/webp': { ext: 'webp', extensions: ['webp'] },
};

function isAllowed(mime: string | undefined): mime is ImageContentType {
  return mime !== undefined && Object.hasOwn(ALLOWED, mime);
}

export interface IncomingFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

export interface UploadDTO {
  id: string;
  url: string;
  contentType: ImageContentType;
  sizeBytes: number;
  createdAt: string;
}

function toUploadDTO(row: UploadRow): UploadDTO {
  return {
    id: row.id,
    url: uploadUrl(row.id),
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Decides the content type from the bytes (Req 12.4). The declared type and
 * the extension must name the same type, so a file cannot pass as an image
 * by its name or header alone.
 */
export async function detectImageType(file: Pick<IncomingFile, 'buffer' | 'mimetype' | 'originalname'>) {
  const sniffed = await fileTypeFromBuffer(file.buffer);
  const mime = sniffed?.mime;
  if (!isAllowed(mime)) {
    throw new UnsupportedMediaType('Only JPEG, PNG and WebP images are accepted');
  }
  const extension = path.extname(file.originalname).slice(1).toLowerCase();
  if (file.mimetype.toLowerCase() !== mime || !ALLOWED[mime].extensions.includes(extension)) {
    throw new UnsupportedMediaType('The declared content type and file extension must match the image content');
  }
  return { contentType: mime, ext: ALLOWED[mime].ext };
}

export class UploadService {
  constructor(
    private readonly pool: Pool,
    private readonly uploadDir: string,
    private readonly repo: UploadsRepo = uploadsRepo,
  ) {}

  async store(access: AccessContext, file: IncomingFile | undefined): Promise<UploadDTO> {
    if (!file) throw new ValidationError([{ field: 'file', rule: 'is required as a multipart file field' }]);
    if (file.size === 0) throw new UnsupportedMediaType('The file is empty');
    const { contentType, ext } = await detectImageType(file);

    // The stored name is generated here and never derived from the client's name (Req 12.5).
    const id = randomUUID();
    const storedName = `${id}.${ext}`;
    const target = path.join(this.uploadDir, storedName);
    await mkdir(this.uploadDir, { recursive: true });
    await writeFile(target, file.buffer, { flag: 'wx' });

    try {
      const row = await this.repo.insert(this.pool, {
        id,
        pageId: access.page.id,
        uploaderId: access.user.id,
        storedName,
        contentType,
        sizeBytes: file.size,
      });
      return toUploadDTO(row);
    } catch (error) {
      await unlink(target).catch(() => undefined);
      throw error;
    }
  }

  /** Loads an image the requester may see, otherwise 404 (Req 12.8). */
  async open(uploadId: string, user: UserRow | undefined): Promise<{ contentType: string; body: Buffer }> {
    const requester = user ? { id: user.id, isAdmin: user.role === 'super_admin' } : null;
    const row = await this.repo.findVisible(this.pool, uploadId, requester);
    if (!row) throw new NotFound('Image not found');
    try {
      const body = await readFile(path.join(this.uploadDir, row.storedName));
      return { contentType: row.contentType, body };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFound('Image not found');
      throw error;
    }
  }
}
