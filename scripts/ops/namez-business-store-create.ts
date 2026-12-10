/**
 * One-off setup (plans/namez-business): create the store `namez-business`
 * "Namez Business" with its owner account business@namez.se.
 *
 * Writes go through the platform's own services in a workers-off Nest
 * application context (WORKERS=none), like prisma/scripts/namez-*-apply.ts:
 *   - Owner: the rows AuthService.register writes for a staff sign-up (User
 *     role CREATOR + Creator profile with onboarding_profile.account_kind
 *     'independent', country SE), password hashed with bcrypt at
 *     PASSWORD_BCRYPT_COST (auth.service.ts). register itself is not called:
 *     it needs a captcha token, a sign-up rate-limit slot and mails the
 *     admins. Owner decision: no verification mail; the account is marked
 *     verified in the same transaction with exactly the writes of
 *     AuthService.verifyEmail (email_verified_at, PENDING -> ACTIVE, the
 *     outstanding EMAIL_VERIFY login tokens deleted). No welcome mail.
 *   - Store: StoresService.create (INDEPENDENT, DRAFT, is_active false,
 *     StoreLanguageConfig primary sv, the six mandatory static pages,
 *     default market), then StoresService.update({ currency: 'SEK' }) (the
 *     owner path; independent stores only) and
 *     MarketsService.ensureDefaultMarket (syncs the market currency).
 *     A DRAFT store is not public: the storefront serves the "coming soon"
 *     page with robots noindex/nofollow for every route.
 *   - Apps supplier_sync, catalog_quote, product_layout: made AVAILABLE with
 *     StoreAppsService.setAvailable (the admin action behind
 *     PUT /store-apps/by-creator/:creatorId/apps/:appKey/available). They are
 *     NOT enabled; the owner enables them in the dashboard.
 *
 * The generated password (24 random bytes, base64url, 32 characters) is
 * written ONLY to --secret-file (mode 0600, directory 0700). It is never
 * printed or logged. The file must not exist yet when an account is created.
 *
 * Idempotent: every step checks the current state first; a rerun creates
 * nothing that exists and finishes steps a failed run left open. An existing
 * row is never overwritten (a differing currency / locale is only reported).
 *
 * Refuses (exit 1, nothing written) when the email belongs to a customer, to
 * a non-creator staff account or to the owner of another store, or when the
 * slug is taken by another account's store.
 *
 * Run on the API host from the API directory after `npm run build`, with the
 * production environment already loaded (this script loads no env file):
 *   node dist/scripts/ops/namez-business-store-create.js            (dry run)
 *   node dist/scripts/ops/namez-business-store-create.js --apply    (write)
 * Options: --secret-file=<path> (default below).
 *
 * Rollback: delete the User row (cascades Creator -> Store -> pages, market,
 * store apps).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export const STORE_SLUG = 'namez-business';
export const STORE_NAME = 'Namez Business';
export const OWNER_EMAIL = 'business@namez.se';
export const PRIMARY_LOCALE = 'sv';
export const CURRENCY = 'SEK';
export const OWNER_COUNTRY = 'SE';
export const APP_KEYS = [
  'supplier_sync',
  'catalog_quote',
  'product_layout',
] as const;
export const DEFAULT_SECRET_FILE =
  '/var/lib/multistores/secrets/namez-business-owner.txt';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface Options {
  apply: boolean;
  secretFile: string;
}

export function parseArgs(argv: string[]): Options {
  const known = new Set(['--apply']);
  let secretFile = DEFAULT_SECRET_FILE;
  for (const a of argv) {
    if (a.startsWith('--secret-file=')) {
      secretFile = a.slice('--secret-file='.length).trim();
      if (!secretFile) throw new Error('--secret-file needs a path.');
    } else if (!known.has(a)) {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return {
    apply: argv.includes('--apply'),
    secretFile: path.resolve(secretFile),
  };
}

/** Services and clients the run needs (the Nest ones in production). */
export interface Deps {
  prisma: Any;
  stores: {
    create(userId: string, dto: Any): Promise<Any>;
    update(userId: string, dto: Any): Promise<Any>;
  };
  markets: { ensureDefaultMarket(storeId: string): Promise<Any> };
  storeApps: {
    setAvailable(
      creatorId: string,
      appKey: string,
      available: boolean,
    ): Promise<Any>;
  };
  hashPassword(plain: string): Promise<string>;
  generatePassword?: () => string;
  log?: (line: string) => void;
  /** File system (injectable for tests); defaults to node's fs. */
  fs?: SecretFs;
  now?: () => Date;
}

