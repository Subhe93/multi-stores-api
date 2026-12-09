/*
 * Additions to MemoryPrisma for the owner routes of the import writer
 * (PHASE2-DESIGN 9.2, 17). MemoryPrisma itself knows only the store row and
 * the supplier tables; the services of the models, categories and apply
 * checks also read a few shop rows. Each of those reads is given here as an
 * explicit, recorded fake, so a spec still fails on any table it did not
 * expect.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { effectiveModelState, readApplied } from '../apply/apply.types';
import type { MemoryPrisma } from './memory-prisma.mockspec';

type Row = Record<string, unknown>;

export interface OwnerShop {
  /** Platform categories: id -> is_active. */
  categories: Map<string, boolean>;
  /** Shop products: id -> { creator_id, status }. */
  products: Map<string, { creator_id: string; status: string }>;
  /** Collections of the shop. */
  collections: {
    id: string;
    creator_id: string;
    slug: string;
    external_ref: string | null;
    names: Record<string, string>;
  }[];
  /** Primary locale per store id. */
  locales: Map<string, string>;
  /** Beacon rows of the sync process. */
  ticks: { job: string; ticked_at: Date }[];
  /** Every read of a shop table, as "<delegate>.<method>" plus its args. */
  reads: { call: string; args: unknown }[];
  /** Every raw statement: flattened SQL text and its bound values. */
  raw: { sql: string; values: unknown[] }[];
}

export function emptyShop(): OwnerShop {
  return {
    categories: new Map(),
    products: new Map(),
    collections: [],
    locales: new Map(),
    ticks: [],
    reads: [],
    raw: [],
  };
}

const idsOf = (where: Row): string[] => {
  const id = where.id as { in?: string[] } | string | undefined;
  if (typeof id === 'string') return [id];
  return id?.in ?? [];
};

/**
 * A PrismaService over MemoryPrisma plus the shop reads above. `$queryRaw`
 * answers the three statements of the owner services from the memory
 * ledger: it recognises them by the text they must hold, so a statement
 * that names another table fails the spec.
 */
