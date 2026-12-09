/**
 * Namez SKU / MPN fill (2026-12): writes the SKU and MPN of every variant
 * (ProductVariant.sku + ProductVariant.mpn) and of every product without
 * variants (Product.sku + Product.mpn) of one store from a JSON file built
 * from the owner's sheet. Namez manufactures its own products, so MPN = SKU.
 *
 * File: { "store": "namez-se",
 *         "variants": [{ "id": "<variant uuid>", "sku": "NZ-…", "mpn": "NZ-…" }],
 *         "products": [{ "slug": "<primary-locale slug>", "sku": "NZ-…", "mpn": "NZ-…" }] }
 *
 * Modes:
 *   --file=<json> --store=<slug>                      dry run (default): plan + fingerprint, no writes
 *   --file=… --store=… --apply --fingerprint=<hash>   back up, then re-plan and write in ONE transaction
 *   --restore=<backup.json> --store=… [--apply --fingerprint=<hash>]
 * Options: --overwrite (replace a different SKU/MPN already stored; default:
 *   such rows are listed as conflicts and block the apply), --backup-dir=<dir>.
 *
 * Run from the API directory with the production env, as user multistores:
 *   npx ts-node prisma/scripts/namez-sku-mpn.ts --file=… --store=namez-se
 */
import 'dotenv/config';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const DEFAULT_BACKUP_DIR = '/var/lib/multistores/backups';
const CODE = /^[A-Z0-9][A-Z0-9-]{0,69}$/;

interface FileRow {
  id?: string;
  slug?: string;
  sku: string;
  mpn: string;
}
interface InputFile {
  store: string;
  variants: FileRow[];
  products: FileRow[];
}
export interface Change {
  kind: 'variant' | 'product';
  id: string;
  label: string;
  before: { sku: string | null; mpn: string | null };
  after: { sku: string; mpn: string };
}
interface Plan {
  changes: Change[];
  unchanged: number;
  conflicts: string[];
  errors: string[];
}

function parseArgs(argv: string[]) {
  const get = (k: string) =>
    argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
  return {
    file: get('file'),
    store: get('store'),
    restore: get('restore'),
    fingerprint: get('fingerprint'),
    backupDir: get('backup-dir'),
    apply: argv.includes('--apply'),
    overwrite: argv.includes('--overwrite'),
  };
}

function readInput(file: string): InputFile {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as InputFile;
  const issues: string[] = [];
  if (!raw.store) issues.push('missing "store"');
  const all = [...(raw.variants ?? []), ...(raw.products ?? [])];
  const seen = new Map<string, number>();
  for (const r of all) {
    for (const c of [r.sku, r.mpn])
      if (!CODE.test(c ?? '')) issues.push(`bad code "${c}"`);
    seen.set(r.sku, (seen.get(r.sku) ?? 0) + 1);
  }
  for (const r of raw.variants ?? []) if (!r.id) issues.push(`variant without id (${r.sku})`);
  for (const r of raw.products ?? []) if (!r.slug) issues.push(`product without slug (${r.sku})`);
  for (const [k, n] of seen) if (n > 1) issues.push(`duplicate sku in file: ${k} x${n}`);
  if (issues.length)
    throw new Error(`${file}: ${issues.length} issue(s):\n  ${issues.slice(0, 30).join('\n  ')}`);
  return raw;
}

export function fingerprint(changes: Change[]): string {
  const canon = [...changes]
    .sort((a, b) => (a.kind + a.id).localeCompare(b.kind + b.id))
    .map((c) => [c.kind, c.id, c.before.sku, c.before.mpn, c.after.sku, c.after.mpn]);
  return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 16);
}

async function loadStore(db: Any, slug: string) {
  const s = await db.store.findUnique({
    where: { slug },
    select: {
      id: true,
      slug: true,
      creator_id: true,
      language_config: { select: { primary_locale: true } },
    },
  });
  if (!s) throw new Error(`Store "${slug}" not found.`);
  if (!s.creator_id) throw new Error(`Store "${slug}" has no creator.`);
  return { ...s, primary_locale: s.language_config?.primary_locale ?? 'sv' };
}

