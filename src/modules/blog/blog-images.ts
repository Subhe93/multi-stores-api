import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

// M186 (D8): pixel sizes of own uploads for the structured data of the blog
// (ImageObject width / height). Unknown for files without an UploadedFile row
// (older uploads) or without stored dimensions: the web then uses the URL.

export interface ImageDims {
  width: number | null;
  height: number | null;
}

type Db = Prisma.TransactionClient | PrismaService;

/** Width / height per upload key (`/uploads/...`), one query for all keys. */
export async function uploadDims(
  db: Db,
  keys: readonly (string | null | undefined)[],
): Promise<Map<string, ImageDims>> {
  const list = [
    ...new Set(keys.filter((k): k is string => typeof k === 'string' && !!k)),
  ];
  if (!list.length) return new Map();
  const rows = await db.uploadedFile.findMany({
    where: { key: { in: list } },
    select: { key: true, width: true, height: true },
  });
  return new Map(
    rows.map((r) => [
      r.key,
      {
        width: positive(r.width),
        height: positive(r.height),
      },
    ]),
  );
}

/** `{ url, width, height }` of a stored path with the known dimensions. */
export function withDims(
  url: string,
  dims: ReadonlyMap<string, ImageDims>,
): { url: string; width: number | null; height: number | null } {
  const d = dims.get(url);
  return { url, width: d?.width ?? null, height: d?.height ?? null };
}

function positive(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}
