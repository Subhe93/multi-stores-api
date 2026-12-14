/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
/**
 * In-memory Prisma double of the blog specs (M184). Like the reviews fake it
 * really applies `where` / `select` / `orderBy` / `skip` / `take` (relations
 * included), so the specs exercise the store scoping and the visibility rule
 * of the services instead of trusting hand-fed query results. It also
 * enforces the unique indexes that matter for slugs (P2002), the composite
 * store FKs of the blog tables, and the cascades of a post / tag delete.
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';

type Row = Record<string, any>;

interface Relation {
  model: string;
  kind: 'one' | 'many';
  local?: string;
  foreign?: string;
}

const RELATIONS: Record<string, Record<string, Relation>> = {
  store: {
    language_config: {
      model: 'storeLanguageConfig',
      kind: 'one',
      foreign: 'store_id',
    },
    creator: { model: 'creator', kind: 'one', local: 'creator_id' },
  },
  creator: { store: { model: 'store', kind: 'one', foreign: 'creator_id' } },
  product: {
    translations: {
      model: 'productTranslation',
      kind: 'many',
      foreign: 'product_id',
    },
    images: { model: 'productImage', kind: 'many', foreign: 'product_id' },
  },
  customProduct: {
    translations: {
      model: 'customProductTranslation',
      kind: 'many',
      foreign: 'custom_product_id',
    },
    mockup_images: {
      model: 'customProductImage',
      kind: 'many',
      foreign: 'custom_product_id',
    },
  },
  blogPost: {
    translations: {
      model: 'blogPostTranslation',
      kind: 'many',
      foreign: 'post_id',
    },
    tags: { model: 'blogPostTag', kind: 'many', foreign: 'post_id' },
    products: { model: 'blogPostProduct', kind: 'many', foreign: 'post_id' },
    category: { model: 'blogCategory', kind: 'one', local: 'category_id' },
    author: { model: 'blogAuthor', kind: 'one', local: 'author_id' },
  },
  blogAuthor: {
    translations: {
      model: 'blogAuthorTranslation',
      kind: 'many',
      foreign: 'author_id',
    },
    posts: { model: 'blogPost', kind: 'many', foreign: 'author_id' },
  },
  blogPostTranslation: {
    post: { model: 'blogPost', kind: 'one', local: 'post_id' },
  },
  blogCategory: {
    translations: {
      model: 'blogCategoryTranslation',
      kind: 'many',
      foreign: 'category_id',
    },
    posts: { model: 'blogPost', kind: 'many', foreign: 'category_id' },
  },
  blogTag: {
    translations: {
      model: 'blogTagTranslation',
      kind: 'many',
      foreign: 'tag_id',
    },
    posts: { model: 'blogPostTag', kind: 'many', foreign: 'tag_id' },
  },
  blogPostTag: {
    post: { model: 'blogPost', kind: 'one', local: 'post_id' },
    tag: { model: 'blogTag', kind: 'one', local: 'tag_id' },
  },
  blogPostProduct: {
    product: { model: 'product', kind: 'one', local: 'product_id' },
    custom_product: {
      model: 'customProduct',
      kind: 'one',
      local: 'custom_product_id',
    },
  },
};

const MODELS = [
  'store',
  'storeLanguageConfig',
  'creator',
  'product',
  'productTranslation',
  'productImage',
  'customProduct',
  'customProductTranslation',
  'customProductImage',
  'storeApp',
  'blogPost',
  'blogPostTranslation',
  'blogCategory',
  'blogCategoryTranslation',
  'blogTag',
  'blogTagTranslation',
  'blogPostTag',
  'blogPostProduct',
  'blogAuthor',
  'blogAuthorTranslation',
  'uploadedFile',
] as const;

export type FakeModel = (typeof MODELS)[number];
export type FakeDb = Record<FakeModel, Row[]>;

/** Unique indexes enforced on create / update (P2002). */
const UNIQUE: Partial<Record<FakeModel, string[][]>> = {
  blogPostTranslation: [
    ['post_id', 'locale'],
    ['store_id', 'locale', 'slug'],
  ],
  blogCategoryTranslation: [
    ['category_id', 'locale'],
    ['store_id', 'locale', 'slug'],
  ],
  blogTagTranslation: [
    ['tag_id', 'locale'],
    ['store_id', 'locale', 'slug'],
  ],
  blogPostTag: [['post_id', 'tag_id']],
  blogAuthor: [
    ['store_id', 'slug'],
    ['store_id', 'external_ref'],
  ],
  blogAuthorTranslation: [['author_id', 'locale']],
};

