/*
 * The invented 30-model pilot (testing/pilot-30) as answers of the local
 * fake supplier: the catalogue rows and category trees of the pilot files,
 * served through the same calls and checks as the documented fixtures.
 *
 * Used by the contract spec (T-C1) and the apply end-to-end spec (T-D11).
 * The price list is empty on purpose: the pilot holds no price, so no
 * variant of it gets one and the price seam answers "no price".
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { FakeRolySource } from './fake-roly-server.mockspec';

type Row = Record<string, unknown>;

const DIR = join(__dirname, 'pilot-30');

interface RowsFile {
  langs: string[];
  answers: Record<string, { item: Row[] }>;
}
interface TreeFile {
  langs: string[];
  answers: Record<string, Record<string, unknown>>;
}

const read = <T>(name: string): T =>
  JSON.parse(readFileSync(join(DIR, name), 'utf8')) as T;

/** Source languages of the pilot files, first = default. */
export function pilotLangs(): string[] {
  return read<RowsFile>('pilot-30.rows.json').langs;
}

/** The pilot rows and trees as the fake supplier's answers. */
export function pilotFakeSource(): FakeRolySource {
  const rows = read<RowsFile>('pilot-30.rows.json');
  const tree = read<TreeFile>('pilot-30.tree.json');
  const catalog: Record<string, Row[]> = {};
  for (const lang of rows.langs) catalog[lang] = rows.answers[lang].item;
  const first = catalog[rows.langs[0]];
  const idsOf = (brand: string) => [
    ...new Set(
      first
        .filter((r) => String(r.originalbrand) === brand)
        .map((r) => String(r.modelid)),
    ),
  ];
  return {
    catalog,
    modelIds: { roly: idsOf('roly'), stamina: idsOf('stamina') },
    tree: (brand, lang) =>
      tree.answers[brand]?.[lang] ?? tree.answers[brand]?.[rows.langs[0]] ?? [],
    pricelist: [],
  };
}

/**
 * What a first import of the pilot writes when the text language is en-GB
 * (the store's own language is not among the pilot's). Fixed without a
 * database by runs/apply.pilot.plan.spec.ts; the database specs assert the
 * same numbers on real rows.
 */
export const PILOT_EXPECTED = {
  models: 30,
  /** PO6402 has no title in the text language: skipped, no product. */
  products: 29,
  skipped: ['PO6402'],
  variants: 673,
  /** 8 rule collections + 16 supplier categories (2 of the 18 lie below level 2). */
  collections: 24,
  links: 86,
} as const;
