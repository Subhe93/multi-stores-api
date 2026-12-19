import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Prisma } from '@prisma/client';
import { normalizeCheckoutSettingsInput } from '../../src/modules/stores/checkout-settings';
import { validateMerchantPolicies } from '../../src/modules/stores/merchant-policies';
import * as create from './qshot-store-create';
import * as lib from './qshot-store-lib';
import * as setup from './qshot-store-setup';

// The QShot store scripts without a database: catalogue rules, environment
// guard, planned rows against the Prisma schema, and the create / re-run /
// failure / rollback flow on an in-memory stand-in for Prisma.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const ENV = { DATABASE_URL: 'postgresql://u:hunter2@localhost:5433/throwaway' };

const text = (en: string, ar: string) => ({ en, ar });
const productTexts = (title: string) => ({
  title,
  short_description: 'Short.',
  description: '<p>Text</p>',
  meta_title: title,
  meta_desc: 'Meta.',
});

/** A complete catalogue with made-up test values. */
function fullCatalog(): Any {
  return {
    _meta: { open_questions: [{ id: 'I2', question: 'What does it cost?' }] },
    approvals: { identity: true, product_texts: true, legal_texts: null },
    store: {
      slug: 'qshot',
      name: 'Test',
      name_ar: 'اختبار',
      currency: 'SEK',
      prices_include_tax: true,
      tax_country: 'SE',
      oss_registered: false,
      primary_locale: 'en',
      secondary_locales: ['ar'],
      indexing: 'NEVER',
      external_site: {
        url: 'https://qshot.com',
        return_path: '/order/thank-you?order={order_number}&lang={locale}',
        back_label: text('Back', 'عودة'),
        return_label: text('Return', 'رجوع'),
      },
      trader_details: {},
    },
    shipping: {
      profile_name: 'Cards',
      handling_days: { min: 1, max: 2 },
      zones: [
        {
          name: 'Nordics',
          countries: ['SE', 'DK'],
          methods: [
            {
              name: text('Standard', 'عادي'),
              cost: 10,
              free_threshold: 'none',
              transit_days_min: 1,
              transit_days_max: 3,
            },
            {
              name: text('Express', 'سريع'),
              cost: 20.5,
              free_threshold: 100,
              transit_days_min: 1,
              transit_days_max: 1,
            },
          ],
        },
        {
          name: 'Gulf',
          countries: ['AE'],
          methods: [
            {
              name: text('Standard', 'عادي'),
              cost: 0,
              free_threshold: 'none',
              transit_days_min: 2,
              transit_days_max: 4,
            },
          ],
        },
      ],
    },
    returns: {
      policies: [{ countries: ['SE'], category: 'finite', days: 14 }],
      personalized_no_returns: false,
    },
    common_texts: {
      returns_note: text('<p>Returns</p>', '<p>إرجاع</p>'),
      product_safety: 'none',
    },
    collections: [{ slug: 'cards', name: text('Cards', 'بطاقات') }],
    field_sets: {
      card: [
        {
          name: 'target',
          type: 'SELECT',
          required: true,
          label: text('Target', 'الوجهة'),
          options: [
            { value: 'page', label: text('Page', 'صفحة') },
            { value: 'info', label: text('Info', 'بيانات') },
          ],
        },
        {
          name: 'account',
          type: 'TEXT',
          required: false,
          max_length: 40,
          label: text('Account', 'الحساب'),
          note: text('Note', 'ملاحظة'),
          show_when: { field: 'target', equals: 'page' },
        },
      ],
    },
    products: [
      {
        slug: 'metal-card',
        sku: 'QSHOT-METAL',
        publish: true,
        collection: 'cards',
        price: 99.9,
        compare_at_price: 'none',
        max_per_order: 'none',
        quantity_offers: [
          { quantity: 3, pack_price: 249, title: text('3 cards', '3 بطاقات') },
        ],
        variants: [],
        stock: { track: false },
        field_set: 'card',
        email_note: 'none',
        images: [{ file: 'metal.webp', alt: text('Card', 'بطاقة') }],
        texts: { en: productTexts('Metal'), ar: productTexts('معدن') },
      },
      {
        slug: 'plastic-card',
        sku: 'QSHOT-PLASTIC',
        publish: true,
        collection: 'cards',
        price: 50,
        compare_at_price: 60,
        max_per_order: 5,
        quantity_offers: [],
        variant_options: [
          {
            name: 'Color',
            values: ['Black', 'White'],
            labels: {
              ar: { name: 'اللون', values: { Black: 'أسود', White: 'أبيض' } },
            },
          },
        ],
        variants: [
          {
            sku: 'QSHOT-PLASTIC-B',
            options: { Color: 'Black' },
            price: 50,
            quantity: 4,
          },
          {
            sku: 'QSHOT-PLASTIC-W',
            options: { Color: 'White' },
            price: 45.5,
            quantity: 0,
          },
        ],
        stock: { track: true },
        field_set: 'none',
        email_note: text('Note', 'ملاحظة'),
        images: [{ file: 'plastic.webp', alt: text('Card', 'بطاقة') }],
        texts: { en: productTexts('Plastic'), ar: productTexts('بلاستيك') },
      },
      { slug: 'later', sku: 'QSHOT-LATER', publish: false, price: null },
    ],
  };
}

const check = (c: Any, phase = 'catalog', withFields = true) =>
  lib.validateCatalog(c, { phase, withFields }) as Any;

// ── In-memory stand-in for the few Prisma calls of the create script ──

