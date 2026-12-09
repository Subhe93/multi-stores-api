import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/*
 * Isolation of the catalog_quote app (plans/namez-business/PHASE6-DESIGN.md,
 * sections 5.3, 8.3 and 10), checked on the source itself: who imports the
 * module, what the module imports, which tables it writes, what the
 * migration touches and how small the edits to the shared files are. Static
 * on purpose: these fail in review, before anything runs.
 */

const SRC = resolve(__dirname, '..', '..');
const HERE = __dirname;
const API_ROOT = resolve(SRC, '..');
const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Source text without comments (they may name what the code must not do). */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const isTestFile = (f: string) => /\.(spec|mockspec)\.ts$/.test(f);

/** Relative imports of a file (static, dynamic and require), resolved. */
function localImports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  const re =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!m[1].startsWith('.')) continue;
    const base = resolve(dirname(file), m[1]);
    const hit = [`${base}.ts`, join(base, 'index.ts')].find((p) =>
      existsSync(p),
    );
    out.push(rel(hit ?? base));
  }
  return out;
}

const ALL = walk(SRC);
const MODULE_FILES = walk(HERE).filter((f) => !isTestFile(f));
const QUOTE_TABLES = [
  'QuoteRequest',
  'QuoteRequestLine',
  'QuoteRequestEvent',
  'QuoteCounter',
];

describe('who imports the catalog-quote module', () => {
  const importers = ALL.filter((f) => !f.startsWith(HERE))
    .filter((f) =>
      localImports(f).some((i) => i.startsWith('modules/catalog-quote/')),
    )
    .map((f) => [
      rel(f),
      localImports(f).filter((i) => i.startsWith('modules/catalog-quote/')),
    ]);

  it('outside the module: app.module (the module), the two registry files (the settings functions) and specs of the order path', () => {
    const production = importers.filter(([f]) => !isTestFile(f as string));
    expect(production).toEqual(
      expect.arrayContaining([
        ['app.module.ts', ['modules/catalog-quote/catalog-quote.module.ts']],
        [
          'common/store-apps/settings-validators.ts',
          ['modules/catalog-quote/catalog-quote-settings.ts'],
        ],
        [
          'modules/store-apps/storefront-apps.ts',
          ['modules/catalog-quote/catalog-quote-settings.ts'],
        ],
      ]),
    );
    expect(production).toHaveLength(3);
  });

  it.each(['orders', 'payments', 'storefront', 'cart', 'guest-auth', 'auth'])(
    'modules/%s imports nothing of the app (production files)',
    (name) => {
      const dir = join(SRC, 'modules', name);
      if (!existsSync(dir)) return;
      for (const file of walk(dir).filter((f) => !isTestFile(f))) {
        expect([rel(file), /catalog-quote/.test(code(file))]).toEqual([
          rel(file),
          false,
        ]);
      }
    },
  );

  it('the settings file both registries load is pure: it imports no other file', () => {
    expect(localImports(join(HERE, 'catalog-quote-settings.ts'))).toEqual([]);
    expect(localImports(join(HERE, 'catalog-quote.constants.ts'))).toEqual([
      'common/ports/catalog-mode.port.ts',
    ]);
    // The port file is types and a symbol: no import at all.
    expect(
      readFileSync(join(SRC, 'common/ports/catalog-mode.port.ts'), 'utf8'),
    ).not.toMatch(/^\s*import\s/m);
  });
});

