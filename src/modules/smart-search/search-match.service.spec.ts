import { PRODUCT_SEARCH_MAX_IDS } from '../../common/ports/product-search.port';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import { buildVocabulary, QUERY_WORK_BUDGET } from './search-fuzzy';
import {
  ANSWER_CACHE_ENTRIES,
  CANDIDATE_MAX_WAIT_MS,
  CANDIDATE_STATEMENT_TIMEOUT_MS,
  candidateSql,
  FAILED_MATCH_COOL_DOWN_MS,
  MATCH_TIMEOUT_MS,
  correctionsOf,
  MAX_CONCURRENT_MATCHES,
  metaOf,
  PROCESS_WORK_PER_SECOND,
  SearchMatchService,
  VOCAB_CACHE_STORES,
} from './search-match.service';
import {
  memorySearchStore,
  product,
  type MemorySearchStore,
} from './testing/search-memory.mockspec';

/**
 * The match service over an in-memory copy of the search tables (testing/
 * search-memory.mockspec.ts): the plan's example queries, the relaxation
 * tiers, the gate, the caches, and two stores that share words but never a
 * result. The SQL text itself is asserted at the end (it is not executed
 * here: no database in the unit run).
 */

const A = 'store-a';
const B = 'store-b';

function build(enabledStores: string[] = [A, B]) {
  const db = memorySearchStore();
  const enabled = new Set(enabledStores);
  const storeApps = {
    isEnabled: jest.fn((storeId: string, key: string) =>
      Promise.resolve(key === 'smart_search' && enabled.has(storeId)),
    ),
  };
  const service = new SearchMatchService(
    {} as PrismaService,
    storeApps as unknown as StoreAppsService,
  );
  service.useStore(db);
  const search = (storeId: string, text: unknown, extra: object = {}) =>
    service.match({ storeId, search: text, locale: 'sv', ...extra });
  return { db, service, storeApps, enabled, search };
}

/** Store A: a Swedish catalogue. */
function seedA(db: MemorySearchStore) {
  db.index(A, [
    product('a-mugg-vit', 'Mugg vit', {
      description: '<p>Klassisk mugg i porslin.</p>',
      variantOptions: [{ Färg: 'Vit' }],
      codes: ['MG-100'],
    }),
    product('a-mugg-svart', 'Mugg', {
      description: '<p>Rymmer 33 cl.</p>',
      variantOptions: [{ Färg: 'Svart' }, { Färg: 'Röd' }],
      codes: ['MG-200', 'MG-200-BLK'],
    }),
    product('a-kaffemugg', 'Kaffemugg med lock', {
      collections: [{ sv: 'Kök' }],
    }),
    product('a-muggar', 'Muggar 4-pack'),
    product('a-troja', 'Tröja', {
      description: '<p>Svart tröja med tryck.</p>',
      variantOptions: [{ Färg: 'Svart' }, { Färg: 'Grå' }],
      collections: [{ sv: 'Kläder' }, { sv: 'Presenter till barn' }],
    }),
    product('a-nyckelring', 'Nyckelring i läder', {
      tags: ['Present'],
    }),
    product('a-tallrik', 'Tallrik', {
      description: '<p>Passar till vår mugg.</p>',
    }),
    product('a-kudde', 'Kudde', { brand: 'Hemtex' }),
  ]);
}

/** Store B: an English catalogue that shares words with A. */
function seedB(db: MemorySearchStore) {
  db.index(B, [
    product('b-mug', 'Mug', {
      translations: [
        { locale: 'en', title: 'Mug', description: 'A white mug.' },
      ],
    }),
    product('b-mugg', 'Mugg blå'),
    product('b-troja', 'Tröja barn'),
    product('b-secret', 'Hemlig produkt', { codes: ['MG-100'] }),
  ]);
}

