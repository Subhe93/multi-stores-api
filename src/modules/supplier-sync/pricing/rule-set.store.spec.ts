/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- recorded statements are untyped */
/*
 * The rule set store (plans/namez-business/PHASE3-DESIGN.md, sections 4.1
 * and 4.4): versions, the draft that is edited in place until a run froze
 * it, and the APPLIED mark of a finished apply.
 */
import { Prisma } from '@prisma/client';
import { ApplyRunLostError } from '../apply/apply.types';
import { SCOPE } from '../apply/writer-fakes.mockspec';
import { fakePrisma, ruleSet, type Handlers } from './pricing-fakes.mockspec';
import { PrismaRuleSetStore, RuleSetMissingError } from './rule-set.store';

const AT = new Date('2026-12-09T10:00:00.000Z');
const FP = 'a'.repeat(64);

const stored = (version: number, over: Record<string, unknown> = {}) => ({
  id: `set-${version}`,
  connection_id: 'conn-1',
  store_id: 'store-1',
  version,
  status: 'DRAFT',
  rules: ruleSet(),
  fingerprint: FP,
  note: null,
  created_by: 'user-1',
  created_at: AT,
  updated_at: AT,
  frozen_at: null,
  applied_at: null,
  applied_run_id: null,
  ...over,
});

const save = (over: Record<string, unknown> = {}) => ({
  connection_id: 'conn-1',
  store_id: 'store-1',
  rule_set: ruleSet(),
  fingerprint: FP,
  note: 'December rate' as string | null,
  user_id: 'user-1',
  ...over,
});

const names = (db: ReturnType<typeof fakePrisma>) =>
  db.calls.map((c) => `${c.model}.${c.method}`);

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('unique', {
    code: 'P2002',
    clientVersion: 'x',
  });

describe('PrismaRuleSetStore: reads', () => {
  it('applied / draft / byVersion / history are bounded by the connection', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': (args: { where: { status: string } }) =>
        stored(2, { status: args.where.status }),
      'supplierPriceRuleSet.findUnique': () => stored(1, { status: 'WEIRD' }),
      'supplierPriceRuleSet.findMany': () => [stored(2), stored(1)],
    });
    const store = new PrismaRuleSetStore(db.prisma);
    expect((await store.applied('conn-1'))?.status).toBe('APPLIED');
    expect((await store.draft('conn-1'))?.status).toBe('DRAFT');
    expect(db.calls[0].args.where).toEqual({
      connection_id: 'conn-1',
      status: 'APPLIED',
    });
    expect(db.calls[1].args.where).toEqual({
      connection_id: 'conn-1',
      status: 'DRAFT',
    });

    // An unknown status word is never usable.
    expect((await store.byVersion('conn-1', 1))?.status).toBe('DISCARDED');
    expect(db.calls[2].args.where).toEqual({
      connection_id_version: { connection_id: 'conn-1', version: 1 },
    });
    expect(await store.byVersion('conn-1', 0)).toBeNull();
    expect(await store.byVersion('conn-1', 1.5)).toBeNull();

    const history = await store.history('conn-1', 30);
    expect(history.map((r) => r.version)).toEqual([2, 1]);
    const read = db.of('supplierPriceRuleSet', 'findMany')[0].args;
    expect(read.where).toEqual({ connection_id: 'conn-1' });
    expect(read.orderBy).toEqual({ version: 'desc' });
    expect(read.take).toBe(30);
  });
});

