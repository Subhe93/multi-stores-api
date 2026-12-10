import { MEDIA_ALLOWED_EXTENSIONS, MEDIA_URL_MAX } from './media.constants';

// Address rules of the media fetcher (plans/namez-business/PHASE5-DESIGN.md,
// section 5.1). Checked when a source row is planned and again before each
// request. Stricter than `isAllowedMediaUrl` of the normaliser: the host
// must equal one entry of the connector's exact media host list.

/** Characters an address never carries: controls, space, backslash, DEL. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000- \u007f\\]/;
/** Encoded slash, backslash, NUL or dot inside the path. */
const ENCODED_TRICK = /%(?:2f|5c|00|2e)/i;

export type MediaUrlRefusal =
  | 'length'
  | 'characters'
  | 'syntax'
  | 'scheme'
  | 'userinfo'
  | 'port'
  | 'fragment'
  | 'query'
  | 'host'
  | 'api_host'
  | 'path'
  | 'extension';

export type MediaUrlCheck =
  | {
      ok: true;
      url: URL;
      /** Lower-case host name. */
      host: string;
      /** Last path segment, the only part of an address an issue may name. */
      file: string;
    }
  | { ok: false; reason: MediaUrlRefusal };

/** `host` or `host:port` -> lower-case host name. */
export function hostOnly(entry: string): string {
  const e = entry.trim().toLowerCase();
  if (e.startsWith('[')) return e.slice(0, e.indexOf(']') + 1);
  const at = e.lastIndexOf(':');
  return at > 0 ? e.slice(0, at) : e;
}

/** The authority part of an absolute address as written (before the path). */
function rawAuthority(raw: string): string | null {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(raw);
  return m ? m[1] : null;
}

/**
 * Checks one supplier media address against the rules of section 5.1:
 *   1. https only; no user info, fragment, port or query; at most 1,024
 *      characters; no control character, space or backslash;
 *   2. the host equals one entry of `hosts` (exact; case-insensitive as DNS
 *      is; a trailing dot or any other spelling is refused);
 *   3. the host is never an API host of the connector;
 *   4. no `..` segment and no encoded slash, backslash, dot or NUL in the
 *      path; the extension is .jpg, .jpeg, .png or .webp.
 */
export function checkMediaUrl(
  raw: unknown,
  opts: { hosts: readonly string[]; apiHosts?: readonly string[] },
): MediaUrlCheck {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: 'syntax' };
  }
  if (raw.length > MEDIA_URL_MAX) return { ok: false, reason: 'length' };
  if (UNSAFE.test(raw)) return { ok: false, reason: 'characters' };
  if (!/^https:\/\//i.test(raw)) return { ok: false, reason: 'scheme' };
  const authority = rawAuthority(raw);
  if (authority === null || authority === '') {
    return { ok: false, reason: 'syntax' };
  }
  if (authority.includes('@')) return { ok: false, reason: 'userinfo' };
  // An explicit port, even :443, is refused (the URL parser would drop it).
  if (/:[^\]]*$/.test(authority)) return { ok: false, reason: 'port' };
  if (raw.includes('#')) return { ok: false, reason: 'fragment' };
  if (raw.includes('?')) return { ok: false, reason: 'query' };

  // The path as written: the URL parser resolves `..` segments away, so the
  // check runs on the raw text first.
  const rawPath = raw.slice(raw.indexOf(authority) + authority.length);
  if (
    !rawPath.startsWith('/') ||
    rawPath.split('/').some((seg) => seg === '..' || seg === '.') ||
    ENCODED_TRICK.test(rawPath)
  ) {
    return { ok: false, reason: 'path' };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'syntax' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  if (url.username || url.password) return { ok: false, reason: 'userinfo' };
  if (url.port !== '') return { ok: false, reason: 'port' };
  if (url.hash !== '') return { ok: false, reason: 'fragment' };
  if (url.search !== '') return { ok: false, reason: 'query' };

  const host = url.hostname.toLowerCase();
  const api = (opts.apiHosts ?? []).map(hostOnly);
  if (api.includes(host)) return { ok: false, reason: 'api_host' };
  const allowed = opts.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) return { ok: false, reason: 'host' };

  const path = url.pathname;
  if (path.includes('//')) return { ok: false, reason: 'path' };
  const file = path.slice(path.lastIndexOf('/') + 1);
  const dot = file.lastIndexOf('.');
  const ext = dot > 0 ? file.slice(dot).toLowerCase() : '';
  if (!(MEDIA_ALLOWED_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, reason: 'extension' };
  }
  return { ok: true, url, host, file };
}

/** The file name of an address for an issue text; never the whole address. */
export function mediaFileName(raw: string): string {
  const noQuery = raw.split(/[?#]/, 1)[0];
  const file = noQuery.slice(noQuery.lastIndexOf('/') + 1);
  return file.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || '(none)';
}