describe('SearchMatchService: plan examples', () => {
  it('mugg: title matches first, then endings, compounds and the description', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'mugg');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids).toEqual([
      // Title is exactly the query.
      'a-mugg-svart',
      // Title holds the word.
      'a-mugg-vit',
      // Prefix: Muggar.
      'a-muggar',
      // Compound: Kaffemugg.
      'a-kaffemugg',
      // Description only.
      'a-tallrik',
    ]);
    expect(answer?.customIds).toEqual([]);
    expect(answer?.capped).toBe(false);
    expect([...answer!.rank.entries()]).toEqual(
      answer!.ids.map((id, i) => [id, i]),
    );
  });

  it('Mug typed for "Mugg" (and case): found without a correction', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'Mug');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids.slice(0, 2).sort()).toEqual([
      'a-mugg-svart',
      'a-mugg-vit',
    ]);
  });

  it('mugg in a store that says "Mug": corrected by one edit', async () => {
    const { db, search } = build();
    seedB(db);
    db.indexes.get(B)!.docs = db.indexes
      .get(B)!
      .docs.filter((d) => d.ref_id !== 'b-mugg');
    const answer = await search(B, 'mugg');
    expect(answer?.ids).toEqual(['b-mug']);
    expect(answer?.meta).toEqual({ mode: 'corrected', corrected: 'mug' });
  });

  it('mugg finds "Mug" behind the strict matches when the store also has a Kaffemugg', async () => {
    const { db, search } = build();
    db.index(A, [
      product('mug', 'Mug'),
      product('kaffemugg', 'Kaffemugg med lock'),
      product('tallrik', 'Tallrik'),
    ]);
    const answer = await search(A, 'mugg');
    expect(answer?.ids).toEqual(['kaffemugg', 'mug']);
    // Strict matches exist: nothing is announced as corrected.
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.capped).toBe(false);
  });

  it('ring: words of a description that merely contain it are not matches', async () => {
    const { db, search } = build();
    db.index(A, [
      product('ring', 'Ring i silver'),
      product('nyckelring', 'Nyckelring'),
      product('tallrik', 'Tallrik', {
        description: '<p>Fri leverering och enkel hantering.</p>',
      }),
      product('skor', 'Skor', { description: 'Bra att springa i.' }),
      product('ask', 'Ask', { description: 'Passar en ring.' }),
    ]);
    const answer = await search(A, 'ring');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids).toEqual(['ring', 'nyckelring', 'ask']);
    // Only such words in a store: the caller falls back to its own search.
    db.index(B, [
      product('tallrik', 'Tallrik', {
        description: '<p>Fri leverering och enkel hantering.</p>',
      }),
    ]);
    expect(await search(B, 'ring')).toBeNull();
  });

  it('the shown correction is the word the listed products matched', async () => {
    const { db, search } = build();
    db.index(A, [
      // "tralle" is a title word and sorts first among the corrections of
      // "tralla", but only as a custom product, which this request leaves out.
      { ...product('cp-tralle', 'Tralle'), kind: 'cp' },
      product('p-trolla', 'Lek', { description: 'Att trolla med kort.' }),
    ]);
    const answer = await search(A, 'tralla');
    expect(answer?.ids).toEqual(['p-trolla']);
    expect(answer?.meta).toEqual({ mode: 'corrected', corrected: 'trolla' });
  });

  it('mgug: corrected to mugg', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'mgug');
    expect(answer?.meta).toEqual({ mode: 'corrected', corrected: 'mugg' });
    expect(answer?.ids.slice(0, 2)).toEqual(['a-mugg-svart', 'a-mugg-vit']);
    expect(answer?.ids).not.toContain('a-troja');
  });

  it('nyckelrnig: corrected to nyckelring', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'nyckelrnig');
    expect(answer?.ids).toEqual(['a-nyckelring']);
    expect(answer?.meta).toEqual({
      mode: 'corrected',
      corrected: 'nyckelring',
    });
  });

  it('troja finds Tröja; TRÖJA too', async () => {
    const { db, search } = build();
    seedA(db);
    for (const text of ['troja', 'TRÖJA', 'Tröja']) {
      const answer = await search(A, text);
      expect(answer?.ids).toEqual(['a-troja']);
      expect(answer?.meta).toEqual({ mode: 'exact' });
    }
  });

  it('kaffemugg: the compound first, then the products that only say mugg', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'kaffemugg');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids[0]).toBe('a-kaffemugg');
    expect(answer?.ids).toEqual(
      expect.arrayContaining(['a-mugg-svart', 'a-mugg-vit']),
    );
  });

  it('svart mugg: each word in any field (colour from the variants)', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'svart mugg');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    // Only one product is a mug that comes in black.
    expect(answer?.ids).toEqual(['a-mugg-svart']);
  });

  it('a word that is only in the description is found, below title matches', async () => {
    const { db, search } = build();
    seedA(db);
    expect((await search(A, 'porslin'))?.ids).toEqual(['a-mugg-vit']);
    expect((await search(A, 'tryck'))?.ids).toEqual(['a-troja']);
  });

  it('brand, collection and tag words are found', async () => {
    const { db, search } = build();
    seedA(db);
    expect((await search(A, 'hemtex'))?.ids).toEqual(['a-kudde']);
    expect((await search(A, 'kök'))?.ids).toEqual(['a-kaffemugg']);
    expect((await search(A, 'kläder'))?.ids).toEqual(['a-troja']);
  });

  it('a product code is found, with or without its separators', async () => {
    const { db, search } = build();
    seedA(db);
    for (const text of ['MG-200', 'mg200', 'MG 200']) {
      const answer = await search(A, text);
      expect(answer?.ids).toEqual(['a-mugg-svart']);
      expect(answer?.meta).toEqual({ mode: 'exact' });
    }
    expect((await search(A, 'MG-200-BLK'))?.ids).toEqual(['a-mugg-svart']);
  });

  it('present till barn: noise words dropped, "barn" matched in a collection name', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'present till barn');
    expect(answer?.ids).toEqual(['a-troja']);
    expect(answer?.meta).toEqual({ mode: 'exact' });
  });
});