export type SecretFs = Pick<
  typeof fs,
  | 'existsSync'
  | 'mkdirSync'
  | 'chmodSync'
  | 'statSync'
  | 'openSync'
  | 'writeSync'
  | 'fsyncSync'
  | 'fchmodSync'
  | 'closeSync'
  | 'renameSync'
  | 'unlinkSync'
>;

export const generatePassword = (): string =>
  crypto.randomBytes(24).toString('base64url');

// ── Verification: the writes of AuthService.verifyEmail ─────────────────────

/**
 * The User update AuthService.verifyEmail makes once the link is consumed:
 * keep an existing verification time, else now; PENDING becomes ACTIVE,
 * any other status is left alone.
 */
export function verifiedUserData(
  user: { status: string; email_verified_at: Date | null },
  now: Date,
): { email_verified_at: Date; status?: 'ACTIVE' } {
  return {
    email_verified_at: user.email_verified_at ?? now,
    ...(user.status === 'PENDING' ? { status: 'ACTIVE' as const } : {}),
  };
}

/** Same two statements as AuthService.verifyEmail, on a transaction client. */
export async function markVerified(
  tx: Any,
  user: { id: string; status: string; email_verified_at: Date | null },
  now: Date,
): Promise<void> {
  await tx.user.update({
    where: { id: user.id },
    data: verifiedUserData(user, now),
  });
  // Every other outstanding verification link is dead now.
  await tx.loginToken.deleteMany({
    where: { user_id: user.id, purpose: 'EMAIL_VERIFY' },
  });
}

export function needsVerification(user: {
  status: string;
  email_verified_at: Date | null;
}): boolean {
  return user.email_verified_at === null || user.status === 'PENDING';
}

// ── State and plan ──────────────────────────────────────────────────────────

interface UserRow {
  id: string;
  role: string;
  status: string;
  store_id: string | null;
  email_verified_at: Date | null;
  creator: { id: string; store: { id: string; slug: string } | null } | null;
}

interface StoreRow {
  id: string;
  slug: string;
  status: string;
  store_type: string;
  currency: string | null;
  creator_id: string;
  creator: { user_id: string };
  language_config: { primary_locale: string } | null;
}

export interface State {
  users: UserRow[];
  store: StoreRow | null;
  apps: { app_key: string; available: boolean; enabled: boolean }[];
}

export async function loadState(prisma: Any): Promise<State> {
  const users: UserRow[] = await prisma.user.findMany({
    where: { email: { equals: OWNER_EMAIL, mode: 'insensitive' } },
    select: {
      id: true,
      role: true,
      status: true,
      store_id: true,
      email_verified_at: true,
      creator: {
        select: { id: true, store: { select: { id: true, slug: true } } },
      },
    },
  });
  const store: StoreRow | null = await prisma.store.findUnique({
    where: { slug: STORE_SLUG },
    select: {
      id: true,
      slug: true,
      status: true,
      store_type: true,
      currency: true,
      creator_id: true,
      creator: { select: { user_id: true } },
      language_config: { select: { primary_locale: true } },
    },
  });
  const apps = store
    ? await prisma.storeApp.findMany({
        where: { store_id: store.id, app_key: { in: [...APP_KEYS] } },
        select: { app_key: true, available: true, enabled: true },
      })
    : [];
  return { users, store, apps };
}

export interface Plan {
  owner: UserRow | null;
  createOwner: boolean;
  verifyOwner: boolean;
  createStore: boolean;
  setCurrency: boolean;
  appsToMakeAvailable: string[];
  lines: string[];
  warnings: string[];
}