describe('PrismaRuleSetStore.saveDraft', () => {
  it('first save: version 1 as a draft', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': () => null,
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.create': (args: { data: object }) => ({
        ...stored(1),
        ...args.data,
      }),
    });
    const row = await new PrismaRuleSetStore(db.prisma).saveDraft(save());
    expect(db.transactions()).toBe(1);
    expect(row.version).toBe(1);
    expect(row.status).toBe('DRAFT');
    const create = db.of('supplierPriceRuleSet', 'create')[0].args;
    expect(create.data).toEqual({
      connection_id: 'conn-1',
      store_id: 'store-1',
      version: 1,
      status: 'DRAFT',
      rules: ruleSet(),
      fingerprint: FP,
      note: 'December rate',
      created_by: 'user-1',
    });
  });

  it('an unfrozen draft is replaced in place: same version, no new row', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': () => ({
        id: 'set-4',
        frozen_at: null,
      }),
      'supplierPriceRuleSet.updateMany': () => ({ count: 1 }),
      'supplierPriceRuleSet.findUniqueOrThrow': () => stored(4),
    });
    const changed = ruleSet();
    changed.rules[0].fx_rate = '11.60';
    const row = await new PrismaRuleSetStore(db.prisma).saveDraft(
      save({ rule_set: changed, note: null }),
    );
    expect(row.version).toBe(4);
    expect(names(db)).toEqual([
      'supplierPriceRuleSet.findFirst',
      'supplierPriceRuleSet.updateMany',
      'supplierPriceRuleSet.findUniqueOrThrow',
    ]);
    // Only while it is still an unfrozen draft.
    expect(db.calls[1].args).toEqual({
      where: { id: 'set-4', status: 'DRAFT', frozen_at: null },
      data: {
        rules: changed,
        fingerprint: FP,
        note: null,
        created_by: 'user-1',
      },
    });
  });

  it('a draft a run froze is discarded and version N+1 is created', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': (_a: unknown, nth: number) =>
        nth === 0 ? { id: 'set-4', frozen_at: AT } : { version: 7 },
      'supplierPriceRuleSet.updateMany': () => ({ count: 1 }),
      'supplierPriceRuleSet.create': (args: { data: object }) => ({
        ...stored(8),
        ...args.data,
      }),
    });
    const row = await new PrismaRuleSetStore(db.prisma).saveDraft(save());
    expect(row.version).toBe(8);
    expect(names(db)).toEqual([
      'supplierPriceRuleSet.findFirst',
      'supplierPriceRuleSet.updateMany',
      'supplierPriceRuleSet.findFirst',
      'supplierPriceRuleSet.create',
    ]);
    expect(db.calls[1].args).toEqual({
      where: { connection_id: 'conn-1', status: 'DRAFT' },
      data: { status: 'DISCARDED' },
    });
    // The next version is one above the highest of the connection.
    expect(db.calls[2].args.orderBy).toEqual({ version: 'desc' });
  });

  it('a run froze the draft between the read and the write: a new version, not an edit', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': (_a: unknown, nth: number) =>
        nth === 0 ? { id: 'set-4', frozen_at: null } : { version: 4 },
      // The in-place edit matched nothing; the discard matched the draft.
      'supplierPriceRuleSet.updateMany': (_a: unknown, nth: number) => ({
        count: nth === 0 ? 0 : 1,
      }),
      'supplierPriceRuleSet.create': (args: { data: object }) => ({
        ...stored(5),
        ...args.data,
      }),
    });
    const row = await new PrismaRuleSetStore(db.prisma).saveDraft(save());
    expect(row.version).toBe(5);
    expect(db.of('supplierPriceRuleSet', 'create')).toHaveLength(1);
  });

  it('two saves at once: the one the unique index refuses starts again', async () => {
    let creates = 0;
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': () => null,
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.create': (args: { data: object }) => {
        creates += 1;
        if (creates === 1) throw uniqueViolation();
        return { ...stored(1), ...args.data };
      },
    });
    const row = await new PrismaRuleSetStore(db.prisma).saveDraft(save());
    expect(row.version).toBe(1);
    expect(db.transactions()).toBe(2);
  });

  it('gives up after three tries, and passes any other error on', async () => {
    const handlers: Handlers = {
      'supplierPriceRuleSet.findFirst': () => null,
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.create': () => {
        throw uniqueViolation();
      },
    };
    const db = fakePrisma(handlers);
    await expect(
      new PrismaRuleSetStore(db.prisma).saveDraft(save()),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(db.transactions()).toBe(3);

    const other = fakePrisma({
      ...handlers,
      'supplierPriceRuleSet.create': () => {
        throw new Error('down');
      },
    });
    await expect(
      new PrismaRuleSetStore(other.prisma).saveDraft(save()),
    ).rejects.toThrow('down');
    expect(other.transactions()).toBe(1);
  });

  it('refuses a fingerprint that is not one, and cuts a long note', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': () => null,
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.create': (args: { data: object }) => ({
        ...stored(1),
        ...args.data,
      }),
    });
    const store = new PrismaRuleSetStore(db.prisma);
    await expect(store.saveDraft(save({ fingerprint: 'abc' }))).rejects.toThrow(
      TypeError,
    );
    expect(db.calls).toHaveLength(0);
    await store.saveDraft(save({ note: 'x'.repeat(500) }));
    expect(
      db.of('supplierPriceRuleSet', 'create')[0].args.data.note,
    ).toHaveLength(200);
  });
});

