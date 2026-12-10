import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  DecidePendingDto,
  ModelPriceQueryDto,
  PendingQueryDto,
  SaveRuleSetDto,
} from './dto/prices.dto';
import { StartRunDto } from './dto/run.dto';
import { PRISMA_GLOBAL_OMIT } from '../../prisma/prisma.service';
import {
  DEFAULT_REPRICE_OPTIONS,
  MAX_ACCEPT_CODES,
  MAX_WRITE_PAUSE_MS,
  RUN_KINDS,
  resolveRepriceOptions,
  storedRepriceQueued,
} from './supplier-sync.constants';
import {
  CONFIRMABLE_PRICE_GUARD_CODES,
  DEFAULT_RULE_SET,
  HARD_PRICE_GUARD_CODES,
  MODEL_PRICE_ACTIONS,
  PENDING_DECIDE_MAX_SKUS,
  PRICE_ACTIONS,
  PRICE_GUARD_CODES,
  PRICE_ISSUE_CODES,
  PRICE_ISSUE_LEVEL,
  REPRICE_BATCH_MODELS,
  REPRICE_REFUSAL_CODES,
  RULE_SET_ISSUE_CODES,
  RULE_SET_WARNING_CODES,
  SALE_STATES,
} from './pricing/pricing.constants';
import {
  EMPTY_MODEL_PRICE_STATE,
  NoMarketPriceWriter,
  VARIANT_CHANGES,
  readModelPriceState,
} from './pricing/pricing.types';

// The contracts of phase 3, part 0 (PHASE3-DESIGN 18): the lenient readers,
// the constants every part compares with, the request shapes and the
// migration file. No database.

const errorsOf = async (cls: new () => object, body: object) =>
  validate(plainToInstance(cls, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
    // What the application's pipe does: no value in the answer.
    validationError: { target: false, value: false },
  });

const DIGEST = 'a'.repeat(64);

