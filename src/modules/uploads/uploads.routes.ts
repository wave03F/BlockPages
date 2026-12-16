import { RequestHandler, Router } from 'express';
import multer from 'multer';
import { asyncHandler } from '../../lib/asyncHandler';
import { BadRequest, PayloadTooLarge } from '../../lib/errors';
import { PagePermission } from '../../middleware/pagePermission';
import { uuidParams } from '../../middleware/validate';
import { MAX_UPLOAD_BYTES, UploadService } from './uploads.service';

/** Memory storage: the bytes are sniffed before anything touches the disk. */
const single = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 },
}).single('file');

const receiveFile: RequestHandler = (req, res, next) => {
  single(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return next(new PayloadTooLarge('The image must be at most 5 MB (5,242,880 bytes)'));
      }
      return next(new BadRequest(`Invalid upload: ${error.message}`));
    }
    next(new BadRequest('The multipart body could not be read'));
  });
};

/** Upload routes, mounted on `/api`. Authentication is attached per route. */
export function createUploadsRouter(
  uploads: UploadService,
  authenticate: RequestHandler,
  optionalAuthenticate: RequestHandler,
  pagePermission: PagePermission,
): Router {
  const router = Router();
  uuidParams(router, 'pageId', 'uploadId');

  router.post(
    '/pages/:pageId/uploads',
    authenticate,
    pagePermission('edit'),
    receiveFile,
    asyncHandler(async (req, res) => {
      res.status(201).json(await uploads.store(req.access!, req.file));
    }),
  );

  router.get(
    '/uploads/:uploadId',
    optionalAuthenticate,
    asyncHandler(async (req, res) => {
      const image = await uploads.open(req.params.uploadId!, req.user);
      res.set({
        'Content-Type': image.contentType,
        'Content-Length': String(image.body.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-cache',
        // Front ends on another origin may embed the image.
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.end(image.body);
    }),
  );

  return router;
}