describe('PrismaRuleSetStore: discard, freeze, markApplied', () => {
  it('discardDraft: DRAFT -> DISCARDED; false without a draft', async () => {
    const yes = fakePrisma({
      'supplierPriceRuleSet.updateMany': () => ({ count: 1 }),
    });
    expect(
      await new PrismaRuleSetStore(yes.prisma).discardDraft('conn-1'),
    ).toBe(true);
    expect(yes.calls[0].args).toEqual({
      where: { connection_id: 'conn-1', status: 'DRAFT' },
      data: { status: 'DISCARDED' },
    });
    const no = fakePrisma({
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
    });
    expect(await new PrismaRuleSetStore(no.prisma).discardDraft('conn-1')).toBe(
      false,
    );
  });

  it('freeze sets the time once; a frozen set keeps it; a missing version is an error', async () => {
    const first = fakePrisma({
      'supplierPriceRuleSet.updateMany': () => ({ count: 1 }),
    });
    await new PrismaRuleSetStore(first.prisma).freeze('conn-1', 3);
    expect(first.calls).toHaveLength(1);
    expect(first.calls[0].args.where).toEqual({
      connection_id: 'conn-1',
      version: 3,
      frozen_at: null,
    });
    expect(first.calls[0].args.data.frozen_at).toBeInstanceOf(Date);

    const again = fakePrisma({
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.findUnique': () => ({ id: 'set-3' }),
    });
    await expect(
      new PrismaRuleSetStore(again.prisma).freeze('conn-1', 3),
    ).resolves.toBeUndefined();

    const missing = fakePrisma({
      'supplierPriceRuleSet.updateMany': () => ({ count: 0 }),
      'supplierPriceRuleSet.findUnique': () => null,
    });
    await expect(
      new PrismaRuleSetStore(missing.prisma).freeze('conn-1', 9),
    ).rejects.toBeInstanceOf(RuleSetMissingError);
    await expect(
      new PrismaRuleSetStore(missing.prisma).freeze('conn-1', -1),
    ).rejects.toBeInstanceOf(RuleSetMissingError);
  });

  it('markApplied: claim check, then the old applied set is superseded BEFORE this one is applied', async () => {
    const db = fakePrisma({
      'supplierSyncRun.updateMany': () => ({ count: 1 }),
      'supplierPriceRuleSet.findUnique': () => ({
        id: 'set-3',
        status: 'DRAFT',
        frozen_at: AT,
      }),
      'supplierPriceRuleSet.updateMany': () => ({ count: 1 }),
    });
    await new PrismaRuleSetStore(db.prisma).markApplied(SCOPE, 3);
    expect(db.transactions()).toBe(1);
    expect(names(db)).toEqual([
      'supplierSyncRun.updateMany',
      'supplierPriceRuleSet.findUnique',
      'supplierPriceRuleSet.updateMany',
      'supplierPriceRuleSet.updateMany',
    ]);
    expect(db.calls[0].args.where).toEqual({
      id: SCOPE.run_id,
      connection_id: SCOPE.connection_id,
      status: 'RUNNING',
      claimed_by: SCOPE.owner,
    });
    expect(db.calls[2].args).toEqual({
      where: {
        connection_id: SCOPE.connection_id,
        status: 'APPLIED',
        id: { not: 'set-3' },
      },
      data: { status: 'SUPERSEDED' },
    });
    expect(db.calls[3].args).toEqual({
      where: { id: 'set-3', connection_id: SCOPE.connection_id },
      data: {
        status: 'APPLIED',
        applied_at: expect.any(Date),
        applied_run_id: SCOPE.run_id,
        // The time a run first referenced it is kept.
        frozen_at: AT,
      },
    });
  });

  it('markApplied is a no-op for the applied set, refuses a lost run and a missing version', async () => {
    const same = fakePrisma({
      'supplierSyncRun.updateMany': () => ({ count: 1 }),
      'supplierPriceRuleSet.findUnique': () => ({
        id: 'set-3',
        status: 'APPLIED',
        frozen_at: AT,
      }),
    });
    await new PrismaRuleSetStore(same.prisma).markApplied(SCOPE, 3);
    expect(same.of('supplierPriceRuleSet', 'updateMany')).toHaveLength(0);

    const lost = fakePrisma({
      'supplierSyncRun.updateMany': () => ({ count: 0 }),
    });
    await expect(
      new PrismaRuleSetStore(lost.prisma).markApplied(SCOPE, 3),
    ).rejects.toBeInstanceOf(ApplyRunLostError);
    expect(lost.of('supplierPriceRuleSet')).toHaveLength(0);

    const missing = fakePrisma({
      'supplierSyncRun.updateMany': () => ({ count: 1 }),
      'supplierPriceRuleSet.findUnique': () => null,
    });
    await expect(
      new PrismaRuleSetStore(missing.prisma).markApplied(SCOPE, 3),
    ).rejects.toBeInstanceOf(RuleSetMissingError);
  });
});

