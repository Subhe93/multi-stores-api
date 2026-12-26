import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  PRODUCT_SEARCH_MAX_IDS,
  type ProductSearchAnswer,
  type ProductSearchMeta,
  type ProductSearchPort,
  type ProductSearchRequest,
} from '../../common/ports/product-search.port';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  buildVocabulary,
  expandQuery,
  QUERY_WORK_BUDGET,
  type Vocabulary,
} from './search-fuzzy';
import {
  rankCandidates,
  type CandidateRow,
  type SearchMode,
} from './search-rank';
import { planQuery, type QueryPlan } from './search-text';
import { SMART_SEARCH_APP_KEY } from './smart-search-settings';

/** Candidate documents read for one query (title hits first). */
export const CANDIDATE_ROW_CAP = 6000;
/** A match that takes longer answers null (the caller searches as before). */
export const MATCH_TIMEOUT_MS = 2500;
/**
 * The database cancels the candidate statement after this long (SET LOCAL
 * statement_timeout, below MATCH_TIMEOUT_MS), so a match that was given up
 * on does not keep a pool connection busy.
 */
export const CANDIDATE_STATEMENT_TIMEOUT_MS = 2000;
/** Longest the candidate read waits for a pool connection. */
export const CANDIDATE_MAX_WAIT_MS = 1000;
/**
 * A query that timed out or failed answers null for this long without
 * being computed again (the caller runs the title search meanwhile).
 */
export const FAILED_MATCH_COOL_DOWN_MS = 30_000;
const COOL_DOWN_ENTRIES = 200;
/** Vocabularies kept in memory (one per store, least recently used out). */
export const VOCAB_CACHE_STORES = 4;
/** Answers kept in memory, and the ids they may hold together. */
export const ANSWER_CACHE_ENTRIES = 300;
export const ANSWER_CACHE_MAX_IDS = 60_000;
/**
 * Matches computed side by side, per process. One more answers null (the
 * caller runs the title search): the candidate rows and the scoring of a
 * query are held in memory, and the server is small.
 */
export const MAX_CONCURRENT_MATCHES = 2;
/**
 * Expansion work (units of search-fuzzy.ts) the process spends per second,
 * over every store: ten queries that each use their whole budget. The
 * expansion is synchronous, so without this a flood of long, never repeated
 * queries would keep the event loop busy for every store's requests. Past
 * it a query answers null until the second is over.
 */
export const PROCESS_WORK_PER_SECOND = 10 * QUERY_WORK_BUDGET;
const WORK_WINDOW_MS = 1000;
/** At most one "busy" warning per this long. */
const BUSY_LOG_EVERY_MS = 60_000;
/** The state row of a store is re-read at most this often. */
const STATE_TTL_MS = 5000;
const STATE_CACHE_ENTRIES = 500;

interface IndexState {
  ready: boolean;
  version: number;
  expiresAt: number;
}

/**
 * What a query matched, without the words shown to the shopper: those are
 * written per request from the spelling that request typed ("röd" and
 * "rod" share one cached match).
 */
interface MatchResult {
  ids: string[];
  customIds: string[];
  rank: ReadonlyMap<string, number>;
  capped: boolean;
  mode: SearchMode;
  /** Per query word: the store's spelling of its correction, or null. */
  corrections: (string | null)[];
  tokenMatched: boolean[];
}

interface CachedAnswer {
  answer: MatchResult | null;
  size: number;
}

const BUSY = Symbol('BUSY');

/** Answer of matchDetailed (see there). */
export interface MatchDetail {
  answer: ProductSearchAnswer | null;
  reason: 'ok' | 'no-match' | 'unavailable';
  version: number;
}

/** Storage the match needs; a seam so the service is testable without a database. */
export interface SearchMatchStore {
  /** `{ status, doc_version }` of the store's index, or null without a row. */
  state(
    storeId: string,
  ): Promise<{ status: string; doc_version: number } | null>;
  /** Vocabulary of ONE store. */
  terms(storeId: string): Promise<
    {
      term: string;
      doc_count: number;
      in_title: boolean;
      /** The store's spelling of the term ('' or absent: like the term). */
      display?: string | null;
    }[]
  >;
  /** Candidate documents of ONE store holding any of the terms / codes. */
  candidates(input: CandidateQuery): Promise<CandidateRow[]>;
}

export interface CandidateQuery {
  storeId: string;
  kinds: string[];
  terms: string[];
  codes: string[];
  limit: number;
}

