import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { bandRoundStep } from '@multi-stores/core/quote-bands';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { ConnectorCapabilities } from '../connectors/supplier-connector';
import type {
  DecidePendingAnswer,
  DecidePendingDto,
  DiscardDraftAnswer,
  ModelPriceQueryDto,
  ModelPriceView,
  PendingPricesAnswer,
  PendingQueryDto,
  PriceRulesAnswer,
  ReleaseModelAnswer,
  SaveRuleSetAnswer,
  SaveRuleSetDto,
} from '../dto/prices.dto';
import { RULE_SET_VERSION_MAX } from '../dto/run.dto';
import { SupplierRunsService } from '../runs/supplier-runs.service';
import {
  ACTIVE_RUN_STATUSES,
  MODEL_CODE_MAX,
} from '../supplier-sync.constants';
import { resolveConfig, type ConnectionRow } from '../supplier-sync.views';
import {
  DEFAULT_RULE_SET,
  PENDING_DECISIONS,
  PENDING_PAGE_LIMIT_DEFAULT,
  PENDING_PAGE_LIMIT_MAX,
  PENDING_STATUSES,
  PRICE_BASE_CURRENCY,
  RULE_HISTORY_LIMIT,
  RULE_SET_VERSION,
  RULE_SET_WARNING_CODES,
  SUPPLIER_SKU_MAX,
  type PendingDecision,
  type PendingStatus,
  type PriceRouteErrorCode,
  type RepriceRefusalCode,
  type RuleSetWarningCode,
} from './pricing.constants';
import {
  ModelPricePreviewer,
  PendingPriceStore,
  readModelPriceState,
  RuleSetStore,
  type RuleSet,
  type RuleSetIssue,
  type RuleSetRow,
} from './pricing.types';
import { releasedModelPriceState } from './price-planner';
import { parseRuleSet, ruleSetFingerprint, validateRuleSet } from './rule-set';
import {
  StoreCurrencyReader,
  type StorePriceFacts,
} from './store-currency.reader';
import {
  toModelPriceView,
  toPendingView,
  toRuleSetView,
  type ShopBefore,
} from './supplier-prices.views';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_ALL = /[\u0000-\u001f\u007f]/g;
/** Canonical decimal text: digits, optionally a dot and digits. */
const DECIMAL_TEXT = /^\d+(\.\d+)?$/;
const VERSION_TEXT = /^[1-9]\d{0,6}$/;

/**
 * Two decimal texts name the same number ("11.05" and "11.050"). Text only:
 * no float is made of a rate. Anything that is not canonical decimal text is
 * equal to nothing.
 */
function sameDecimal(a: string, b: string): boolean {
  if (!DECIMAL_TEXT.test(a) || !DECIMAL_TEXT.test(b)) return false;
  const norm = (t: string) => {
    const [int, frac = ''] = t.split('.');
    return `${int.replace(/^0+(?=\d)/, '')}.${frac.replace(/0+$/, '')}`;
  };
  return norm(a) === norm(b);
}

/** A stored sale price as decimal text with two places. */
const moneyText = (v: Prisma.Decimal | number | string): string =>
  new Prisma.Decimal(v).toFixed(2);

const ruleKey = (r: {
  currency: string;
  scope: string;
  scope_ref?: string | null;
}): string =>
  `${String(r.currency).toUpperCase()}|${r.scope}|${r.scope_ref ?? ''}`;

interface Connected {
  row: ConnectionRow;
  caps: ConnectorCapabilities;
}

/**
 * The price screen (PHASE3-DESIGN section 12): the rule sets, the pending
 * list, the per-model look-up and the release of a manual mark.
 *
 * What the live API does here: it saves and reads the app's OWN rows (rule
 * sets, pending decisions, the manual mark of a ledger model) and computes
 * one model's before / after on demand, which is a read. It never writes a
 * price: sale prices are written by the runner process only, in a REPRICE
 * run this service does not start. The two shop reads of the look-up are
 * bounded by a product id and the store's own creator. No work at load.
 *
 * No answer holds a supplier base, a cost or a price detail, and no error
 * text names a value that was sent.
 */