describe('PrismaRuleSetStore.unfinishedVersion', () => {
  it('before the first apply: the newest version variants were priced with', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': (_a: unknown, nth: number) =>
        nth === 0 ? null : { version: 2 },
      'supplierVariant.groupBy': () => [
        { sale_rule_version: 2 },
        { sale_rule_version: 1 },
      ],
    });
    expect(
      await new PrismaRuleSetStore(db.prisma).unfinishedVersion('conn-1'),
    ).toBe(2);
    expect(db.of('supplierVariant', 'groupBy')[0].args.where).toEqual({
      connection_id: 'conn-1',
      sale_rule_version: { not: null },
    });
    expect(db.calls[2].args.where).toEqual({
      connection_id: 'conn-1',
      version: { in: [2, 1] },
      status: { not: 'APPLIED' },
    });
  });

  it('after an apply: only versions priced with AFTER the applied set was marked count', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': (_a: unknown, nth: number) =>
        nth === 0 ? { version: 3, applied_at: AT } : { version: 4 },
      'supplierVariant.groupBy': () => [{ sale_rule_version: 4 }],
    });
    expect(
      await new PrismaRuleSetStore(db.prisma).unfinishedVersion('conn-1'),
    ).toBe(4);
    expect(db.of('supplierVariant', 'groupBy')[0].args.where).toEqual({
      connection_id: 'conn-1',
      sale_rule_version: { not: 3 },
      sale_at: { gt: AT },
    });
  });

  it('null when every variant was priced with the applied set', async () => {
    const db = fakePrisma({
      'supplierPriceRuleSet.findFirst': () => ({ version: 3, applied_at: AT }),
      'supplierVariant.groupBy': () => [],
    });
    expect(
      await new PrismaRuleSetStore(db.prisma).unfinishedVersion('conn-1'),
    ).toBeNull();
    expect(db.calls).toHaveLength(2);
  });
});