function fakeDb() {
  let tables: Record<string, Any[]> = {};
  const rows = (m: string) => (tables[m] = tables[m] || []);
  const storeRow = () => {
    const s = rows('store')[0];
    if (!s) return null;
    const creator = rows('creator').find((c) => c.id === s.creator_id);
    const user = rows('user').find((u) => u.id === creator.user_id);
    return {
      went_live_at: null,
      ...s,
      language_config: rows('storeLanguageConfig')[0],
      creator: { user_id: user.id, user: { email: user.email } },
    };
  };
  // The cascades of the schema that the rollback relies on.
  const CHILDREN: Record<string, Array<[string, string]>> = {
    user: [['creator', 'user_id']],
    creator: [
      ['store', 'creator_id'],
      ['shippingProfile', 'creator_id'],
      ['creatorCategory', 'creator_id'],
    ],
    store: ['storeLanguageConfig', 'staticPage', 'market', 'storeApp'].map(
      (m) => [m, 'store_id'] as [string, string],
    ),
    shippingProfile: [['shippingZone', 'profile_id']],
    shippingZone: [['shippingMethod', 'zone_id']],
    creatorCategory: [
      ['creatorCategoryTranslation', 'creator_category_id'],
      ['productCreatorCategory', 'creator_category_id'],
    ],
    product: [
      'productTranslation',
      'productVariant',
      'productCreatorCategory',
      'productCustomField',
    ].map((m) => [m, 'product_id'] as [string, string]),
    productCustomField: [['customFieldTranslation', 'field_id']],
  };
  const remove = (model: string, gone: Any[]) => {
    if (
      model === 'creator' &&
      rows('product').some((p) => gone.some((g) => g.id === p.creator_id))
    ) {
      throw new Error('foreign key: products still reference the creator');
    }
    tables[model] = rows(model).filter((r) => !gone.includes(r));
    for (const [child, fk] of CHILDREN[model] || []) {
      const hit = rows(child).filter((r) => gone.some((g) => g.id === r[fk]));
      if (hit.length) remove(child, hit);
    }
  };
  const db: Any = {
    orders: 0,
    tables: () => tables,
    count: () => Object.values(tables).reduce((n, r) => n + r.length, 0),
    $executeRaw: () => Promise.resolve(0),
    async $transaction(fn: (tx: Any) => Promise<void>) {
      const before = structuredClone(tables);
      try {
        await fn(db);
      } catch (err) {
        tables = before;
        throw err;
      }
    },
  };
  for (const model of create.ORDER as string[]) {
    db[model] = {
      createMany: ({ data }: Any) =>
        Promise.resolve(void rows(model).push(...structuredClone(data))),
      deleteMany: ({ where }: Any) =>
        Promise.resolve(
          remove(
            model,
            rows(model).filter((r) => where.id.in.includes(r.id)),
          ),
        ),
    };
  }
  Object.assign(db.store, { findUnique: () => Promise.resolve(storeRow()) });
  Object.assign(db.user, {
    findFirst: ({ where }: Any) =>
      Promise.resolve(
        rows('user').find((u) => u.email === where.email.equals) ?? null,
      ),
    findUnique: ({ where }: Any) =>
      Promise.resolve(rows('user').find((u) => u.id === where.id) ?? null),
  });
  Object.assign(db.creatorCategory, {
    findMany: () => Promise.resolve(rows('creatorCategory')),
  });
  Object.assign(db.storeApp, {
    findMany: () => Promise.resolve(rows('storeApp')),
  });
  Object.assign(db.shippingProfile, {
    findMany: () =>
      Promise.resolve(
        rows('shippingProfile').map((p) => ({
          id: p.id,
          zones: rows('shippingZone')
            .filter((z) => z.profile_id === p.id)
            .map((z) => ({
              ...z,
              methods: rows('shippingMethod').filter((m) => m.zone_id === z.id),
            })),
        })),
      ),
  });
  Object.assign(db.product, {
    findMany: () =>
      Promise.resolve(
        rows('product').map((p) => ({
          ...p,
          translations: rows('productTranslation').filter(
            (t) => t.product_id === p.id,
          ),
          _count: {
            custom_fields: rows('productCustomField').filter(
              (f) => f.product_id === p.id,
            ).length,
          },
        })),
      ),
    count: ({ where }: Any) =>
      Promise.resolve(
        rows('product').filter(
          (p) =>
            !where.id.notIn.includes(p.id) &&
            (!where.shipping_profile_id ||
              where.shipping_profile_id.in.includes(p.shipping_profile_id)),
        ).length,
      ),
  });
  Object.assign(db.productVariant, { findMany: () => Promise.resolve([]) });
  db.category = {
    findFirst: () =>
      Promise.resolve({ id: 'cat-1', slug: 'x', is_active: true }),
  };
  db.order = { count: () => Promise.resolve(db.orders) };
  return db;
}