@Injectable()
export class SupplierPricesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
    private readonly runs: SupplierRunsService,
    private readonly storeCurrency: StoreCurrencyReader,
    private readonly ruleSets: RuleSetStore,
    private readonly pendingPrices: PendingPriceStore,
    private readonly previewer: ModelPricePreviewer,
  ) {}

  // -- Refusals ----------------------------------------------------------------

  private refused(
    status: HttpStatus,
    code: PriceRouteErrorCode | RepriceRefusalCode,
    message: string,
    extra: Record<string, unknown> = {},
  ): HttpException {
    return new HttpException({ code, message, ...extra }, status);
  }

  private rulesInvalid(issues: RuleSetIssue[]): HttpException {
    return this.refused(
      HttpStatus.BAD_REQUEST,
      'PRICE_RULES_INVALID',
      'The price rules are not valid',
      // Code and field only: never the value sent.
      { issues: issues.map((i) => ({ code: i.code, path: i.path })) },
    );
  }

  private modelNotFound(): HttpException {
    return this.refused(
      HttpStatus.NOT_FOUND,
      'SUPPLIER_MODEL_NOT_FOUND',
      'Supplier model not found',
    );
  }

  private ruleSetMissing(): HttpException {
    return this.refused(
      HttpStatus.NOT_FOUND,
      'PRICE_RULE_SET_MISSING',
      'No such version of the price rules',
    );
  }

  // -- Shared reads ------------------------------------------------------------

  /** The store's connection and its connector, or null before one is saved. */
  private async connected(storeId: string): Promise<Connected | null> {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    return row && connector ? { row, caps: connector.capabilities() } : null;
  }

  private async connectedOrThrow(storeId: string): Promise<Connected> {
    const found = await this.connected(storeId);
    if (!found) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_NOT_VERIFIED',
        'Set up the supplier connection first',
      );
    }
    return found;
  }

  /**
   * A change of the rules, of a pending decision or of a manual mark needs
   * the connection to be quiet: a run plans from these rows, and what the
   * owner confirmed on a preview must be what the run writes.
   */
  private async assertNoActiveRun(connectionId: string): Promise<void> {
    const active = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
        status: { in: ACTIVE_RUN_STATUSES },
      },
    });
    if (active > 0) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_RUN_ACTIVE',
        'A run of this connection is queued or running: wait until it has ended',
      );
    }
  }

  private async storeFactsOrThrow(storeId: string): Promise<StorePriceFacts> {
    const facts = await this.storeCurrency.read(storeId);
    // The guard resolved the store a moment ago: a missing row is a race.
    if (!facts) throw this.modelNotFound();
    return facts;
  }

  private view(row: RuleSetRow, now: Date) {
    return toRuleSetView(row, parseRuleSet(row.rules), now);
  }

  private bandSteps(sets: (RuleSet | null)[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const set of sets) {
      for (const rule of set?.rules ?? []) {
        // A step of the band table as text ("1", "0.05"): shown, not computed with.
        out[rule.currency] = String(bandRoundStep(rule.currency));
      }
    }
    return out;
  }

  // -- GET /prices/rules -------------------------------------------------------

  async rules(storeId: string): Promise<PriceRulesAnswer> {
    const found = await this.connected(storeId);
    const facts = await this.storeCurrency.read(storeId);
    const store_currency = facts?.currency ?? PRICE_BASE_CURRENCY;
    const defaults = structuredClone(DEFAULT_RULE_SET) as RuleSet;
    if (!found) {
      return {
        store_currency,
        applied: null,
        draft: null,
        defaults,
        band_steps: this.bandSteps([defaults]),
        unfinished_version: null,
        pending_count: 0,
        history: [],
      };
    }
    const id = found.row.id;
    const [applied, draft, history, unfinished, counts] = await Promise.all([
      this.ruleSets.applied(id),
      this.ruleSets.draft(id),
      // One more than shown: the draft may be among the newest rows.
      this.ruleSets.history(id, RULE_HISTORY_LIMIT + 1),
      this.ruleSets.unfinishedVersion(id),
      this.pendingPrices.counts(id),
    ]);
    const now = new Date();
    const appliedView = applied ? this.view(applied, now) : null;
    const draftView = draft ? this.view(draft, now) : null;
    return {
      store_currency,
      applied: appliedView,
      draft: draftView,
      defaults,
      band_steps: this.bandSteps([
        defaults,
        appliedView?.rules ?? null,
        draftView?.rules ?? null,
      ]),
      unfinished_version: unfinished,
      pending_count: counts.PENDING ?? 0,
      history: history
        .filter((r) => r.status !== 'DRAFT')
        .slice(0, RULE_HISTORY_LIMIT)
        .map((r) => this.view(r, now)),
    };
  }

  // -- PUT /prices/rules/draft -------------------------------------------------

  /**
   * The day of each rate. A day the screen sent is kept as sent (the
   * validator judges it). Without one: the day the same rule carries in the
   * applied set, else in the current draft, when its rate is unchanged;
   * otherwise today. A rule in the base currency has no rate to date.
   */
  private stampFxDays(
    dto: SaveRuleSetDto,
    baseCurrency: string,
    earlier: (RuleSet | null)[],
    today: string,
  ): Record<string, unknown>[] {
    return dto.rules.map((rule) => {
      let day: string | null = rule.fx_set_at ?? null;
      if (day === null && ruleKey(rule).split('|')[0] !== baseCurrency) {
        for (const set of earlier) {
          const was = set?.rules.find((r) => ruleKey(r) === ruleKey(rule));
          if (was && was.fx_set_at && sameDecimal(was.fx_rate, rule.fx_rate)) {
            day = was.fx_set_at;
            break;
          }
        }
        day ??= today;
      }
      return {
        currency: rule.currency,
        scope: rule.scope,
        scope_ref: rule.scope_ref ?? null,
        multiplier: rule.multiplier,
        fx_rate: rule.fx_rate,
        round_step: rule.round_step,
        round_mode: rule.round_mode,
        fx_set_at: day,
      };
    });
  }

  private async saveValidated(
    userId: string,
    storeId: string,
    connectionId: string,
    raw: unknown,
    context: { store_currency: string; applied: RuleSet | null },
    note: string | null,
    /** Null: every warning counts as confirmed (a copy of a saved set). */
    confirm: string[] | null,
  ): Promise<SaveRuleSetAnswer> {
    const checked = validateRuleSet(raw, context);
    if (!checked.ok) throw this.rulesInvalid(checked.issues);
    const known = RULE_SET_WARNING_CODES as readonly string[];
    const warnings = checked.warnings.filter((w) => known.includes(w));
    const open =
      confirm === null ? [] : warnings.filter((w) => !confirm.includes(w));
    if (open.length > 0) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_RULES_CONFIRM_REQUIRED',
        'The price rules need a confirmation before they are saved',
        { warnings: open satisfies RuleSetWarningCode[] },
      );
    }
    const row = await this.ruleSets.saveDraft({
      connection_id: connectionId,
      store_id: storeId,
      rule_set: checked.rule_set,
      fingerprint: ruleSetFingerprint(checked.rule_set),
      note,
      user_id: userId,
    });
    return { draft: this.view(row, new Date()), confirmed: warnings };
  }

  /** Validates and saves the draft. Prices nothing: a preview and an apply follow. */
  async saveDraft(
    userId: string,
    storeId: string,
    dto: SaveRuleSetDto,
  ): Promise<SaveRuleSetAnswer> {
    const { row } = await this.connectedOrThrow(storeId);
    await this.assertNoActiveRun(row.id);
    const facts = await this.storeFactsOrThrow(storeId);
    const [appliedRow, draftRow] = await Promise.all([
      this.ruleSets.applied(row.id),
      this.ruleSets.draft(row.id),
    ]);
    const applied = appliedRow ? parseRuleSet(appliedRow.rules) : null;
    const draft = draftRow ? parseRuleSet(draftRow.rules) : null;
    const baseCurrency =
      typeof dto.base_currency === 'string'
        ? dto.base_currency
        : PRICE_BASE_CURRENCY;
    const raw = {
      v: RULE_SET_VERSION,
      base_currency: baseCurrency,
      rules: this.stampFxDays(
        dto,
        baseCurrency.toUpperCase(),
        [applied, draft],
        new Date().toISOString().slice(0, 10),
      ),
      policy: {
        zero_price: dto.policy?.zero_price,
        manual_prices: dto.policy?.manual_prices,
        update_mode: dto.policy?.update_mode,
        hold_pct: dto.policy?.hold_pct,
        allow_below_cost: dto.policy?.allow_below_cost,
        fx_reminder_days: dto.policy?.fx_reminder_days,
      },
    };
    const note =
      typeof dto.note === 'string'
        ? dto.note.replace(CONTROL_CHARS_ALL, ' ').trim() || null
        : null;
    return this.saveValidated(
      userId,
      storeId,
      row.id,
      raw,
      { store_currency: facts.currency, applied },
      note,
      Array.isArray(dto.confirm) ? dto.confirm : [],
    );
  }

  // -- DELETE /prices/rules/draft ----------------------------------------------

  async discardDraft(storeId: string): Promise<DiscardDraftAnswer> {
    const { row } = await this.connectedOrThrow(storeId);
    await this.assertNoActiveRun(row.id);
    if (!(await this.ruleSets.discardDraft(row.id))) {
      throw this.refused(
        HttpStatus.NOT_FOUND,
        'PRICE_DRAFT_MISSING',
        'There is no draft of the price rules',
      );
    }
    return { discarded: true };
  }

  // -- POST /prices/rules/:version/copy ----------------------------------------

  /**
   * "Use again": an earlier set becomes the draft. It is validated again as
   * a new save (the store or the band steps may have moved since). Its
   * warnings need no second confirmation: the set was saved and confirmed
   * once, and nothing is priced before a preview and an apply.
   */
  async copy(
    userId: string,
    storeId: string,
    version: string,
  ): Promise<SaveRuleSetAnswer> {
    const { row } = await this.connectedOrThrow(storeId);
    const n = VERSION_TEXT.test(version) ? Number(version) : 0;
    if (n < 1 || n > RULE_SET_VERSION_MAX) throw this.ruleSetMissing();
    await this.assertNoActiveRun(row.id);
    const source = await this.ruleSets.byVersion(row.id, n);
    if (!source) throw this.ruleSetMissing();
    const rules = parseRuleSet(source.rules);
    if (!rules) {
      throw this.rulesInvalid([{ code: 'RULE_SET_SHAPE', path: 'rules' }]);
    }
    const facts = await this.storeFactsOrThrow(storeId);
    const appliedRow = await this.ruleSets.applied(row.id);
    return this.saveValidated(
      userId,
      storeId,
      row.id,
      rules,
      {
        store_currency: facts.currency,
        applied: appliedRow ? parseRuleSet(appliedRow.rules) : null,
      },
      source.note,
      null,
    );
  }

  // -- GET /prices/models/:code ------------------------------------------------

  private modelCode(code: string): string {
    const trimmed = typeof code === 'string' ? code.trim() : '';
    if (
      !trimmed ||
      trimmed.length > MODEL_CODE_MAX ||
      CONTROL_CHARS.test(trimmed)
    ) {
      throw this.modelNotFound();
    }
    return trimmed;
  }

  /** What the shop holds for one product of the store's own creator. */
  private async shopBefore(
    productId: string,
    creatorId: string,
  ): Promise<ShopBefore | null> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, creator_id: creatorId },
      select: { id: true, base_price: true },
    });
    if (!product) return null;
    const variants = await this.prisma.productVariant.findMany({
      where: { product_id: product.id },
      select: { id: true, is_active: true },
    });
    return {
      base_price: moneyText(product.base_price),
      active: new Map(variants.map((v) => [v.id, v.is_active])),
    };
  }

  /**
   * Before / after of every variant of one model under a rule set: the
   * named version, else the draft, else the applied set. A read; nothing is
   * written and no run is queued.
   */
  async modelPrice(
    storeId: string,
    code: string,
    query: ModelPriceQueryDto,
  ): Promise<ModelPriceView> {
    const { row, caps } = await this.connectedOrThrow(storeId);
    const supplierCode = this.modelCode(code);
    const set =
      query.version !== undefined
        ? await this.ruleSets.byVersion(row.id, query.version)
        : ((await this.ruleSets.draft(row.id)) ??
          (await this.ruleSets.applied(row.id)));
    if (!set) throw this.ruleSetMissing();
    const rules = parseRuleSet(set.rules);
    if (!rules) {
      throw this.rulesInvalid([{ code: 'RULE_SET_SHAPE', path: 'rules' }]);
    }
    const facts = await this.storeFactsOrThrow(storeId);
    if (
      !rules.rules.some(
        (r) => r.currency === facts.currency && r.scope === 'GLOBAL',
      )
    ) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_STORE_CURRENCY',
        "The price rules hold no rule for the store's currency",
      );
    }
    const ledger = await this.runs.qualifiedLedgerRead(row.id, caps);
    if (!ledger) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_LEDGER_NOT_QUALIFIED',
        "The stored supplier data is not a complete read of the supplier's real system from the last 48 hours: read the catalogue again first",
      );
    }
    const plan = await this.previewer.previewModel({
      connection_id: row.id,
      store_id: storeId,
      creator_id: facts.creator_id,
      supplier_code: supplierCode,
      rule_set: rules,
      rule_version: set.version,
      store_currency: facts.currency,
      ledger_run_id: ledger.id,
      exclude_outlet: !resolveConfig(row.config, caps).include_outlet,
    });
    if (!plan) throw this.modelNotFound();
    const shop = plan.product_id
      ? await this.shopBefore(plan.product_id, facts.creator_id)
      : null;
    return toModelPriceView(plan, shop, set.version, facts.currency);
  }

  // -- POST /prices/models/:code/release ---------------------------------------

  /**
   * "Use the rule price again": clears the MANUAL mark of a model. A model
   * is manual when its stored state carries the mark or when the last price
   * run left it as MANUAL. The API edits the app's own ledger row only: the
   * state becomes the planner's "released" state, under which the next
   * REPRICE run compares nothing and writes the rule prices.
   */
  async release(storeId: string, code: string): Promise<ReleaseModelAnswer> {
    const { row } = await this.connectedOrThrow(storeId);
    const supplierCode = this.modelCode(code);
    await this.assertNoActiveRun(row.id);
    const where = {
      connection_id: row.id,
      store_id: storeId,
      supplier_code: supplierCode,
    };
    const model = await this.prisma.supplierModel.findFirst({
      where,
      select: { id: true, price_state: true, price_action: true },
    });
    if (!model) throw this.modelNotFound();
    const state = readModelPriceState(model.price_state);
    if (!state?.manual && model.price_action !== 'MANUAL') {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_MODEL_NOT_MANUAL',
        'This model carries no manual price',
      );
    }
    await this.prisma.supplierModel.updateMany({
      where: { ...where, id: model.id },
      data: {
        price_state: releasedModelPriceState(
          state,
        ) as unknown as Prisma.InputJsonValue,
        // No longer "left as manual": the next run decides anew.
        price_action: null,
      },
    });
    return { code: supplierCode, released: true };
  }

  // -- GET /prices/pending -----------------------------------------------------

  private pendingInvalid(field: string): HttpException {
    return this.refused(
      HttpStatus.BAD_REQUEST,
      'PRICE_PENDING_INVALID',
      // The field only, never the value sent.
      `Invalid pending request: ${field}`,
      { field },
    );
  }

  async pending(
    storeId: string,
    query: PendingQueryDto,
  ): Promise<PendingPricesAnswer> {
    const status = query.status?.trim() || 'PENDING';
    if (!(PENDING_STATUSES as readonly string[]).includes(status)) {
      throw this.pendingInvalid('status');
    }
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(
      PENDING_PAGE_LIMIT_MAX,
      Math.max(1, query.limit ?? PENDING_PAGE_LIMIT_DEFAULT),
    );
    const by_status: Record<string, number> = Object.fromEntries(
      PENDING_STATUSES.map((s) => [s, 0]),
    );
    const found = await this.connected(storeId);
    if (!found) return { items: [], total: 0, page, limit, by_status };
    const [list, counts] = await Promise.all([
      this.pendingPrices.list({
        connection_id: found.row.id,
        status: status as PendingStatus,
        page,
        limit,
      }),
      this.pendingPrices.counts(found.row.id),
    ]);
    for (const s of PENDING_STATUSES) by_status[s] = counts[s] ?? 0;
    return {
      items: list.rows.map(toPendingView),
      total: list.total,
      page,
      limit,
      by_status,
    };
  }

  // -- POST /prices/pending/decide ---------------------------------------------

  /**
   * Approves or rejects waiting price changes of the store's own connection.
   * Nothing is priced here: an approved change is written by the next
   * REPRICE run.
   */
  async decide(
    userId: string,
    storeId: string,
    dto: DecidePendingDto,
  ): Promise<DecidePendingAnswer> {
    if (!(PENDING_DECISIONS as readonly string[]).includes(dto.decision)) {
      throw this.pendingInvalid('decision');
    }
    let skus: string[] | 'all';
    if (dto.skus === 'all') {
      skus = 'all';
    } else {
      if (
        !Array.isArray(dto.skus) ||
        dto.skus.length === 0 ||
        dto.skus.some(
          (s) =>
            typeof s !== 'string' ||
            s.trim() === '' ||
            s.length > SUPPLIER_SKU_MAX ||
            CONTROL_CHARS.test(s),
        )
      ) {
        throw this.pendingInvalid('skus');
      }
      skus = [...new Set(dto.skus.map((s) => s.trim()))];
    }
    const { row } = await this.connectedOrThrow(storeId);
    await this.assertNoActiveRun(row.id);
    const changed = await this.pendingPrices.decide({
      // The connection of the store in the JWT: no other store's row matches.
      connection_id: row.id,
      skus,
      decision: dto.decision as PendingDecision,
      user_id: userId,
    });
    if (changed === 0) {
      throw this.refused(
        HttpStatus.NOT_FOUND,
        'PRICE_PENDING_NOT_FOUND',
        'No waiting price change matched',
      );
    }
    return { changed };
  }
}