describe('SearchMatchService: a typo of a compound the store sells', () => {
  // Production, locale sv: "namnskylt" answered 6 products, "namnskyllt"
  // answered 5 in mode exact (the products that say "namn").
  function seedSigns(db: MemorySearchStore) {
    db.index(A, [
      product('s-tra', 'Namnskylt i trä'),
      product('s-personlig', 'Personlig namnskylt'),
      product('s-massing', 'Namnskylt mässing', {
        variantOptions: [{ Namn: 'Eget' }],
      }),
      product('s-tagg', 'Dörrdekoration', { tags: ['Namnskylt'] }),
      product('s-dorr', 'Dörrskylt', {
        description: '<p>En namnskylt till ytterdörren.</p>',
      }),
      product('x-halsband', 'Halsband med namn'),
      product('x-mugg', 'Mugg', { variantOptions: [{ Namn: 'Anna' }] }),
      product('x-skylt', 'Skylt till stallet'),
      product('x-termos', 'Termosflaska'),
    ]);
  }
  const SIGNS = ['s-dorr', 's-massing', 's-personlig', 's-tagg', 's-tra'];

  it('namnskylt: the products that say it, mode exact', async () => {
    const { db, search } = build();
    seedSigns(db);
    const answer = await search(A, 'namnskylt');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids).toEqual(expect.arrayContaining(SIGNS));
    // A real word of the store keeps its parts: "skylt" and "namn" follow.
    expect(answer?.ids).toEqual(
      expect.arrayContaining(['x-skylt', 'x-halsband', 'x-mugg']),
    );
  });

  it('namnskyllt: the same products, corrected to namnskylt', async () => {
    const { db, search } = build();
    seedSigns(db);
    const answer = await search(A, 'namnskyllt');
    expect(answer?.meta).toEqual({
      mode: 'corrected',
      corrected: 'namnskylt',
    });
    // Exactly the products of the typed-right query, in its order: the
    // signs, then the products of the parts "skylt" and "namn", then the
    // description match.
    const exact = await search(A, 'namnskylt');
    expect(exact?.meta).toEqual({ mode: 'exact' });
    expect(answer?.ids).toEqual(exact?.ids);
    expect([...(answer?.ids ?? [])].sort()).toEqual(
      [...SIGNS, 'x-halsband', 'x-mugg', 'x-skylt'].sort(),
    );
    expect(answer?.ids[answer.ids.length - 1]).toBe('s-dorr');
  });

  it('with another word: every word still has to match', async () => {
    const { db, search } = build();
    seedSigns(db);
    const answer = await search(A, 'personlig namnskyllt');
    expect(answer?.ids).toEqual(['s-personlig']);
    expect(answer?.meta).toEqual({
      mode: 'corrected',
      corrected: 'personlig namnskylt',
    });
  });

  it('termosflska is still corrected, and a compound the store does not sell still finds its parts', async () => {
    const { db, search } = build();
    seedSigns(db);
    const typo = await search(A, 'termosflska');
    expect(typo?.ids).toEqual(['x-termos']);
    expect(typo?.meta).toEqual({
      mode: 'corrected',
      corrected: 'termosflaska',
    });
    const parts = await search(A, 'stallskylt');
    expect(parts?.meta).toEqual({ mode: 'exact' });
    expect(parts?.ids).toEqual(['x-skylt']);
  });
});

describe('SearchMatchService: a typo of a word the store mostly writes in other forms', () => {
  // Production, locale sv (13 docs, 701 terms): "namnskylt" answered 6
  // products in mode exact, "namnskyllt" only 2 (corrected to "namnskylt"):
  // the term itself is in few documents, the other products say
  // "namnskyltar", "namnskylten" or a compound, and the correction was not
  // expanded to those.
  function seedForms(db: MemorySearchStore) {
    db.index(A, [
      product('f-personlig', 'Personlig namnskylt', {
        translations: [
          { locale: 'sv', title: 'Personlig namnskylt', description: '' },
          { locale: 'en', title: 'Personal namnskylt', description: '' },
        ],
      }),
      product('f-tra', 'Namnskyltar i trä'),
      product('f-dorren', 'Namnskylten för dörren'),
      product('f-dekoration', 'Dörrdekoration', { tags: ['Dörrnamnskylt'] }),
      product('f-brevlada', 'Brevlåda', {
        description: '<p>Passar ihop med en namnskylt.</p>',
      }),
      product('f-ram', 'Ram', {
        description: '<p>Samma stil som våra namnskyltar.</p>',
      }),
      // A compound in a description is not a match, for either spelling.
      product('x-kruka', 'Kruka', {
        description: '<p>Matchar en dörrnamnskylt.</p>',
      }),
      product('x-mugg', 'Mugg'),
      product('x-termos', 'Termosflaska'),
    ]);
  }
  const FORMS = [
    'f-brevlada',
    'f-dekoration',
    'f-dorren',
    'f-personlig',
    'f-ram',
    'f-tra',
  ];

  it('namnskylt: 6 products, mode exact', async () => {
    const { db, search } = build();
    seedForms(db);
    const answer = await search(A, 'namnskylt');
    expect(answer?.meta).toEqual({ mode: 'exact' });
    expect([...(answer?.ids ?? [])].sort()).toEqual(FORMS);
  });

  it('namnskyllt: exactly the same products, corrected to namnskylt', async () => {
    const { db, search } = build();
    seedForms(db);
    const exact = await search(A, 'namnskylt');
    const answer = await search(A, 'namnskyllt');
    expect(answer?.meta).toEqual({
      mode: 'corrected',
      corrected: 'namnskylt',
    });
    expect([...(answer?.ids ?? [])].sort()).toEqual(FORMS);
    // The same order as well.
    expect(answer?.ids).toEqual(exact?.ids);
    // The candidate read asks for the forms of the correction.
    const asked = db.calls.candidates[db.calls.candidates.length - 1].terms;
    expect([...asked].sort()).toEqual([
      'dorrnamnskylt',
      'namnskylt',
      'namnskyltar',
      'namnskylten',
    ]);
  });

  it('two edits (namnskyyllt) and a swap (namnksylt) find them too', async () => {
    const { db, search } = build();
    seedForms(db);
    for (const typo of ['namnskyyllt', 'namnksylt']) {
      const answer = await search(A, typo);
      expect(answer?.meta).toEqual({
        mode: 'corrected',
        corrected: 'namnskylt',
      });
      expect([...(answer?.ids ?? [])].sort()).toEqual(FORMS);
    }
  });

  it('with another word: every word still has to match', async () => {
    const { db, search } = build();
    seedForms(db);
    const answer = await search(A, 'namnskyllt trä');
    expect(answer?.ids).toEqual(['f-tra']);
    expect(answer?.meta).toEqual({
      mode: 'corrected',
      corrected: 'namnskylt trä',
    });
  });

  it('spends one more pass over the vocabulary than before, handed back like the rest', async () => {
    const { db, search, service } = build();
    seedForms(db);
    const work = service as unknown as { workInWindow: number };
    await search(A, 'namnskyllt');
    const terms = (await db.terms(A)).map((t) => t.term);
    const typoPass = terms.filter((t) => t.length >= 8 && t.length <= 12);
    expect(work.workInWindow).toBe(2 * terms.length + 4 * typoPass.length);
  });
});

