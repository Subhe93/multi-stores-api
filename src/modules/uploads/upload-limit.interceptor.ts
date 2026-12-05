import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { promises as fs } from 'fs';
import multer, { diskStorage } from 'multer';
import * as path from 'path';
import { catchError, finalize, Observable, throwError } from 'rxjs';
import type { RequestUser } from '../../common/decorators/current-user.decorator';
import {
  codedMulterLimitError,
  UPLOAD_TOO_MANY_FILES,
  UPLOAD_UNEXPECTED_FIELD,
} from '../../common/filters/multer-limit-errors';
import { sanitizeFolder } from '../storage/public-storage';
import {
  uploadFolderPolicy,
  UploadsService,
  uploadTooLarge,
} from './uploads.service';
import {
  MULTIPART_OVERHEAD_BYTES,
  videoTooLarge,
  videoTypeError,
  videoUploadConfig,
} from './video-upload.config';

/**
 * Gives multer's limit errors (`LIMIT_FILE_SIZE`, `LIMIT_FILE_COUNT`,
 * `LIMIT_UNEXPECTED_FILE`) the coded envelope clients translate —
 * `413 UPLOAD_FILE_TOO_LARGE` with `max_bytes` — instead of Nest's bare 413.
 * Apply before the `FileInterceptor`:
 * `@UseInterceptors(uploadLimit(MAX), FileInterceptor('file', { limits: { fileSize: MAX } }))`.
 */
export function uploadLimit(maxBytes: number) {
  @Injectable()
  class UploadLimitInterceptor implements NestInterceptor {
    intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
      return next
        .handle()
        .pipe(
          catchError((err: unknown) =>
            throwError(() => codedMulterLimitError(err, maxBytes)),
          ),
        );
    }
  }
  return UploadLimitInterceptor;
}

/** Editor image uploads per account and window (review R9). */
export const CONTENT_UPLOAD_RATE = { limit: 120, windowMs: 10 * 60 * 1000 };

/**
 * Fixed-window counter per key, in memory (per API process; several
 * instances each count their own share). Bounded: expired windows are
 * dropped whenever the map grows past `maxKeys`.
 */
export class UploadRateWindow {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Counts one hit; returns the seconds to wait when over the limit, else 0. */
  hit(key: string, now: number = Date.now()): number {
    const entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      if (this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { start: now, count: 1 });
      return 0;
    }
    if (entry.count >= this.limit) {
      return Math.max(1, Math.ceil((entry.start + this.windowMs - now) / 1000));
    }
    entry.count++;
    return 0;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.start >= this.windowMs) this.hits.delete(key);
    }
    // Still full of live windows: drop the oldest entries (insertion order).
    for (const key of this.hits.keys()) {
      if (this.hits.size < this.maxKeys) break;
      this.hits.delete(key);
    }
  }
}

/**
 * `POST /uploads?folder=<folder with a policy>` (M176, review R9): the
 * checks that can run BEFORE the body is buffered. A declared
 * Content-Length above the folder's cap is refused with the coded 413, and
 * the account's upload rate into the folder is limited (429
 * `UPLOAD_RATE_LIMITED`). Folders without a policy pass straight through.
 * Apply before the `FileInterceptor`; the service enforces type and size
 * again on the real bytes.
 */
@Injectable()
export class FolderUploadPolicyInterceptor implements NestInterceptor {
  /** Shared by every instance of the interceptor in this process. */
  static readonly rate = new UploadRateWindow(
    CONTENT_UPLOAD_RATE.limit,
    CONTENT_UPLOAD_RATE.windowMs,
  );

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx
      .switchToHttp()
      .getRequest<Request & { user?: RequestUser }>();
    const folder = sanitizeFolder(
      typeof req.query?.folder === 'string' && req.query.folder
        ? req.query.folder
        : 'general',
    );
    const policy = uploadFolderPolicy(folder);
    if (!policy) return next.handle();

    const declared = Number(req.headers['content-length']);
    if (
      Number.isFinite(declared) &&
      declared > policy.maxBytes + MULTIPART_OVERHEAD_BYTES
    ) {
      throw uploadTooLarge(policy.maxBytes);
    }
    const who = req.user?.id ? `user:${req.user.id}` : `ip:${String(req.ip)}`;
    const retryAfter = FolderUploadPolicyInterceptor.rate.hit(
      `${folder}|${who}`,
    );
    if (retryAfter > 0) {
      throw new HttpException(
        {
          code: 'UPLOAD_RATE_LIMITED',
          message: 'Too many uploads, try again in a few minutes',
          retry_after_s: retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return next.handle();
  }
}

/**
 * `POST /uploads/video` (CONTRACT §4.3 steps 1–4). Runs the cheap checks
 * BEFORE the body is read (feature flag, role/folder, Content-Length, free
 * disk, quota), then streams the single `file` part to the video temp dir
 * with multer diskStorage (never into memory), with limits read from the
 * env at request time. The temp file is removed after the handler, on every
 * outcome (the service also removes it).
 */
@Injectable()
export class VideoUploadInterceptor implements NestInterceptor {
  constructor(private readonly uploads: UploadsService) {}

  async intercept(
    ctx: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request & { user?: RequestUser }>();
    const res = http.getResponse<Response>();
    const folder = sanitizeFolder(
      typeof req.query?.folder === 'string' ? req.query.folder : 'products',
    );
    const declared = Number(req.headers['content-length']);
    await this.uploads.assertVideoPrecheck(
      req.user,
      folder,
      Number.isFinite(declared) && declared >= 0 ? declared : null,
    );

    const cfg = videoUploadConfig();
    await fs.mkdir(cfg.tmpDir, { recursive: true });
    await runVideoMulter(req, res, cfg.tmpDir, cfg.maxBytes);
    const tempPath = (req as { file?: Express.Multer.File }).file?.path;
    const cleanup = () => {
      if (tempPath) void fs.unlink(tempPath).catch(() => undefined);
    };
    return next.handle().pipe(finalize(cleanup));
  }
}

/** One `file` part to `<tmpDir>/<uuid>.upload`, with coded limit errors. */
function runVideoMulter(
  req: Request,
  res: Response,
  tmpDir: string,
  maxBytes: number,
): Promise<void> {
  const upload = multer({
    storage: diskStorage({
      destination: tmpDir,
      filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`),
    }),
    limits: { fileSize: maxBytes, files: 1, fields: 5, parts: 8 },
    fileFilter: (_req, file, cb) => {
      if (path.extname(file.originalname || '').toLowerCase() !== '.mp4') {
        cb(videoTypeError('extension'));
        return;
      }
      cb(null, true);
    },
  }).single('file');
  return new Promise<void>((resolve, reject) => {
    upload(req, res, (err: unknown) => {
      if (!err) {
        resolve();
        return;
      }
      if (err instanceof HttpException) {
        reject(err);
        return;
      }
      const code = (err as { code?: string }).code;
      if (code === 'LIMIT_FILE_SIZE') {
        reject(videoTooLarge(maxBytes));
        return;
      }
      if (code === 'LIMIT_FILE_COUNT') {
        reject(
          new BadRequestException({
            code: UPLOAD_TOO_MANY_FILES,
            message: 'Too many files in one request',
          }),
        );
        return;
      }
      if (code === 'LIMIT_UNEXPECTED_FILE') {
        reject(
          new BadRequestException({
            code: UPLOAD_UNEXPECTED_FIELD,
            message: 'Unexpected file field',
          }),
        );
        return;
      }
      reject(
        new BadRequestException({
          code: 'UPLOAD_VIDEO_UNREADABLE',
          message: 'The upload could not be read',
        }),
      );
    });
  });
}