async function buildPlan(db: Any, store: Any, input: InputFile, overwrite: boolean): Promise<Plan> {
  const plan: Plan = { changes: [], unchanged: 0, conflicts: [], errors: [] };
  const products = await db.product.findMany({
    where: { creator_id: store.creator_id },
    select: {
      id: true,
      sku: true,
      mpn: true,
      status: true,
      variants: { select: { id: true, sku: true, mpn: true } },
      translations: { select: { locale: true, slug: true } },
    },
  });
  const variantById = new Map<string, Any>();
  for (const p of products) for (const v of p.variants) variantById.set(v.id, { ...v, product: p });
  const productBySlug = new Map<string, Any>();
  for (const p of products) {
    const t = p.translations.find((x: Any) => x.locale === store.primary_locale);
    if (t?.slug) productBySlug.set(t.slug, p);
  }

  const push = (kind: Change['kind'], id: string, label: string, cur: Any, r: FileRow) => {
    const before = { sku: cur.sku ?? null, mpn: cur.mpn ?? null };
    if (before.sku === r.sku && before.mpn === r.mpn) {
      plan.unchanged++;
      return;
    }
    const clash =
      (before.sku && before.sku !== r.sku) || (before.mpn && before.mpn !== r.mpn);
    if (clash && !overwrite) {
      plan.conflicts.push(
        `${kind} ${label}: stored sku=${before.sku ?? '-'} mpn=${before.mpn ?? '-'}, file ${r.sku}`,
      );
      return;
    }
    plan.changes.push({ kind, id, label, before, after: { sku: r.sku, mpn: r.mpn } });
  };

  for (const r of input.variants) {
    const v = variantById.get(r.id!);
    if (!v) {
      plan.errors.push(`variant ${r.id} (${r.sku}) is not a variant of store ${store.slug}`);
      continue;
    }
    push('variant', v.id, r.sku, v, r);
  }
  for (const r of input.products) {
    const p = productBySlug.get(r.slug!);
    if (!p) {
      plan.errors.push(`product slug ${r.slug} not found in store ${store.slug}`);
      continue;
    }
    if (p.variants.length)
      plan.errors.push(`product ${r.slug} has ${p.variants.length} variant(s): expected a single product`);
    else push('product', p.id, r.slug!, p, r);
  }

  // ProductVariant.sku is unique across the whole platform.
  const wanted = plan.changes.filter((c) => c.kind === 'variant');
  if (wanted.length) {
    const taken = await db.productVariant.findMany({
      where: { sku: { in: wanted.map((c) => c.after.sku) } },
      select: { id: true, sku: true },
    });
    for (const t of taken) {
      const mine = wanted.find((c) => c.after.sku === t.sku);
      if (mine && mine.id !== t.id) plan.errors.push(`sku ${t.sku} already used by variant ${t.id}`);
    }
  }
  return plan;
}

function render(plan: Plan): string {
  const v = plan.changes.filter((c) => c.kind === 'variant').length;
  const p = plan.changes.length - v;
  const lines = [
    `Plan: ${plan.changes.length} to write (${v} variants, ${p} products), ${plan.unchanged} already set, ${plan.conflicts.length} conflict(s), ${plan.errors.length} error(s).`,
  ];
  for (const c of plan.changes.slice(0, 5))
    lines.push(`  ${c.kind} ${c.label}: sku ${c.before.sku ?? '-'} -> ${c.after.sku}, mpn ${c.before.mpn ?? '-'} -> ${c.after.mpn}`);
  if (plan.changes.length > 5) lines.push(`  … ${plan.changes.length - 5} more`);
  for (const c of plan.conflicts) lines.push(`  CONFLICT ${c}`);
  for (const e of plan.errors) lines.push(`  ERROR ${e}`);
  return lines.join('\n');
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, 'Z');

