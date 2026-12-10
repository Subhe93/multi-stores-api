import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { TX_MAX_WAIT_MS, TX_TIMEOUT_MS } from '../apply/apply.constants';
import { ApplyRunLostError, type WriteScope } from '../apply/apply.types';
import { pgSafeJson, pgSafeText } from '../connectors/normalize.util';
import {
  RULE_NOTE_MAX,
  RULE_SET_STATUSES,
  type RuleSetStatus,
} from './pricing.constants';
import { RuleSetStore, type RuleSet, type RuleSetRow } from './pricing.types';

/*
 * The rule sets of a connection (plans/namez-business/PHASE3-DESIGN.md,
 * sections 4.1 and 4.4): one row per saved set, versioned, immutable once a
 * run referenced it.
 *
 * Own table only (SupplierPriceRuleSet; the claim check of `markApplied`
 * and the "apply not finished" question read two more of the app's own
 * tables). Every statement is bounded by the connection. The table has two
 * partial unique indexes: at most one DRAFT and at most one APPLIED row per
 * connection; the order of the writes below respects them.
 *
 * `rules` is stored as handed in: the caller validated it. It is the
 * owner's own margin rule, so it is returned to the dashboard only and
 * never written to a log or an error text.
 */

const ROW_SELECT = {
  id: true,
  connection_id: true,
  store_id: true,
  version: true,
  status: true,
  rules: true,
  fingerprint: true,
  note: true,
  created_by: true,
  created_at: true,
  updated_at: true,
  frozen_at: true,
  applied_at: true,
  applied_run_id: true,
} satisfies Prisma.SupplierPriceRuleSetSelect;

type StoredRow = Prisma.SupplierPriceRuleSetGetPayload<{
  select: typeof ROW_SELECT;
}>;

/** The version asked for does not exist for the connection. */
export class RuleSetMissingError extends Error {
  constructor() {
    super('The rule set version does not exist for this connection');
    this.name = 'RuleSetMissingError';
  }
}

const FINGERPRINT = /^[0-9a-f]{64}$/;
/** A second save of the same connection at the same moment: tried again. */
const SAVE_ATTEMPTS = 3;

const isUniqueViolation = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

function toRow(r: StoredRow): RuleSetRow {
  return {
    ...r,
    status: (RULE_SET_STATUSES as readonly string[]).includes(r.status)
      ? (r.status as RuleSetStatus)
      : // An unknown word is never treated as usable.
        'DISCARDED',
  };
}

const isVersion = (v: number): boolean => Number.isSafeInteger(v) && v > 0;

@Injectable()
export class PrismaRuleSetStore extends RuleSetStore {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async applied(connectionId: string): Promise<RuleSetRow | null> {
    const row = await this.prisma.supplierPriceRuleSet.findFirst({
      where: { connection_id: connectionId, status: 'APPLIED' },
      select: ROW_SELECT,
      orderBy: { version: 'desc' },
    });
    return row ? toRow(row) : null;
  }

  async draft(connectionId: string): Promise<RuleSetRow | null> {
    const row = await this.prisma.supplierPriceRuleSet.findFirst({
      where: { connection_id: connectionId, status: 'DRAFT' },
      select: ROW_SELECT,
      orderBy: { version: 'desc' },
    });
    return row ? toRow(row) : null;
  }

  async byVersion(
    connectionId: string,
    version: number,
  ): Promise<RuleSetRow | null> {
    if (!isVersion(version)) return null;
    const row = await this.prisma.supplierPriceRuleSet.findUnique({
      where: {
        connection_id_version: { connection_id: connectionId, version },
      },
      select: ROW_SELECT,
    });
    return row ? toRow(row) : null;
  }

  async history(connectionId: string, limit: number): Promise<RuleSetRow[]> {
    const take = Math.max(1, Math.min(500, Math.floor(limit) || 1));
    const rows = await this.prisma.supplierPriceRuleSet.findMany({
      where: { connection_id: connectionId },
      select: ROW_SELECT,
      orderBy: { version: 'desc' },
      take,
    });
    return rows.map(toRow);
  }

