import type { ApplySettings, LedgerVariantView } from '../apply/apply.types';
import { termOverridesFor } from '../translate/term-overrides';
import {
  SupplierTermSource,
  type TermNameCount,
} from '../translate/translate.types';
import {
  harness,
  ledgerModel,
  READ_ID,
  type Harness,
} from './apply-fakes.mockspec';

// Phase 8, branch (a) in stage B (PHASE8-DESIGN 7.1, 7.2): the language a
// run writes in, the settings the planner gets, the overlay of every batch,
// the term source read once per attempt, and the report's text block. The
// planner, store and writers are the fakes of apply-fakes.mockspec.ts.

const EN = 'en-GB';
const SV = 'sv-SE';
const TRANSLATION = {
  enabled: true,
  mode: 'supplier_first',
  source_lang: EN,
  target_lang: SV,
  untranslated: 'source_draft',
};
const EN_DESC = 'Short sleeve t-shirt with side seams and a ribbed collar.';
const SV_DESC = 'Kortärmad t-shirt med sidsömmar och ribbstickad krage.';

class RecordingTerms extends SupplierTermSource {
  calls: string[][] = [];
  constructor(private readonly rows: TermNameCount[]) {
    super();
  }
  termCounts(c: string, t: string, s: string): Promise<TermNameCount[]> {
    this.calls.push([c, t, s]);
    return Promise.resolve(this.rows);
  }
}

function variant(model: string, sv: string | null): LedgerVariantView {
  return {
    id: `v-${model}`,
    supplier_sku: `${model}01`,
    model_code: model,
    color_code: '01',
    size_code: 'M',
    state: 'ACTIVE',
    source_hash: 'h',
    last_seen_run_id: READ_ID,
    raw: {
      text: {
        [EN]: { color_src: 'WHITE', size: 'M' },
        ...(sv === null ? {} : { [SV]: { color_src: sv, size: 'M' } }),
      },
    },
    variant_id: null,
    sync_deactivated: null,
  };
}

/** Two models: M000 with real Swedish, M001 with the English text again. */
function setup(terms?: RecordingTerms): Harness {
  const h = harness(0);
  const en = { title_src: 'BEAGLE', description: EN_DESC, family: 'T-SHIRT' };
  h.store.models.push(
    ledgerModel('M000', {
      raw: {
        text: {
          [EN]: en,
          [SV]: { ...en, description: SV_DESC, family: 'T-TRÖJA' },
        },
      },
    }),
    ledgerModel('M001', { raw: { text: { [EN]: en, [SV]: { ...en } } } }),
  );
  h.store.variants.set('M000', [variant('M000', 'VIT')]);
  h.store.variants.set('M001', [variant('M001', 'WHITE')]);
  if (terms) {
    (h.executor as unknown as { termSource: SupplierTermSource }).termSource =
      terms;
  }
  return h;
}