describe('what the catalog-quote module imports', () => {
  const outside = new Set(
    MODULE_FILES.flatMap((f) => localImports(f)).filter(
      (i) => !i.startsWith('modules/catalog-quote/'),
    ),
  );

  it('nothing of the order, payment, storefront or cart code', () => {
    for (const imported of outside) {
      expect(imported).not.toMatch(
        /^modules\/(orders|payments|storefront|cart|checkout|kustom)\b/,
      );
    }
  });

  it('exactly this list of files outside the module', () => {
    expect([...outside].sort()).toEqual([
      'common/catalog/variant-option-labels.ts',
      'common/decorators/index.ts',
      'common/domains/reserved-hosts.ts',
      'common/guards/require-app.guard.ts',
      'common/guards/roles.guard.ts',
      'common/guards/user-throttler.guard.ts',
      'common/money/currency.util.ts',
      'common/ports/catalog-mode.port.ts',
      'common/security/store-captcha-hosts.ts',
      'common/security/turnstile.service.ts',
      'modules/b2b/org-number.util.ts',
      'modules/mail/mail.service.ts',
      'modules/markets/market-context.ts',
      'modules/markets/market-pricing.service.ts',
      'modules/markets/markets-context.service.ts',
      'modules/markets/markets.module.ts',
      'modules/retention/retention.service.ts',
      'modules/retention/retention.types.ts',
      'modules/security/request-meta.ts',
      'modules/store-apps/store-apps.service.ts',
      'prisma/prisma.service.ts',
    ]);
  });

  it('no timer, no listener, no scheduler and no environment read anywhere in the module', () => {
    for (const file of MODULE_FILES) {
      const text = code(file);
      expect([
        rel(file),
        /setInterval|setTimeout|@Cron|@Interval|@OnEvent|process\.env/.test(
          text,
        ),
      ]).toEqual([rel(file), false]);
    }
  });
});

describe('tables the module writes', () => {
  const WRITE =
    /\b(\w+)\.(quote\w+|[a-z]\w*)\.(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\(/g;

  it('Prisma writes go to the four new tables only', () => {
    const delegates = new Set<string>();
    for (const file of MODULE_FILES) {
      const text = code(file);
      for (let m = WRITE.exec(text); m; m = WRITE.exec(text)) {
        if (m[1] === 'prisma' || m[1] === 'tx') delegates.add(m[2]);
      }
    }
    expect([...delegates].sort()).toEqual([
      'quoteRequest',
      'quoteRequestEvent',
    ]);
  });

  it('every Prisma delegate the module touches is one of the four tables or a read', () => {
    const readOnly = new Set<string>();
    const re = /\b(?:prisma|tx)\.([a-z]\w*)\.(\w+)\(/g;
    for (const file of MODULE_FILES) {
      const text = code(file);
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (/^quote/.test(m[1])) continue;
        readOnly.add(`${m[1]}.${m[2]}`);
      }
    }
    for (const call of readOnly) {
      expect(call).toMatch(/\.(findUnique|findFirst|findMany|count)$/);
    }
    expect([...readOnly].sort()).toEqual([
      'platformConfig.findFirst',
      'productVariant.findMany',
      'store.findUnique',
    ]);
  });

  it('raw statements write the two own tables "QuoteCounter" and "QuoteRequest" only and read "Store" only', () => {
    const written = new Set<string>();
    const read = new Set<string>();
    for (const file of MODULE_FILES) {
      const text = code(file);
      for (const m of text.matchAll(
        /(INSERT INTO|UPDATE|DELETE FROM)\s+"(\w+)"/g,
      )) {
        written.add(m[2]);
      }
      for (const m of text.matchAll(/\bFROM\s+"(\w+)"/g)) read.add(m[1]);
      expect([
        rel(file),
        /\$(executeRawUnsafe|queryRawUnsafe)/.test(text),
      ]).toEqual([rel(file), false]);
    }
    // "QuoteRequest": the retention step that clears old address hashes.
    expect([...written].sort()).toEqual(['QuoteCounter', 'QuoteRequest']);
    expect([...read].sort()).toEqual(['QuoteRequest', 'Store']);
  });
});

describe('migration', () => {
  const dir = join(API_ROOT, 'prisma', 'migrations');
  const name = readdirSync(dir).find((d) => /catalog_quote_requests$/.test(d));
  const sql = readFileSync(join(dir, name!, 'migration.sql'), 'utf8').replace(
    /^--.*$/gm,
    '',
  );

  it('creates the four tables and touches no existing table', () => {
    expect(
      [...sql.matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]).sort(),
    ).toEqual([...QUOTE_TABLES].sort());
    for (const m of sql.matchAll(/ALTER TABLE "(\w+)"/g)) {
      expect(QUOTE_TABLES).toContain(m[1]);
    }
    for (const m of sql.matchAll(/ ON "(\w+)"\(/g)) {
      expect(QUOTE_TABLES).toContain(m[1]);
    }
    for (const m of sql.matchAll(/REFERENCES "(\w+)"/g)) {
      expect(m[1]).toBe('QuoteRequest');
    }
    expect(sql).not.toMatch(/DROP |ADD COLUMN|CREATE TYPE|ALTER TYPE/);
    expect(sql).toMatch(/SET lock_timeout = '5s';/);
  });

  it('holds both unique rules', () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "\w+" ON "QuoteRequest"\("store_id", "idempotency_key"\)/,
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "\w+" ON "QuoteRequest"\("store_id", "seq_year", "seq_no"\)/,
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "\w+" ON "QuoteCounter"\("store_id", "year"\)/,
    );
  });

  it('the schema gives the new models no relation to an existing model', () => {
    const schema = readFileSync(
      join(API_ROOT, 'prisma', 'schema.prisma'),
      'utf8',
    );
    const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)];
    const quote = models.filter((m) => QUOTE_TABLES.includes(m[1]));
    expect(quote.map((m) => m[1]).sort()).toEqual([...QUOTE_TABLES].sort());
    for (const [, model, body] of quote) {
      for (const rel of body.matchAll(/@relation\([^)]*\)/g)) {
        expect([model, /references: \[id\]/.test(rel[0])]).toEqual([
          model,
          true,
        ]);
      }
      for (const line of body.split('\n')) {
        const type = /^\s+\w+\s+(\w+)/.exec(line)?.[1];
        if (type && /^[A-Z]/.test(type) && !QUOTE_TABLES.includes(type)) {
          expect([
            'String',
            'Int',
            'DateTime',
            'Decimal',
            'Json',
            'Boolean',
          ]).toContain(type);
        }
      }
    }
    // No existing model points at a new one.
    for (const [, model, body] of models) {
      if (QUOTE_TABLES.includes(model)) continue;
      expect([model, /\bQuote(Request|Counter)/.test(body)]).toEqual([
        model,
        false,
      ]);
    }
  });
});