/** Decides what to do, or throws when the state must not be touched. */
export function buildPlan(state: State): Plan {
  const lines: string[] = [];
  const warnings: string[] = [];

  if (state.users.some((u) => u.store_id !== null || u.role === 'CUSTOMER')) {
    throw new Error(
      `${OWNER_EMAIL} belongs to a customer account of a store; refusing.`,
    );
  }
  const owner = state.users.find((u) => u.store_id === null) ?? null;
  if (owner) {
    if (owner.role !== 'CREATOR') {
      throw new Error(
        `${OWNER_EMAIL} belongs to a ${owner.role} account, not a store owner; refusing.`,
      );
    }
    if (!owner.creator) {
      throw new Error(
        `${OWNER_EMAIL} is a CREATOR account without a creator profile; refusing.`,
      );
    }
    if (owner.creator.store && owner.creator.store.slug !== STORE_SLUG) {
      throw new Error(`${OWNER_EMAIL} already owns another store; refusing.`);
    }
  }
  const store = state.store;
  if (store) {
    if (!owner || store.creator.user_id !== owner.id) {
      throw new Error(
        `Store slug ${STORE_SLUG} is taken by another account; refusing.`,
      );
    }
    if (store.store_type !== 'INDEPENDENT') {
      throw new Error(
        `Store ${STORE_SLUG} exists with type ${store.store_type}, expected INDEPENDENT; refusing (an admin changes the type).`,
      );
    }
  }

  const createOwner = !owner;
  const verifyOwner = createOwner || needsVerification(owner!);
  if (createOwner) {
    lines.push(
      `owner ${OWNER_EMAIL}: CREATE (CREATOR, account kind independent, email verified, ACTIVE; password to the secret file)`,
    );
  } else {
    lines.push(
      `owner ${OWNER_EMAIL}: exists (${owner!.status}${owner!.email_verified_at ? ', verified' : ', not verified'}), reused; password not changed`,
    );
    if (verifyOwner)
      lines.push(`owner ${OWNER_EMAIL}: MARK VERIFIED (as verifyEmail)`);
  }

  const createStore = !store;
  if (createStore) {
    lines.push(
      `store ${STORE_SLUG} "${STORE_NAME}": CREATE (INDEPENDENT, DRAFT, primary ${PRIMARY_LOCALE}, ${CURRENCY})`,
    );
  } else {
    lines.push(
      `store ${STORE_SLUG}: exists (${store!.status}, ${store!.store_type}, ${store!.currency ?? 'no currency'}), kept`,
    );
    const locale = store!.language_config?.primary_locale;
    if (locale !== PRIMARY_LOCALE) {
      warnings.push(
        `primary locale is ${locale ?? 'unset'}, expected ${PRIMARY_LOCALE} (not changed)`,
      );
    }
  }

  const setCurrency = createStore || store!.currency === null;
  if (setCurrency) lines.push(`store currency: SET ${CURRENCY}`);
  else if (store!.currency !== CURRENCY) {
    warnings.push(
      `store currency is ${store!.currency}, expected ${CURRENCY} (not changed)`,
    );
  }
  lines.push('default market: ensure (StoresService / MarketsService)');

  const appsToMakeAvailable = APP_KEYS.filter(
    (k) => !state.apps.some((a) => a.app_key === k && a.available),
  );
  for (const k of APP_KEYS) {
    lines.push(
      appsToMakeAvailable.includes(k)
        ? `app ${k}: MAKE AVAILABLE (not enabled)`
        : `app ${k}: already available, kept`,
    );
  }

  return {
    owner,
    createOwner,
    verifyOwner,
    createStore,
    setCurrency,
    appsToMakeAvailable,
    lines,
    warnings,
  };
}

// ── Secret file ─────────────────────────────────────────────────────────────

