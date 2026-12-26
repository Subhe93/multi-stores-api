import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

// Smart search stage 2 (plans/smart-search/PLAN.md): the local embedding
// model, its pinned files and the environment readers shared by the API
// process and the embedder daemon. Pure: no I/O, no optional package, so it
// is safe to import anywhere (the daemon imports it without Nest).

/**
 * Key of everything that decides what a stored vector means: the model, its
 * quantisation, the pooling and the text recipe (vector-text.ts). A change
 * of any of them bumps the key; rows of another key count as missing and are
 * embedded again in place.
 */
export const MODEL_KEY = 'me5s-q8-v1';
export const VECTOR_DIM = 384;
/** Tokens per text (the model's limit is 512; the texts are short). */
export const MODEL_MAX_TOKENS = 256;
export const MODEL_REPO = 'Xenova/multilingual-e5-small';
/**
 * Commit of the Hugging Face repository the files are fetched from: the
 * URL of every file is immutable, and the sha256 below pins its bytes.
 */
export const MODEL_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';

export interface ModelFile {
  /** File name inside the model directory. */
  name: string;
  /** Path inside the repository. */
  source: string;
  bytes: number;
  sha256: string;
  /** The daemon cannot run without it. */
  required: boolean;
}

/** Must equal MANIFEST of scripts/ops/fetch-search-model.js (a spec checks). */
export const MODEL_FILES: readonly ModelFile[] = Object.freeze([
  {
    name: 'model_quantized.onnx',
    source: 'onnx/model_quantized.onnx',
    bytes: 118308185,
    sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
    required: true,
  },
  {
    name: 'tokenizer.json',
    source: 'tokenizer.json',
    bytes: 17082730,
    sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
    required: true,
  },
  {
    name: 'tokenizer_config.json',
    source: 'tokenizer_config.json',
    bytes: 443,
    sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
    required: true,
  },
  {
    name: 'config.json',
    source: 'config.json',
    bytes: 658,
    sha256: 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
    required: false,
  },
]);

/** The optional packages the daemon loads (exact versions in package.json). */
export const RUNTIME_PACKAGES = [
  'onnxruntime-node',
  '@huggingface/tokenizers',
] as const;

type Env = NodeJS.ProcessEnv;

const OFF = ['off', 'false', '0', 'disabled', 'none'];
const isOff = (value: string | undefined) =>
  OFF.includes((value ?? '').trim().toLowerCase());

/** False with SEARCH_SEMANTIC=off: no daemon, no vector worker, setting ignored. */
export function semanticSwitchOn(env: Env = process.env): boolean {
  return !isOff(env.SEARCH_SEMANTIC);
}

/** Directory that holds one folder per model key (SEARCH_EMBED_MODEL_DIR). */
export function modelBaseDir(env: Env = process.env): string {
  const raw = (env.SEARCH_EMBED_MODEL_DIR ?? '').trim();
  return resolve(raw || join(process.cwd(), 'storage', 'models'));
}

/** Directory of the files of MODEL_KEY. */
export function modelDir(env: Env = process.env): string {
  return join(modelBaseDir(env), MODEL_KEY);
}

/** While this file exists no daemon is started and a running one exits. */
export function pauseFilePath(env: Env = process.env): string {
  return join(modelBaseDir(env), '.pause');
}

/** Address the daemon listens on (Unix socket; named pipe on Windows). */
export function socketPath(env: Env = process.env): string {
  const raw = (env.SEARCH_EMBED_SOCKET ?? '').trim();
  if (raw) return raw;
  if (process.platform === 'win32') return '\\\\.\\pipe\\ms-embedder';
  let uid = 'u';
  try {
    uid = String(userInfo().uid);
  } catch {
    // No user database entry (some containers): one shared name.
  }
  return join(tmpdir(), `ms-embedder-${uid}.sock`);
}

function intEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt((value ?? '').trim(), 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export interface EmbedderLimits {
  /** The daemon exits after this long without a request. */
  idleMs: number;
  /** The daemon exits (after the running job) above this resident size. */
  maxRssMb: number;
  /** No daemon is started with less available memory than this. */
  minFreeMb: number;
  /** ONNX intra-op threads. */
  threads: number;
  /** ONNX CPU memory arena (SEARCH_EMBED_ARENA=off turns it off). */
  arena: boolean;
  /** Scheduling priority of the daemon (0 = like the API, 19 = lowest). */
  nice: number;
}

export function embedderLimits(env: Env = process.env): EmbedderLimits {
  return {
    idleMs: intEnv(env.SEARCH_EMBED_IDLE_MS, 120_000, 1000, 3_600_000),
    maxRssMb: intEnv(env.SEARCH_EMBED_MAX_RSS_MB, 650, 200, 8192),
    minFreeMb: intEnv(env.SEARCH_EMBED_MIN_FREE_MB, 600, 0, 65_536),
    threads: intEnv(env.SEARCH_EMBED_THREADS, 1, 1, 8),
    arena: !isOff(env.SEARCH_EMBED_ARENA),
    nice: intEnv(env.SEARCH_EMBED_NICE, 10, 0, 19),
  };
}

export interface VectorWindow {
  /** UTC hours, [start_hour, end_hour); may wrap midnight (22-4). */
  start_hour: number;
  end_hour: number;
}

export const DEFAULT_VECTOR_WINDOW: VectorWindow = Object.freeze({
  start_hour: 1,
  end_hour: 5,
});

/**
 * SEARCH_VECTOR_WINDOW_UTC: `1-5` (default) = bulk vector builds only from
 * 01:00 to 05:00 UTC; `always` (or `off`: the rule is off) = no rule
 * (null). Anything unreadable falls back to the default.
 */
export function vectorWindow(env: Env = process.env): VectorWindow | null {
  const raw = (env.SEARCH_VECTOR_WINDOW_UTC ?? '').trim().toLowerCase();
  if (raw === 'always' || raw === 'any' || isOff(raw)) return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (!m) return DEFAULT_VECTOR_WINDOW;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (start > 23 || end > 24 || start === end) return DEFAULT_VECTOR_WINDOW;
  return { start_hour: start, end_hour: end % 24 };
}

/** True when `now` is inside the window (always true without a window). */
export function inVectorWindow(
  now: Date,
  window: VectorWindow | null,
): boolean {
  if (!window) return true;
  const hour = now.getUTCHours();
  const { start_hour: start, end_hour: end } = window;
  return start < end
    ? hour >= start && hour < end
    : hour >= start || hour < end;
}

/** Start of the latest window that has begun (the daily reconcile slot). */
export function lastWindowStart(now: Date, window: VectorWindow | null): Date {
  const hour = (window ?? DEFAULT_VECTOR_WINDOW).start_hour;
  const slot = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour),
  );
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}
