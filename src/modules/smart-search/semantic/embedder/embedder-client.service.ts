import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { freemem, setPriority } from 'node:os';
import { join } from 'node:path';
import {
  MODEL_FILES,
  MODEL_KEY,
  RUNTIME_PACKAGES,
  VECTOR_DIM,
  embedderLimits,
  modelBaseDir,
  modelDir,
  pauseFilePath,
  semanticSwitchOn,
  socketPath,
} from '../embed-model';
import {
  EMBEDDER_PROTO,
  EMBED_MAX_TEXTS,
  LineDecoder,
  decodeVectors,
  encodeMessage,
  type EmbedderStats,
} from './embedder-protocol';

/** Longest wait for the local socket to accept. */
export const CONNECT_TIMEOUT_MS = 50;
/** A daemon that does not answer hello this long after its start is killed. */
export const START_TIMEOUT_MS = 20_000;
const START_POLL_MS = 250;
const HELLO_TIMEOUT_MS = 2000;
/** One batch of passages (the first one includes the model load). */
export const PASSAGE_TIMEOUT_MS = 30_000;
/** A query embed is dropped after this long (the request left long before). */
export const QUERY_HARD_TIMEOUT_MS = 10_000;
/** Query embeds in flight per process; one more is skipped. */
export const MAX_QUERIES_IN_FLIGHT = 4;
/** Query texts kept while the daemon starts, embedded once it is up. */
export const MAX_WARM_TEXTS = 20;
/**
 * No new start sooner than this after a crash, a refused start, or an exit
 * the daemon announced as `rss` / `unavailable`.
 */
export const RESPAWN_DELAY_MS = 60_000;
/** This many crashes inside the window switch the layer off for a while. */
export const CRASH_LOOP_EXITS = 3;
export const CRASH_LOOP_WINDOW_MS = 10 * 60_000;
export const CRASH_LOOP_COOL_DOWN_MS = 30 * 60_000;
/** After MODEL_MISSING / RUNTIME_MISSING from the daemon. */
export const MISSING_COOL_DOWN_MS = 10 * 60_000;
const AVAILABILITY_TTL_MS = 60_000;
/**
 * Announced exits that are the normal way memory is given back: the next
 * need may start the daemon at once. Every other end (`rss`, `unavailable`,
 * no announcement at all) would repeat on the next start, so it is delayed
 * and counted like a crash.
 */
const FREE_EXITS: ReadonlySet<string> = new Set(['idle', 'pause', 'shutdown']);

export type EmbedderUnavailableReason =
  | 'disabled'
  | 'runtime_missing'
  | 'model_missing';

export interface EmbedderAvailability {
  available: boolean;
  reason?: EmbedderUnavailableReason;
}

export type EmbedderClientState = 'down' | 'starting' | 'ready' | 'unavailable';