export function ownerPrisma(db: MemoryPrisma, shop: OwnerShop): PrismaService {
  const base = db.asService() as unknown as Record<string, unknown>;
  const read = (call: string, args: unknown) => shop.reads.push({ call, args });
  const extra: Record<string, unknown> = {
    category: {
      findUnique: (args: { where: { id: string } }) => {
        read('category.findUnique', args);
        const active = shop.categories.get(args.where.id);
        return Promise.resolve(
          active === undefined ? null : { is_active: active },
        );
      },
    },
    product: {
      findMany: (args: { where: Row }) => {
        read('product.findMany', args);
        return Promise.resolve(
          idsOf(args.where)
            .map((id) => ({ id, row: shop.products.get(id) }))
            .filter((p) => p.row && p.row.creator_id === args.where.creator_id)
            .map((p) => ({ id: p.id, status: p.row!.status })),
        );
      },
    },
    creatorCategory: {
      findMany: (args: { where: Row; select: Row }) => {
        read('creatorCategory.findMany', args);
        const locale = (
          (args.select.translations as Row | undefined)?.where as
            | Row
            | undefined
        )?.locale as string | undefined;
        return Promise.resolve(
          shop.collections
            .filter(
              (c) =>
                idsOf(args.where).includes(c.id) &&
                c.creator_id === args.where.creator_id,
            )
            .map((c) => ({
              id: c.id,
              slug: c.slug,
              external_ref: c.external_ref,
              translations:
                locale && c.names[locale] ? [{ name: c.names[locale] }] : [],
            })),
        );
      },
      findFirst: (args: { where: Row }) => {
        read('creatorCategory.findFirst', args);
        const hit = shop.collections.find(
          (c) =>
            c.id === args.where.id && c.creator_id === args.where.creator_id,
        );
        return Promise.resolve(hit ? { id: hit.id } : null);
      },
    },
    storeLanguageConfig: {
      findUnique: (args: { where: { store_id: string } }) => {
        read('storeLanguageConfig.findUnique', args);
        const locale = shop.locales.get(args.where.store_id);
        return Promise.resolve(locale ? { primary_locale: locale } : null);
      },
    },
    opsJobTick: {
      aggregate: (args: { where: { job: string } }) => {
        read('opsJobTick.aggregate', args);
        const times = shop.ticks
          .filter((t) => t.job === args.where.job)
          .map((t) => t.ticked_at.getTime());
        return Promise.resolve({
          _max: {
            ticked_at: times.length ? new Date(Math.max(...times)) : null,
          },
        });
      },
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      const sql = query.sql.replace(/\s+/g, ' ').trim();
      shop.raw.push({ sql, values: query.values });
      const tables = [...sql.matchAll(/(?:FROM|JOIN)\s+"([A-Z]\w+)"/g)].map(
        (m) => m[1],
      );
      if (tables.some((t) => t !== 'SupplierModel')) {
        throw new Error(`ownerPrisma: raw SQL names ${tables.join(', ')}`);
      }
      // The page statement binds the name language and the name cut first;
      // then, in every statement, come the connection and the store.
      const page = /ORDER BY m\."supplier_code"/.test(sql);
      const bound = page ? query.values.slice(2) : query.values;
      const lang = page ? (query.values[0] as string) : '';
      const [connectionId, storeId] = bound as string[];
      const models = db.supplierModel.rows.filter(
        (r) => r.connection_id === connectionId && r.store_id === storeId,
      );
      const eff = (r: Row) =>
        effectiveModelState(r.state as string, readApplied(r.applied));
      if (/jsonb_array_elements_text/.test(sql)) {
        const counts = new Map<string, number>();
        for (const r of models) {
          const ids = (r.raw as { category_ids?: unknown })?.category_ids;
          if (!Array.isArray(ids)) continue;
          for (const id of ids as string[]) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
          }
        }
        return Promise.resolve([...counts].map(([id, n]) => ({ id, n })));
      }
      if (/GROUP BY s\."eff"/.test(sql)) {
        const counts = new Map<string, number>();
        for (const r of models)
          counts.set(eff(r), (counts.get(eff(r)) ?? 0) + 1);
        return Promise.resolve([...counts].map(([state, n]) => ({ state, n })));
      }
      // The total and the page share their filter. After the scope come,
      // in order: the two LIKE prefixes (when searching), the state (when
      // filtering), and for the page the limit and the offset.
      const rest = bound.slice(2);
      const filterValues = page ? rest.slice(0, rest.length - 2) : rest;
      let i = 0;
      let prefix: string | null = null;
      if (/ILIKE/.test(sql)) {
        // The LIKE prefix as plain text: the final wildcard off, escapes undone.
        prefix = (filterValues[i] as string)
          .replace(/%$/, '')
          .replace(/\\(.)/g, '$1')
          .toLowerCase();
        i += 2;
      }
      const state = /END = /.test(sql) ? (filterValues[i] as string) : null;
      const hits = models
        .filter(
          (r) =>
            prefix === null ||
            String(r.supplier_code).toLowerCase().startsWith(prefix) ||
            (typeof r.model_id === 'string' ? r.model_id : '')
              .toLowerCase()
              .startsWith(prefix),
        )
        .filter((r) => state === null || eff(r) === state)
        .sort((a, b) =>
          String(a.supplier_code) < String(b.supplier_code) ? -1 : 1,
        );
      if (!page) return Promise.resolve([{ n: hits.length }]);
      const limit = rest[rest.length - 2] as number;
      const offset = rest[rest.length - 1] as number;
      return Promise.resolve(
        hits.slice(offset, offset + limit).map((r) => {
          const text = (r.raw as { text?: Record<string, Row> })?.text ?? {};
          const title = text[lang]?.title_src;
          return {
            supplier_code: r.supplier_code,
            model_id: r.model_id ?? null,
            origin: r.origin ?? null,
            name: typeof title === 'string' ? title : null,
            state: r.state,
            variant_count: r.variant_count ?? 0,
            missing_count: r.missing_count ?? 0,
            product_id: r.product_id ?? null,
            applied: r.applied ?? null,
            locks: r.locks ?? null,
            last_apply_action: r.last_apply_action ?? null,
            last_apply_run_id: r.last_apply_run_id ?? null,
            applied_at: r.applied_at ?? null,
            last_seen_at: r.last_seen_at ?? new Date(0),
          };
        }),
      );
    },
  };
  return new Proxy(base, {
    get(target, prop: string | symbol) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop in extra) return extra[prop];
      return target[prop];
    },
  }) as unknown as PrismaService;
}