const textArray = (values: string[]) => Prisma.sql`${values}::text[]`;

/**
 * The one statement that reads search documents for a query. Always
 * `store_id = $storeId`: no other store's row can be a candidate. Per row it
 * returns which of the wanted terms each field holds, never the fields
 * themselves, so the answer stays small whatever the description length.
 */
export function candidateSql(input: CandidateQuery): Prisma.Sql {
  const terms = textArray(input.terms);
  const codes = textArray(input.codes);
  return Prisma.sql`
    SELECT d.kind, d.ref_id, d.locale, d.title_norm,
      ARRAY(SELECT t FROM unnest(d.title_tokens) AS t WHERE t = ANY(${terms})) AS title_hit,
      ARRAY(SELECT t FROM unnest(d.key_tokens) AS t WHERE t = ANY(${terms})) AS key_hit,
      ARRAY(SELECT t FROM unnest(d.body_tokens) AS t WHERE t = ANY(${terms})) AS body_hit,
      ARRAY(SELECT t FROM unnest(d.codes) AS t WHERE t = ANY(${codes})) AS code_hit
    FROM "StoreSearchDoc" d
    WHERE d.store_id = ${input.storeId}
      AND d.kind = ANY(${textArray(input.kinds)})
      AND (d.title_tokens && ${terms} OR d.key_tokens && ${terms} OR d.body_tokens && ${terms} OR d.codes && ${codes})
    ORDER BY (d.title_tokens && ${terms} OR d.codes && ${codes}) DESC, (d.key_tokens && ${terms}) DESC, d.ref_id ASC
    LIMIT ${input.limit}`;
}

/**
 * Read side of the smart_search app: implements PRODUCT_SEARCH_PORT (plans/
 * smart-search/PLAN.md, "query path"). (store, locale, text) becomes a
 * ranked list of product ids of that store:
 *
 *   1. the text is folded and split, stop / noise words dropped;
 *   2. every word is expanded against the vocabulary of THIS store, held in
 *      memory (exact, prefix, compound part, typo correction);
 *   3. one SQL statement, filtered by store_id, returns the documents that
 *      hold any expansion term and which terms each field holds;
 *   4. the documents are scored and reduced to one row per product, with
 *      the relaxation tiers of search-rank.ts.
 *
 * Read-only. Every failure, a missing or unfinished index and "nothing
 * matched" answer null, and the caller runs the search it ran before.
 *
 * Memory: at most VOCAB_CACHE_STORES vocabularies and ANSWER_CACHE_ENTRIES
 * answers (ANSWER_CACHE_MAX_IDS ids in total), per process.
 *
 * Database: the candidate statement runs under a statement_timeout of
 * CANDIDATE_STATEMENT_TIMEOUT_MS, and a query that timed out or failed is
 * not computed again for FAILED_MATCH_COOL_DOWN_MS.
 *
 * CPU: expanding the words runs on the event loop. It is bounded per query
 * (QUERY_WORK_BUDGET) and per process and second (PROCESS_WORK_PER_SECOND);
 * at most MAX_CONCURRENT_MATCHES queries are computed side by side and
 * identical queries in flight share one computation. Over a bound the
 * answer is null, as for any other failure. The answer key
 * holds doc_version, so a rebuild that changed something makes every older
 * answer unreachable, and page 2 of a list is ranked like page 1.
 */