/** Why a call could not be answered (`code` is short and safe to store). */
export class EmbedderError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The part of a socket the client uses (a seam for the specs). */
export interface EmbedderSocket {
  write(data: string): unknown;
  destroy(): unknown;
  on(event: 'connect' | 'close', listener: () => void): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** Everything the client touches outside the process (replaced in specs). */
export interface EmbedderDeps {
  env: NodeJS.ProcessEnv;
  now: () => number;
  connect: (address: string) => EmbedderSocket;
  /** Starts the daemon detached; `kill` ends it when it never answered. */
  spawn: (entry: string, env: Record<string, string>) => { kill(): void };
  /** Memory a new process could take without swapping, in MB. */
  freeMemMb: () => number;
  /** Size of a file in bytes, or null when it does not exist. */
  fileSize: (path: string) => number | null;
  exists: (path: string) => boolean;
  /** Whether an optional package is installed (never loads it). */
  resolvePackage: (name: string) => boolean;
  sleep: (ms: number) => Promise<void>;
  /** Compiled daemon entry file. */
  entry: string;
}

function defaultDeps(): EmbedderDeps {
  return {
    env: process.env,
    now: () => Date.now(),
    connect: (address) => createConnection(address),
    spawn: (entry, env) => {
      const child = spawn(
        process.execPath,
        ['--max-old-space-size=256', entry],
        { detached: true, stdio: 'ignore', env, windowsHide: true },
      );
      child.on('error', () => undefined);
      child.unref();
      try {
        // Below the API in the scheduler's eyes (best effort).
        const { nice } = embedderLimits(env as NodeJS.ProcessEnv);
        if (child.pid && nice > 0) setPriority(child.pid, nice);
      } catch {
        // Not allowed here: the daemon runs at the normal priority.
      }
      return {
        kill: () => {
          try {
            child.kill();
          } catch {
            // Already gone.
          }
        },
      };
    },
    freeMemMb: () => {
      try {
        const m = /^MemAvailable:\s+(\d+) kB/m.exec(
          readFileSync('/proc/meminfo', 'utf8'),
        );
        if (m) return Math.floor(Number(m[1]) / 1024);
      } catch {
        // Not Linux.
      }
      return Math.floor(freemem() / 1048576);
    },
    fileSize: (path) => {
      try {
        return statSync(path).size;
      } catch {
        return null;
      }
    },
    exists: (path) => existsSync(path),
    resolvePackage: (name) => {
      try {
        // Resolves the path only: the native binary is not loaded.
        require.resolve(name);
        return true;
      } catch {
        return false;
      }
    },
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms).unref();
      }),
    entry: join(__dirname, 'embedder.main.js'),
  };
}

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

type VectorListener = (vector: Int8Array) => void;

/**
 * The API's side of the embedder daemon (embedder.main.ts; plans/smart-
 * search/PLAN.md, stage 2). The daemon belongs to the machine: whichever API
 * process needs it first starts it detached, every process talks to it over
 * one local socket, and it exits by itself when idle. So at most one model
 * is in memory on the box, and only while it is used.
 *
 * Nothing happens at construction or module init: no file access, no
 * require of the optional packages, no process. A machine without the model
 * or the runtime runs the API as before; `availability()` says why.
 *
 * `embedQuery` never waits for a start or a model load and never throws: no
 * vector in time = null, and the caller answers with the lexical result.
 * `embedPassages` (the index worker) may wait for the start and rejects with
 * an EmbedderError.
 */
@Injectable()
export class EmbedderClientService implements OnModuleDestroy {
  private readonly logger = new Logger(EmbedderClientService.name);
  private deps: EmbedderDeps = defaultDeps();
  private socket: EmbedderSocket | null = null;
  private starting: Promise<boolean> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** Reason of the exit the daemon announced on the current connection. */
  private byeReason: string | null = null;
  private unavailableUntil = 0;
  private notBefore = 0;
  private crashes: number[] = [];
  private queriesInFlight = 0;
  private readonly warm = new Map<string, VectorListener[]>();
  private availabilityCache: {
    at: number;
    value: EmbedderAvailability;
  } | null = null;
  private lastRefusal = 'EMBEDDER_DOWN';
  private destroyed = false;

  /** Replaces outside dependencies (specs and the manual run only). */
  useDeps(overrides: Partial<EmbedderDeps>): void {
    this.deps = { ...this.deps, ...overrides };
    this.availabilityCache = null;
  }

  onModuleDestroy(): void {
    // The daemon is shared and exits by itself when idle: only this
    // process's connection is closed.
    this.destroyed = true;
    this.warm.clear();
    this.socket?.destroy();
  }

  /**
   * Whether this server can run the layer at all: switch on, both optional
   * packages installed, the model files present with their pinned sizes.
   * Cheap and cached for a minute; starts nothing.
   */
  availability(): EmbedderAvailability {
    const { env, now } = this.deps;
    if (!semanticSwitchOn(env)) return { available: false, reason: 'disabled' };
    const cached = this.availabilityCache;
    const at = now();
    if (cached && at - cached.at < AVAILABILITY_TTL_MS && at >= cached.at) {
      return cached.value;
    }
    let value: EmbedderAvailability = { available: true };
    if (
      !RUNTIME_PACKAGES.every((name) => this.deps.resolvePackage(name)) ||
      // No compiled daemon next to this file (a run from source): nothing
      // to start.
      !this.deps.exists(this.deps.entry)
    ) {
      value = { available: false, reason: 'runtime_missing' };
    } else {
      const dir = modelDir(env);
      const complete = MODEL_FILES.filter((f) => f.required).every(
        (f) => this.deps.fileSize(join(dir, f.name)) === f.bytes,
      );
      if (!complete) value = { available: false, reason: 'model_missing' };
    }
    this.availabilityCache = { at, value };
    return value;
  }

