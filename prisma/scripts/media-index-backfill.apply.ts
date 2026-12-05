/**
 * Apply step of the media index backfill (M179 phase A), without any I/O of
 * its own: the storage read and the two writes are passed in, so the rules
 * below are unit-tested (media-index-backfill.apply.spec.ts).
 *
 * Rules:
 *   - The result object is filled WHILE the plan is applied and is owned by
 *     the caller, so a run that stops halfway still knows every key it
 *     created (the report is written from it in a `finally`).
 *   - One file never stops the run: a failed read or write is recorded under
 *     `errors` and the next file is tried. After `MAX_CONSECUTIVE_ERRORS`
 *     failures in a row (storage or database down) the run stops and says so
 *     in `aborted`.
 *   - `--limit` counts WRITTEN rows (created or sized), not inspected
 *     objects: a key whose object is missing or unreadable is planned again
 *     by every run, and must not use up the budget of each of them.
 */
import type {
  BackfillPlan,
  PlannedInsert,
} from './media-index-backfill.planner';

export interface ObjectInfo {
  size: number;
  width: number;
  height: number;
}

export type ObjectResult =
  | { ok: true; info: ObjectInfo }
  | { ok: false; reason: 'missing' | 'unreadable' };

export interface ApplyResult {
  created: string[];
  conflicts: string[];
  sized: string[];
  missing: string[];
  unreadable: string[];
  /** Files whose read or write threw; the run went on with the next one. */
  errors: { key: string; message: string }[];
  /** Planned work not attempted (`--limit` reached, or the run stopped). */
  not_processed: number;
  /** Why the run stopped before the end of the plan; null when it did not. */
  aborted: string | null;
}

export const emptyApplyResult = (): ApplyResult => ({
  created: [],
  conflicts: [],
  sized: [],
  missing: [],
  unreadable: [],
  errors: [],
  not_processed: 0,
  aborted: null,
});

export interface ApplyDeps {
  /** Size and pixel size of the stored object. */
  inspect(key: string): Promise<ObjectResult>;
  /** Inserts the row unless the key exists; true when it was inserted. */
  insertRow(insert: PlannedInsert, info: ObjectInfo): Promise<boolean>;
  /** Sets the size of a row that has none; true when a row changed. */
  setSize(key: string, info: ObjectInfo): Promise<boolean>;
  /** Called after every attempted file (pause, progress). */
  afterEach?(done: number, total: number): Promise<void> | void;
}

/** Failures in a row after which the run stops. */
export const MAX_CONSECUTIVE_ERRORS = 20;

const messageOf = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * Applies `plan`, filling `out` as it goes. Never throws for a single file;
 * `out.aborted` is set when it gives up.
 */
export async function applyPlan(
  deps: ApplyDeps,
  plan: BackfillPlan,
  limit: number | null,
  out: ApplyResult = emptyApplyResult(),
): Promise<ApplyResult> {
  let budget = limit ?? Number.POSITIVE_INFINITY;
  let done = 0;
  let failuresInARow = 0;
  const total = plan.inserts.length + plan.sizeUpdates.length;

  type Work = { key: string; run(info: ObjectInfo): Promise<void> };
  const work: Work[] = [
    ...plan.inserts.map((insert) => ({
      key: insert.key,
      run: async (info: ObjectInfo) => {
        // `false` = a row written since the plan (an upload, another run):
        // left as it is.
        if (await deps.insertRow(insert, info)) {
          out.created.push(insert.key);
          budget--;
        } else {
          out.conflicts.push(insert.key);
        }
      },
    })),
    ...plan.sizeUpdates.map((update) => ({
      key: update.key,
      run: async (info: ObjectInfo) => {
        if (await deps.setSize(update.key, info)) {
          out.sized.push(update.key);
          budget--;
        }
      },
    })),
  ];

  for (let i = 0; i < work.length; i++) {
    if (budget <= 0 || out.aborted) {
      out.not_processed = work.length - i;
      break;
    }
    const item = work[i];
    try {
      const object = await deps.inspect(item.key);
      if (!object.ok) {
        (object.reason === 'missing' ? out.missing : out.unreadable).push(
          item.key,
        );
      } else {
        await item.run(object.info);
      }
      failuresInARow = 0;
    } catch (err) {
      out.errors.push({ key: item.key, message: messageOf(err) });
      if (++failuresInARow >= MAX_CONSECUTIVE_ERRORS) {
        out.aborted = `${MAX_CONSECUTIVE_ERRORS} files failed in a row; last error: ${messageOf(err)}`;
      }
    }
    done++;
    // A failing pause or progress line must not lose the result so far.
    await Promise.resolve(deps.afterEach?.(done, total)).catch(() => undefined);
  }
  return out;
}