/** Directory 0700 (created when missing); refuses a group/world-open one. */
export function prepareSecretDir(file: string, fsx: SecretFs): void {
  const dir = path.dirname(file);
  if (!fsx.existsSync(dir)) {
    fsx.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fsx.chmodSync(dir, 0o700);
    return;
  }
  if (process.platform !== 'win32' && (fsx.statSync(dir).mode & 0o077) !== 0) {
    throw new Error(
      `Secret directory ${dir} is readable by others; chmod 700 it first.`,
    );
  }
}

/**
 * Writes the password to a temporary sibling (mode 0600, exclusive create);
 * `commit` renames it into place, `discard` removes it.
 */
export function stageSecretFile(
  file: string,
  password: string,
  fsx: SecretFs,
): { commit(): void; discard(): void } {
  const tmp = `${file}.partial-${process.pid}`;
  const fd = fsx.openSync(tmp, 'wx', 0o600);
  try {
    fsx.fchmodSync(fd, 0o600);
    const body =
      `Namez Business store owner (${STORE_SLUG})\n` +
      `login: ${OWNER_EMAIL}\n` +
      `password: ${password}\n`;
    fsx.writeSync(fd, body);
    fsx.fsyncSync(fd);
  } catch (err) {
    fsx.closeSync(fd);
    fsx.unlinkSync(tmp);
    throw err;
  }
  fsx.closeSync(fd);
  return {
    commit: () => fsx.renameSync(tmp, file),
    discard: () => {
      try {
        fsx.unlinkSync(tmp);
      } catch {
        // already gone
      }
    },
  };
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface Result {
  applied: boolean;
  storeId: string | null;
  slug: string;
  status: string | null;
  ownerUserId: string | null;
  availableApps: string[];
  secretFile: string;
  secretWritten: boolean;
}

export async function run(opts: Options, deps: Deps): Promise<Result> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const fsx: SecretFs = deps.fs ?? fs;
  const now = deps.now ?? (() => new Date());
  const { prisma } = deps;

  const plan = buildPlan(await loadState(prisma));
  if (plan.createOwner && fsx.existsSync(opts.secretFile)) {
    throw new Error(
      `Secret file ${opts.secretFile} already exists but the account does not; move the file away first.`,
    );
  }

  log(
    `${opts.apply ? 'APPLY' : 'DRY RUN (no writes; add --apply)'}: ${STORE_SLUG}`,
  );
  for (const l of plan.lines) log(`  ${l}`);
  for (const w of plan.warnings) log(`  WARNING: ${w}`);

  if (!opts.apply) {
    return summarize(await loadState(prisma), opts, false, false, log);
  }

  // 1. Owner (one transaction: the register rows + the verifyEmail writes).
  let ownerUserId = plan.owner?.id ?? null;
  let secretWritten = false;
  if (plan.createOwner) {
    prepareSecretDir(opts.secretFile, fsx);
    const password = (deps.generatePassword ?? generatePassword)();
    const staged = stageSecretFile(opts.secretFile, password, fsx);
    try {
      const passwordHash = await deps.hashPassword(password);
      ownerUserId = await prisma.$transaction(async (tx: Any) => {
        const user = await tx.user.create({
          data: {
            email: OWNER_EMAIL,
            password_hash: passwordHash,
            role: 'CREATOR',
            status: 'PENDING',
            email_verified_at: null,
            store_id: null,
          },
          select: { id: true, status: true, email_verified_at: true },
        });
        await tx.creator.create({
          data: {
            user_id: user.id,
            display_name: STORE_NAME,
            onboarding_profile: {
              account_kind: 'independent',
              country: OWNER_COUNTRY,
            },
          },
        });
        await markVerified(tx, user, now());
        return user.id as string;
      });
    } catch (err) {
      staged.discard();
      throw err;
    }
    staged.commit();
    secretWritten = true;
  } else if (plan.verifyOwner) {
    const owner = plan.owner!;
    await prisma.$transaction((tx: Any) => markVerified(tx, owner, now()));
  }

  // 2. Store through StoresService (its own atomic create).
  if (plan.createStore) {
    await deps.stores.create(ownerUserId!, {
      slug: STORE_SLUG,
      name: STORE_NAME,
      primary_locale: PRIMARY_LOCALE,
      secondary_locales: [],
      store_type: 'INDEPENDENT',
    });
  }
  if (plan.setCurrency) {
    await deps.stores.update(ownerUserId!, { currency: CURRENCY });
  }
  const store = await prisma.store.findUnique({
    where: { slug: STORE_SLUG },
    select: { id: true, creator_id: true },
  });
  if (!store) throw new Error(`Store ${STORE_SLUG} not found after create.`);
  await deps.markets.ensureDefaultMarket(store.id);

  // 3. Apps: available only; the owner enables them.
  for (const key of plan.appsToMakeAvailable) {
    await deps.storeApps.setAvailable(store.creator_id, key, true);
  }

  return summarize(await loadState(prisma), opts, true, secretWritten, log);
}