  state(): EmbedderClientState {
    if (this.deps.now() < this.unavailableUntil) return 'unavailable';
    if (this.socket) return 'ready';
    return this.starting ? 'starting' : 'down';
  }

  /**
   * The vector of a search text, or null when none arrives within
   * `budgetMs` (daemon down, starting, loading, busy or failing). A cold
   * call returns null at once and starts the daemon in the background.
   * `onVector` is called with the vector whenever it does arrive, also
   * after the budget, so the caller can keep it for the next request.
   */
  async embedQuery(
    text: string,
    budgetMs: number,
    onVector?: VectorListener,
  ): Promise<Int8Array | null> {
    try {
      if (!this.usable() || !text) return null;
      if (!this.socket) {
        this.keepWarm(text, onVector);
        void this.start();
        return null;
      }
      if (this.queriesInFlight >= MAX_QUERIES_IN_FLIGHT) return null;
      const work = this.runQuery(text, onVector);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
        timer.unref();
      });
      return await Promise.race([work, late]).finally(() =>
        clearTimeout(timer),
      );
    } catch {
      return null;
    }
  }

  /**
   * Vectors of up to EMBED_MAX_TEXTS product texts, in order. Waits for the
   * daemon to start when it is down. Rejects with an EmbedderError.
   */
  async embedPassages(texts: string[]): Promise<Int8Array[]> {
    if (!texts.length) return [];
    if (texts.length > EMBED_MAX_TEXTS) throw new EmbedderError('BAD_REQUEST');
    if (!this.usable()) throw new EmbedderError('EMBEDDER_UNAVAILABLE');
    // Two tries: the daemon may leave (idle, pause) in the very moment the
    // batch is sent; such an exit allows a new start at once.
    for (let attempt = 0; ; attempt++) {
      if (!this.socket && !(await this.start())) {
        throw new EmbedderError(
          this.usable() ? this.lastRefusal : 'EMBEDDER_UNAVAILABLE',
        );
      }
      try {
        const answer = await this.request(
          { op: 'embed', kind: 'passage', texts },
          PASSAGE_TIMEOUT_MS,
        );
        return decodeVectors(String(answer.vectors), texts.length, VECTOR_DIM);
      } catch (err) {
        const down =
          err instanceof EmbedderError && err.code === 'EMBEDDER_DOWN';
        if (!down || attempt > 0) throw err;
      }
    }
  }

  /** Memory and load figures of a running daemon, or null. Starts nothing. */
  async stats(): Promise<EmbedderStats | null> {
    if (!this.socket) return null;
    try {
      const answer = await this.request({ op: 'stats' }, HELLO_TIMEOUT_MS);
      return (answer.stats as EmbedderStats | undefined) ?? null;
    } catch {
      return null;
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private usable(): boolean {
    return (
      !this.destroyed &&
      semanticSwitchOn(this.deps.env) &&
      this.deps.now() >= this.unavailableUntil
    );
  }

  private async runQuery(
    text: string,
    onVector?: VectorListener,
  ): Promise<Int8Array | null> {
    this.queriesInFlight++;
    try {
      const answer = await this.request(
        { op: 'embed', kind: 'query', texts: [text] },
        QUERY_HARD_TIMEOUT_MS,
      );
      const [vector] = decodeVectors(String(answer.vectors), 1, VECTOR_DIM);
      try {
        onVector?.(vector);
      } catch {
        // A listener's failure is not the embedder's.
      }
      return vector;
    } catch {
      return null;
    } finally {
      this.queriesInFlight--;
    }
  }

  private keepWarm(text: string, onVector?: VectorListener): void {
    if (!onVector) return;
    const listeners = this.warm.get(text);
    if (listeners) {
      if (listeners.length < 4) listeners.push(onVector);
      return;
    }
    if (this.warm.size >= MAX_WARM_TEXTS) return;
    this.warm.set(text, [onVector]);
  }

  private async flushWarm(): Promise<void> {
    const entries = [...this.warm.entries()];
    this.warm.clear();
    for (const [text, listeners] of entries) {
      if (!this.socket) return;
      await this.runQuery(text, (vector) => {
        for (const listener of listeners) listener(vector);
      });
    }
  }

  /** Connects to a running daemon or starts one. Single flight; never rejects. */
  private start(): Promise<boolean> {
    if (this.socket) return Promise.resolve(true);
    if (this.starting) return this.starting;
    const run = this.doStart()
      .catch((err) => {
        this.logger.warn(
          `Embedder start failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      })
      .then((ok) => {
        if (this.starting === run) this.starting = null;
        if (ok) void this.flushWarm();
        else this.warm.clear();
        return ok;
      });
    this.starting = run;
    return run;
  }

  private async doStart(): Promise<boolean> {
    const { now } = this.deps;
    if (!this.usable()) return false;
    if (now() < this.notBefore) return false;

    // Another API process may have started it already.
    const first = await this.tryConnect();
    if (first === 'ok') return true;
    if (first === 'busy') {
      // A daemon is there but did not answer in time (it is loading the
      // model): no second one, no delay; the next call asks again.
      this.lastRefusal = 'EMBEDDER_BUSY';
      return false;
    }
    if (first === 'mismatch') await this.deps.sleep(START_POLL_MS * 2);

    const refusal = this.spawnRefusal();
    if (refusal) {
      this.lastRefusal = refusal;
      this.notBefore = now() + RESPAWN_DELAY_MS;
      return false;
    }
    const child = this.deps.spawn(this.deps.entry, this.childEnv());
    const deadline = now() + START_TIMEOUT_MS;
    while (now() < deadline && !this.destroyed) {
      await this.deps.sleep(START_POLL_MS);
      if ((await this.tryConnect()) === 'ok') return true;
    }
    child.kill();
    this.lastRefusal = 'EMBEDDER_START_TIMEOUT';
    this.noteCrash();
    return false;
  }

  /** Why no daemon may be started now, or null. */
  private spawnRefusal(): string | null {
    const availability = this.availability();
    if (!availability.available) {
      return `EMBEDDER_${(availability.reason ?? 'disabled').toUpperCase()}`;
    }
    if (this.deps.exists(pauseFilePath(this.deps.env)))
      return 'EMBEDDER_PAUSED';
    const { minFreeMb } = embedderLimits(this.deps.env);
    if (this.deps.freeMemMb() < minFreeMb) return 'EMBEDDER_LOW_MEMORY';
    return null;
  }

  /**
   * Environment of the daemon: PATH, NODE_ENV and the SEARCH_EMBED_*
   * settings only (plus SystemRoot, which Node needs on Windows). No
   * database URL and no secret ever reaches it.
   */
  private childEnv(): Record<string, string> {
    const { env } = this.deps;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      const upper = key.toUpperCase();
      if (
        upper === 'PATH' ||
        upper === 'NODE_ENV' ||
        upper === 'SYSTEMROOT' ||
        upper.startsWith('SEARCH_EMBED_')
      ) {
        out[key] = value;
      }
    }
    // The same address and directory this process resolved.
    out.SEARCH_EMBED_SOCKET = socketPath(env);
    out.SEARCH_EMBED_MODEL_DIR = modelBaseDir(env);
    return out;
  }

  /** One connection attempt with the hello exchange. */
  private tryConnect(): Promise<'ok' | 'none' | 'mismatch' | 'busy'> {
    return new Promise((resolve) => {
      let settled = false;
      let socket: EmbedderSocket;
      const done = (result: 'ok' | 'none' | 'mismatch' | 'busy') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result !== 'ok') socket?.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => done('none'), CONNECT_TIMEOUT_MS);
      timer.unref();
      try {
        socket = this.deps.connect(socketPath(this.deps.env));
      } catch {
        done('none');
        return;
      }
      const decoder = new LineDecoder();
      socket.on('error', () => done('none'));
      socket.on('close', () => {
        done('none');
        this.onClose(socket);
      });
      socket.on('data', (chunk) => {
        for (const message of decoder.push(chunk)) this.onMessage(message);
        if (decoder.overflow) socket.destroy();
      });
      socket.on('connect', () => {
        clearTimeout(timer);
        this.request(
          { op: 'hello', proto: EMBEDDER_PROTO, model_key: MODEL_KEY },
          HELLO_TIMEOUT_MS,
          socket,
        ).then(
          (answer) => {
            if (settled) return;
            if (
              answer.proto === EMBEDDER_PROTO &&
              answer.model_key === MODEL_KEY &&
              answer.dims === VECTOR_DIM
            ) {
              this.socket = socket;
              this.byeReason = null;
              done('ok');
              return;
            }
            // A daemon of another deploy: ask it to leave, start ours.
            socket.write(encodeMessage({ id: this.nextId++, op: 'shutdown' }));
            done('mismatch');
          },
          (err) =>
            done(
              err instanceof EmbedderError && err.code === 'EMBEDDER_TIMEOUT'
                ? 'busy'
                : 'none',
            ),
        );
      });
    });
  }

  private request(
    body: Record<string, unknown>,
    timeoutMs: number,
    socket: EmbedderSocket | null = this.socket,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!socket) {
        reject(new EmbedderError('EMBEDDER_DOWN'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new EmbedderError('EMBEDDER_TIMEOUT'));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.write(encodeMessage({ id, ...body }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new EmbedderError('EMBEDDER_DOWN'));
      }
    });
  }

  private onMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const message = raw as Record<string, unknown>;
    if (message.event === 'bye') {
      this.byeReason =
        typeof message.reason === 'string' ? message.reason : 'unknown';
      return;
    }
    const entry =
      typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
    if (!entry) return;
    this.pending.delete(message.id as number);
    clearTimeout(entry.timer);
    if (message.ok === true) {
      entry.resolve(message);
      return;
    }
    const code = typeof message.code === 'string' ? message.code : 'INTERNAL';
    if (code === 'MODEL_MISSING' || code === 'RUNTIME_MISSING') {
      // This machine cannot run the model: stop asking for a while.
      this.unavailableUntil = this.deps.now() + MISSING_COOL_DOWN_MS;
      this.availabilityCache = null;
      this.logger.warn(
        `Embedder answered ${code}; semantic search is off for ${MISSING_COOL_DOWN_MS / 60_000} minutes`,
      );
    }
    entry.reject(new EmbedderError(code));
  }

  private onClose(socket: EmbedderSocket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new EmbedderError('EMBEDDER_DOWN'));
      this.pending.delete(id);
    }
    // An exit announced as idle, pause or shutdown is the normal way memory
    // is given back. Anything else is a crash, and so is an exit for the
    // memory cap or a model that cannot be loaded: a new start would end
    // the same way, so it must not follow every search.
    const reason = this.byeReason;
    this.byeReason = null;
    if (this.destroyed || (reason !== null && FREE_EXITS.has(reason))) return;
    this.lastRefusal =
      reason === 'rss' || reason === 'unavailable'
        ? `EMBEDDER_EXIT_${reason.toUpperCase()}`
        : 'EMBEDDER_DOWN';
    this.noteCrash();
  }

  private noteCrash(): void {
    const now = this.deps.now();
    this.notBefore = now + RESPAWN_DELAY_MS;
    this.crashes = this.crashes.filter((t) => now - t < CRASH_LOOP_WINDOW_MS);
    this.crashes.push(now);
    if (this.crashes.length >= CRASH_LOOP_EXITS) {
      this.crashes = [];
      this.unavailableUntil = now + CRASH_LOOP_COOL_DOWN_MS;
      this.logger.warn(
        `Embedder daemon ended ${CRASH_LOOP_EXITS} times within ${CRASH_LOOP_WINDOW_MS / 60_000} minutes; semantic search is off for ${CRASH_LOOP_COOL_DOWN_MS / 60_000} minutes (search answers lexically meanwhile)`,
      );
    }
  }
}