describe('SearchMatchService: a short typo with several store words one letter away', () => {
  // Production, locale sv (1863 docs, 6495 terms): "penna" answered 116
  // products, "pena" 57 in mode corrected, shown as "penna" but led by
  // "Pana Mugg" and "... Ball Pens"; "jaka" answered the 43 products of
  // "jacka" mixed with "Maka Ljus".
  function seedPens(db: MemorySearchStore) {
    db.index(A, [
      product('p-penna', 'Penna'),
      product('p-penna-bla', 'Penna blå'),
      product('p-karter', 'Karter kulspetspenna'),
      product('p-stylus', 'Stylus kulspetspenna', {
        variantOptions: [{ Färg: 'Svart' }],
      }),
      product('p-block', 'Block', {
        description: '<p>Levereras med en penna.</p>',
      }),
      // "penna" as the tail of a compound in a description: not a match,
      // for either spelling.
      product('x-bord', 'Skrivbord', {
        description: '<p>Med hållare för kulspetspenna.</p>',
      }),
      // The other words one letter from "pena".
      product('o-pana', 'Pana Mugg'),
      product('o-pens-karter', 'Karter Ball Pens'),
      product('o-pens-prescot', 'Prescot Ball Pens'),
      product('o-pens-third', 'Third Ball Pens'),
      product('o-pens-box', 'Box', { description: 'For your pens.' }),
      // And around "jaka".
      product('j-veleta', 'Veleta Jacka'),
      product('j-artic', 'New Artic Jacka', {
        variantOptions: [{ Färg: 'Svart' }],
      }),
      product('j-vinter', 'Vinterjacka'),
      product('o-maka', 'Maka Ljus'),
      product('x-vaska', 'Väska'),
    ]);
  }

  it('pena: the products of penna in the same order, then the other words, shown as penna', async () => {
    const { db, search } = build();
    seedPens(db);
    const right = await search(A, 'penna');
    expect(right?.meta).toEqual({ mode: 'exact' });
    expect(right?.ids).toEqual([
      'p-penna',
      'p-penna-bla',
      'p-karter',
      'p-stylus',
      'p-block',
    ]);
    const typo = await search(A, 'pena');
    expect(typo?.meta).toEqual({ mode: 'corrected', corrected: 'penna' });
    const main = typo?.ids.slice(0, right?.ids.length);
    expect(main).toEqual(right?.ids);
    // Behind them and never among them; the description match of "pens"
    // is not listed.
    expect(typo?.ids.slice(right?.ids.length)).toEqual([
      'o-pana',
      'o-pens-karter',
      'o-pens-prescot',
      'o-pens-third',
    ]);
    // The candidate read asks for the list of "penna" and the two others.
    const asked = db.calls.candidates[db.calls.candidates.length - 1].terms;
    expect([...asked].sort()).toEqual([
      'kulspetspenna',
      'pana',
      'penna',
      'pens',
    ]);
  });

  it('jaka: the products of jacka, then "Maka Ljus", shown as jacka', async () => {
    const { db, search } = build();
    seedPens(db);
    const right = await search(A, 'jacka');
    expect(right?.meta).toEqual({ mode: 'exact' });
    expect(right?.ids).toEqual(['j-artic', 'j-veleta', 'j-vinter']);
    const typo = await search(A, 'jaka');
    expect(typo?.meta).toEqual({ mode: 'corrected', corrected: 'jacka' });
    expect(typo?.ids).toEqual([...(right?.ids ?? []), 'o-maka']);
  });

  it('with another word: every word has to match the primary correction first', async () => {
    const { db, search } = build();
    seedPens(db);
    const typo = await search(A, 'svart pena');
    expect(typo?.meta).toEqual({
      mode: 'corrected',
      corrected: 'svart penna',
    });
    expect(typo?.ids).toEqual((await search(A, 'svart penna'))?.ids);
    expect(typo?.ids).toEqual(['p-stylus']);
    expect((await search(A, 'svart jaka'))?.ids).toEqual(['j-artic']);
  });

  it('a typo with one word within reach, and accent-free typing, are as before', async () => {
    const { db, search } = build();
    seedPens(db);
    expect((await search(A, 'vaska'))?.meta).toEqual({ mode: 'exact' });
    expect((await search(A, 'vaska'))?.ids).toEqual(['x-vaska']);
    const swap = await search(A, 'pnena');
    expect(swap?.meta).toEqual({ mode: 'corrected', corrected: 'penna' });
    expect(swap?.ids).toEqual((await search(A, 'penna'))?.ids);
  });

  it('spends what it spent before: one typo pass and one pass for the primary correction', async () => {
    const { db, search, service } = build();
    seedPens(db);
    const work = service as unknown as { workInWindow: number };
    await search(A, 'pena');
    const terms = (await db.terms(A)).map((t) => t.term);
    const typoPass = terms.filter((t) => t.length >= 3 && t.length <= 5);
    expect(work.workInWindow).toBe(2 * terms.length + 4 * typoPass.length);
  });
});

