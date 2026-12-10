import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierTermSource, type TermNameCount } from './translate.types';

// Phase 8, branch (a) (plans/namez-business/PHASE8-DESIGN.md, section 4.1 in
// its branch (a) form): the distinct colour and size names the supplier
// sends in the target language over the connection's active ledger
// variants, with how many variants carry each. translate/resolver.ts
// (buildTermMap) turns them into one name per code for the whole
// connection, so the same colour reads the same on every model.
//
// ONE grouped statement on "SupplierVariant", the app's own table, bounded
// by the connection. No price column is read. Bound in the runner module
// only (the API program never builds a term map).

/** Most rows read back; the real number of distinct pairs is a few hundred. */
export const TERM_ROWS_MAX = 20_000;

interface TermRow {
  kind: string;
  code: string;
  name: string;
  source_name: string | null;
  count: number | bigint;
}

@Injectable()
export class PrismaSupplierTermSource extends SupplierTermSource {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async termCounts(
    connectionId: string,
    targetLang: string,
    sourceLang: string,
  ): Promise<TermNameCount[]> {
    const rows = await this.prisma.$queryRaw<TermRow[]>`
      SELECT t."kind", t."code", t."name", t."source_name", count(*)::int AS "count"
        FROM (
          SELECT 'color' AS "kind",
                 v."color_code" AS "code",
                 v."raw" #>> ARRAY['text', ${targetLang}::text, 'color_src'] AS "name",
                 v."raw" #>> ARRAY['text', ${sourceLang}::text, 'color_src'] AS "source_name"
            FROM "SupplierVariant" v
           WHERE v."connection_id" = ${connectionId}
             AND v."state" = 'ACTIVE'
             AND v."color_code" IS NOT NULL AND v."color_code" <> ''
          UNION ALL
          SELECT 'size' AS "kind",
                 v."size_code" AS "code",
                 v."raw" #>> ARRAY['text', ${targetLang}::text, 'size'] AS "name",
                 v."raw" #>> ARRAY['text', ${sourceLang}::text, 'size'] AS "source_name"
            FROM "SupplierVariant" v
           WHERE v."connection_id" = ${connectionId}
             AND v."state" = 'ACTIVE'
             AND v."size_code" IS NOT NULL AND v."size_code" <> ''
        ) t
       WHERE t."name" IS NOT NULL AND btrim(t."name") <> ''
       GROUP BY t."kind", t."code", t."name", t."source_name"
       ORDER BY t."kind" COLLATE "C", t."code" COLLATE "C", t."name" COLLATE "C", t."source_name" COLLATE "C" NULLS FIRST
       LIMIT ${TERM_ROWS_MAX}::int`;
    const out: TermNameCount[] = [];
    for (const row of rows) {
      if (row.kind !== 'color' && row.kind !== 'size') continue;
      out.push({
        kind: row.kind,
        code: row.code,
        name: row.name,
        source_name: row.source_name ?? null,
        count: Number(row.count),
      });
    }
    return out;
  }
}
