import { SYNC_WORKER_ENV, SYNC_WORKER_ON } from '../supplier-sync.constants';

// Arguments of the runner's entry file and the gate of its loop mode
// (PHASE2-DESIGN 13). Pure: the entry file passes argv and the environment.

export type RunnerArgs =
  | { ok: true; mode: 'once'; runId?: string }
  | { ok: true; mode: 'loop' }
  | { ok: false };

export const RUNNER_USAGE =
  'Usage: supplier-runner [--once] [--run=<run id>] | --loop';

/**
 * `--once` (the default) claims at most one run; `--run=<id>` only that
 * run; `--loop` is the sync process. `--loop` goes with neither of the two.
 */
export function parseRunnerArgs(args: string[]): RunnerArgs {
  const runArg = args.find((a) => a.startsWith('--run='));
  const runId = runArg ? runArg.slice('--run='.length).trim() : undefined;
  const loop = args.includes('--loop');
  const once = args.includes('--once');
  const unknown = args.filter(
    (a) => a !== '--once' && a !== '--loop' && !a.startsWith('--run='),
  );
  if (unknown.length || (runArg && !runId)) return { ok: false };
  if (loop) return once || runArg ? { ok: false } : { ok: true, mode: 'loop' };
  return { ok: true, mode: 'once', ...(runId ? { runId } : {}) };
}

/**
 * The loop runs only when SUPPLIER_SYNC_WORKER is exactly `on`. Unset,
 * empty, `ON`, `true`, `1` or anything else: no loop. Hand runs (`--once`,
 * `--run=`) do not ask.
 */
export function syncWorkerOn(env: Record<string, string | undefined>): boolean {
  return env[SYNC_WORKER_ENV] === SYNC_WORKER_ON;
}