  async saveDraft(input: {
    connection_id: string;
    store_id: string;
    rule_set: RuleSet;
    fingerprint: string;
    note: string | null;
    user_id: string | null;
  }): Promise<RuleSetRow> {
    if (!FINGERPRINT.test(input.fingerprint)) {
      throw new TypeError('The fingerprint of a rule set is 64 hex characters');
    }
    const rules = pgSafeJson(
      input.rule_set,
    ) as unknown as Prisma.InputJsonValue;
    const note =
      input.note === null
        ? null
        : pgSafeText(input.note).slice(0, RULE_NOTE_MAX) || null;

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const draft = await tx.supplierPriceRuleSet.findFirst({
            where: { connection_id: input.connection_id, status: 'DRAFT' },
            select: { id: true, frozen_at: true },
          });
          if (draft && draft.frozen_at === null) {
            // Replaced in place, and only while it is still an unfrozen
            // draft: a run that froze it in between wins.
            const res = await tx.supplierPriceRuleSet.updateMany({
              where: { id: draft.id, status: 'DRAFT', frozen_at: null },
              data: {
                rules,
                fingerprint: input.fingerprint,
                note,
                created_by: input.user_id,
              },
            });
            if (res.count === 1) {
              const row = await tx.supplierPriceRuleSet.findUniqueOrThrow({
                where: { id: draft.id },
                select: ROW_SELECT,
              });
              return toRow(row);
            }
          }
          // A draft a run referenced is history: it is never edited again.
          await tx.supplierPriceRuleSet.updateMany({
            where: { connection_id: input.connection_id, status: 'DRAFT' },
            data: { status: 'DISCARDED' },
          });
          const last = await tx.supplierPriceRuleSet.findFirst({
            where: { connection_id: input.connection_id },
            select: { version: true },
            orderBy: { version: 'desc' },
          });
          const row = await tx.supplierPriceRuleSet.create({
            data: {
              connection_id: input.connection_id,
              store_id: input.store_id,
              version: (last?.version ?? 0) + 1,
              status: 'DRAFT',
              rules,
              fingerprint: input.fingerprint,
              note,
              created_by: input.user_id,
            },
            select: ROW_SELECT,
          });
          return toRow(row);
        });
      } catch (err) {
        // Two saves at once: the unique indexes let one through; the other
        // starts again and then replaces that draft in place.
        if (isUniqueViolation(err) && attempt < SAVE_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  async discardDraft(connectionId: string): Promise<boolean> {
    const res = await this.prisma.supplierPriceRuleSet.updateMany({
      where: { connection_id: connectionId, status: 'DRAFT' },
      data: { status: 'DISCARDED' },
    });
    return res.count > 0;
  }

  async freeze(connectionId: string, version: number): Promise<void> {
    if (!isVersion(version)) throw new RuleSetMissingError();
    // Once: a set that is already frozen keeps its first time.
    const res = await this.prisma.supplierPriceRuleSet.updateMany({
      where: { connection_id: connectionId, version, frozen_at: null },
      data: { frozen_at: new Date() },
    });
    if (res.count === 1) return;
    const row = await this.prisma.supplierPriceRuleSet.findUnique({
      where: {
        connection_id_version: { connection_id: connectionId, version },
      },
      select: { id: true },
    });
    if (!row) throw new RuleSetMissingError();
  }

  async markApplied(scope: WriteScope, version: number): Promise<void> {
    if (!isVersion(version)) throw new RuleSetMissingError();
    // The model transactions' limits (apply/tx.ts), not Prisma's 2 s / 5 s
    // defaults: the last step of a run must not fail on a busy database.
    await this.prisma.$transaction(
      async (tx) => {
        // The claim check of every writing transaction of a run: a runner
        // that lost the run marks nothing. It also locks the run row until
        // the commit.
        const claim = await tx.supplierSyncRun.updateMany({
          where: {
            id: scope.run_id,
            connection_id: scope.connection_id,
            status: 'RUNNING',
            claimed_by: scope.owner,
          },
          data: { heartbeat_at: new Date() },
        });
        if (claim.count !== 1) throw new ApplyRunLostError();

        const row = await tx.supplierPriceRuleSet.findUnique({
          where: {
            connection_id_version: {
              connection_id: scope.connection_id,
              version,
            },
          },
          select: { id: true, status: true, frozen_at: true },
        });
        if (!row) throw new RuleSetMissingError();
        if (row.status === 'APPLIED') return;

        const now = new Date();
        // First the set applied before, then this one: the table allows one
        // APPLIED row per connection at any moment.
        await tx.supplierPriceRuleSet.updateMany({
          where: {
            connection_id: scope.connection_id,
            status: 'APPLIED',
            id: { not: row.id },
          },
          data: { status: 'SUPERSEDED' },
        });
        await tx.supplierPriceRuleSet.updateMany({
          where: { id: row.id, connection_id: scope.connection_id },
          data: {
            status: 'APPLIED',
            applied_at: now,
            applied_run_id: scope.run_id,
            frozen_at: row.frozen_at ?? now,
          },
        });
      },
      { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS },
    );
  }

  async unfinishedVersion(connectionId: string): Promise<number | null> {
    const applied = await this.prisma.supplierPriceRuleSet.findFirst({
      where: { connection_id: connectionId, status: 'APPLIED' },
      select: { version: true, applied_at: true },
      orderBy: { version: 'desc' },
    });
    // Versions ledger variants were priced with after the applied set was
    // marked (an apply marks its set only when it reaches the end). Before
    // the first apply: every version a variant was priced with.
    const used = await this.prisma.supplierVariant.groupBy({
      by: ['sale_rule_version'],
      where: {
        connection_id: connectionId,
        sale_rule_version:
          applied === null ? { not: null } : { not: applied.version },
        ...(applied?.applied_at ? { sale_at: { gt: applied.applied_at } } : {}),
      },
      orderBy: { sale_rule_version: 'desc' },
    });
    const versions = used
      .map((u) => u.sale_rule_version)
      .filter((v): v is number => typeof v === 'number');
    if (!versions.length) return null;
    const row = await this.prisma.supplierPriceRuleSet.findFirst({
      where: {
        connection_id: connectionId,
        version: { in: versions },
        status: { not: 'APPLIED' },
      },
      select: { version: true },
      orderBy: { version: 'desc' },
    });
    return row?.version ?? null;
  }
}