describe('qshot store scripts', () => {
  let dir: string;
  let out: string[];
  const log = (line: string) => void out.push(line);
  const catalogFile = (c: Any) => {
    const file = join(dir, 'catalog.json');
    writeFileSync(file, JSON.stringify(c));
    return `--catalog=${file}`;
  };
  const args = (...extra: string[]) => [
    '--expect-env=local',
    `--backup-dir=${join(dir, 'backup')}`,
    ...extra,
  ];
  const applyArgs = (c: Any) =>
    args(
      catalogFile(c),
      '--owner-email=owner@example.com',
      '--platform-category=cards',
      '--with-fields',
      '--apply',
    );
  const backups = (suffix: string) =>
    readdirSync(join(dir, 'backup'))
      .filter((f) => f.endsWith(suffix))
      .sort();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qshot-spec-'));
    out = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe('environment guard', () => {
    it.each([
      [{}, 'unset'],
      [{ DATABASE_URL: 'postgresql://u:p@localhost/db' }, 'local'],
      [
        {
          DATABASE_URL: 'postgresql://u:p@localhost/db',
          STOREFRONT_URL: 'http://localhost:3003',
        },
        'local',
      ],
      [
        {
          DATABASE_URL: 'postgresql://u:p@localhost/db',
          NODE_ENV: 'production',
        },
        'unknown',
      ],
      [{ DATABASE_URL: 'postgresql://u:p@db.example.com/db' }, 'unknown'],
      [
        {
          DATABASE_URL: 'postgresql://u:p@localhost/db',
          STOREFRONT_URL: 'https://shopsdoor.com',
        },
        'production',
      ],
      [
        {
          DATABASE_URL: 'postgresql://u:p@localhost/db',
          STOREFRONT_URL: 'https://shopsdoor.com.evil.io',
        },
        'unknown',
      ],
    ])('%j is %s', (env, want) => {
      expect(lib.detectDatabaseEnv(env as Any)).toBe(want);
    });

    it('refuses a missing or different --expect-env without printing the connection string', () => {
      expect(() => lib.assertDatabaseEnv(undefined, ENV as Any)).toThrow(
        '--expect-env',
      );
      let message = '';
      try {
        lib.assertDatabaseEnv('production', ENV as Any);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('looks like "local"');
      expect(message).not.toContain('hunter2');
      expect(lib.assertDatabaseEnv('local', ENV as Any)).toBe(
        'localhost:5433/throwaway',
      );
    });

    it('derives the environment of the owner API from its host', () => {
      expect(lib.assertApiEnv('local', 'http://localhost:3001/api/')).toBe(
        'http://localhost:3001/api',
      );
      expect(() =>
        lib.assertApiEnv('local', 'https://api.shopsdoor.com/api'),
      ).toThrow('production');
      expect(() =>
        lib.assertApiEnv('production', 'http://api.shopsdoor.com/api'),
      ).toThrow('unknown');
      expect(() => lib.assertApiEnv('local', undefined)).toThrow('--api');
    });
  });

  describe('catalogue', () => {
    it('accepts a complete catalogue and skips publish:false without a price', () => {
      const res = check(fullCatalog());
      expect(res.problems).toEqual([]);
      expect(res.undecided).toEqual([]);
      expect(res.skipped).toEqual(['later']);
      // C2: a country without postal codes is pointed out.
      expect(res.warnings.join()).toContain('AE has no postal codes');
    });

    it.each<[string, (c: Any) => void]>([
      ['store.currency', (c) => (c.store.currency = null)],
      ['store.prices_include_tax', (c) => delete c.store.prices_include_tax],
      ['store.tax_country', (c) => (c.store.tax_country = null)],
      ['approvals.identity', (c) => (c.approvals.identity = false)],
      ['shipping.zones', (c) => (c.shipping.zones = null)],
      ['.cost', (c) => (c.shipping.zones[0].methods[0].cost = null)],
      [
        '.transit_days_max',
        (c) => (c.shipping.zones[0].methods[0].transit_days_max = null),
      ],
      [
        '.free_threshold',
        (c) => (c.shipping.zones[0].methods[0].free_threshold = null),
      ],
      ['metal-card: price', (c) => (c.products[0].price = null)],
      [
        'metal-card: quantity_offers',
        (c) => (c.products[0].quantity_offers = null),
      ],
      ['metal-card: variants', (c) => (c.products[0].variants = null)],
      ['metal-card: stock', (c) => (c.products[0].stock = null)],
      ['later: publish', (c) => (c.products[2].publish = null)],
      ['account.required', (c) => (c.field_sets.card[1].required = null)],
      [
        'common_texts.returns_note',
        (c) => (c.common_texts.returns_note = null),
      ],
      [
        'common_texts.product_safety',
        (c) => (c.common_texts.product_safety = { en: null, ar: null }),
      ],
    ])('stops on an undecided %s', (where, edit) => {
      const c = fullCatalog();
      edit(c);
      const res = check(c);
      expect(res.undecided.some((u: Any) => u.where.includes(where))).toBe(
        true,
      );
      expect(res.problems).toEqual([]);
    });

    it.each<[string, (c: Any) => void]>([
      ['must be above 0', (c) => (c.products[0].price = 0)],
      ['two decimals', (c) => (c.products[0].price = 9.999)],
      [
        'already in zone "Nordics"',
        (c) => c.shipping.zones[1].countries.push('SE'),
      ],
      ['"UK" is not an ISO', (c) => c.shipping.zones[1].countries.push('UK')],
      ['ship free to every country', (c) => (c.shipping.zones = [])],
      ['is used twice', (c) => (c.products[1].variants[1].sku = 'QSHOT-METAL')],
      ['must start with QSHOT-', (c) => (c.products[0].sku = 'METAL')],
      [
        // 3 x 83.33 = 249.99: the page would show 250.00, the order not.
        'does not divide evenly by 3, so the order total would differ from the page by some cents; use 249.99 or 250.02',
        (c) => (c.products[0].quantity_offers[0].pack_price = 250),
      ],
      [
        'pack_price must be',
        (c) => (c.products[0].quantity_offers[0].pack_price = 299.7),
      ],
      [
        'different prices',
        (c) =>
          (c.products[1].quantity_offers = [
            { quantity: 2, pack_price: 80, title: text('2', '2') },
          ]),
      ],
      [
        '<script> is not allowed',
        (c) => (c.products[0].texts.ar.description = '<script>x</script>'),
      ],
      [
        'attributes are not allowed',
        (c) => (c.products[0].texts.en.description = '<p onclick="x">a</p>'),
      ],
      [
        'earlier SELECT field',
        (c) => (c.field_sets.card[1].show_when.equals = 'nope'),
      ],
      ['must be "NEVER"', (c) => (c.store.indexing = 'AUTO')],
      [
        'org_number',
        (c) =>
          (c.store.trader_details = {
            legal_name: 'T',
            business_type: 'company',
            org_number: '556000-0002',
            address_line1: 'A 1',
            postal_code: '111 11',
            city: 'S',
            country: 'SE',
            phone: '+46 8 000000',
            support_email: 'a@example.com',
          }),
      ],
    ])('refuses: %s', (message, edit) => {
      const c = fullCatalog();
      edit(c);
      expect(check(c).problems.join('\n')).toContain(message);
    });

    it.each<[string, (c: Any) => void]>([
      ['products[3]', (c) => c.products.push(null)],
      ['metal-card: variants[0]', (c) => (c.products[0].variants = [null])],
      [
        'plastic-card: variants[1]',
        (c) => (c.products[1].variants[1] = 'QSHOT-X'),
      ],
      ['variant_options[0]', (c) => (c.products[1].variant_options = [null])],
      ['metal-card: images[0]', (c) => (c.products[0].images = [null])],
      ['collections[1]', (c) => c.collections.push(null)],
      ['field_sets.card[0]', (c) => (c.field_sets.card[0] = null)],
      [
        'field_sets.card.target.options[2]',
        (c) => c.field_sets.card[0].options.push(null),
      ],
      ['show_when', (c) => (c.field_sets.card[1].show_when = null)],
    ])('reports a malformed row with its place: %s', (where, edit) => {
      const c = fullCatalog();
      edit(c);
      expect(check(c).problems.join('\n')).toContain(where);
    });

    it('warns about counted stock without a limit per order', () => {
      const c = fullCatalog();
      c.products[0].stock = { track: true, quantity: 5 };
      expect(check(c).warnings.join()).toContain(
        'metal-card: counted stock without max_per_order',
      );
      c.products[0].max_per_order = 10;
      const limited = check(c);
      expect(limited.problems).toEqual([]);
      expect(limited.warnings.join()).not.toContain('counted stock');
    });

    it('needs no price, shipping or texts for the store shell', () => {
      const c = fullCatalog();
      c.products = [];
      c.shipping = {};
      c.approvals.product_texts = null;
      const res = check(c, 'store');
      expect([...res.problems, ...res.undecided]).toEqual([]);
      expect(res.warnings.join()).toContain('trader details incomplete');
    });
  });

  describe('create', () => {
    it('builds rows that fit the Prisma schema', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      const models = new Map(
        Prisma.dmmf.datamodel.models.map((m) => [m.name.toLowerCase(), m]),
      );
      const tables = db.tables() as Record<string, Any[]>;
      expect(Object.keys(tables).sort()).toEqual(
        [...(create.ORDER as string[])].sort(),
      );
      for (const [name, list] of Object.entries(tables)) {
        const model = models.get(name.toLowerCase())!;
        const fields = new Map(model.fields.map((f) => [f.name, f]));
        for (const row of list) {
          for (const [key, value] of Object.entries(row)) {
            const f = fields.get(key);
            if (!f || f.kind === 'object')
              throw new Error(`${name}.${key} is not a column`);
            if (value === null && f.isRequired)
              throw new Error(`${name}.${key} must not be null`);
            if (f.kind === 'enum') {
              const values = Prisma.dmmf.datamodel.enums
                .find((e) => e.name === f.type)!
                .values.map((v) => v.name);
              expect(values).toContain(value);
            }
            if (f.type === 'Boolean') expect(typeof value).toBe('boolean');
            if (f.type === 'Int' && value !== null)
              expect(Number.isInteger(value)).toBe(true);
          }
          const absent = model.fields.filter(
            (f) =>
              f.kind !== 'object' &&
              f.isRequired &&
              !f.hasDefaultValue &&
              !f.isUpdatedAt &&
              !f.isList &&
              !(f.name in row),
          );
          expect(absent.map((f) => `${name}.${f.name}`)).toEqual([]);
        }
      }
    });

    it('sets the store, market, shipping and product values of the plan', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      const t = db.tables() as Record<string, Any[]>;
      expect(t.store[0]).toMatchObject({
        status: 'DRAFT',
        is_active: false,
        store_type: 'INDEPENDENT',
        currency: 'SEK',
        tax_pricing_mode: 'INCLUSIVE',
      });
      expect(t.store[0].trader_details).toBeUndefined();
      expect(t.market[0]).toMatchObject({
        default_locale: 'en',
        locales: ['ar'],
        indexing: 'NEVER',
        is_default: true,
      });
      expect(t.storeApp.map((a) => a.app_key).sort()).toEqual([
        'markets',
        'personalization',
      ]);
      expect(
        t.product.every(
          (p) => p.shipping_profile_id === t.shippingProfile[0].id,
        ),
      ).toBe(true);
      expect(t.product.map((p) => p.sku)).toEqual([
        'QSHOT-METAL',
        'QSHOT-PLASTIC',
      ]);
      expect(t.productVariant.map((v) => v.price_adjustment)).toEqual([
        0, -4.5,
      ]);
      expect(t.productVariant.map((v) => v.stock_quantity)).toEqual([4, 0]);
      expect(t.shippingMethod.map((m) => m.free_threshold)).toEqual([
        null,
        100,
        null,
      ]);
      const tr = t.productTranslation.filter((x) => x.slug === 'plastic-card');
      expect(tr.map((x) => Boolean(x.variant_option_labels))).toEqual([
        false,
        true,
      ]);
      // The returns note goes to personalised products only.
      expect(t.productTranslation[1].description).toContain('إرجاع');
      expect(tr[0].description).not.toContain('Returns');
      expect(t.productCustomField[1].conditions.rules[0]).toMatchObject({
        key: 'target',
        op: 'eq',
        value: 'page',
      });
    });

    it('writes nothing in a dry run', async () => {
      const db = fakeDb();
      const argv = applyArgs(fullCatalog()).filter((a) => a !== '--apply');
      await create.main(argv, ENV as Any, { prisma: db, log });
      expect(db.count()).toBe(0);
      expect(backups('.json')).toEqual([]);
      expect(out.join('\n')).toContain('Dry run');
    });

    it('keeps the password out of the output and the reports', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      const access = readFileSync(
        join(dir, 'backup', 'qshot-access.txt'),
        'utf8',
      );
      const password = /^Password: (\S{32})$/m.exec(access)![1];
      const hash = db.tables().user[0].password_hash as string;
      expect(hash).toMatch(/^\$2[aby]\$12\$/);
      const files = backups('.json').map((f) =>
        readFileSync(join(dir, 'backup', f), 'utf8'),
      );
      expect(files).toHaveLength(2);
      for (const content of [out.join('\n'), ...files]) {
        expect(content).not.toContain(password);
        expect(content).not.toContain(hash);
      }
    });

    it('creates nothing on a second run and lists price differences', async () => {
      const db = fakeDb();
      const c = fullCatalog();
      await create.main(applyArgs(c), ENV as Any, { prisma: db, log });
      const before = structuredClone(db.tables());
      c.products[0].price = 120;
      c.shipping.zones[0].methods[0].cost = 11;
      out = [];
      await create.main(applyArgs(c), ENV as Any, { prisma: db, log });
      expect(db.tables()).toEqual(before);
      expect(out.join('\n')).toContain(
        'price of metal-card: store 99.9, catalogue 120 (not changed)',
      );
      expect(out.join('\n')).toContain(
        'shipping zones, costs or thresholds differ',
      );
      expect(out.join('\n')).toContain('Nothing to create.');
    });

    it('adds the catalogue to a shell made with --only=store', async () => {
      const db = fakeDb();
      await create.main(
        [...applyArgs(fullCatalog()), '--only=store'],
        ENV as Any,
        { prisma: db, log },
      );
      expect(db.tables().product).toBeUndefined();
      await create.main(
        [...applyArgs(fullCatalog()), '--only=catalog'],
        ENV as Any,
        { prisma: db, log },
      );
      expect(db.tables().product).toHaveLength(2);
      expect(db.tables().store).toHaveLength(1);
    });

    it('stops when the OSS answer differs from a shell made before it', async () => {
      const db = fakeDb();
      const c = fullCatalog();
      c.store.oss_registered = null;
      await create.main([...applyArgs(c), '--only=store'], ENV as Any, {
        prisma: db,
        log,
      });
      expect(out.join('\n')).toContain('OSS registration: not decided');
      // The column default of the schema.
      db.tables().store[0].oss_registered ??= false;
      c.store.oss_registered = true;
      const catalogRun = () =>
        create.main([...applyArgs(c), '--only=catalog'], ENV as Any, {
          prisma: db,
          log,
        });
      await expect(catalogRun()).rejects.toThrow(
        'OSS registration false / true',
      );
      expect(db.tables().product ?? []).toEqual([]);
      db.tables().store[0].oss_registered = true;
      await catalogRun();
      expect(db.tables().product).toHaveLength(2);
    });

    it('refuses a store whose markets app is switched off', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      db.tables().storeApp.find((a: Any) => a.app_key === 'markets').enabled =
        false;
      await expect(
        create.main(applyArgs(fullCatalog()), ENV as Any, { prisma: db, log }),
      ).rejects.toThrow('markets is switched off');
    });

    it('refuses another owner, a taken email and different store settings', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      const other = applyArgs(fullCatalog()).map((a) =>
        a.startsWith('--owner-email') ? '--owner-email=b@example.com' : a,
      );
      await expect(
        create.main(other, ENV as Any, { prisma: db, log }),
      ).rejects.toThrow('another owner');
      const c = fullCatalog();
      c.store.currency = 'EUR';
      await expect(
        create.main(applyArgs(c), ENV as Any, { prisma: db, log }),
      ).rejects.toThrow('currency SEK / EUR');
      db.tables().store.length = 0;
      await expect(
        create.main(applyArgs(fullCatalog()), ENV as Any, { prisma: db, log }),
      ).rejects.toThrow('already exists');
    });

    it('leaves no rows and no access file after a failure inside the transaction', async () => {
      const db = fakeDb();
      const beforeCommit = () => Promise.reject(new Error('boom'));
      await expect(
        create.main(applyArgs(fullCatalog()), ENV as Any, {
          prisma: db,
          log,
          beforeCommit,
        }),
      ).rejects.toThrow('boom');
      expect(db.count()).toBe(0);
      expect(
        readdirSync(join(dir, 'backup')).filter(
          (f) => f.endsWith('.txt') || f.endsWith('.report.json'),
        ),
      ).toEqual([]);
    });

    it('stops on an incomplete catalogue before it touches the database', async () => {
      const c = fullCatalog();
      c.products[0].price = null;
      await expect(
        create.main(applyArgs(c), ENV as Any, { prisma: {}, log }),
      ).rejects.toThrow('not complete');
      expect(out.join('\n')).toContain('What does it cost?');
    });
  });

  describe('rollback', () => {
    const report = (i = 0) =>
      `--rollback=${join(dir, 'backup', backups('.report.json')[i])}`;

    it('removes exactly what the run created', async () => {
      const db = fakeDb();
      await create.main(applyArgs(fullCatalog()), ENV as Any, {
        prisma: db,
        log,
      });
      await create.main(args(report()), ENV as Any, { prisma: db, log });
      expect(db.tables().store).toHaveLength(1);
      await create.main(args(report(), '--apply'), ENV as Any, {
        prisma: db,
        log,
      });
      expect(db.count()).toBe(0);
    });

    it('refuses with an order, a live store, or products of a later run', async () => {
      const db = fakeDb();
      await create.main(
        [...applyArgs(fullCatalog()), '--only=store'],
        ENV as Any,
        { prisma: db, log },
      );
      await new Promise((r) => setTimeout(r, 5));
      await create.main(
        [...applyArgs(fullCatalog()), '--only=catalog'],
        ENV as Any,
        { prisma: db, log },
      );
      const undo = (i: number) =>
        create.main(args(report(i), '--apply'), ENV as Any, {
          prisma: db,
          log,
        });
      await expect(undo(0)).rejects.toThrow('another run');
      db.orders = 1;
      await expect(undo(1)).rejects.toThrow('1 order');
      db.orders = 0;
      db.tables().store[0].status = 'LIVE';
      await expect(undo(1)).rejects.toThrow('LIVE');
      db.tables().store[0].status = 'DRAFT';
      await undo(1);
      await undo(0);
      expect(db.count()).toBe(0);
    });
  });

  describe('setup', () => {
    it('merges the theme and keeps other keys', () => {
      const next = setup.themeNext({
        colors: { border: '#111111', primary: '#ffffff' },
        radius: 4,
      }) as Any;
      expect(next).toMatchObject({
        radius: 4,
        colors: { border: '#111111', primary: '#0d1442' },
      });
      expect(next.typography).toEqual({
        fontFamily: { heading: 'Urbanist', body: 'Manrope' },
        fontFamilyArabic: { heading: 'Cairo', body: 'Cairo' },
      });
    });

    it('sends checkout settings the API accepts and reads back as done', () => {
      const want = { ...setup.CHECKOUT, ...setup.returnWanted(fullCatalog()) };
      expect(want.return_url).toBe(
        'https://qshot.com/order/thank-you?order={order_number}&lang={locale}',
      );
      const stored = normalizeCheckoutSettingsInput(want);
      expect(setup.settingsDiff(stored, want)).toEqual([]);
      expect(setup.settingsDiff(null, want)).toHaveLength(
        Object.keys(want).length,
      );
    });

    it('refuses a bad site, path, placeholder or label', () => {
      const bad = (edit: (e: Any) => void) => {
        const c = fullCatalog();
        edit(c.store.external_site);
        return () => setup.returnWanted(c);
      };
      expect(bad((e) => (e.url = 'http://qshot.com'))).toThrow('https origin');
      expect(bad((e) => (e.return_path = '//evil.io'))).toThrow('return_path');
      expect(bad((e) => (e.return_path = '/x?{email}'))).toThrow(
        'unknown placeholder',
      );
      expect(bad((e) => (e.back_label.ar = null))).toThrow('back_label.ar');
    });

    it('turns a pack price into an exact fixed discount', () => {
      const [offer] = setup.packOffers(fullCatalog().products[0]) as Any[];
      // 3 x 99.90 - 249 = 50.70
      expect(offer).toMatchObject({
        quantity: 3,
        discount_type: 'FIXED',
        discount_value: 50.7,
      });
    });

    it('turns a percentage into a percentage offer and checks whole cents', () => {
      const c = fullCatalog();
      c.products[0].price = 144;
      c.products[0].quantity_offers = [
        { quantity: 10, percent: 15, title: c.products[0].quantity_offers[0].title },
        { quantity: 5, percent: 10, title: c.products[0].quantity_offers[0].title },
      ];
      expect(lib.validateCatalog(c, { phase: 'catalog' }).problems).toEqual([]);
      expect(
        (setup.packOffers(c.products[0]) as Any[]).map((o) => [
          o.quantity,
          o.discount_type,
          o.discount_value,
        ]),
      ).toEqual([
        [5, 'PERCENTAGE', 10],
        [10, 'PERCENTAGE', 15],
      ]);
      c.products[0].price = 99.9;
      expect(
        lib.validateCatalog(c, { phase: 'catalog' }).problems.join('\n'),
      ).toContain('not a whole cent per unit');
      c.products[0].price = 144;
      c.products[0].quantity_offers[0].pack_price = 1000;
      expect(
        lib.validateCatalog(c, { phase: 'catalog' }).problems.join('\n'),
      ).toContain('percent or pack_price, not both');
      c.products[0].quantity_offers = [
        { quantity: 5, percent: 100, title: c.products[0].quantity_offers[1].title },
      ];
      expect(
        lib.validateCatalog(c, { phase: 'catalog' }).problems.join('\n'),
      ).toContain('percent must be above 0 and below 100');
    });

    it('prices: changes a simple product once and never a product with variants', async () => {
      const rows: Any = {
        p1: { id: 'p1', base_price: '49.90', compare_at_price: '59.90' },
        p2: { id: 'p2', base_price: '1.00', compare_at_price: null },
      };
      const calls: Any[] = [];
      const answer = (data: Any) =>
        new Response(JSON.stringify({ success: true, data }), { status: 200 });
      const api = {
        fetch: (url: string, init: Any) => {
          const path = url.replace('http://localhost:3001/api', '');
          const body = init.body ? JSON.parse(init.body) : undefined;
          calls.push({ method: init.method, path, body });
          if (path === '/auth/login')
            return Promise.resolve(answer({ access_token: 'tok-123' }));
          if (path === '/stores/my/store')
            return Promise.resolve(answer({ id: 's1', slug: 'qshot' }));
          if (path.startsWith('/products/mine'))
            return Promise.resolve(
              answer([
                { id: 'p1', translations: [{ slug: 'metal-card' }] },
                { id: 'p2', translations: [{ slug: 'plastic-card' }] },
              ]),
            );
          const one = /^\/products\/(p\d)$/.exec(path);
          if (one && init.method === 'PUT') {
            Object.assign(rows[one[1]], body);
            return Promise.resolve(answer(rows[one[1]]));
          }
          if (one) return Promise.resolve(answer(rows[one[1]]));
          return Promise.resolve(new Response('no route', { status: 404 }));
        },
      };
      const writes = () =>
        calls.filter((c) => c.method !== 'GET' && c.path !== '/auth/login');
      await run(api, '--only=prices');
      expect(writes()).toEqual([]);
      await run(api, '--only=prices', '--apply');
      expect(writes()).toEqual([
        {
          method: 'PUT',
          path: '/products/p1',
          body: { base_price: 99.9, compare_at_price: null },
        },
      ]);
      await run(api, '--only=prices', '--apply');
      expect(writes()).toHaveLength(1);
      expect(out.join('\n')).toContain('plastic-card: has variants, kept');
    });

    it('transit and policies: change what differs once, then skip', async () => {
      const catalog = fullCatalog();
      const store: Any = {
        id: 's1',
        slug: 'qshot',
        merchant_policies: { handling: { min_days: 9, max_days: 9 } },
      };
      const methods: Any = {};
      const profile = {
        id: 'sp1',
        name: catalog.shipping.profile_name,
        zones: catalog.shipping.zones.map((z: Any, i: number) => ({
          id: `z${i}`,
          countries: [...z.countries].reverse(),
          methods: z.methods.map((m: Any, j: number) => {
            const row = {
              id: `m${i}${j}`,
              base_cost: m.cost.toFixed(2),
              estimated_days_min: m.transit_days_min,
              estimated_days_max: m.transit_days_max,
            };
            methods[row.id] = row;
            return row;
          }),
        })),
      };
      methods.m00.estimated_days_max = 30;
      const calls: Any[] = [];
      const answer = (data: Any) =>
        new Response(JSON.stringify({ success: true, data }), { status: 200 });
      const api = {
        fetch: (url: string, init: Any) => {
          const path = url.replace('http://localhost:3001/api', '');
          const body = init.body ? JSON.parse(init.body) : undefined;
          calls.push({ method: init.method, path, body });
          if (path === '/auth/login')
            return Promise.resolve(answer({ access_token: 'tok-123' }));
          if (path === '/stores/my/store') return Promise.resolve(answer(store));
          if (path === '/shipping/profiles')
            return Promise.resolve(answer([profile]));
          const method = /^\/shipping\/methods\/(\w+)$/.exec(path);
          if (method && init.method === 'PUT') {
            Object.assign(methods[method[1]], body);
            return Promise.resolve(answer(methods[method[1]]));
          }
          if (path === '/stores/my/merchant-policies') {
            store.merchant_policies = validateMerchantPolicies(body);
            return Promise.resolve(answer(store));
          }
          return Promise.resolve(new Response('no route', { status: 404 }));
        },
      };
      const writes = () =>
        calls.filter((c) => c.method !== 'GET' && c.path !== '/auth/login');
      await runWith(catalog, api, '--only=transit,policies');
      expect(writes()).toEqual([]);
      await runWith(catalog, api, '--only=transit,policies', '--apply');
      expect(writes().map((w) => [w.path, w.body])).toEqual([
        [
          '/shipping/methods/m00',
          {
            estimated_days_min: catalog.shipping.zones[0].methods[0]
              .transit_days_min,
            estimated_days_max: catalog.shipping.zones[0].methods[0]
              .transit_days_max,
          },
        ],
        ['/stores/my/merchant-policies', setup.policiesWanted(catalog)],
      ]);
      await runWith(catalog, api, '--only=transit,policies', '--apply');
      expect(writes()).toHaveLength(2);
    });

    it('packs: renames the offers of an equal bundle once', async () => {
      const catalog = fullCatalog();
      const wanted = setup.packOffers(catalog.products[0]) as Any[];
      const bundle: Any = {
        id: 'b1',
        products: [{ product_id: 'p1' }],
        offers: wanted.map((o) => ({
          ...o,
          discount_value: String(o.discount_value),
          translations: o.translations.map((t: Any) => ({
            ...t,
            title: `${t.title} old`,
          })),
        })),
      };
      const calls: Any[] = [];
      const answer = (data: Any) =>
        new Response(JSON.stringify({ success: true, data }), { status: 200 });
      const api = {
        fetch: (url: string, init: Any) => {
          const path = url.replace('http://localhost:3001/api', '');
          const body = init.body ? JSON.parse(init.body) : undefined;
          calls.push({ method: init.method, path, body });
          if (path === '/auth/login')
            return Promise.resolve(answer({ access_token: 'tok-123' }));
          if (path === '/stores/my/store')
            return Promise.resolve(answer({ id: 's1', slug: 'qshot' }));
          if (path.startsWith('/products/mine'))
            return Promise.resolve(
              answer([{ id: 'p1', translations: [{ slug: 'metal-card' }] }]),
            );
          if (path.startsWith('/bundles?'))
            return Promise.resolve(answer({ data: [bundle] }));
          if (path === '/bundles/b1' && init.method === 'PUT') {
            bundle.offers = body.offers;
            return Promise.resolve(answer(bundle));
          }
          return Promise.resolve(new Response('no route', { status: 404 }));
        },
      };
      catalog.products = [catalog.products[0]];
      const writes = () =>
        calls.filter((c) => c.method !== 'GET' && c.path !== '/auth/login');
      await runWith(catalog, api, '--only=packs');
      expect(writes()).toEqual([]);
      await runWith(catalog, api, '--only=packs', '--apply');
      expect(writes()).toEqual([
        { method: 'PUT', path: '/bundles/b1', body: { offers: wanted } },
      ]);
      await runWith(catalog, api, '--only=packs', '--apply');
      expect(writes()).toHaveLength(1);
    });

    it('builds policies the API accepts', () => {
      const want = setup.policiesWanted(fullCatalog());
      expect(validateMerchantPolicies(want)).toEqual(want);
    });

    it('reads the password line and the login email', () => {
      expect(
        setup.parseCredentials(
          'Dashboard login email: a@b.co\nPassword: x y\n',
        ),
      ).toEqual({ password: 'x y', email: 'a@b.co' });
      expect(() => setup.parseCredentials('one\ntwo')).toThrow('No password');
    });

    // A small owner API: enough state for the settings and return steps.
    function fakeApi(store: Any, legalPages: Any[] = []) {
      const calls: Array<{ method: string; path: string; body: Any }> = [];
      const answer = (data: Any) =>
        new Response(JSON.stringify({ success: true, data }), { status: 200 });
      const fetchFake = (url: string, init: Any) => {
        const path = url.replace('http://localhost:3001/api', '');
        const body = init.body ? JSON.parse(init.body) : undefined;
        calls.push({ method: init.method, path, body });
        if (path === '/auth/login')
          return Promise.resolve(answer({ access_token: 'tok-123' }));
        if (path === '/stores/my/store' && init.method === 'PUT') {
          const { current_password, ...rest } = body;
          if (rest.checkout_settings)
            rest.checkout_settings = normalizeCheckoutSettingsInput(
              rest.checkout_settings,
            );
          Object.assign(store, rest);
          return Promise.resolve(answer(store));
        }
        if (path === '/stores/my/store') return Promise.resolve(answer(store));
        if (path === '/stores/my/legal-pages')
          return Promise.resolve(answer({ pages: legalPages }));
        const legal = /^\/stores\/my\/legal-pages\/(\w+)\/from-template$/.exec(
          path,
        );
        if (legal) {
          const page = legalPages.find((p) => p.slug === legal[1])!;
          Object.assign(page, { page_system: 'v2', page_id: `v2-${page.slug}` });
          return Promise.resolve(answer({ page_id: page.page_id }));
        }
        const publish = /^\/v2\/pages\/v2-(\w+)\/publish$/.exec(path);
        if (publish) {
          legalPages.find((p) => p.slug === publish[1])!.state = 'published';
          return Promise.resolve(answer({}));
        }
        return Promise.resolve(
          new Response(`no route; password was s3cret-pw`, { status: 404 }),
        );
      };
      return {
        calls,
        fetch: fetchFake,
        writes: () =>
          calls.filter((c) => c.method !== 'GET' && c.path !== '/auth/login'),
      };
    }
    const run = (api: Any, ...extra: string[]) =>
      runWith(fullCatalog(), api, ...extra);
    const runWith = (catalog: Any, api: Any, ...extra: string[]) =>
      setup.main(
        [
          '--expect-env=local',
          '--api=http://localhost:3001/api',
          catalogFile(catalog),
          `--backup-dir=${dir}`,
          '--password-stdin',
          ...extra,
        ],
        {
          fetch: api.fetch,
          log,
          env: {},
          stdin: () => 'email: owner@example.com\nPassword: s3cret-pw\n',
        },
      );

    it('dry run writes nothing; apply writes once and a re-run skips', async () => {
      const store: Any = {
        id: 's1',
        slug: 'qshot',
        checkout_settings: { coupon_param: ['rabatt'] },
      };
      const api = fakeApi(store);
      await run(api, '--only=settings,return');
      expect(api.writes()).toEqual([]);
      await run(api, '--only=settings,return', '--apply');
      expect(api.writes()).toHaveLength(2);
      expect(store.checkout_settings).toMatchObject({
        coupon_param: ['rabatt'],
        after_add_to_cart: 'cart',
        external_focus: true,
        focus_product_layout: 'goods',
      });
      expect(store.consent_required).toBe(true);
      // The password is sent with the new site URL only.
      expect(api.writes().map((w) => w.body.current_password)).toEqual([
        undefined,
        's3cret-pw',
      ]);
      await run(api, '--only=settings,return', '--apply');
      expect(api.writes()).toHaveLength(2);
      const saved = readdirSync(dir).filter((f) => f.endsWith('.before.json'));
      expect(saved).toHaveLength(1);
      expect(
        out.join('\n') + readFileSync(join(dir, saved[0]), 'utf8'),
      ).not.toContain('s3cret-pw');
    });

    it('refuses another store, blocked steps and unapproved legal texts', async () => {
      await expect(
        run(fakeApi({ slug: 'other' }), '--only=theme'),
      ).rejects.toThrow('not "qshot"');
      const api = fakeApi({ id: 's1', slug: 'qshot' });
      await expect(run(api, '--only=theme,legal', '--apply')).rejects.toThrow(
        'Blocked: legal',
      );
      await expect(
        run(api, '--only=legal', '--publish-legal', '--apply'),
      ).rejects.toThrow('Blocked: legal');
      expect(api.writes()).toEqual([]);
    });

    it('legal: replaces the empty legacy drafts of the create script, then publishes', async () => {
      const pages = ['terms', 'refund', 'privacy', 'shipping'].map((slug) => ({
        slug,
        state: 'draft',
        page_system: 'legacy',
        page_id: `old-${slug}`,
      }));
      const api = fakeApi(
        {
          id: 's1',
          slug: 'qshot',
          trader_details: { legal_name: 'T', country: 'SE' },
        },
        pages,
      );
      const paths = () => api.writes().map((w) => w.path);
      // Publishing needs the template drafts first.
      await expect(
        run(api, '--only=legal', '--publish-legal', '--apply'),
      ).rejects.toThrow('Blocked: legal');
      await run(api, '--only=legal', '--apply');
      expect(paths()).toEqual(
        pages.map((p) => `/stores/my/legal-pages/${p.slug}/from-template`),
      );
      await run(api, '--only=legal', '--apply');
      expect(paths()).toHaveLength(4);
      const approved = fullCatalog();
      approved.approvals.legal_texts = true;
      await runWith(approved, api, '--only=legal', '--publish-legal', '--apply');
      expect(pages.every((p) => p.state === 'published')).toBe(true);
    });

    it('verify checks the markets app and the default market', async () => {
      const verify = async (apps: Any, markets: Any) => {
        const paths: string[] = [];
        const client = {
          get: (path: string) => {
            paths.push(path);
            if (path === '/stores/my/apps') return Promise.resolve(apps);
            if (path === '/markets') return Promise.resolve(markets);
            return Promise.resolve({});
          },
        };
        const res = (await setup.verify(client, { products: [] })) as Any;
        const about = (l: string[]) => l.filter((t) => /market/.test(t));
        return { ok: about(res.ok), failed: about(res.failed), paths };
      };
      const on = [{ key: 'markets', available: true, enabled: true }];
      const market = {
        is_default: true,
        indexing: 'NEVER',
        default_locale: 'en',
        locales: ['ar'],
      };
      const good = await verify(on, [market]);
      expect(good.ok).toHaveLength(4);
      expect(good.failed).toEqual([]);
      expect(
        (await verify(on, [{ ...market, indexing: 'AUTO', locales: [] }]))
          .failed,
      ).toEqual([
        'default market: indexing AUTO = NEVER',
        'default market: language ar',
      ]);
      // Switched off: the markets route answers 403, so it is not asked.
      const off = await verify([{ ...on[0], enabled: false }], null);
      expect(off.failed).toEqual(['store app markets is on']);
      expect(off.paths).not.toContain('/markets');
    });

    it('redacts the password from an API error', async () => {
      const api = fakeApi({ id: 's1', slug: 'qshot' });
      await expect(run(api, '--only=packs')).rejects.toThrow('[redacted]');
    });
  });
});
