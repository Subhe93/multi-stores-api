/*
 * Phase 8, branch (a), on a real database (plans/namez-business/
 * PHASE8-DESIGN.md, tests T-D2 (term source part) and T-D4 in their branch
 * (a) form): the supplier answers `sv-SE` with real Swedish for half the
 * pilot models and with the English text again for the other half.
 *
 *   - the term source reads the connection's colour and size names in ONE
 *     statement on "SupplierVariant";
 *   - an apply queued with `translation` writes the Swedish models in
 *     Swedish (title, description, option values) and the others as
 *     English drafts; every colour code has ONE value across the Swedish
 *     products; the report carries the text counts and no supplier text;
 *   - a second apply over the same ledger writes nothing.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (listing-index/testing/loadtest-db.mockspec.ts). No supplier call
 * is made. Rows of its own ids only (`nb-p8a-*`), removed again. The Swedish
 * text below is invented test text, not checked by a Swedish reader.
 *
 * WRITTEN, NOT RUN by its author: the coordinator runs the DB specs.
 */
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ApplyReportBlock, LedgerSeedFile } from '../apply/apply.types';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { openApplyDb, type ApplyDb } from '../runs/apply-db.mockspec';
import type { ApplyExecutor } from '../runs/apply.executor';
import type { ClaimedRun } from '../runs/run-claim.service';
import type { ExecuteResult } from '../runs/dry-run.executor';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';
import { PrismaSupplierTermSource } from './term-source';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const EN = 'en-GB';
const SV = 'sv-SE';
const LANGS = [EN, SV];
const TRANSLATION = {
  enabled: true,
  mode: 'supplier_first',
  source_lang: EN,
  target_lang: SV,
  untranslated: 'source_draft',
};

/** Invented Swedish colour names by English name (upper case, as sent). */
const SV_COLORS: Record<string, string> = {
  WHITE: 'VIT',
  BLACK: 'SVART',
  RED: 'RÖD',
  NAVY: 'MARINBLÅ',
  'NAVY BLUE': 'MARINBLÅ',
  'ROYAL BLUE': 'KUNGSBLÅ',
  GREY: 'GRÅ',
  'HEATHER GREY': 'GRÅMELERAD',
  GREEN: 'GRÖN',
  YELLOW: 'GUL',
  ORANGE: 'ORANGE',
  PINK: 'ROSA',
};
const svColor = (en: unknown): string | null =>
  typeof en === 'string' ? (SV_COLORS[en] ?? `${en} SV`) : null;

/**
 * The pilot ledger read in English and Swedish: even models carry real
 * (invented) Swedish, odd models the English text again (the supplier's
 * fallback), so the "really Swedish" test refuses their description.
 */
function swedishLedger(): {
  file: LedgerSeedFile;
  swedish: Set<string>;
  textless: Set<string>;
} {
  const file = loadPilotLedger();
  const swedish = new Set<string>();
  const textless = new Set<string>();
  file.langs = LANGS;
  file.models.forEach((m, i) => {
    const en = m.raw.text?.[EN] ?? {};
    const real = i % 2 === 0;
    if (real) swedish.add(m.supplier_code);
    // An English fall-back model without a description (pilot PO6638): the
    // resolver has nothing to refuse (no field is missing in either
    // language, the short family name is not tested), so it is complete.
    else if (typeof en.description !== 'string' || en.description === '')
      textless.add(m.supplier_code);
    m.raw.text = {
      [EN]: en,
      [SV]: real
        ? {
            title_src: en.title_src,
            description: `Påhittad beskrivning av modellen ${String(en.title_src)} med sidsömmar och krage.`,
            composition: '100% bomull',
            family: 'T-TRÖJOR',
            gender: 'Herr',
          }
        : { ...en },
    };
  });
  for (const v of file.variants) {
    const en = v.raw.text?.[EN] ?? {};
    const real = swedish.has(v.model_code);
    v.raw.text = {
      [EN]: en,
      [SV]: real ? { ...en, color_src: svColor(en.color_src) } : { ...en },
    };
  }
  for (const c of file.categories) {
    c.name_src = { [EN]: c.name_src[EN] ?? null, [SV]: c.name_src[EN] ?? null };
  }
  return { file, swedish, textless };
}

const blockOf = (result: ExecuteResult): ApplyReportBlock =>
  (result.report as { apply: ApplyReportBlock }).apply;

