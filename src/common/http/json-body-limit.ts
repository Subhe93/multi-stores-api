/**
 * Larger JSON body limit for the routes that carry long rich-text HTML
 * (M176, review R10).
 *
 * Nest registers body-parser with its default limit of 100 kb. A product or
 * custom-product save sends the description of every locale in one payload,
 * so a long description copied to six locales would fail with a bare 413.
 * This middleware parses JSON for the listed path prefixes with an explicit,
 * larger limit; every other route keeps the 100 kb default. A body over the
 * limit is answered here with the API's error envelope and a stable code
 * (`REQUEST_BODY_TOO_LARGE`), so clients can show a real message.
 *
 * Register it with `app.use(LARGE_JSON_BODY_PATHS, largeJsonBody())` before
 * `app.listen()` (Nest adds its own parsers during init, after this one; a
 * request parsed here is skipped by them) and AFTER `app.enableCors()`, so
 * the 413 carries the CORS headers and a browser can read it.
 */
import { json } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IncomingMessage } from 'http';

export const REQUEST_BODY_TOO_LARGE = 'REQUEST_BODY_TOO_LARGE';

/**
 * 2 MiB. Sized from the description cap (`RTE_DESCRIPTION_MAX_CHARS` in
 * `common/html/rich-text-limits.ts`): six locales of 100 000 characters are
 * 600 000 characters, which is
 * 1.2 MB when every character takes two UTF-8 bytes (Arabic), plus JSON
 * escaping of the quotes inside tags and the rest of the product payload.
 */
export const LARGE_JSON_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * Path prefixes (global `api` prefix included) that get the larger limit:
 * product and custom-product writes, the HTML translation route, whose
 * body is one description, and the blog owner routes (M184: a post carries
 * the body of every locale, seven x 100 000 characters).
 */
export const LARGE_JSON_BODY_PATHS: readonly string[] = [
  '/api/products',
  '/api/custom-products',
  '/api/translations/translate-html',
  '/api/stores/my/blog',
];

const LARGE_BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** True when the request names a bearer token (the API's only credential). */
function hasBearerToken(req: Request): boolean {
  const header = req.headers.authorization;
  return typeof header === 'string' && /^Bearer\s+\S/i.test(header);
}

/** True for body-parser's "request entity too large" error. */
function isTooLarge(err: unknown): boolean {
  const e = err as { type?: unknown; status?: unknown; statusCode?: unknown };
  return (
    !!e &&
    (e.type === 'entity.too.large' || e.status === 413 || e.statusCode === 413)
  );
}

/** The 413 body, in the shape of `AllExceptionsFilter`. */
export function bodyTooLargeEnvelope(limitBytes: number) {
  const maxMb = Math.round((limitBytes / (1024 * 1024)) * 10) / 10;
  return {
    max_bytes: limitBytes,
    params: { max_mb: maxMb },
    success: false,
    statusCode: 413,
    message: `The request is too large (max ${maxMb} MB)`,
    code: REQUEST_BODY_TOO_LARGE,
    timestamp: new Date().toISOString(),
  };
}

/**
 * JSON parser with `limitBytes`. `req.rawBody` is kept like Nest's own
 * parser does (`rawBody: true`). The returned function is deliberately not
 * named `jsonParser`: Nest skips its global JSON parser when a middleware of
 * that name is already on the stack.
 */
export function largeJsonBody(
  limitBytes: number = LARGE_JSON_BODY_LIMIT_BYTES,
): RequestHandler {
  const parse = json({
    limit: limitBytes,
    verify: (req: IncomingMessage, _res, buf: Buffer) => {
      if (Buffer.isBuffer(buf)) {
        (req as IncomingMessage & { rawBody?: Buffer }).rawBody = buf;
      }
    },
  });
  return function largeJsonBodyLimit(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    // Only a write that carries a bearer token gets the larger limit. Every
    // other request (public reads, anonymous posts) falls through to Nest's
    // default 100 kb parser, so an anonymous client cannot make the API
    // buffer and parse megabytes ahead of the auth guard.
    if (!LARGE_BODY_METHODS.has(req.method) || !hasBearerToken(req)) {
      next();
      return;
    }
    parse(req, res, (err?: unknown) => {
      if (err && isTooLarge(err)) {
        if (res.headersSent) return;
        res.status(413).json(bodyTooLargeEnvelope(limitBytes));
        return;
      }
      next(err);
    });
  };
}
