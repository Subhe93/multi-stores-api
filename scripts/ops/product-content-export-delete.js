/**
 * M180 rollback helper: export and delete every per-product content page
 * (Page.type = PRODUCT_CONTENT).
 *
 * Why it exists
 * -------------
 * An API from before M180 does not know the enum value PRODUCT_CONTENT. As
 * soon as one such row exists, the old code throws on every Page read that
 * selects `type` and meets the row (pages list, builder, sitemap, occasion
 * conversion). So before rolling the API back to a pre-M180 build, the rows
 * must be gone. The columns, the constraints and the enum value itself can
 * stay.
 *
 * README
 * ------
 * Run on the server from the API directory, with the M180 (or newer) build
 * still installed (its Prisma client knows the type), production
 * environment loaded:
 *
 *   cd <api dir>; set -a; . ./.env; set +a
 *   node scripts/ops/product-content-export-delete.js             (dry run)
 *   node scripts/ops/product-content-export-delete.js --apply     (export + delete)
 *
 * Options:
 *   --apply               write the export file, then delete the rows
 *   --store=<slug>        only the content pages of this store
 *   --backup-dir=<dir>    where the export goes (default $MS_OPS_BACKUP_DIR,
 *                         else /var/lib/multistores/backups; created if
 *                         missing). The dry run already stops when it cannot
 *                         be written (scripts/ops/backup-dir.js).
 *
 * What it does
 * ------------
 * Dry run: counts the content pages, their sections, section translations
 * and versions per store, and prints them. Nothing is written.
 * --apply: writes one JSON file with every page row, its sections, their
 * translations and its versions (mode 0600), reads the file back and checks
 * the counts, and only then deletes the page rows in one transaction (the
 * database cascades remove sections, translations and versions). Pages
 * created between the export and the delete are not deleted: the delete
 * names the exported ids.
 *
 * After --apply: published content disappears from the product pages once
 * the storefront cache of each listed store is refreshed (any publish in the
 * store, or the store revalidation from the admin tools).
 *
 * Restore: the export holds the rows as they were (ids included); they can
 * be inserted again with the M180 build installed.
 *
 * The script never prints DATABASE_URL or any other secret.
 * Exit code: 0 = done (or nothing to do), 1 = error.
 */
const fs = require('fs');
const path = require('path');
const { resolveBackupDir, checkBackupDir } = require('./backup-dir');

const PAGE_TYPE = 'PRODUCT_CONTENT';

function parseArgs(argv = process.argv, env = process.env) {
  const storeArg = argv.find((a) => a.startsWith('--store='));
  return {
    apply: argv.includes('--apply'),
    storeSlug: storeArg ? storeArg.slice('--store='.length).trim() : '',
    backupDir: resolveBackupDir({ argv, env }),
  };
}

function exportFileName(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, 'Z');
  return `product-content-export-${stamp}.json`;
}

/** Loads every content page with everything that hangs on it. */
async function loadContentPages(prisma, storeSlug) {
  return prisma.page.findMany({
    where: {
      type: PAGE_TYPE,
      ...(storeSlug ? { store: { slug: storeSlug } } : {}),
    },
    orderBy: [{ store_id: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    include: {
      store: { select: { slug: true } },
      translations: true,
      sections: { include: { translations: true } },
      versions: true,
    },
  });
}

function summarize(pages) {
  const byStore = new Map();
  const total = {
    pages: 0,
    published: 0,
    sections: 0,
    section_translations: 0,
    versions: 0,
  };
  for (const p of pages) {
    const slug = (p.store && p.store.slug) || p.store_id;
    const row = byStore.get(slug) || {
      pages: 0,
      published: 0,
      sections: 0,
      section_translations: 0,
      versions: 0,
    };
    const tr = p.sections.reduce((n, s) => n + s.translations.length, 0);
    for (const target of [row, total]) {
      target.pages += 1;
      target.published += p.published_version_id ? 1 : 0;
      target.sections += p.sections.length;
      target.section_translations += tr;
      target.versions += p.versions.length;
    }
    byStore.set(slug, row);
  }
  return { byStore, total };
}

async function run({
  prisma,
  argv = process.argv,
  env = process.env,
  log = console.log,
  fsImpl = fs,
  now = new Date(),
}) {
  const opts = parseArgs(argv, env);
  log(opts.apply ? 'MODE: APPLY (export + delete)' : 'MODE: DRY RUN (nothing is written)');
  if (opts.storeSlug) log(`Store filter: ${opts.storeSlug}`);

  const backupCheck = checkBackupDir(opts.backupDir);
  if (!backupCheck.ok) {
    log(`ERROR: backup dir not writable: ${backupCheck.error}`);
    return 1;
  }
  if (backupCheck.warning) log(`WARNING: ${backupCheck.warning}`);

  const pages = await loadContentPages(prisma, opts.storeSlug);
  const { byStore, total } = summarize(pages);
  if (pages.length === 0) {
    log('No PRODUCT_CONTENT pages found. Nothing to do.');
    return 0;
  }
  log('Content pages per store:');
  for (const [slug, row] of byStore) {
    log(
      `  ${slug}: ${row.pages} pages (${row.published} published), ` +
        `${row.sections} sections, ${row.section_translations} section translations, ` +
        `${row.versions} versions`,
    );
  }
  log(
    `TOTAL: ${total.pages} pages (${total.published} published), ${total.sections} sections, ` +
      `${total.section_translations} section translations, ${total.versions} versions`,
  );

  if (!opts.apply) {
    log('Dry run only. Re-run with --apply to export and delete these rows.');
    return 0;
  }

  // 1. Export, then read the file back before anything is deleted.
  const file = path.join(opts.backupDir, exportFileName(now));
  const payload = {
    kind: 'product-content-export',
    exported_at: now.toISOString(),
    store_filter: opts.storeSlug || null,
    counts: total,
    pages,
  };
  fsImpl.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  const back = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  const backSummary = summarize(back.pages || []).total;
  for (const key of Object.keys(total)) {
    if (backSummary[key] !== total[key]) {
      log(`ERROR: export check failed on ${key}; nothing was deleted. File: ${file}`);
      return 1;
    }
  }
  log(`Export written and verified: ${file}`);

  // 2. Delete exactly the exported rows. Sections, translations and
  //    versions go with the page (database cascades); the type is repeated
  //    in the filter so no other page can ever match.
  const ids = pages.map((p) => p.id);
  const deleted = await prisma.$transaction(async (tx) => {
    const res = await tx.page.deleteMany({
      where: { id: { in: ids }, type: PAGE_TYPE },
    });
    return res.count;
  });
  log(`Deleted ${deleted} of ${ids.length} content pages.`);

  const left = await prisma.page.count({
    where: {
      type: PAGE_TYPE,
      ...(opts.storeSlug ? { store: { slug: opts.storeSlug } } : {}),
    },
  });
  if (left > 0) {
    log(
      `WARNING: ${left} content pages still exist (created during the run, or outside the filter). ` +
        'Run the script again before rolling the API back.',
    );
  } else if (!opts.storeSlug) {
    log('No PRODUCT_CONTENT page is left. The API can be rolled back.');
  }
  log(
    `Refresh the storefront cache of: ${Array.from(byStore.keys()).join(', ')} ` +
      '(published content stays in the cache until then).',
  );
  return 0;
}

module.exports = { run, parseArgs, summarize, exportFileName };

if (require.main === module) {
  (async () => {
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient({ errorFormat: 'minimal' });
    try {
      process.exitCode = await run({ prisma });
    } catch (err) {
      console.error(`ERROR: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect();
    }
  })();
}