describe('SearchMatchService: relaxation tiers', () => {
  it('all words -> all words with a correction -> any word', async () => {
    const { db, search } = build();
    seedA(db);
    // Tier 1.
    expect((await search(A, 'svart mugg'))?.meta.mode).toBe('exact');
    // Tier 2: one word needs a correction, both still required.
    const corrected = await search(A, 'svart mgug');
    expect(corrected?.meta).toEqual({
      mode: 'corrected',
      corrected: 'svart mugg',
    });
    expect(corrected?.ids).toEqual(['a-mugg-svart']);
    // Tier 3: no product is both a pillow and a mug.
    const relaxed = await search(A, 'kudde mugg');
    expect(relaxed?.meta).toEqual({ mode: 'relaxed' });
    expect(relaxed?.ids).toEqual(
      expect.arrayContaining(['a-kudde', 'a-mugg-svart', 'a-mugg-vit']),
    );
  });

  it('relaxed with a word the store does not know: the rest is suggested', async () => {
    const { db, search } = build();
    seedA(db);
    const answer = await search(A, 'mugg helikopter');
    expect(answer?.meta).toEqual({ mode: 'relaxed', suggestions: ['mugg'] });
    expect(answer?.ids[0]).toBe('a-mugg-svart');
  });

  it('in the relaxed tier a product matching more words ranks above one matching fewer', async () => {
    const { db, search } = build();
    db.index(A, [
      // Two of three words, both only in the description.
      product('two', 'Sak', { description: 'röd randig' }),
      // One of three words, in the title.
      product('one', 'Röd'),
    ]);
    const answer = await search(A, 'röd randig prickig');
    expect(answer?.meta.mode).toBe('relaxed');
    expect(answer?.ids).toEqual(['two', 'one']);
  });

  it('null when nothing matches at all (the caller searches as before)', async () => {
    const { db, search } = build();
    seedA(db);
    expect(await search(A, 'helikopter')).toBeNull();
    expect(await search(A, 'xq')).toBeNull();
  });
});

describe('SearchMatchService: gate', () => {
  it('null without the app, and the search tables are not read', async () => {
    const { db, search, storeApps } = build([B]);
    seedA(db);
    expect(await search(A, 'mugg')).toBeNull();
    expect(storeApps.isEnabled).toHaveBeenCalledWith(A, 'smart_search');
    expect(db.calls).toEqual({ state: [], terms: [], candidates: [] });
  });

  it('null while the index is not READY', async () => {
    const { db, search } = build();
    seedA(db);
    for (const status of ['EMPTY', 'BUILDING', 'whatever']) {
      const fresh = build();
      seedA(fresh.db);
      fresh.db.indexes.get(A)!.status = status;
      expect(await fresh.search(A, 'mugg')).toBeNull();
      expect(fresh.db.calls.candidates).toEqual([]);
    }
    // No state row at all.
    expect(await search('store-without-index', 'mugg')).toBeNull();
    expect(db.calls.candidates).toEqual([]);
  });

  it('null for a text without a word, before anything is read', async () => {
    const { db, search, storeApps } = build();
    seedA(db);
    for (const text of ['', '   ', '!!!', undefined, null, 42, ['mugg']]) {
      expect(await search(A, text)).toBeNull();
    }
    expect(storeApps.isEnabled).not.toHaveBeenCalled();
    expect(db.calls.state).toEqual([]);
  });

  it('null instead of an error when the storage fails', async () => {
    const { db, search } = build();
    seedA(db);
    db.candidates = () => Promise.reject(new Error('connection lost'));
    await expect(search(A, 'mugg')).resolves.toBeNull();
    const broken = build();
    seedA(broken.db);
    broken.db.terms = () => Promise.reject(new Error('connection lost'));
    await expect(broken.search(A, 'mugg')).resolves.toBeNull();
    broken.storeApps.isEnabled.mockRejectedValueOnce(new Error('down'));
    await expect(broken.search(A, 'tallrik')).resolves.toBeNull();
  });
});

describe('SearchMatchService: two stores', () => {
  it('a shared word returns only the asked store’s products', async () => {
    const { db, search } = build();
    seedA(db);
    seedB(db);
    const a = await search(A, 'mugg');
    const b = await search(B, 'mugg');
    expect(a!.ids.every((id) => id.startsWith('a-'))).toBe(true);
    expect(b!.ids.every((id) => id.startsWith('b-'))).toBe(true);
    expect(b?.ids).toEqual(['b-mugg']);
    expect((await search(A, 'tröja'))?.ids).toEqual(['a-troja']);
    expect((await search(B, 'tröja'))?.ids).toEqual(['b-troja']);
    // Every read carried the asked store id and nothing else.
    for (const call of db.calls.candidates) {
      expect([A, B]).toContain(call.storeId);
    }
    expect(db.calls.candidates.filter((c) => c.storeId === A)).toHaveLength(2);
    expect(db.calls.candidates.filter((c) => c.storeId === B)).toHaveLength(2);
  });

  it('a code of one store finds nothing of the other', async () => {
    const { db, search } = build();
    seedA(db);
    seedB(db);
    expect((await search(A, 'MG-100'))?.ids).toEqual(['a-mugg-vit']);
    expect((await search(B, 'MG-100'))?.ids).toEqual(['b-secret']);
    expect(await search(B, 'MG-200')).toBeNull();
  });

  it('corrections come from the asked store’s own words only', async () => {
    const { db, search } = build();
    seedA(db);
    seedB(db);
    // "nyckelring" is a word of store A only.
    expect((await search(A, 'nyckelrnig'))?.meta.corrected).toBe('nyckelring');
    expect(await search(B, 'nyckelrnig')).toBeNull();
    // "hemlig" is a word of store B only.
    expect((await search(B, 'hemlgi'))?.ids).toEqual(['b-secret']);
    expect(await search(A, 'hemlgi')).toBeNull();
  });

  it('the same text in two stores is cached per store', async () => {
    const { db, search } = build();
    seedA(db);
    seedB(db);
    const first = await search(A, 'mugg');
    const other = await search(B, 'mugg');
    const again = await search(A, 'mugg');
    expect(again).toEqual(first);
    expect(other?.ids).not.toEqual(first?.ids);
    expect(db.calls.candidates).toHaveLength(2);
  });

  it('a store without the app gets nothing even when its rows exist', async () => {
    const { db, search } = build([A]);
    seedA(db);
    seedB(db);
    expect(await search(B, 'mugg')).toBeNull();
    expect((await search(A, 'mugg'))?.ids.length).toBeGreaterThan(0);
    expect(db.calls.candidates.every((c) => c.storeId === A)).toBe(true);
  });
});