describe('REPRICE run options', () => {
  it('knows two run kinds', () => {
    expect(RUN_KINDS).toEqual(['IMPORT', 'REPRICE']);
  });

  it('fills every default and never widens a selection by accident', () => {
    expect(resolveRepriceOptions(undefined)).toEqual(DEFAULT_REPRICE_OPTIONS);
    expect(resolveRepriceOptions(null)).toEqual(DEFAULT_REPRICE_OPTIONS);
    expect(resolveRepriceOptions([])).toEqual(DEFAULT_REPRICE_OPTIONS);
    expect(resolveRepriceOptions('x')).toEqual(DEFAULT_REPRICE_OPTIONS);
    expect(DEFAULT_REPRICE_OPTIONS).toEqual({
      rule_set_version: null,
      model_codes: null,
      origin: null,
      trigger: 'manual',
      approve_held: false,
      confirm_digest: null,
      accept: [],
    });
  });

  it('reads stored options as they were stored', () => {
    expect(
      resolveRepriceOptions({
        rule_set_version: 4,
        model_codes: [' CA6554 ', 'CA6554', 'BE7205'],
        origin: 'stamina',
        trigger: 'supplier_change',
        approve_held: true,
        confirm_digest: DIGEST,
        accept: ['GUARD_MEDIAN_JUMP', 'GUARD_EXTREME', 'GUARD_EXTREME'],
        // Options of the import are not options of a price run.
        source: 'ledger',
        publish: 'when_ready',
      }),
    ).toEqual({
      rule_set_version: 4,
      model_codes: ['CA6554', 'BE7205'],
      origin: 'stamina',
      trigger: 'supplier_change',
      approve_held: true,
      confirm_digest: DIGEST,
      accept: ['GUARD_EXTREME', 'GUARD_MEDIAN_JUMP'],
    });
  });

  it('drops every value it does not know', () => {
    const o = resolveRepriceOptions({
      rule_set_version: '4',
      model_codes: 'CA6554',
      origin: 'other',
      trigger: 'nightly',
      approve_held: 'yes',
      confirm_digest: 'A'.repeat(64),
      accept: [1, '', 'x'.repeat(49), 'GUARD_EXTREME'],
    });
    expect(o).toEqual({
      ...DEFAULT_REPRICE_OPTIONS,
      accept: ['GUARD_EXTREME'],
    });
    for (const version of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
      expect(
        resolveRepriceOptions({ rule_set_version: version }).rule_set_version,
      ).toBeNull();
    }
    for (const digest of ['', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
      expect(
        resolveRepriceOptions({ confirm_digest: digest }).confirm_digest,
      ).toBeNull();
    }
    expect(
      resolveRepriceOptions({
        accept: Array.from({ length: 20 }, (_, i) => `G${i}`),
      }).accept,
    ).toHaveLength(MAX_ACCEPT_CODES);
  });

  const QUEUED = {
    rule_set_version: 3,
    rule_set_fingerprint: 'f'.repeat(64),
    store_currency: 'sek',
    ledger_run_id: 'run-1',
    include_outlet: false,
    write_pause_ms: 250,
    shapes_source: 'verified',
    dry_run_id: 'run-0',
  };

  it('reads the queued record of a price run', () => {
    expect(storedRepriceQueued({ queued: QUEUED })).toEqual({
      ...QUEUED,
      store_currency: 'SEK',
    });
    expect(
      storedRepriceQueued({
        queued: {
          ...QUEUED,
          write_pause_ms: 999_999,
          shapes_source: undefined,
          dry_run_id: undefined,
        },
      }),
    ).toEqual({
      ...QUEUED,
      store_currency: 'SEK',
      write_pause_ms: MAX_WRITE_PAUSE_MS,
      shapes_source: 'documented',
      dry_run_id: null,
    });
  });

  it('answers null when a key the run needs is missing', () => {
    expect(storedRepriceQueued(null)).toBeNull();
    expect(storedRepriceQueued({})).toBeNull();
    expect(storedRepriceQueued({ queued: [] })).toBeNull();
    for (const key of [
      'rule_set_version',
      'rule_set_fingerprint',
      'store_currency',
      'ledger_run_id',
      'include_outlet',
    ]) {
      const queued: Record<string, unknown> = { ...QUEUED };
      delete queued[key];
      expect(storedRepriceQueued({ queued })).toBeNull();
    }
    expect(
      storedRepriceQueued({ queued: { ...QUEUED, rule_set_version: 0 } }),
    ).toBeNull();
    expect(
      storedRepriceQueued({ queued: { ...QUEUED, rule_set_version: '3' } }),
    ).toBeNull();
  });
});

describe('request shapes', () => {
  it('accepts a REPRICE run with its options, in both modes', async () => {
    expect(
      await errorsOf(StartRunDto, { kind: 'REPRICE', mode: 'DRY_RUN' }),
    ).toEqual([]);
    expect(
      await errorsOf(StartRunDto, {
        kind: 'REPRICE',
        mode: 'APPLY',
        options: {
          rule_set_version: 2,
          model_codes: ['CA6554'],
          origin: 'roly',
          trigger: 'rule_change',
          approve_held: true,
          confirm_digest: DIGEST,
          accept: ['GUARD_MEDIAN_JUMP'],
        },
      }),
    ).toEqual([]);
  });

  it('refuses another kind and unbounded REPRICE options', async () => {
    const bad: object[] = [
      { kind: 'CATALOG', mode: 'APPLY' },
      { kind: 'reprice', mode: 'APPLY' },
      { mode: 'APPLY' },
      { kind: 'REPRICE', mode: 'APPLY', options: { rule_set_version: 0 } },
      { kind: 'REPRICE', mode: 'APPLY', options: { rule_set_version: 1.5 } },
      { kind: 'REPRICE', mode: 'APPLY', options: { rule_set_version: '2' } },
      {
        kind: 'REPRICE',
        mode: 'APPLY',
        options: { rule_set_version: 1_000_001 },
      },
      { kind: 'REPRICE', mode: 'APPLY', options: { trigger: 5 } },
      { kind: 'REPRICE', mode: 'APPLY', options: { trigger: 't'.repeat(17) } },
      { kind: 'REPRICE', mode: 'APPLY', options: { approve_held: 'yes' } },
      {
        kind: 'REPRICE',
        mode: 'APPLY',
        options: { confirm_digest: 'a'.repeat(65) },
      },
      { kind: 'REPRICE', mode: 'APPLY', options: { confirm_digest: 5 } },
      { kind: 'REPRICE', mode: 'APPLY', options: { accept: 'GUARD_EXTREME' } },
      { kind: 'REPRICE', mode: 'APPLY', options: { accept: [5] } },
      {
        kind: 'REPRICE',
        mode: 'APPLY',
        options: { accept: ['x'.repeat(49)] },
      },
      {
        kind: 'REPRICE',
        mode: 'APPLY',
        options: { accept: Array.from({ length: 9 }, (_, i) => `G${i}`) },
      },
      // Nothing of the write side can be chosen by the request.
      { kind: 'REPRICE', mode: 'APPLY', options: { creator_id: 'x' } },
      { kind: 'REPRICE', mode: 'APPLY', options: { store_currency: 'EUR' } },
      { kind: 'REPRICE', mode: 'APPLY', options: { queued: {} } },
    ];
    for (const body of bad) {
      expect((await errorsOf(StartRunDto, body)).length).toBeGreaterThan(0);
    }
  });

  const RULE = {
    currency: 'SEK',
    scope: 'GLOBAL',
    scope_ref: null,
    multiplier: '2',
    fx_rate: '11.05',
    round_step: '1',
    round_mode: 'up',
    fx_set_at: '2026-12-08',
  };
  const POLICY = {
    zero_price: 'hide',
    manual_prices: 'keep',
    update_mode: 'manual',
    hold_pct: 15,
    allow_below_cost: false,
    fx_reminder_days: 90,
  };

  it('accepts the default rule set as a save body', async () => {
    expect(
      await errorsOf(SaveRuleSetDto, {
        base_currency: DEFAULT_RULE_SET.base_currency,
        rules: DEFAULT_RULE_SET.rules,
        policy: DEFAULT_RULE_SET.policy,
      }),
    ).toEqual([]);
    expect(
      await errorsOf(SaveRuleSetDto, {
        rules: [RULE, { ...RULE, scope: 'ORIGIN', scope_ref: 'stamina' }],
        policy: POLICY,
        note: 'New rate',
        confirm: ['FX_RANGE'],
      }),
    ).toEqual([]);
  });

  it('refuses a save body of the wrong shape, without the value', async () => {
    const SECRET = 'value-that-must-not-echo';
    const bad: object[] = [
      {},
      { rules: [], policy: POLICY },
      { rules: [RULE] },
      { rules: [RULE], policy: 'x' },
      { rules: [RULE], policy: null },
      { rules: [5], policy: POLICY },
      { rules: 'x', policy: POLICY },
      { rules: Array.from({ length: 13 }, () => RULE), policy: POLICY },
      { rules: [{ ...RULE, multiplier: 2 }], policy: POLICY },
      { rules: [{ ...RULE, fx_rate: '1'.repeat(17) }], policy: POLICY },
      { rules: [{ ...RULE, currency: 'SEKK' }], policy: POLICY },
      { rules: [{ ...RULE, rate: '1' }], policy: POLICY },
      { rules: [RULE], policy: { ...POLICY, hold_pct: '15' } },
      { rules: [RULE], policy: { ...POLICY, hold_pct: 1.5 } },
      { rules: [RULE], policy: { ...POLICY, allow_below_cost: 'no' } },
      { rules: [RULE], policy: { ...POLICY, margin: 1 } },
      { rules: [RULE], policy: POLICY, note: 'n'.repeat(201) },
      { rules: [RULE], policy: POLICY, confirm: 'BELOW_ONE' },
      { rules: [RULE], policy: POLICY, store_id: 'x' },
      { rules: [{ ...RULE, round_mode: SECRET }], policy: POLICY },
    ];
    for (const body of bad) {
      const errors = await errorsOf(SaveRuleSetDto, body);
      expect(errors.length).toBeGreaterThan(0);
      expect(JSON.stringify(errors)).not.toContain(SECRET);
    }
  });

  it('bounds the pending list and the model look-up', async () => {
    expect(await errorsOf(PendingQueryDto, {})).toEqual([]);
    expect(
      await errorsOf(PendingQueryDto, {
        status: 'PENDING',
        page: '2',
        limit: '100',
      }),
    ).toEqual([]);
    for (const body of [
      { status: 's'.repeat(13) },
      { page: '0' },
      { page: '100001' },
      { limit: '101' },
      { limit: 'x' },
      { sku: 'x' },
    ]) {
      expect((await errorsOf(PendingQueryDto, body)).length).toBeGreaterThan(0);
    }
    expect(await errorsOf(ModelPriceQueryDto, {})).toEqual([]);
    expect(await errorsOf(ModelPriceQueryDto, { version: '3' })).toEqual([]);
    for (const body of [{ version: '0' }, { version: 'x' }, { code: 'x' }]) {
      expect((await errorsOf(ModelPriceQueryDto, body)).length).toBeGreaterThan(
        0,
      );
    }
  });

  it("takes 'all' or a bounded list of item codes for a decision", async () => {
    for (const body of [
      { skus: 'all', decision: 'approve' },
      { skus: ['CA65540101'], decision: 'reject' },
      {
        skus: Array.from(
          { length: PENDING_DECIDE_MAX_SKUS },
          (_, i) => `S${i}`,
        ),
        decision: 'approve',
      },
    ]) {
      expect(await errorsOf(DecidePendingDto, body)).toEqual([]);
    }
    const SECRET = 'value-that-must-not-echo';
    for (const body of [
      { decision: 'approve' },
      { skus: 'ALL', decision: 'approve' },
      { skus: SECRET, decision: 'approve' },
      { skus: [], decision: 'approve' },
      { skus: [5], decision: 'approve' },
      { skus: [''], decision: 'approve' },
      { skus: ['x'.repeat(65)], decision: 'approve' },
      {
        skus: Array.from(
          { length: PENDING_DECIDE_MAX_SKUS + 1 },
          (_, i) => `S${i}`,
        ),
        decision: 'approve',
      },
      { skus: 'all' },
      { skus: 'all', decision: 5 },
      { skus: 'all', decision: 'd'.repeat(9) },
      { skus: 'all', decision: 'approve', store_id: 'x' },
    ]) {
      const errors = await errorsOf(DecidePendingDto, body);
      expect(errors.length).toBeGreaterThan(0);
      expect(JSON.stringify(errors)).not.toContain(SECRET);
    }
  });
});

describe('price constants', () => {
  it('has the owner rule as the default set', () => {
    expect(DEFAULT_RULE_SET).toEqual({
      v: 1,
      base_currency: 'EUR',
      rules: [
        {
          currency: 'SEK',
          scope: 'GLOBAL',
          scope_ref: null,
          multiplier: '2',
          fx_rate: '11.05',
          round_step: '1',
          round_mode: 'up',
          fx_set_at: null,
        },
        {
          currency: 'EUR',
          scope: 'GLOBAL',
          scope_ref: null,
          multiplier: '2.5',
          fx_rate: '1',
          round_step: '0.05',
          round_mode: 'up',
          fx_set_at: null,
        },
      ],
      policy: {
        zero_price: 'hide',
        manual_prices: 'keep',
        update_mode: 'manual',
        hold_pct: 15,
        allow_below_cost: false,
        fx_reminder_days: 90,
      },
    });
  });

  it('keeps the code lists distinct and each value inside its column', () => {
    const lists: [string, readonly string[], number][] = [
      ['sale_state', SALE_STATES, 12],
      ['price_action', PRICE_ACTIONS, 12],
      ['issue code', PRICE_ISSUE_CODES, 48],
      ['guard code', PRICE_GUARD_CODES, 48],
      ['refusal', REPRICE_REFUSAL_CODES, 48],
      ['rule issue', RULE_SET_ISSUE_CODES, 48],
      ['rule warning', RULE_SET_WARNING_CODES, 24],
      ['variant change', VARIANT_CHANGES, 16],
    ];
    for (const [name, list, max] of lists) {
      expect([name, new Set(list).size]).toEqual([name, list.length]);
      for (const value of list) {
        expect([name, value, value.length <= max]).toEqual([name, value, true]);
      }
    }
    expect(PRICE_ACTIONS).toEqual([...MODEL_PRICE_ACTIONS, 'ERROR']);
    expect(REPRICE_BATCH_MODELS).toBe(25);
  });

  it('stores every issue code with a level, and every guard as an error', () => {
    expect(Object.keys(PRICE_ISSUE_LEVEL).sort()).toEqual(
      [...PRICE_ISSUE_CODES].sort(),
    );
    for (const code of PRICE_GUARD_CODES) {
      expect(PRICE_ISSUE_CODES).toContain(code);
      expect([code, PRICE_ISSUE_LEVEL[code]]).toEqual([code, 'ERROR']);
    }
    expect(PRICE_GUARD_CODES).toEqual([
      ...HARD_PRICE_GUARD_CODES,
      ...CONFIRMABLE_PRICE_GUARD_CODES,
    ]);
    // A hard guard can never be accepted.
    for (const code of HARD_PRICE_GUARD_CODES) {
      expect(CONFIRMABLE_PRICE_GUARD_CODES as readonly string[]).not.toContain(
        code,
      );
    }
  });
});

describe('SupplierModel.price_state', () => {
  it('reads what was stored', () => {
    const stored = {
      v: 1,
      rule_version: 3,
      base_price: '76.00',
      manual: { at: '2026-12-09T10:00:00.000Z', run_id: 'run-1' },
      zero_guard: {
        at: '2026-12-09T11:00:00.000Z',
        run_id: 'run-2',
        status_before: 'PUBLISHED',
      },
    };
    expect(readModelPriceState(stored)).toEqual(stored);
    expect(readModelPriceState({ ...EMPTY_MODEL_PRICE_STATE })).toEqual(
      EMPTY_MODEL_PRICE_STATE,
    );
    // A manual mark set by the release route's opposite has no run.
    expect(
      readModelPriceState({ v: 1, manual: { at: '2026-12-09' } })?.manual,
    ).toEqual({ at: '2026-12-09', run_id: null });
  });

  it('is lenient: an unreadable value is null, an unreadable part is dropped', () => {
    for (const raw of [null, undefined, 'x', 5, [], {}, { v: 2 }]) {
      expect(readModelPriceState(raw)).toBeNull();
    }
    expect(
      readModelPriceState({
        v: 1,
        rule_version: '3',
        base_price: 76,
        manual: { run_id: 'run-1' },
        zero_guard: { at: 'x', run_id: 'run-2', status_before: 'GONE' },
      }),
    ).toEqual(EMPTY_MODEL_PRICE_STATE);
    // A price is two-place decimal text, never zero-padded garbage or a float.
    for (const price of ['76', '76.0', '76.000', '-76.00', '7e1', ' 76.00']) {
      expect(
        readModelPriceState({ v: 1, base_price: price })?.base_price,
      ).toBeNull();
    }
    expect(readModelPriceState({ v: 1, rule_version: 0 })?.rule_version).toBe(
      null,
    );
  });
});

describe('ports', () => {
  it('binds a market price writer that writes nothing', async () => {
    await expect(new NoMarketPriceWriter().write()).resolves.toBe(0);
  });

  it('keeps the two new private columns out of every default read', () => {
    expect(PRISMA_GLOBAL_OMIT.supplierVariant).toEqual({
      cost_amount: true,
      price_base_amount: true,
      price_detail: true,
      sale_base_amount: true,
    });
    expect(PRISMA_GLOBAL_OMIT.supplierPendingPrice).toEqual({
      base_amount: true,
    });
  });
});

describe('migration 20261217120000_supplier_sync_prices', () => {
  const sql = readFileSync(
    join(
      __dirname,
      '../../../prisma/migrations/20261217120000_supplier_sync_prices/migration.sql',
    ),
    'utf8',
  );
  const statements = sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  it('starts with a lock timeout and is additive only', () => {
    expect(statements[0]).toBe("SET lock_timeout = '5s'");
    for (const statement of statements.slice(1)) {
      expect(statement).toMatch(
        /^(ALTER TABLE "[A-Za-z]+" ADD (COLUMN|CONSTRAINT) |CREATE TABLE |CREATE (UNIQUE )?INDEX )/,
      );
      // 'ON DELETE CASCADE' of the two foreign keys is the only DELETE word.
      expect(statement).not.toMatch(
        /\b(DROP|TRUNCATE|RENAME|INSERT)\b|ALTER COLUMN|ALTER TYPE|CREATE TYPE/,
      );
      expect(statement).not.toMatch(/^(UPDATE|DELETE)\b/);
    }
  });

  it('names only tables of this app', () => {
    const tables = new Set<string>();
    for (const statement of statements) {
      for (const m of statement.matchAll(
        /(?:TABLE|ON|REFERENCES) "([A-Za-z]+)"/g,
      )) {
        tables.add(m[1]);
      }
    }
    expect([...tables].sort()).toEqual([
      'SupplierConnection',
      'SupplierModel',
      'SupplierPendingPrice',
      'SupplierPriceRuleSet',
      'SupplierVariant',
    ]);
    // The only foreign keys point at the app's own connection table.
    const references = [...sql.matchAll(/REFERENCES "([A-Za-z]+)"/g)].map(
      (m) => m[1],
    );
    expect(references).toEqual(['SupplierConnection', 'SupplierConnection']);
  });

  it('adds every column to an existing table as nullable, without a default', () => {
    const added = statements
      .filter((s) =>
        /^ALTER TABLE "Supplier(Model|Variant)" ADD COLUMN/.test(s),
      )
      .flatMap((s) => s.split('\n'));
    expect(added).toHaveLength(9);
    for (const line of added) {
      expect(line).not.toMatch(/NOT NULL|DEFAULT/);
    }
  });

  it('has one draft and one applied rule set per connection', () => {
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "SupplierPriceRuleSet_one_draft_per_connection" ON "SupplierPriceRuleSet"("connection_id") WHERE "status" = \'DRAFT\';',
    );
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "SupplierPriceRuleSet_one_applied_per_connection" ON "SupplierPriceRuleSet"("connection_id") WHERE "status" = \'APPLIED\';',
    );
  });

  it('carries a rollback that drops everything it creates', () => {
    const rollback = sql
      .split('\n')
      .filter((line) => line.startsWith('--'))
      .join('\n');
    for (const name of [
      'SupplierPriceRuleSet_one_applied_per_connection',
      'SupplierPriceRuleSet_one_draft_per_connection',
      'DROP TABLE IF EXISTS "SupplierPendingPrice"',
      'DROP TABLE IF EXISTS "SupplierPriceRuleSet"',
    ]) {
      expect(rollback).toContain(name);
    }
    const columns = [...sql.matchAll(/ADD COLUMN "([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(columns).toHaveLength(9);
    for (const column of columns) {
      expect(rollback).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
  });
});