describe('edits to shared files stay minimal', () => {
  const linesNaming = (file: string, re: RegExp) =>
    readFileSync(join(SRC, file), 'utf8')
      .split(/\r?\n/)
      .filter((l) => re.test(l));

  it('app.module.ts: one import line and one entry', () => {
    expect(linesNaming('app.module.ts', /CatalogQuote/)).toHaveLength(2);
  });

  it('settings-validators.ts and storefront-apps.ts: an import and one map entry each', () => {
    for (const file of [
      'common/store-apps/settings-validators.ts',
      'modules/store-apps/storefront-apps.ts',
    ]) {
      const hits = linesNaming(file, /catalog[-_]quote|CatalogQuote/i);
      expect([file, hits.length <= 3]).toEqual([file, true]);
      expect(hits.some((l) => /^\s*catalog_quote:/.test(l))).toBe(true);
    }
  });

  it('the registry holds the key once in the key list and once as a definition', () => {
    const text = readFileSync(
      join(SRC, 'common/store-apps/store-apps.registry.ts'),
      'utf8',
    );
    expect(text.match(/'catalog_quote'/g)?.length).toBeGreaterThanOrEqual(1);
    expect(text).toMatch(/catalog_quote: \{/);
  });

  it('files the design lists as not edited do not name the app', () => {
    for (const file of [
      'modules/store-apps/store-apps.service.ts',
      'modules/mail/mail.service.ts',
      'modules/orders/guest-order.service.ts',
      'modules/payments/kustom-checkout.service.ts',
      'modules/payments/payments.service.ts',
      'modules/retention/retention.service.ts',
      'main.ts',
    ]) {
      if (!existsSync(join(SRC, file))) continue;
      expect([
        file,
        linesNaming(file, /catalog[-_]quote|CatalogQuote|CATALOG_MODE/i),
      ]).toEqual([file, []]);
    }
  });
});