async function writeAll(tx: Any, changes: Change[], dir: 'after' | 'before') {
  for (const c of changes) {
    const data = c[dir];
    if (c.kind === 'variant')
      await tx.productVariant.update({ where: { id: c.id }, data: { sku: data.sku, mpn: data.mpn } });
    else await tx.product.update({ where: { id: c.id }, data: { sku: data.sku, mpn: data.mpn } });
  }
}

async function main(): Promise<number> {
  const o = parseArgs(process.argv.slice(2));
  if (!o.store) throw new Error('--store=<slug> is required');
  const { PrismaClient } = await import('@prisma/client');
  const db: Any = new PrismaClient();
  try {
    const store = await loadStore(db, o.store);

    if (o.restore) {
      const backup = JSON.parse(fs.readFileSync(o.restore, 'utf8'));
      if (backup.format !== 'namez-sku-mpn-backup/1' || backup.store !== store.slug)
        throw new Error('not a namez-sku-mpn backup of this store');
      const changes: Change[] = backup.changes;
      const fp = fingerprint(changes.map((c) => ({ ...c, before: c.after, after: c.before as Any })));
      console.log(`Restore: ${changes.length} row(s) back to their stored values. Fingerprint: ${fp}`);
      if (!o.apply) return 0;
      if (o.fingerprint !== fp) throw new Error('--apply needs the restore --fingerprint shown above');
      await db.$transaction((tx: Any) => writeAll(tx, changes, 'before'), { timeout: 120000 });
      console.log('Restored.');
      return 0;
    }

    if (!o.file) throw new Error('--file=<json> is required');
    const input = readInput(o.file);
    if (input.store !== store.slug) throw new Error(`file is for store ${input.store}`);
    const plan = await buildPlan(db, store, input, o.overwrite);
    console.log(render(plan));
    const fp = fingerprint(plan.changes);
    console.log(`\nFingerprint: ${fp}`);
    if (plan.errors.length || plan.conflicts.length) {
      console.error('\nBlocked: fix the errors (or pass --overwrite for conflicts). Nothing written.');
      return 1;
    }
    if (!plan.changes.length) {
      console.log('Nothing to fix.');
      return 0;
    }
    if (!o.apply) {
      console.log(`\nDry run only. Apply with the same options plus: --apply --fingerprint=${fp}`);
      return 0;
    }
    if (o.fingerprint !== fp) {
      console.error(o.fingerprint ? `Fingerprint mismatch: given ${o.fingerprint}, planned ${fp}.` : '--apply needs --fingerprint=<hash>.');
      return 1;
    }
    const dir = o.backupDir || DEFAULT_BACKUP_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const backupFile = path.join(dir, `namez-sku-mpn-${store.slug}-${stamp()}.json`);
    fs.writeFileSync(
      backupFile,
      JSON.stringify({ format: 'namez-sku-mpn-backup/1', store: store.slug, fingerprint: fp, created_at: new Date().toISOString(), changes: plan.changes }, null, 1),
      { mode: 0o600 },
    );
    console.log(`Backup: ${backupFile}`);
    await db.$transaction(
      async (tx: Any) => {
        const again = await buildPlan(tx, store, input, o.overwrite);
        if (fingerprint(again.changes) !== fp || again.errors.length || again.conflicts.length)
          throw new Error('Data changed since the dry run: nothing written, run the dry run again.');
        await writeAll(tx, again.changes, 'after');
      },
      { timeout: 120000 },
    );
    const after = await buildPlan(db, store, input, o.overwrite);
    console.log(`Applied ${plan.changes.length} row(s). Re-plan: ${after.changes.length} left (expected 0).`);
    console.log(`Undo: --restore=${backupFile} --store=${store.slug}`);
    return 0;
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