describe('SearchMatchService: custom products', () => {
  it('are searched only with includeCustom, and share one ranking', async () => {
    const { db, search } = build();
    db.index(A, [
      product('own', 'Mugg vit'),
      { ...product('custom', 'Mugg'), kind: 'cp' },
    ]);
    const without = await search(A, 'mugg');
    expect(without?.ids).toEqual(['own']);
    expect(without?.customIds).toEqual([]);
    expect(db.calls.candidates[0].kinds).toEqual(['p']);

    const withCustom = await search(A, 'mugg', { includeCustom: true });
    expect(withCustom?.ids).toEqual(['own']);
    expect(withCustom?.customIds).toEqual(['custom']);
    expect(db.calls.candidates[1].kinds).toEqual(['p', 'cp']);
    // The custom product's title is exactly the query: it ranks first.
    expect(withCustom?.rank.get('custom')).toBe(0);
    expect(withCustom?.rank.get('own')).toBe(1);
  });
});

describe('SearchMatchService: locale', () => {
  it('one row per product over its locales, the request locale preferred', async () => {
    const { db, service } = build();
    db.index(A, [
      product('both', 'Mugg', {
        translations: [
          { locale: 'sv', title: 'Mugg' },
          { locale: 'en', title: 'Mug' },
        ],
      }),
      product('sv-only', 'Mugg', {
        translations: [{ locale: 'sv', title: 'Mugg' }],
      }),
    ]);
    const answer = await service.match({
      storeId: A,
      search: 'mugg',
      locale: 'sv',
    });
    expect(answer?.ids.sort()).toEqual(['both', 'sv-only']);
    // English request: the Swedish titles still match (lower factor).
    const en = await service.match({
      storeId: A,
      search: 'mugg',
      locale: 'en',
    });
    expect(en?.ids.sort()).toEqual(['both', 'sv-only']);
  });
});

