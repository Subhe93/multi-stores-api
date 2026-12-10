import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AuthService } from '../../src/modules/auth/auth.service';
import {
  APP_KEYS,
  CURRENCY,
  OWNER_EMAIL,
  STORE_SLUG,
  markVerified,
  parseArgs,
  run,
  type Deps,
} from './namez-business-store-create';

const PASSWORD = 'Pw-unit-test-SECRET-0123456789abcdef';
const NOW = new Date('2026-12-10T10:00:00.000Z');

/** In-memory database double with the delegates the script touches. */
function makeDb(seed: { users?: any[]; stores?: any[]; apps?: any[] } = {}) {
  const db = {
    users: [...(seed.users ?? [])],
    creators: [] as any[],
    stores: [...(seed.stores ?? [])],
    apps: [...(seed.apps ?? [])],
    writes: [] as string[],
  };
  const user = {
    findMany: jest.fn(async () =>
      db.users.map((u) => {
        const creator =
          db.creators.find((c) => c.user_id === u.id) ?? u.creator ?? null;
        const store = creator
          ? db.stores.find((s) => s.creator_id === creator.id)
          : null;
        return {
          ...u,
          creator: creator
            ? {
                id: creator.id,
                store: store
                  ? { id: store.id, slug: store.slug }
                  : (creator.store ?? null),
              }
            : null,
        };
      }),
    ),
    create: jest.fn(async ({ data }) => {
      db.writes.push('user.create');
      const row = { id: `user-${db.users.length + 1}`, ...data };
      db.users.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }) => {
      db.writes.push('user.update');
      const row = db.users.find((u) => u.id === where.id);
      Object.assign(row, data);
      return row;
    }),
  };
  const prisma: any = {
    user,
    creator: {
      create: jest.fn(async ({ data }) => {
        db.writes.push('creator.create');
        const row = { id: `creator-${db.creators.length + 1}`, ...data };
        db.creators.push(row);
        return row;
      }),
    },
    loginToken: {
      deleteMany: jest.fn(async () => {
        db.writes.push('loginToken.deleteMany');
        return { count: 0 };
      }),
    },
    store: {
      findUnique: jest.fn(async ({ where }) => {
        const s = db.stores.find((x) => x.slug === where.slug);
        if (!s) return null;
        const creator = db.creators.find((c) => c.id === s.creator_id) ?? {
          user_id: s.owner_user_id,
        };
        return {
          ...s,
          creator: { user_id: creator.user_id },
          language_config: { primary_locale: s.primary_locale },
        };
      }),
    },
    storeApp: {
      findMany: jest.fn(async ({ where }) =>
        db.apps.filter((a) => a.store_id === where.store_id),
      ),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  const stores = {
    create: jest.fn(async (userId: string, dto: any) => {
      db.writes.push('stores.create');
      const creator =
        db.creators.find((c) => c.user_id === userId) ??
        db.users.find((u) => u.id === userId)?.creator;
      const row = {
        id: 'store-1',
        slug: dto.slug,
        status: 'DRAFT',
        store_type: dto.store_type,
        currency: null,
        creator_id: creator.id,
        primary_locale: dto.primary_locale,
      };
      db.stores.push(row);
      return row;
    }),
    update: jest.fn(async (_userId: string, dto: any) => {
      db.writes.push('stores.update');
      db.stores[0].currency = dto.currency;
    }),
  };
  const markets = {
    ensureDefaultMarket: jest.fn(async () => {
      db.writes.push('markets.ensure');
    }),
  };
  const storeApps = {
    setAvailable: jest.fn(
      async (_creatorId: string, key: string, available: boolean) => {
        db.writes.push(`apps.${key}`);
        db.apps.push({
          store_id: db.stores[0].id,
          app_key: key,
          available,
          enabled: false,
        });
      },
    ),
  };
  return { db, prisma, stores, markets, storeApps };
}

/** Records every mode the script asks for, then delegates to the real fs. */
function recordingFs() {
  const modes: { op: string; target: string; mode: number }[] = [];
  const fsx: any = {
    ...fs,
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    writeSync: fs.writeSync,
    fsyncSync: fs.fsyncSync,
    closeSync: fs.closeSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    mkdirSync: (p: string, o: any) => {
      modes.push({ op: 'mkdir', target: p, mode: o.mode });
      return fs.mkdirSync(p, o);
    },
    chmodSync: (p: string, m: number) => {
      modes.push({ op: 'chmod', target: p, mode: m });
      return fs.chmodSync(p, m);
    },
    openSync: (p: string, flag: string, m: number) => {
      modes.push({ op: `open:${flag}`, target: p, mode: m });
      return fs.openSync(p, flag, m);
    },
    fchmodSync: (fd: number, m: number) => {
      modes.push({ op: 'fchmod', target: String(fd), mode: m });
      return fs.fchmodSync(fd, m);
    },
  };
  return { fsx, modes };
}

describe('namez-business-store-create', () => {
  let tmp: string;
  let secretFile: string;
  let logs: string[];
  let consoleOut: string[];
  let spies: jest.SpyInstance[];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-store-'));
    secretFile = path.join(tmp, 'secrets', 'owner.txt');
    logs = [];
    consoleOut = [];
    const capture = (...a: unknown[]) => {
      consoleOut.push(a.map(String).join(' '));
    };
    spies = [
      jest.spyOn(console, 'log').mockImplementation(capture),
      jest.spyOn(console, 'error').mockImplementation(capture),
      jest.spyOn(console, 'warn').mockImplementation(capture),
      jest.spyOn(console, 'info').mockImplementation(capture),
      jest.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
        consoleOut.push(String(chunk));
        return true;
      }),
    ];
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function deps(m: ReturnType<typeof makeDb>, extra: Partial<Deps> = {}): Deps {
    return {
      prisma: m.prisma,
      stores: m.stores,
      markets: m.markets,
      storeApps: m.storeApps,
      hashPassword: jest.fn(async (p: string) => `hash(${p.length})`),
      generatePassword: () => PASSWORD,
      now: () => NOW,
      ...extra,
    };
  }

  it('parses args: dry run by default, --apply and --secret-file', () => {
    expect(parseArgs([]).apply).toBe(false);
    expect(parseArgs(['--apply', `--secret-file=${secretFile}`])).toEqual({
      apply: true,
      secretFile: path.resolve(secretFile),
    });
    expect(() => parseArgs(['--aply'])).toThrow(/Unknown argument/);
  });

  it('dry run writes nothing: no rows, no service writes, no secret file', async () => {
    const m = makeDb();
    const res = await run({ apply: false, secretFile }, deps(m));
    expect(m.db.writes).toEqual([]);
    expect(m.prisma.$transaction).not.toHaveBeenCalled();
    expect(fs.existsSync(path.dirname(secretFile))).toBe(false);
    expect(res.applied).toBe(false);
    expect(res.storeId).toBeNull();
  });

  it('apply creates owner (verified), store, currency, market and makes the apps available only', async () => {
    const m = makeDb();
    const d = deps(m, { log: (l) => logs.push(l) });
    const res = await run({ apply: true, secretFile }, d);

    expect(m.db.writes).toEqual([
      'user.create',
      'creator.create',
      'user.update',
      'loginToken.deleteMany',
      'stores.create',
      'stores.update',
      'markets.ensure',
      ...APP_KEYS.map((k) => `apps.${k}`),
    ]);
    const user = m.db.users[0];
    expect(user).toMatchObject({
      email: OWNER_EMAIL,
      role: 'CREATOR',
      status: 'ACTIVE',
      email_verified_at: NOW,
      store_id: null,
      password_hash: `hash(${PASSWORD.length})`,
    });
    expect(m.db.creators[0].onboarding_profile).toEqual({
      account_kind: 'independent',
      country: 'SE',
    });
    expect(m.stores.create).toHaveBeenCalledWith(user.id, {
      slug: STORE_SLUG,
      name: 'Namez Business',
      primary_locale: 'sv',
      secondary_locales: [],
      store_type: 'INDEPENDENT',
    });
    expect(m.stores.update).toHaveBeenCalledWith(user.id, {
      currency: CURRENCY,
    });
    for (const k of APP_KEYS) {
      expect(m.storeApps.setAvailable).toHaveBeenCalledWith(
        'creator-1',
        k,
        true,
      );
    }
    expect(m.db.apps.every((a) => a.enabled === false)).toBe(true);
    expect(res).toMatchObject({
      applied: true,
      storeId: 'store-1',
      status: 'DRAFT',
      ownerUserId: user.id,
      secretWritten: true,
    });
    expect(fs.readFileSync(secretFile, 'utf8')).toContain(PASSWORD);
    expect(fs.readdirSync(path.dirname(secretFile))).toEqual(['owner.txt']);
  });

  it('rerun is idempotent: nothing written, password and secret file untouched', async () => {
    const m = makeDb();
    await run({ apply: true, secretFile }, deps(m, { log: () => undefined }));
    const before = fs.readFileSync(secretFile, 'utf8');
    m.db.writes.length = 0;
    const gen = jest.fn(() => 'another-password-xxxxxxxxxxxxxxxx');
    const res = await run(
      { apply: true, secretFile },
      deps(m, { generatePassword: gen, log: () => undefined }),
    );
    // ensureDefaultMarket is the only call and is itself idempotent.
    expect(m.db.writes).toEqual(['markets.ensure']);
    expect(gen).not.toHaveBeenCalled();
    expect(m.db.users).toHaveLength(1);
    expect(m.db.stores).toHaveLength(1);
    expect(fs.readFileSync(secretFile, 'utf8')).toBe(before);
    expect(res.secretWritten).toBe(false);
    expect(res.availableApps.sort()).toEqual([...APP_KEYS].sort());
  });

  it('refuses when the email belongs to a customer', async () => {
    const m = makeDb({
      users: [
        {
          id: 'c1',
          role: 'CUSTOMER',
          status: 'ACTIVE',
          store_id: 'other-store',
          email_verified_at: NOW,
        },
      ],
    });
    await expect(run({ apply: true, secretFile }, deps(m))).rejects.toThrow(
      /customer/,
    );
    expect(m.db.writes).toEqual([]);
    expect(fs.existsSync(path.dirname(secretFile))).toBe(false);
  });

  it('refuses when the email owns another store', async () => {
    const m = makeDb({
      users: [
        {
          id: 'u9',
          role: 'CREATOR',
          status: 'ACTIVE',
          store_id: null,
          email_verified_at: NOW,
          creator: { id: 'cr9', store: { id: 's9', slug: 'someone-else' } },
        },
      ],
    });
    await expect(run({ apply: true, secretFile }, deps(m))).rejects.toThrow(
      /another store/,
    );
    expect(m.db.writes).toEqual([]);
  });

  it('refuses when the email is a non-creator staff account', async () => {
    const m = makeDb({
      users: [
        {
          id: 'a1',
          role: 'ADMIN',
          status: 'ACTIVE',
          store_id: null,
          email_verified_at: NOW,
        },
      ],
    });
    await expect(run({ apply: true, secretFile }, deps(m))).rejects.toThrow(
      /ADMIN/,
    );
    expect(m.db.writes).toEqual([]);
  });

  it('refuses when the slug belongs to another account', async () => {
    const m = makeDb({
      stores: [
        {
          id: 's1',
          slug: STORE_SLUG,
          status: 'DRAFT',
          store_type: 'INDEPENDENT',
          currency: 'SEK',
          creator_id: 'x',
          owner_user_id: 'someone',
          primary_locale: 'sv',
        },
      ],
    });
    await expect(run({ apply: true, secretFile }, deps(m))).rejects.toThrow(
      /taken by another account/,
    );
    expect(m.db.writes).toEqual([]);
  });

  it('never prints the password (console, stdout and the default logger)', async () => {
    const m = makeDb();
    await run({ apply: true, secretFile }, deps(m)); // default log = console.log
    const out = consoleOut.join('\n');
    expect(out).toContain(STORE_SLUG);
    expect(out).toContain(secretFile);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(`hash(`);
  });

  it('writes the secret file with mode 0600 in a 0700 directory', async () => {
    const m = makeDb();
    const { fsx, modes } = recordingFs();
    await run(
      { apply: true, secretFile },
      deps(m, { fs: fsx, log: () => undefined }),
    );
    expect(modes).toEqual(
      expect.arrayContaining([
        { op: 'mkdir', target: path.dirname(secretFile), mode: 0o700 },
        { op: 'chmod', target: path.dirname(secretFile), mode: 0o700 },
        expect.objectContaining({ op: 'open:wx', mode: 0o600 }),
        expect.objectContaining({ op: 'fchmod', mode: 0o600 }),
      ]),
    );
    if (process.platform !== 'win32') {
      expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(secretFile)).mode & 0o777).toBe(0o700);
    }
  });

  it('refuses to create the account when the secret file already exists', async () => {
    const m = makeDb();
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, 'old');
    await expect(run({ apply: true, secretFile }, deps(m))).rejects.toThrow(
      /already exists/,
    );
    expect(m.db.writes).toEqual([]);
    expect(fs.readFileSync(secretFile, 'utf8')).toBe('old');
  });

  it('removes the staged secret when the account transaction fails', async () => {
    const m = makeDb();
    m.prisma.$transaction.mockRejectedValueOnce(new Error('db down'));
    await expect(
      run({ apply: true, secretFile }, deps(m, { log: () => undefined })),
    ).rejects.toThrow('db down');
    expect(fs.readdirSync(path.dirname(secretFile))).toEqual([]);
  });

  it('marks a reused PENDING owner verified without creating another account', async () => {
    const m = makeDb({
      users: [
        {
          id: 'u1',
          role: 'CREATOR',
          status: 'PENDING',
          store_id: null,
          email_verified_at: null,
          creator: { id: 'cr1', store: null },
        },
      ],
    });
    m.db.creators.push({ id: 'cr1', user_id: 'u1' });
    const res = await run(
      { apply: true, secretFile },
      deps(m, { log: () => undefined }),
    );
    expect(m.db.writes.slice(0, 2)).toEqual([
      'user.update',
      'loginToken.deleteMany',
    ]);
    expect(m.db.users[0]).toMatchObject({
      status: 'ACTIVE',
      email_verified_at: NOW,
    });
    expect(m.prisma.user.create).not.toHaveBeenCalled();
    expect(res.secretWritten).toBe(false);
    expect(fs.existsSync(secretFile)).toBe(false);
  });

  describe('verification writes match AuthService.verifyEmail', () => {
    /** Runs the real verifyEmail with doubles and returns its two writes. */
    async function verifyEmailWrites(user: any) {
      const calls: any = {};
      const svc: any = Object.create(AuthService.prototype);
      svc.magicLinks = { consume: jest.fn(async () => user) };
      svc.prisma = {
        user: {
          update: jest.fn(
            async (args: any) => (
              (calls.update = args),
              { ...user, ...args.data }
            ),
          ),
        },
        loginToken: {
          deleteMany: jest.fn(
            async (args: any) => ((calls.deleteMany = args), { count: 1 }),
          ),
        },
      };
      svc.sendPostVerificationWelcome = jest.fn(async () => undefined);
      svc.twoFactorEnabled = jest.fn(async () => false);
      svc.generateTokens = jest.fn(async () => ({
        access_token: 'a',
        refresh_token: 'r',
      }));
      await svc.verifyEmail('token');
      return calls;
    }

    async function scriptWrites(user: any) {
      const calls: any = {};
      const tx = {
        user: { update: jest.fn(async (args: any) => (calls.update = args)) },
        loginToken: {
          deleteMany: jest.fn(async (args: any) => (calls.deleteMany = args)),
        },
      };
      await markVerified(tx, user, NOW);
      return calls;
    }

    beforeEach(() => {
      jest.useFakeTimers({
        now: NOW.getTime(),
        doNotFake: ['nextTick', 'setImmediate'],
      });
    });
    afterEach(() => jest.useRealTimers());

    it.each([
      [
        'new PENDING account',
        { id: 'u1', status: 'PENDING', email_verified_at: null },
      ],
      [
        'ACTIVE, unverified',
        { id: 'u1', status: 'ACTIVE', email_verified_at: null },
      ],
      [
        'PENDING, already verified',
        {
          id: 'u1',
          status: 'PENDING',
          email_verified_at: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    ])('%s', async (_name, user) => {
      const expected = await verifyEmailWrites({
        ...user,
        email: OWNER_EMAIL,
        role: 'CREATOR',
        store_id: null,
      });
      const actual = await scriptWrites(user);
      expect(actual.update).toEqual(expected.update);
      expect(actual.deleteMany).toEqual(expected.deleteMany);
    });
  });
});