/** Composite (child -> parent) same-store FKs of the blog tables. */
const STORE_FKS: Partial<
  Record<FakeModel, { col: string; model: FakeModel }[]>
> = {
  blogPostTranslation: [{ col: 'post_id', model: 'blogPost' }],
  blogCategoryTranslation: [{ col: 'category_id', model: 'blogCategory' }],
  blogTagTranslation: [{ col: 'tag_id', model: 'blogTag' }],
  blogPostTag: [
    { col: 'post_id', model: 'blogPost' },
    { col: 'tag_id', model: 'blogTag' },
  ],
  blogCategory: [{ col: 'parent_id', model: 'blogCategory' }],
  blogAuthorTranslation: [{ col: 'author_id', model: 'blogAuthor' }],
};

/** Plain FKs (any store), checked on write: P2003 with the constraint name. */
const PLAIN_FKS: Partial<
  Record<FakeModel, { col: string; model: FakeModel; constraint: string }[]>
> = {
  blogPost: [
    {
      col: 'author_id',
      model: 'blogAuthor',
      constraint: 'BlogPost_author_id_fkey (index)',
    },
  ],
};

/** ON DELETE CASCADE children per parent model. */
const CASCADE: Partial<Record<FakeModel, { model: FakeModel; col: string }[]>> =
  {
    blogPost: [
      { model: 'blogPostTranslation', col: 'post_id' },
      { model: 'blogPostTag', col: 'post_id' },
      { model: 'blogPostProduct', col: 'post_id' },
    ],
    blogTag: [
      { model: 'blogTagTranslation', col: 'tag_id' },
      { model: 'blogPostTag', col: 'tag_id' },
    ],
    blogCategory: [{ model: 'blogCategoryTranslation', col: 'category_id' }],
    blogAuthor: [{ model: 'blogAuthorTranslation', col: 'author_id' }],
  };

export function emptyDb(): FakeDb {
  return Object.fromEntries(MODELS.map((m) => [m, [] as Row[]])) as FakeDb;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    !(v instanceof Date)
  );
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date)
    return a.getTime() === b.getTime();
  return (a ?? null) === (b ?? null);
}

/** Undo LIKE escaping (`\%`, `\_`, `\\`) of a contains / insensitive value. */
const unescapeLike = (v: string) => v.replace(/\\([\\%_])/g, '$1');

function scalarMatches(value: unknown, filter: unknown): boolean {
  if (!isPlainObject(filter)) return sameValue(value, filter);
  const f = filter;
  const insensitive = f.mode === 'insensitive';
  for (const [op, arg] of Object.entries(f)) {
    if (op === 'mode') continue;
    if (op === 'equals') {
      if (insensitive && typeof value === 'string' && typeof arg === 'string') {
        if (value.toLowerCase() !== unescapeLike(arg).toLowerCase())
          return false;
      } else if (!sameValue(value, arg)) return false;
    } else if (op === 'contains') {
      if (typeof value !== 'string') return false;
      const needle = unescapeLike(arg as string);
      const ok = insensitive
        ? value.toLowerCase().includes(needle.toLowerCase())
        : value.includes(needle);
      if (!ok) return false;
    } else if (op === 'in') {
      if (!(arg as unknown[]).some((x) => sameValue(value, x))) return false;
    } else if (op === 'notIn') {
      if ((arg as unknown[]).some((x) => sameValue(value, x))) return false;
    } else if (op === 'not') {
      if (scalarMatches(value, arg)) return false;
    } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      if (value == null || arg == null) return false;
      const a = value instanceof Date ? value.getTime() : (value as any);
      const b = arg instanceof Date ? arg.getTime() : arg;
      if (op === 'gt' && !(a > b)) return false;
      if (op === 'gte' && !(a >= b)) return false;
      if (op === 'lt' && !(a < b)) return false;
      if (op === 'lte' && !(a <= b)) return false;
    } else {
      throw new Error(`fake db: unsupported filter operator "${op}"`);
    }
  }
  return true;
}