@Injectable()
export class SearchMatchService implements ProductSearchPort {
  private readonly logger = new Logger(SearchMatchService.name);
  private readonly states = new Map<string, IndexState>();
  private readonly vocabularies = new Map<
    string,
    { version: number; vocab: Promise<Vocabulary> }
  >();
  private readonly answers = new Map<string, CachedAnswer>();
  private answerIds = 0;
  /** Computations in flight by answer key (identical queries share one). */
  private readonly inflight = new Map<
    string,
    Promise<MatchResult | null | typeof BUSY>
  >();
  /** Answer keys that timed out or failed lately -> when to try again. */
  private readonly coolDown = new Map<string, number>();
  private active = 0;
  private workWindowStart = 0;
  private workInWindow = 0;
  private busyLoggedAt = 0;
  /** Replaced in specs; the default reads the StoreSearch* tables. */
  private store: SearchMatchStore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
  ) {
    this.store = {
      state: (storeId) =>
        this.prisma.storeSearchState.findUnique({
          where: { store_id: storeId },
          select: { status: true, doc_version: true },
        }),
      terms: (storeId) =>
        this.prisma.storeSearchTerm.findMany({
          where: { store_id: storeId },
          select: {
            term: true,
            doc_count: true,
            in_title: true,
            display: true,
          },
        }),
      candidates: (input) =>
        this.prisma.$transaction(
          async (tx) => {
            // SET LOCAL through set_config (third argument: local to the
            // transaction), the form the repo uses for raw SQL budgets.
            await tx.$queryRaw`SELECT set_config('statement_timeout', ${`${CANDIDATE_STATEMENT_TIMEOUT_MS}ms`}, true) AS statement_timeout`;
            return tx.$queryRaw<CandidateRow[]>(candidateSql(input));
          },
          {
            timeout: CANDIDATE_STATEMENT_TIMEOUT_MS + 1000,
            maxWait: CANDIDATE_MAX_WAIT_MS,
          },
        ),
    };
  }

  /** Swaps the storage (specs only). */
  useStore(store: SearchMatchStore): void {
    this.store = store;
  }

  async match(
    request: ProductSearchRequest,
  ): Promise<ProductSearchAnswer | null> {
    return (await this.matchDetailed(request)).answer;
  }

  /**
   * `match`, with what a null answer means (stage 2 adds near results only
   * when the index really answered "nothing"):
   *   ok           an answer;
   *   no-match     the index answered and no product matched the words;
   *   unavailable  the index did not answer (app off, not READY, no usable
   *                word, busy, cooling down, timeout, error).
   * `version` is the doc_version the answer was computed on (0 when
   * unavailable). Never throws.
   */
  async matchDetailed(request: ProductSearchRequest): Promise<MatchDetail> {
    const unavailable: MatchDetail = {
      answer: null,
      reason: 'unavailable',
      version: 0,
    };
    try {
      const { storeId } = request;
      if (!storeId) return unavailable;
      const plan = planQuery(request.search, request.locale);
      if (!plan) return unavailable;
      if (!(await this.storeApps.isEnabled(storeId, SMART_SEARCH_APP_KEY))) {
        return unavailable;
      }
      const state = await this.stateOf(storeId);
      if (!state.ready) return unavailable;
      const detail = (result: MatchResult | null): MatchDetail => {
        const answer = answerOf(result, plan);
        return {
          answer,
          reason: answer ? 'ok' : 'no-match',
          version: state.version,
        };
      };

      const locale =
        typeof request.locale === 'string' ? request.locale.trim() : '';
      const includeCustom = request.includeCustom === true;
      const key = JSON.stringify([
        storeId,
        state.version,
        includeCustom ? 1 : 0,
        locale,
        plan.tokens,
        plan.codes,
      ]);
      const cached = this.answers.get(key);
      if (cached) {
        // Most recently used last.
        this.answers.delete(key);
        this.answers.set(key, cached);
        return detail(cached.answer);
      }

      // Identical queries in flight wait for one computation.
      let work = this.inflight.get(key);
      if (!work && this.cooling(key)) return unavailable;
      if (!work) {
        if (this.active >= MAX_CONCURRENT_MATCHES) {
          this.busy(storeId, 'too many searches at once');
          return unavailable;
        }
        this.active++;
        const started = this.compute(
          storeId,
          state.version,
          plan,
          locale,
          includeCustom,
        )
          .then((result) => {
            // BUSY is the state of this second, not an answer to keep.
            if (result !== BUSY) this.remember(key, result);
            return result;
          })
          .finally(() => {
            this.active--;
            if (this.inflight.get(key) === started) this.inflight.delete(key);
          });
        this.inflight.set(key, started);
        work = started;
      }
      let result: Awaited<typeof work> | typeof TIMED_OUT;
      try {
        result = await withTimeout(work, MATCH_TIMEOUT_MS);
      } catch (err) {
        this.cool(key);
        throw err;
      }
      if (result === TIMED_OUT) {
        this.cool(key);
        this.logger.warn(
          `Smart search of store ${storeId} took more than ${MATCH_TIMEOUT_MS} ms; answered by the title search`,
        );
        return unavailable;
      }
      if (result === BUSY) return unavailable;
      return detail(result);
    } catch (err) {
      this.logger.warn(
        `Smart search of store ${request?.storeId} failed; answered by the title search: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return unavailable;
    }
  }

  /**
   * The vocabulary of a store whose index answers (the one held in memory
   * for the matches), for the word completions of the suggest route. Null
   * when the app is not in effect, the index is not READY or the read
   * failed. Never throws.
   */
  async vocabulary(storeId: string): Promise<Vocabulary | null> {
    try {
      if (!storeId) return null;
      if (!(await this.storeApps.isEnabled(storeId, SMART_SEARCH_APP_KEY))) {
        return null;
      }
      const state = await this.stateOf(storeId);
      if (!state.ready) return null;
      return await this.vocabularyOf(storeId, state.version);
    } catch (err) {
      this.logger.warn(
        `Vocabulary of store ${storeId} not read: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private async compute(
    storeId: string,
    version: number,
    plan: QueryPlan,
    locale: string,
    includeCustom: boolean,
  ): Promise<MatchResult | null | typeof BUSY> {
    const vocab = await this.vocabularyOf(storeId, version);
    // Synchronous from here to the query: bounded per query and per second.
    const budget = { left: QUERY_WORK_BUDGET };
    if (!this.reserveWork(budget.left)) {
      this.busy(storeId, 'the search work of this second is used up');
      return BUSY;
    }
    const { expansions, spent } = expandQuery(plan.tokens, vocab, budget);
    this.workInWindow -= QUERY_WORK_BUDGET - spent;
    const terms = [
      ...new Set(expansions.flatMap((list) => list.map((e) => e.term))),
    ];
    const codes = [...new Set(plan.codes.flat())];
    if (!terms.length && !codes.length) return null;

    const rows = await this.store.candidates({
      storeId,
      kinds: includeCustom ? ['p', 'cp'] : ['p'],
      terms,
      codes,
      limit: CANDIDATE_ROW_CAP,
    });
    const ranked = rankCandidates(
      rows,
      plan,
      expansions,
      locale,
      PRODUCT_SEARCH_MAX_IDS,
    );
    if (!ranked || !ranked.products.length) return null;

    const ids: string[] = [];
    const customIds: string[] = [];
    const rank = new Map<string, number>();
    ranked.products.forEach((p, position) => {
      (p.kind === 'cp' ? customIds : ids).push(p.id);
      rank.set(p.id, position);
    });
    return {
      ids,
      customIds,
      rank,
      capped: ranked.capped,
      mode: ranked.mode,
      corrections: correctionsOf(ranked.corrections, vocab),
      tokenMatched: ranked.tokenMatched,
    };
  }

  /** True while a query that failed or timed out is not tried again. */
  private cooling(key: string): boolean {
    const until = this.coolDown.get(key);
    if (until === undefined) return false;
    const now = Date.now();
    // A clock that went backwards must not keep the entry for ever.
    if (until > now && until - now <= FAILED_MATCH_COOL_DOWN_MS) return true;
    this.coolDown.delete(key);
    return false;
  }

  private cool(key: string): void {
    this.coolDown.delete(key);
    while (this.coolDown.size >= COOL_DOWN_ENTRIES) {
      const oldest = this.coolDown.keys().next().value as string;
      this.coolDown.delete(oldest);
    }
    this.coolDown.set(key, Date.now() + FAILED_MATCH_COOL_DOWN_MS);
  }

  /**
   * Takes `units` of this second's expansion work; false when the second
   * has none left. The caller hands back what it did not use.
   */
  private reserveWork(units: number): boolean {
    const now = Date.now();
    if (
      now - this.workWindowStart >= WORK_WINDOW_MS ||
      now < this.workWindowStart
    ) {
      this.workWindowStart = now;
      this.workInWindow = 0;
    }
    if (this.workInWindow + units > PROCESS_WORK_PER_SECOND) return false;
    this.workInWindow += units;
    return true;
  }

  private busy(storeId: string, reason: string): void {
    const now = Date.now();
    if (
      now - this.busyLoggedAt < BUSY_LOG_EVERY_MS &&
      now >= this.busyLoggedAt
    ) {
      return;
    }
    this.busyLoggedAt = now;
    this.logger.warn(
      `Smart search is busy (${reason}); store ${storeId} and others are answered by the title search meanwhile`,
    );
  }

  private async stateOf(storeId: string): Promise<IndexState> {
    const now = Date.now();
    const cached = this.states.get(storeId);
    if (cached && cached.expiresAt > now) return cached;
    const row = await this.store.state(storeId);
    const state: IndexState = {
      ready: row?.status === 'READY',
      version: row?.doc_version ?? 0,
      expiresAt: now + STATE_TTL_MS,
    };
    if (this.states.size >= STATE_CACHE_ENTRIES) this.states.clear();
    this.states.set(storeId, state);
    return state;
  }

  /** Vocabulary of one store at one doc_version (loaded once, shared). */
  private vocabularyOf(storeId: string, version: number): Promise<Vocabulary> {
    const cached = this.vocabularies.get(storeId);
    if (cached && cached.version === version) {
      this.vocabularies.delete(storeId);
      this.vocabularies.set(storeId, cached);
      return cached.vocab;
    }
    const vocab = this.store.terms(storeId).then((rows) =>
      buildVocabulary(
        rows.map((r) => ({
          term: r.term,
          docCount: r.doc_count,
          inTitle: r.in_title,
          ...(r.display ? { display: r.display } : {}),
        })),
      ),
    );
    this.vocabularies.delete(storeId);
    this.vocabularies.set(storeId, { version, vocab });
    // A failed load must not stay cached.
    vocab.catch(() => {
      if (this.vocabularies.get(storeId)?.vocab === vocab) {
        this.vocabularies.delete(storeId);
      }
    });
    while (this.vocabularies.size > VOCAB_CACHE_STORES) {
      const oldest = this.vocabularies.keys().next().value as string;
      this.vocabularies.delete(oldest);
    }
    return vocab;
  }

  private remember(key: string, answer: MatchResult | null): void {
    const size = answer ? answer.ids.length + answer.customIds.length : 1;
    // Two identical requests may have computed the same answer side by side.
    this.answerIds -= this.answers.get(key)?.size ?? 0;
    this.answers.delete(key);
    this.answers.set(key, { answer, size });
    this.answerIds += size;
    while (
      this.answers.size > ANSWER_CACHE_ENTRIES ||
      this.answerIds > ANSWER_CACHE_MAX_IDS
    ) {
      const oldest = this.answers.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === key) break;
      this.answerIds -= this.answers.get(oldest)?.size ?? 0;
      this.answers.delete(oldest);
    }
  }
}

/**
 * The answer of one request from a (possibly shared) match. The id arrays
 * of a cached match are never handed out themselves, and the words of
 * `meta` are the ones this request typed.
 */
function answerOf(
  result: MatchResult | null,
  plan: QueryPlan,
): ProductSearchAnswer | null {
  if (!result) return null;
  return {
    ids: [...result.ids],
    customIds: [...result.customIds],
    rank: result.rank,
    meta: metaOf(
      result.mode,
      plan.surface,
      result.corrections,
      result.tokenMatched,
    ),
    capped: result.capped,
  };
}

/**
 * Per query word, what it is shown as when the returned products matched
 * it through a typo correction: the store's own spelling of that term (the
 * folded term when no spelling is stored). `terms` is
 * RankResult.corrections, so only a term that really matched a returned
 * product is ever shown. Null for a word that was matched as typed or not
 * at all.
 */
export function correctionsOf(
  terms: readonly (string | null)[],
  vocab: Vocabulary,
): (string | null)[] {
  return terms.map((term) =>
    term === null ? null : vocab.byTerm.get(term)?.display || term,
  );
}

/**
 * search_meta of an answer (see ProductSearchMeta). `typed[i]` is query
 * word i as the shopper wrote it and `corrections[i]` its correction in
 * the store's spelling, or null: a word that was not corrected is shown
 * exactly as typed, never as its folded token.
 */
export function metaOf(
  mode: SearchMode,
  typed: readonly string[],
  corrections: readonly (string | null)[],
  tokenMatched: readonly boolean[],
): ProductSearchMeta {
  if (mode === 'exact') return { mode: 'exact' };
  const shown = typed.map((word, i) => corrections[i] ?? word);
  if (mode === 'corrected') {
    // Nothing to show as a correction: say only that the match is loose.
    return corrections.some((c) => c !== null)
      ? { mode: 'corrected', corrected: shown.join(' ') }
      : { mode: 'relaxed' };
  }
  const matched = shown.filter((_, i) => tokenMatched[i]);
  return matched.length > 0 && matched.length < shown.length
    ? { mode: 'relaxed', suggestions: [matched.join(' ')] }
    : { mode: 'relaxed' };
}

const TIMED_OUT = Symbol('TIMED_OUT');

function withTimeout<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref();
  });
  // A late failure of `work` is already handled here, not left unhandled.
  work.catch(() => undefined);
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