describe('SearchMatchService: caps and caches', () => {
  it('returns at most PRODUCT_SEARCH_MAX_IDS ids and says so', async () => {
    const { db, search } = build();
    db.index(
      A,
      Array.from({ length: PRODUCT_SEARCH_MAX_IDS + 50 }, (_, i) =>
        product(`p${String(i).padStart(5, '0')}`, `Mugg ${i}`),
      ),
    );
    const answer = await search(A, 'mugg');
    expect(answer?.ids).toHaveLength(PRODUCT_SEARCH_MAX_IDS);
    expect(answer?.rank.size).toBe(PRODUCT_SEARCH_MAX_IDS);
    expect(answer?.capped).toBe(true);
  });

  it('answers a repeated query from memory and hands out copies', async () => {
    const { db, search } = build();
    seedA(db);
    const first = await search(A, 'mugg');
    first!.ids.length = 0;
    const second = await search(A, '  MUGG ');
    expect(second?.ids.length).toBeGreaterThan(0);
    expect(db.calls.candidates).toHaveLength(1);
    expect(db.calls.terms).toEqual([A]);
  });

  it('a rebuild (new doc_version) makes older answers unreachable', async () => {
    jest.useFakeTimers();
    try {
      const { db, search } = build();
      seedA(db);
      expect((await search(A, 'kudde'))?.ids).toEqual(['a-kudde']);
      db.index(A, [product('new-kudde', 'Kudde ny')]);
      // The state row is re-read after its short TTL.
      jest.advanceTimersByTime(6000);
      expect((await search(A, 'kudde'))?.ids).toEqual(['new-kudde']);
      expect(db.calls.terms).toEqual([A, A]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a bounded number of answers', async () => {
    const { db, search, service } = build();
    seedA(db);
    for (let i = 0; i < ANSWER_CACHE_ENTRIES + 40; i++) {
      await search(A, `mugg okant${i}`);
    }
    const answers = (service as unknown as { answers: Map<string, unknown> })
      .answers;
    expect(answers.size).toBeLessThanOrEqual(ANSWER_CACHE_ENTRIES);
  });

  it('keeps a bounded number of vocabularies', async () => {
    const { db, service, enabled } = build();
    for (let i = 0; i < VOCAB_CACHE_STORES + 3; i++) {
      const id = `s${i}`;
      enabled.add(id);
      db.index(id, [product(`${id}-p`, 'Mugg')]);
      await service.match({ storeId: id, search: 'mugg', locale: 'sv' });
    }
    const vocabularies = (
      service as unknown as { vocabularies: Map<string, unknown> }
    ).vocabularies;
    expect(vocabularies.size).toBe(VOCAB_CACHE_STORES);
  });
});

describe('SearchMatchService: words shown to the shopper', () => {
  it('a word that was not corrected is shown as typed, accents kept', async () => {
    const { db, search } = build();
    seedA(db);
    // "röd" is a colour of the store; "xyzzy" matches nothing.
    expect((await search(A, 'röd xyzzy'))?.meta).toEqual({
      mode: 'relaxed',
      suggestions: ['röd'],
    });
    expect((await search(A, 'Svart mgug'))?.meta).toEqual({
      mode: 'corrected',
      corrected: 'Svart mugg',
    });
  });

  it('a corrected word is shown in the store’s spelling, not as the folded term', async () => {
    const { db, search } = build();
    seedA(db);
    expect((await search(A, 'tröjja'))?.meta).toEqual({
      mode: 'corrected',
      corrected: 'tröja',
    });
    // Typed without the accent: still the store's spelling.
    expect((await search(A, 'trojja'))?.meta).toEqual({
      mode: 'corrected',
      corrected: 'tröja',
    });
  });

  it('Arabic: ta marbuta and the article survive', async () => {
    const { db, service } = build();
    db.index(A, [
      product('ar-cup', 'x', {
        translations: [{ locale: 'ar', title: 'الكوب', description: '' }],
      }),
      product('ar-coffee', 'x', {
        translations: [{ locale: 'ar', title: 'قهوة عربية', description: '' }],
      }),
    ]);
    const search = (text: string) =>
      service.match({ storeId: A, search: text, locale: 'ar' });
    expect((await search('قهوة سيارة'))?.meta).toEqual({
      mode: 'relaxed',
      suggestions: ['قهوة'],
    });
    const corrected = await search('الكوبب');
    expect(corrected?.ids).toEqual(['ar-cup']);
    expect(corrected?.meta).toEqual({ mode: 'corrected', corrected: 'الكوب' });
  });

  it('one cached match serves two spellings, each shown as it was typed', async () => {
    const { db, search } = build();
    seedA(db);
    const accented = await search(A, 'röd xyzzy');
    const plain = await search(A, 'ROD xyzzy');
    expect(db.calls.candidates).toHaveLength(1);
    expect(accented?.meta.suggestions).toEqual(['röd']);
    expect(plain?.meta.suggestions).toEqual(['ROD']);
    expect(plain?.ids).toEqual(accented?.ids);
  });

  it('metaOf / correctionsOf', () => {
    const vocabulary = buildVocabulary([
      { term: 'troja', docCount: 2, inTitle: true, display: 'tröja' },
      { term: 'mugg', docCount: 2, inTitle: true },
    ]);
    // RankResult.corrections: the term the returned products matched, or
    // null for a word matched as typed / not at all.
    const corrections = correctionsOf(
      ['troja', 'mugg', null, null],
      vocabulary,
    );
    // No stored spelling: the term itself.
    expect(corrections).toEqual(['tröja', 'mugg', null, null]);
    const typed = ['Tröjja', 'mgug', 'Mugg', 'Blå'];
    expect(
      metaOf('exact', typed, corrections, [true, true, true, true]),
    ).toEqual({ mode: 'exact' });
    expect(
      metaOf('corrected', typed, corrections, [true, true, true, true]),
    ).toEqual({ mode: 'corrected', corrected: 'tröja mugg Mugg Blå' });
    expect(
      metaOf('relaxed', typed, corrections, [false, false, true, true]),
    ).toEqual({ mode: 'relaxed', suggestions: ['Mugg Blå'] });
    expect(metaOf('corrected', ['Blå'], [null], [true])).toEqual({
      mode: 'relaxed',
    });
  });
});

describe('SearchMatchService: bounded work', () => {
  /** Holds every candidates read until `release` is called. */
  function gate(db: MemorySearchStore) {
    const read = db.candidates.bind(db);
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    db.candidates = async (input) => {
      await opened;
      return read(input);
    };
    return { release: open };
  }

  it('identical queries in flight share one computation', async () => {
    const { db, search } = build();
    seedA(db);
    const { release } = gate(db);
    const all = Promise.all([
      search(A, 'mugg'),
      search(A, 'MUGG'),
      search(A, ' mugg '),
      search(A, 'mugg'),
    ]);
    release();
    const answers = await all;
    expect(db.calls.candidates).toHaveLength(1);
    for (const answer of answers) {
      expect(answer?.ids).toEqual(answers[0]?.ids);
      expect(answer?.ids.length).toBeGreaterThan(0);
    }
    // Copies: one caller cannot empty another's list.
    expect(answers[1]?.ids).not.toBe(answers[0]?.ids);
  });

  it('computes at most MAX_CONCURRENT_MATCHES queries side by side; the next is answered null and not remembered', async () => {
    const { db, search } = build();
    seedA(db);
    const { release } = gate(db);
    const texts = ['mugg', 'kudde', 'tallrik', 'nyckelring'];
    expect(texts.length).toBeGreaterThan(MAX_CONCURRENT_MATCHES);
    const all = Promise.all(texts.map((t) => search(A, t)));
    release();
    const answers = await all;
    expect(answers.filter((a) => a !== null)).toHaveLength(
      MAX_CONCURRENT_MATCHES,
    );
    expect(answers.slice(MAX_CONCURRENT_MATCHES)).toEqual([null, null]);
    expect(db.calls.candidates).toHaveLength(MAX_CONCURRENT_MATCHES);
    // Once the others are done, the refused query is computed normally.
    expect((await search(A, 'tallrik'))?.ids).toEqual(['a-tallrik']);
  });

  it('a failed computation frees its slot', async () => {
    const { db, search } = build();
    seedA(db);
    const read = db.candidates.bind(db);
    db.candidates = () => Promise.reject(new Error('down'));
    for (let i = 0; i < MAX_CONCURRENT_MATCHES + 2; i++) {
      expect(await search(A, `mugg ${i}`)).toBeNull();
    }
    db.candidates = read;
    expect((await search(A, 'kudde'))?.ids).toEqual(['a-kudde']);
  });

  it('spends at most PROCESS_WORK_PER_SECOND of expansion work per second, over all stores', async () => {
    jest.useFakeTimers();
    try {
      const { db, search, service } = build();
      seedA(db);
      seedB(db);
      const work = service as unknown as {
        workInWindow: number;
        workWindowStart: number;
      };
      expect((await search(A, 'mugg'))?.ids.length).toBeGreaterThan(0);
      // A small query hands back what it did not use.
      expect(work.workInWindow).toBeLessThan(QUERY_WORK_BUDGET / 100);
      // The second is used up (as after a burst of worst-case queries).
      work.workInWindow = PROCESS_WORK_PER_SECOND - QUERY_WORK_BUDGET + 1;
      const calls = db.calls.candidates.length;
      expect(await search(A, 'kudde')).toBeNull();
      expect(await search(B, 'mug')).toBeNull();
      expect(db.calls.candidates).toHaveLength(calls);
      // An answer from memory costs no work and is still given.
      expect((await search(A, 'mugg'))?.ids.length).toBeGreaterThan(0);
      // Next second: answered, and "busy" was not remembered as the answer.
      jest.advanceTimersByTime(1001);
      expect((await search(A, 'kudde'))?.ids).toEqual(['a-kudde']);
      expect((await search(B, 'mug'))?.ids.length).toBeGreaterThan(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('SearchMatchService: database budget', () => {
  it('reads the candidates under a statement timeout, in one transaction', async () => {
    const statements: { text: string; values: unknown[] }[] = [];
    const tx = {
      $queryRaw: jest.fn((first: unknown, ...values: unknown[]) => {
        if (Array.isArray(first)) {
          statements.push({ text: (first as string[]).join('?'), values });
          return Promise.resolve([]);
        }
        const sql = first as { text: string; values: unknown[] };
        statements.push({ text: sql.text, values: sql.values });
        return Promise.resolve([
          {
            kind: 'p',
            ref_id: 'p1',
            locale: 'sv',
            title_norm: 'mugg',
            title_hit: ['mugg'],
            key_hit: [],
            body_hit: [],
            code_hit: [],
          },
        ]);
      }),
    };
    const options: unknown[] = [];
    const prisma = {
      storeSearchState: {
        findUnique: () => Promise.resolve({ status: 'READY', doc_version: 1 }),
      },
      storeSearchTerm: {
        findMany: () =>
          Promise.resolve([
            { term: 'mugg', doc_count: 1, in_title: true, display: '' },
          ]),
      },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(
        (fn: (client: typeof tx) => Promise<unknown>, opts: unknown) => {
          options.push(opts);
          return fn(tx);
        },
      ),
    };
    const service = new SearchMatchService(
      prisma as unknown as PrismaService,
      { isEnabled: () => Promise.resolve(true) } as unknown as StoreAppsService,
    );
    const answer = await service.match({ storeId: A, search: 'mugg' });
    expect(answer?.ids).toEqual(['p1']);

    // Never outside the transaction that carries the timeout.
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(statements).toHaveLength(2);
    expect(statements[0].text).toMatch(
      /set_config\('statement_timeout', \?, true\)/,
    );
    expect(statements[0].values).toEqual([
      `${CANDIDATE_STATEMENT_TIMEOUT_MS}ms`,
    ]);
    expect(statements[1].text).toContain('FROM "StoreSearchDoc"');
    expect(CANDIDATE_STATEMENT_TIMEOUT_MS).toBeLessThan(MATCH_TIMEOUT_MS);
    expect(options[0]).toEqual({
      timeout: CANDIDATE_STATEMENT_TIMEOUT_MS + 1000,
      maxWait: CANDIDATE_MAX_WAIT_MS,
    });
  });

  it('a query that failed is not computed again during the cool-down', async () => {
    jest.useFakeTimers();
    try {
      const { db, service, search } = build();
      seedA(db);
      const candidates: MemorySearchStore['candidates'] = (input) =>
        db.candidates(input);
      let fail = true;
      service.useStore({
        ...db,
        candidates: (input) =>
          fail
            ? Promise.reject(new Error('canceling statement due to timeout'))
            : candidates(input),
      });
      jest
        .spyOn(
          (service as unknown as { logger: { warn(): void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      expect(await search(A, 'mugg')).toBeNull();
      fail = false;
      // Same query: answered null without touching the database again.
      const reads = db.calls.candidates.length;
      expect(await search(A, 'mugg')).toBeNull();
      expect(db.calls.candidates).toHaveLength(reads);
      // Another query is not held back.
      expect((await search(A, 'tröja'))?.ids).toEqual(['a-troja']);
      // After the cool-down the query is computed again.
      await jest.advanceTimersByTimeAsync(FAILED_MATCH_COOL_DOWN_MS + 1);
      expect((await search(A, 'mugg'))?.ids[0]).toBe('a-mugg-svart');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a query that timed out cools down too, and its late answer is still kept', async () => {
    jest.useFakeTimers();
    try {
      const { db, service, search } = build();
      seedA(db);
      const candidates: MemorySearchStore['candidates'] = (input) =>
        db.candidates(input);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      service.useStore({
        ...db,
        candidates: async (input) => {
          await gate;
          return candidates(input);
        },
      });
      jest
        .spyOn(
          (service as unknown as { logger: { warn(): void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      const slow = search(A, 'mugg');
      await jest.advanceTimersByTimeAsync(MATCH_TIMEOUT_MS + 1);
      expect(await slow).toBeNull();
      // The late answer arrives and is remembered: it is served at once.
      release();
      await jest.advanceTimersByTimeAsync(0);
      expect((await search(A, 'mugg'))?.ids[0]).toBe('a-mugg-svart');
      expect(db.calls.candidates).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('candidateSql', () => {
  it('is one statement on StoreSearchDoc filtered by store_id, with bound values', () => {
    const sql = candidateSql({
      storeId: 'store-x',
      kinds: ['p'],
      terms: ['mugg', "o'neill"],
      codes: ['mg100'],
      limit: 10,
    });
    const text = sql.text;
    expect(text).toMatch(/FROM "StoreSearchDoc" d\s+WHERE d\.store_id = \$\d+/);
    expect(text.match(/FROM "\w+"/g)).toEqual(['FROM "StoreSearchDoc"']);
    expect(text).not.toMatch(/INSERT|UPDATE|DELETE|;/i);
    // Nothing of the request is spliced into the text.
    expect(text).not.toContain('store-x');
    expect(text).not.toContain('mugg');
    expect(text).not.toContain("o'neill");
    expect(sql.values).toContain('store-x');
    expect(sql.values).toContainEqual(['mugg', "o'neill"]);
    expect(sql.values[sql.values.length - 1]).toBe(10);
  });
});