export type FakeDelegate = Record<
  | 'findMany'
  | 'findFirst'
  | 'findUnique'
  | 'count'
  | 'groupBy'
  | 'create'
  | 'createMany'
  | 'updateMany'
  | 'deleteMany',
  jest.Mock
>;

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

function fkError(what: string, fieldName?: string): Error {
  return new Prisma.PrismaClientKnownRequestError(
    `Foreign key violated: ${what}`,
    {
      code: 'P2003',
      clientVersion: 'test',
      ...(fieldName ? { meta: { field_name: fieldName } } : {}),
    },
  );
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type
export interface FakePrisma extends Record<FakeModel, FakeDelegate> {}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class FakePrisma {
  readonly $executeRaw = jest.fn((..._args: unknown[]) => Promise.resolve(1));
  readonly $queryRaw = jest.fn((..._args: unknown[]) => Promise.resolve([]));
  /** Runs `fn` against this fake; a throw rolls back every model (snapshot). */
  readonly $transaction = jest.fn(async (fn: unknown) => {
    if (Array.isArray(fn)) return Promise.all(fn);
    const snapshot = this.snapshot();
    try {
      return await (fn as (tx: FakePrisma) => Promise<unknown>)(this);
    } catch (err) {
      this.restore(snapshot);
      throw err;
    }
  });
  /** Called before the next create of `model` (simulates a lost race). */
  beforeCreate: Partial<Record<FakeModel, () => void>> = {};

  constructor(readonly db: FakeDb) {
    for (const model of MODELS) {
      (this as Record<FakeModel, FakeDelegate>)[model] = this.delegate(model);
    }
  }

  private snapshot(): FakeDb {
    return Object.fromEntries(
      MODELS.map((m) => [m, this.db[m].map((r) => ({ ...r }))]),
    ) as FakeDb;
  }

  private restore(s: FakeDb): void {
    for (const m of MODELS) this.db[m] = s[m];
    // Rows committed by "another request" survive this rollback.
    for (const { model, row } of this.outside)
      if (!this.db[model].some((r) => r.id === row.id))
        this.db[model].push(row);
  }

  private readonly outside: { model: FakeModel; row: Row }[] = [];

  /** Inserts a row as another, already committed request would (race tests). */
  commitOutside(model: FakeModel, row: Row): void {
    this.outside.push({ model, row });
    this.db[model].push(row);
  }

  private related(model: string, row: Row, field: string): Row | Row[] | null {
    const rel = RELATIONS[model]?.[field];
    if (!rel) throw new Error(`fake db: ${model}.${field} is not a relation`);
    const rows = this.db[rel.model as FakeModel];
    if (rel.kind === 'many')
      return rows.filter((r) => r[rel.foreign as string] === row.id);
    if (rel.local) {
      const key = row[rel.local];
      return key == null ? null : (rows.find((r) => r.id === key) ?? null);
    }
    return rows.find((r) => r[rel.foreign as string] === row.id) ?? null;
  }

  matches(model: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === 'OR') {
        if (!(cond as Row[]).some((w) => this.matches(model, row, w)))
          return false;
        continue;
      }
      if (key === 'AND') {
        const list = Array.isArray(cond) ? cond : [cond];
        if (!list.every((w: Row) => this.matches(model, row, w))) return false;
        continue;
      }
      if (key === 'NOT') {
        const list = Array.isArray(cond) ? cond : [cond];
        if (list.some((w: Row) => this.matches(model, row, w))) return false;
        continue;
      }
      const rel = RELATIONS[model]?.[key];
      if (rel) {
        const related = this.related(model, row, key);
        if (rel.kind === 'many') {
          const list = related as Row[];
          if (
            cond.some &&
            !list.some((r) => this.matches(rel.model, r, cond.some))
          )
            return false;
          if (
            cond.none &&
            list.some((r) => this.matches(rel.model, r, cond.none))
          )
            return false;
          if (
            cond.every &&
            !list.every((r) => this.matches(rel.model, r, cond.every))
          )
            return false;
        } else if (cond === null) {
          if (related !== null) return false;
        } else if (!related || !this.matches(rel.model, related as Row, cond)) {
          return false;
        }
        continue;
      }
      if (!scalarMatches(row[key], cond)) return false;
    }
    return true;
  }

  private sort(rows: Row[], orderBy: unknown): Row[] {
    if (!orderBy) return rows;
    const list = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Row[];
    return [...rows].sort((a, b) => {
      for (const entry of list) {
        for (const [field, dir] of Object.entries(entry)) {
          const av = a[field] instanceof Date ? a[field].getTime() : a[field];
          const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
          if (av === bv) continue;
          const cmp = av == null ? 1 : bv == null ? -1 : av < bv ? -1 : 1;
          return dir === 'desc' ? -cmp : cmp;
        }
      }
      return 0;
    });
  }

  private project(model: string, row: Row, select: Row | undefined): Row {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [key, spec] of Object.entries(select)) {
      if (!spec) continue;
      const rel = RELATIONS[model]?.[key];
      if (!rel) {
        out[key] = row[key] ?? null;
        continue;
      }
      const args: Row = spec === true ? {} : (spec as Row);
      const related = this.related(model, row, key);
      if (rel.kind === 'many') {
        let list = (related as Row[]).filter((r) =>
          this.matches(rel.model, r, args.where),
        );
        list = this.sort(list, args.orderBy);
        if (typeof args.take === 'number') list = list.slice(0, args.take);
        out[key] = list.map((r) => this.project(rel.model, r, args.select));
      } else {
        out[key] = related
          ? this.project(rel.model, related as Row, args.select)
          : null;
      }
    }
    return out;
  }

  private checkUnique(model: FakeModel, row: Row, ignore?: Row): void {
    for (const cols of UNIQUE[model] ?? []) {
      if (cols.some((c) => row[c] == null)) continue;
      const clash = this.db[model].some(
        (r) =>
          r !== row &&
          r !== ignore &&
          cols.every((c) => sameValue(r[c], row[c])),
      );
      if (clash) throw p2002();
    }
  }

  private checkStoreFks(model: FakeModel, row: Row): void {
    for (const fk of STORE_FKS[model] ?? []) {
      const ref = row[fk.col];
      if (ref == null) continue;
      const parent = this.db[fk.model].find((r) => r.id === ref);
      if (!parent || parent.store_id !== row.store_id)
        throw fkError(`${model}.${fk.col} (same store)`);
    }
    for (const fk of PLAIN_FKS[model] ?? []) {
      const ref = row[fk.col];
      if (ref == null) continue;
      if (!this.db[fk.model].some((r) => r.id === ref))
        throw fkError(`${model}.${fk.col}`, fk.constraint);
    }
  }

  private cascadeDelete(model: FakeModel, rows: Row[]): void {
    if (!rows.length) return;
    const ids = new Set(rows.map((r) => r.id));
    if (model === 'blogCategory') {
      if (
        this.db.blogCategory.some(
          (c) => c.parent_id && ids.has(c.parent_id) && !ids.has(c.id),
        )
      )
        throw fkError('blogCategory.parent_id (NO ACTION)');
      for (const p of this.db.blogPost)
        if (ids.has(p.category_id)) p.category_id = null;
    }
    // M186: BlogPost.author_id ON DELETE SET NULL (no updated_at bump).
    if (model === 'blogAuthor')
      for (const p of this.db.blogPost)
        if (ids.has(p.author_id)) p.author_id = null;
    for (const child of CASCADE[model] ?? []) {
      const gone = this.db[child.model].filter((r) => ids.has(r[child.col]));
      this.db[child.model] = this.db[child.model].filter(
        (r) => !ids.has(r[child.col]),
      );
      this.cascadeDelete(child.model, gone);
    }
  }

  private delegate(model: FakeModel): FakeDelegate {
    const rows = () => this.db[model];
    const find = (args: Row = {}) => {
      let list = rows().filter((r) => this.matches(model, r, args.where));
      list = this.sort(list, args.orderBy);
      if (typeof args.skip === 'number') list = list.slice(args.skip);
      if (typeof args.take === 'number') list = list.slice(0, args.take);
      return list;
    };
    const insert = (data: Row) => {
      this.beforeCreate[model]?.();
      delete this.beforeCreate[model];
      const now = new Date();
      const row: Row = {
        ...(model === 'blogPostTag' ? {} : { id: randomUUID() }),
        ...([
          'blogPost',
          'blogCategory',
          'blogTag',
          'blogPostTranslation',
          'blogAuthor',
        ].includes(model)
          ? { created_at: now, updated_at: now }
          : {}),
        ...defaultsOf(model),
        ...data,
      };
      this.checkUnique(model, row);
      this.checkStoreFks(model, row);
      rows().push(row);
      return row;
    };
    return {
      findMany: jest.fn((args: Row = {}) =>
        Promise.resolve(
          find(args).map((r) => this.project(model, r, args.select)),
        ),
      ),
      findFirst: jest.fn((args: Row = {}) => {
        const [row] = find(args);
        return Promise.resolve(
          row ? this.project(model, row, args.select) : null,
        );
      }),
      findUnique: jest.fn((args: Row = {}) => {
        const where = { ...(args.where ?? {}) };
        // The one compound unique input the blog code uses.
        if (isPlainObject(where.store_id_app_key)) {
          Object.assign(where, where.store_id_app_key);
          delete where.store_id_app_key;
        }
        const [row] = find({ where });
        return Promise.resolve(
          row ? this.project(model, row, args.select) : null,
        );
      }),
      count: jest.fn((args: Row = {}) =>
        Promise.resolve(find({ where: args.where }).length),
      ),
      groupBy: jest.fn((args: Row) => {
        const by = args.by as string[];
        const groups = new Map<string, { key: Row; n: number }>();
        for (const r of find({ where: args.where })) {
          const key = Object.fromEntries(by.map((f) => [f, r[f] ?? null]));
          const k = JSON.stringify(key);
          const g = groups.get(k) ?? { key, n: 0 };
          g.n++;
          groups.set(k, g);
        }
        return Promise.resolve(
          [...groups.values()].map((g) => ({
            ...g.key,
            ...(args._count ? { _count: { _all: g.n } } : {}),
          })),
        );
      }),
      create: jest.fn((args: Row) => {
        const row = insert(args.data as Row);
        return Promise.resolve(this.project(model, row, args.select));
      }),
      createMany: jest.fn((args: Row) => {
        const list = (
          Array.isArray(args.data) ? args.data : [args.data]
        ) as Row[];
        for (const d of list) insert(d);
        return Promise.resolve({ count: list.length });
      }),
      updateMany: jest.fn((args: Row) => {
        const hit = find({ where: args.where });
        for (const r of hit) {
          const before = { ...r };
          const prev =
            r.updated_at instanceof Date ? r.updated_at.getTime() : 0;
          Object.assign(r, args.data);
          if ('updated_at' in before)
            r.updated_at = new Date(Math.max(Date.now(), prev + 1));
          try {
            this.checkUnique(model, r);
            this.checkStoreFks(model, r);
          } catch (err) {
            Object.assign(r, before);
            throw err;
          }
        }
        return Promise.resolve({ count: hit.length });
      }),
      deleteMany: jest.fn((args: Row = {}) => {
        const hit = find({ where: args.where });
        const set = new Set(hit);
        this.cascadeDelete(model, hit);
        this.db[model] = rows().filter((r) => !set.has(r));
        return Promise.resolve({ count: hit.length });
      }),
    };
  }
}

function defaultsOf(model: FakeModel): Row {
  switch (model) {
    case 'blogPost':
      return {
        status: 'DRAFT',
        published_at: null,
        category_id: null,
        cover_url: null,
        author_name: null,
        author_id: null,
        is_featured: false,
        external_ref: null,
        created_by: null,
      };
    case 'blogPostTranslation':
      return {
        excerpt: null,
        auto_excerpt: '',
        body: '',
        cover_alt: null,
        meta_title: null,
        meta_desc: null,
        reading_minutes: 1,
        is_published: false,
      };
    case 'blogCategory':
      return { parent_id: null, sort_order: 0, external_ref: null };
    case 'blogCategoryTranslation':
      return { description: null, meta_title: null, meta_desc: null };
    case 'blogTagTranslation':
      return { description: null };
    case 'blogAuthor':
      return {
        avatar_url: null,
        links: {},
        sort_order: 0,
        external_ref: null,
      };
    case 'blogAuthorTranslation':
      return { name: null, job_title: null, bio: null };
    case 'uploadedFile':
      return { width: null, height: null };
    case 'blogPostTag':
    case 'blogPostProduct':
      return { sort_order: 0 };
    default:
      return {};
  }
}