function summarize(
  state: State,
  opts: Options,
  applied: boolean,
  secretWritten: boolean,
  log: (l: string) => void,
): Result {
  const owner = state.users.find((u) => u.store_id === null) ?? null;
  const result: Result = {
    applied,
    storeId: state.store?.id ?? null,
    slug: STORE_SLUG,
    status: state.store?.status ?? null,
    ownerUserId: owner?.id ?? null,
    availableApps: state.apps.filter((a) => a.available).map((a) => a.app_key),
    secretFile: opts.secretFile,
    secretWritten,
  };
  log(applied ? 'Result:' : 'Current state:');
  log(`  store id:        ${result.storeId ?? '(none)'}`);
  log(`  slug:            ${result.slug}`);
  log(`  status:          ${result.status ?? '(none)'}`);
  log(`  creator user id: ${result.ownerUserId ?? '(none)'}`);
  log(
    `  apps available:  ${result.availableApps.join(', ') || '(none)'} (not enabled: the owner enables them)`,
  );
  log(
    `  secret file:     ${result.secretFile}${applied ? (secretWritten ? ' (written, mode 0600)' : ' (not written: account already existed)') : ''}`,
  );
  return result;
}

// ── Production entry point ──────────────────────────────────────────────────

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  // No schedulers or queue workers in this process; the legacy per-worker
  // flags win over WORKERS, so they are forced off too.
  process.env.WORKERS = 'none';
  for (const f of [
    'RETENTION_SCHEDULER',
    'BACKUP_SCHEDULER',
    'IMPORTER_WORKER',
    'DESIGNER_RENDER_QUEUE',
    'DESIGNER_WORKER',
  ])
    process.env[f] = 'off';
  // BackupsService.onModuleInit marks PENDING/RUNNING backups as FAILED:
  // refuse to boot while one is in flight (same guard as prisma/scripts).
  {
    const { PrismaClient } = await import('@prisma/client');
    const pre = new PrismaClient();
    try {
      const active = await pre.backup.count({
        where: { status: { in: ['PENDING', 'RUNNING'] } },
      });
      if (active > 0)
        throw new Error(
          `${active} in-app backup(s) PENDING/RUNNING: wait until they finish and run again.`,
        );
    } finally {
      await pre.$disconnect();
    }
  }
  const bcrypt = require('bcrypt');
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = require('../../src/app.module');
  const { PrismaService } = require('../../src/prisma/prisma.service');
  const { StoresService } = require('../../src/modules/stores/stores.service');
  const {
    MarketsService,
  } = require('../../src/modules/markets/markets.service');
  const {
    StoreAppsService,
  } = require('../../src/modules/store-apps/store-apps.service');
  const {
    PASSWORD_BCRYPT_COST,
  } = require('../../src/modules/auth/auth.service');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const get = (t: Any) => app.get(t, { strict: false });
    await run(opts, {
      prisma: get(PrismaService),
      stores: get(StoresService),
      markets: get(MarketsService),
      storeApps: get(StoreAppsService),
      hashPassword: (plain) => bcrypt.hash(plain, PASSWORD_BCRYPT_COST),
    });
    return 0;
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      // Error messages never carry the password; only the message is shown.
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as { response?: { code?: string } })?.response?.code;
      console.error(`FAILED: ${code ? `${code}: ` : ''}${message}`);
      process.exit(1);
    },
  );
}