describe('apply executor with supplier Swedish text', () => {
  it('writes in the target language, with the source as the fallback', async () => {
    const h = setup();
    const result = await h.executor.execute(
      h.run({ queued: { source_langs: [EN, SV], translation: TRANSLATION } }),
    );
    expect(result.status).toBe('SUCCEEDED');
    const settings = h.planner.settings();
    expect(settings.text_lang).toBe(SV);
    expect(settings.text_lang_is_primary).toBe(true);
    expect(settings.text_lang_fallback).toBe(EN);
    expect(settings.untranslated).toBe('source_draft');
  });

  it('lays the overlay over every batch the planner sees', async () => {
    const h = setup();
    await h.executor.execute(
      h.run({ queued: { source_langs: [EN, SV], translation: TRANSLATION } }),
    );
    const last = new Map(
      h.planner.inputs.map((i) => [i.model.supplier_code, i]),
    );
    expect(last.get('M000')!.model.text_status).toBe('complete');
    expect(last.get('M000')!.model.raw.text?.[SV]?.description).toBe(SV_DESC);
    expect(last.get('M001')!.model.text_status).toBe('untranslated');
    expect(Object.hasOwn(last.get('M001')!.model.raw.text ?? {}, SV)).toBe(
      false,
    );
    // The store's rows are not changed by the overlay.
    expect(h.store.models[1].raw.text?.[SV]).toBeDefined();
  });

  it('reads the term source once per attempt and uses its names', async () => {
    const terms = new RecordingTerms([
      {
        kind: 'color',
        code: '01',
        name: 'SNÖVIT',
        source_name: 'WHITE',
        count: 9,
      },
      {
        kind: 'size',
        code: 'M',
        name: 'MEDEL',
        source_name: 'M',
        count: 9,
      },
    ]);
    const h = setup(terms);
    const result = await h.executor.execute(
      h.run({ queued: { source_langs: [EN, SV], translation: TRANSLATION } }),
    );
    expect(terms.calls).toEqual([['conn-1', SV, EN]]);
    const m0 = h.planner.inputs.find((i) => i.model.supplier_code === 'M000')!;
    // Size 'M' has no curated name: the term source's name is used.
    expect(m0.variants[0].raw.text?.[SV]?.size).toBe('MEDEL');
    // The connection is Roly into Swedish: the curated colour name of code
    // '01' wins over the term source's name (translate/term-overrides.ts).
    expect(m0.variants[0].raw.text?.[SV]?.color_src).toBe('Vit');
    const text = (result.report as Record<string, unknown>).text as Record<
      string,
      unknown
    >;
    expect(text).toEqual({
      source_lang: EN,
      target_lang: SV,
      models: { complete: 1, held: 0, untranslated: 1 },
      names_vary: { colors: 0, sizes: 0 },
    });
    expect(result.reportBytes).toBe(
      Buffer.byteLength(JSON.stringify(result.report)),
    );
    expect(JSON.stringify(result.report)).not.toContain('Kortärmad');
  });

  it('another connector: the term source names are used, no curated overrides', async () => {
    const terms = new RecordingTerms([
      {
        kind: 'color',
        code: '01',
        name: 'SNÖVIT',
        source_name: 'WHITE',
        count: 9,
      },
    ]);
    const h = setup(terms);
    const job = h.run({
      queued: { source_langs: [EN, SV], translation: TRANSLATION },
    });
    // Register the same fake connector under a second key.
    const registry = (
      h.executor as unknown as {
        connectors: { find(key: string): unknown };
      }
    ).connectors;
    const roly = registry.find('roly');
    jest
      .spyOn(registry, 'find')
      .mockImplementation((key) =>
        key === 'other-supplier' ? roly : undefined,
      );
    job.connection = { ...job.connection, connector_key: 'other-supplier' };
    const result = await h.executor.execute(job);
    expect(result.status).toBe('SUCCEEDED');
    expect(terms.calls).toEqual([['conn-1', SV, EN]]);
    const m0 = h.planner.inputs.find((i) => i.model.supplier_code === 'M000')!;
    // The Roly list would say 'Vit'; any other connector keeps the source name.
    expect(m0.variants[0].raw.text?.[SV]?.color_src).toBe('Snövit');
    expect(m0.model.raw.text?.[SV]?.family).toBe('T-Tröja');
  });

  it('without translation: phase 2 language choice, no overlay, no text block', async () => {
    const terms = new RecordingTerms([]);
    const h = setup(terms);
    const result = await h.executor.execute(
      h.run({ queued: { source_langs: [EN, SV] } }),
    );
    expect(terms.calls).toEqual([]);
    const settings = h.planner.settings();
    // Phase 2: the source language that is the store's own.
    expect(settings.text_lang).toBe(SV);
    expect(Object.hasOwn(settings, 'text_lang_fallback')).toBe(false);
    expect(
      h.planner.inputs.every((i) => i.model.text_status === undefined),
    ).toBe(true);
    expect(Object.hasOwn(result.report ?? {}, 'text')).toBe(false);
  });

  it('ignores a translation whose target the run did not read', async () => {
    const terms = new RecordingTerms([]);
    const h = setup(terms);
    await h.executor.execute(
      h.run({ queued: { source_langs: [EN], translation: TRANSLATION } }),
    );
    expect(terms.calls).toEqual([]);
    expect(h.planner.settings().text_lang).toBe(EN);
    expect(
      h.planner.inputs.every((i) => i.model.text_status === undefined),
    ).toBe(true);
  });

  describe('curated collection names reach the collection planner', () => {
    const settingsOf = (spy: jest.SpyInstance): ApplySettings[] =>
      spy.mock.calls.map((c) => c[1] as ApplySettings);

    it('apply: the Roly Swedish category list is passed with the settings', async () => {
      const h = setup();
      const spy = jest.spyOn(h.rules, 'planCollections');
      const result = await h.executor.execute(
        h.run({ queued: { source_langs: [EN, SV], translation: TRANSLATION } }),
      );
      expect(result.status).toBe('SUCCEEDED');
      const seen = settingsOf(spy);
      expect(seen.length).toBeGreaterThan(0);
      const list = termOverridesFor('roly', SV)!.categories;
      for (const s of seen) expect(s.category_names).toBe(list);
    });

    it('dry run preview: the same list is passed', async () => {
      const h = setup();
      for (const m of h.store.models) m.last_seen_run_id = 'run-dry';
      const spy = jest.spyOn(h.rules, 'planCollections');
      const block = await h.executor.preview(
        h.run({
          id: 'run-dry',
          mode: 'DRY_RUN',
          options: { source: 'fetch' },
          queued: {
            ledger_run_id: null,
            dry_run_id: null,
            source_langs: [EN, SV],
            translation: TRANSLATION,
          },
        }),
        h.dryRun.stats,
      );
      expect(block).not.toBeNull();
      const seen = settingsOf(spy);
      expect(seen).toHaveLength(1);
      expect(seen[0].category_names).toBe(
        termOverridesFor('roly', SV)!.categories,
      );
    });

    it('without translation or for another connector: no list', async () => {
      const plain = setup();
      const spyPlain = jest.spyOn(plain.rules, 'planCollections');
      await plain.executor.execute(
        plain.run({ queued: { source_langs: [EN, SV] } }),
      );
      expect(spyPlain).toHaveBeenCalled();
      for (const s of settingsOf(spyPlain)) {
        expect(Object.hasOwn(s, 'category_names')).toBe(false);
      }

      const other = setup();
      const job = other.run({
        queued: { source_langs: [EN, SV], translation: TRANSLATION },
      });
      const registry = (
        other.executor as unknown as {
          connectors: { find(key: string): unknown };
        }
      ).connectors;
      const roly = registry.find('roly');
      jest
        .spyOn(registry, 'find')
        .mockImplementation((key) =>
          key === 'other-supplier' ? roly : undefined,
        );
      job.connection = { ...job.connection, connector_key: 'other-supplier' };
      const spyOther = jest.spyOn(other.rules, 'planCollections');
      await other.executor.execute(job);
      expect(spyOther).toHaveBeenCalled();
      for (const s of settingsOf(spyOther)) {
        expect(Object.hasOwn(s, 'category_names')).toBe(false);
      }
    });
  });
});