describeDb('phase 8 (a): supplier Swedish on a real database', () => {
  let db: ApplyDb;
  let swedish: Set<string>;
  let textless: Set<string>;

  beforeAll(async () => {
    const ledger = swedishLedger();
    swedish = ledger.swedish;
    textless = ledger.textless;
    db = await openApplyDb('nb-p8a-text', {
      ledger: ledger.file,
      queued: { source_langs: LANGS, translation: TRANSLATION },
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
    await db.close();
  });

  /** One attempt with the term source bound, as the runner module binds it. */
  async function applyWithTerms(): Promise<ExecuteResult> {
    const run: ClaimedRun = await db.newRun();
    const executor: ApplyExecutor = db.executor();
    (executor as unknown as { termSource: unknown }).termSource =
      new PrismaSupplierTermSource(db.prisma as unknown as PrismaService);
    const result = await executor.execute({
      run,
      connection: {
        id: db.connectionId,
        store_id: db.storeId,
        connector_key: 'roly',
        config: {},
      },
      creds: null,
      owner: db.owner,
      signal: new AbortController().signal,
      storeGate: () => Promise.resolve('ok'),
    });
    await db.finish(run, result);
    return result;
  }

  it('reads the colour and size names in one statement', async () => {
    const source = new PrismaSupplierTermSource(
      db.prisma as unknown as PrismaService,
    );
    db.log.take();
    const rows = await source.termCounts(db.connectionId, SV, EN);
    const sql = db.log.take();
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('"SupplierVariant"');
    expect(sql[0]).not.toMatch(/cost_amount|price_base_amount|price_detail/);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(['color', 'size']).toContain(r.kind);
      expect(r.count).toBeGreaterThan(0);
      expect(r.name.trim()).not.toBe('');
    }
    // The statement orders column by column in byte order (COLLATE "C"):
    // compare the same way, not one joined string ("14" sorts before
    // "143", while "14|GREY" sorts after "143|...").
    const byte = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    for (let i = 1; i < rows.length; i += 1) {
      const a = rows[i - 1];
      const b = rows[i];
      const cmp =
        byte(a.kind, b.kind) || byte(a.code, b.code) || byte(a.name, b.name);
      expect(cmp).toBeLessThanOrEqual(0);
    }
  });

  it('writes Swedish models in Swedish and the others as English drafts', async () => {
    const result = await applyWithTerms();
    expect(result.status).toBe('SUCCEEDED');

    const ledger = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.connectionId, product_id: { not: null } },
      orderBy: { supplier_code: 'asc' },
      select: { supplier_code: true, product_id: true, applied: true },
    });
    expect(ledger.length).toBeGreaterThan(0);
    const translations = await db.prisma.productTranslation.findMany({
      where: { product_id: { in: ledger.map((l) => l.product_id!) } },
      orderBy: { product_id: 'asc' },
      select: { product_id: true, title: true, description: true },
    });
    const byProduct = new Map(translations.map((t) => [t.product_id, t]));
    for (const row of ledger) {
      const product = (row.applied as { product: Record<string, unknown> })
        .product;
      const t = byProduct.get(row.product_id!)!;
      if (swedish.has(row.supplier_code)) {
        expect(product.text_lang).toBe(SV);
        expect(product.text_origin).toBe('supplier');
        expect(typeof product.text_rev).toBe('string');
        expect(t.title).toContain('T-Tröjor');
        expect(t.description).toContain('Påhittad beskrivning');
      } else if (textless.has(row.supplier_code)) {
        expect(product.text_lang).toBe(SV);
        expect(product.text_origin).toBe('supplier');
        expect(t.description ?? '').not.toContain('Invented description');
      } else {
        expect(product.text_lang).toBe(EN);
        expect(product.text_rev).toBeUndefined();
        expect(t.description).toContain('Invented description');
      }
    }

    // One value per colour code across every Swedish product.
    const variants = await db.prisma.supplierVariant.findMany({
      where: {
        connection_id: db.connectionId,
        model_code: { in: [...swedish] },
        variant_id: { not: null },
      },
      orderBy: { supplier_sku: 'asc' },
      select: { color_code: true, variant_id: true },
    });
    const shop = await db.prisma.productVariant.findMany({
      where: { id: { in: variants.map((v) => v.variant_id!) } },
      orderBy: { id: 'asc' },
      select: { id: true, options: true },
    });
    const optionsOf = new Map(shop.map((s) => [s.id, s.options]));
    const valuesByCode = new Map<string, Set<string>>();
    for (const v of variants) {
      if (!v.color_code) continue;
      const value = (optionsOf.get(v.variant_id!) as Record<string, string>)[
        'Färg'
      ];
      if (!valuesByCode.has(v.color_code))
        valuesByCode.set(v.color_code, new Set());
      valuesByCode.get(v.color_code)!.add(value);
    }
    for (const [, values] of valuesByCode) expect(values.size).toBe(1);
    expect([...valuesByCode.values()].some((s) => [...s].includes('Vit'))).toBe(
      true,
    );

    // The report: counts and language codes, never supplier text.
    const text = (result.report as Record<string, unknown>).text as {
      models: { complete: number; held: number; untranslated: number };
      source_lang: string;
      target_lang: string;
    };
    expect(text.source_lang).toBe(EN);
    expect(text.target_lang).toBe(SV);
    expect(text.models.complete + text.models.untranslated).toBeGreaterThan(0);
    expect(text.models.held).toBe(0);
    expect(JSON.stringify(result.report)).not.toContain('Påhittad');

    // Issues: one TEXT_UNTRANSLATED per English model, without its text.
    const issues = await db.prisma.supplierSyncIssue.findMany({
      where: {
        code: 'TEXT_UNTRANSLATED',
        run: { connection_id: db.connectionId },
      },
      orderBy: { supplier_ref: 'asc' },
      select: { supplier_ref: true, message: true },
    });
    expect(issues.length).toBeGreaterThan(0);
    for (const i of issues) {
      expect(swedish.has(i.supplier_ref!)).toBe(false);
      expect(textless.has(i.supplier_ref!)).toBe(false);
      expect(i.message).not.toContain('Invented');
    }
    expect(blockOf(result).models.CREATE).toBe(ledger.length);
  });

  it('a second apply over the same ledger writes nothing', async () => {
    const result = await applyWithTerms();
    expect(result.status).toBe('SUCCEEDED');
    expect(blockOf(result).models.CREATE ?? 0).toBe(0);
    expect(blockOf(result).models.UPDATE ?? 0).toBe(0);
  });
});
