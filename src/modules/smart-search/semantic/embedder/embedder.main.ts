import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  MODEL_FILES,
  MODEL_KEY,
  MODEL_MAX_TOKENS,
  VECTOR_DIM,
  embedderLimits,
  modelDir,
  pauseFilePath,
  socketPath,
} from '../embed-model';
import {
  EMBEDDER_PROTO,
  LineDecoder,
  encodeMessage,
  encodeVectors,
  parseRequest,
  quantizeVector,
  type EmbedKind,
  type EmbedderBye,
  type EmbedderErrorCode,
  type EmbedderResponse,
} from './embedder-protocol';

/**
 * Embedder daemon of the smart_search app, stage 2 (plans/smart-search/
 * PLAN.md). A plain Node process: no Nest, no Prisma, no database URL and no
 * secret in its environment. It holds no store data: texts in, vectors out.
 *
 * One daemon per machine. It listens on a local socket (socketPath()); a
 * second start finds the address taken by a live daemon and exits 0. The
 * model is loaded on the first embed request, never at start. Memory is
 * given back by exiting: after SEARCH_EMBED_IDLE_MS without a request, above
 * SEARCH_EMBED_MAX_RSS_MB (checked every second, also in the middle of a
 * job, which is then lost), and while the pause file exists. The API starts
 * it again on the next need; after a memory-cap exit only with a delay.
 *
 * The cap is a watchdog, not a kernel limit. On Linux the daemon also marks
 * itself as the first process to be killed when the machine runs out of
 * memory (oom_score_adj), so the database and the API are not the victims.
 *
 * Started by EmbedderClientService:
 *   node --max-old-space-size=256 dist/src/modules/smart-search/semantic/embedder/embedder.main.js
 */

const WATCH_EVERY_MS = 1000;
/** A start lock older than this belongs to a daemon that died starting. */
const START_LOCK_STALE_MS = 15_000;
const PREFIX: Record<EmbedKind, string> = {
  query: 'query: ',
  passage: 'passage: ',
};

class LoadError extends Error {
  constructor(
    readonly code: EmbedderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// Minimal shapes of the two optional packages (loaded with require inside
// loadModel, so a machine without them still starts this file).
interface OrtTensor {
  data: Float32Array;
  dims: readonly number[];
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>;
}
interface OrtModule {
  InferenceSession: {
    create(path: string, options: Record<string, unknown>): Promise<OrtSession>;
  };
  Tensor: new (type: 'int64', data: BigInt64Array, dims: number[]) => unknown;
}
interface TokenizerModule {
  Tokenizer: new (
    tokenizer: unknown,
    config: unknown,
  ) => { encode(text: string): { ids: number[] } };
}

interface Model {
  embed(kind: EmbedKind, texts: string[]): Promise<Int8Array[]>;
}

async function loadModel(): Promise<Model> {
  const dir = modelDir();
  for (const file of MODEL_FILES) {
    if (!file.required) continue;
    let size = -1;
    try {
      size = statSync(join(dir, file.name)).size;
    } catch {
      // Reported below.
    }
    if (size !== file.bytes) {
      throw new LoadError(
        'MODEL_MISSING',
        `${file.name} is missing or has the wrong size in ${dir}`,
      );
    }
  }
  let ort: OrtModule;
  let tokenizers: TokenizerModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ort = require('onnxruntime-node') as OrtModule;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    tokenizers = require('@huggingface/tokenizers') as TokenizerModule;
  } catch (err) {
    throw new LoadError(
      'RUNTIME_MISSING',
      err instanceof Error ? err.message : String(err),
    );
  }
  const limits = embedderLimits();
  const tokenizer = new tokenizers.Tokenizer(
    JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8')),
    JSON.parse(readFileSync(join(dir, 'tokenizer_config.json'), 'utf8')),
  );
  const session = await ort.InferenceSession.create(
    join(dir, 'model_quantized.onnx'),
    {
      intraOpNumThreads: limits.threads,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      enableCpuMemArena: limits.arena,
      enableMemPattern: limits.arena,
      graphOptimizationLevel: 'all',
    },
  );
  const wantsTypes = session.inputNames.includes('token_type_ids');

  return {
    async embed(kind, texts) {
      const encoded = texts.map((text) => {
        const ids = tokenizer.encode(PREFIX[kind] + text).ids;
        // Cut to the cap, keeping the closing token.
        return ids.length > MODEL_MAX_TOKENS
          ? [...ids.slice(0, MODEL_MAX_TOKENS - 1), ids[ids.length - 1]]
          : ids;
      });
      const n = encoded.length;
      const length = Math.max(1, ...encoded.map((ids) => ids.length));
      const inputIds = new BigInt64Array(n * length);
      const mask = new BigInt64Array(n * length);
      encoded.forEach((ids, i) =>
        ids.forEach((id, j) => {
          inputIds[i * length + j] = BigInt(id);
          mask[i * length + j] = 1n;
        }),
      );
      const feeds: Record<string, unknown> = {
        input_ids: new ort.Tensor('int64', inputIds, [n, length]),
        attention_mask: new ort.Tensor('int64', mask, [n, length]),
      };
      if (wantsTypes) {
        feeds.token_type_ids = new ort.Tensor(
          'int64',
          new BigInt64Array(n * length),
          [n, length],
        );
      }
      const output = await session.run(feeds);
      const hidden = output[session.outputNames[0]];
      const dims = hidden.dims[2];
      if (dims !== VECTOR_DIM) {
        throw new Error(`model answered ${dims} dimensions`);
      }
      const rows: Int8Array[] = [];
      for (let i = 0; i < n; i++) {
        // Mean over the real tokens; the length does not matter, the
        // direction does (quantizeVector rescales).
        const pooled = new Float32Array(dims);
        const count = encoded[i].length;
        for (let j = 0; j < count; j++) {
          const base = (i * length + j) * dims;
          for (let k = 0; k < dims; k++) pooled[k] += hidden.data[base + k];
        }
        rows.push(quantizeVector(pooled));
      }
      return rows;
    },
  };
}

interface Job {
  socket: Socket;
  id: number;
  kind: EmbedKind;
  texts: string[];
}

function main(): void {
  const address = socketPath();
  const limits = embedderLimits();
  const pauseFile = pauseFilePath();
  const startedAt = Date.now();
  const sockets = new Set<Socket>();
  const queries: Job[] = [];
  const passages: Job[] = [];
  let model: Promise<Model> | null = null;
  let loadMs: number | null = null;
  let loaded = false;
  let running = false;
  let jobs = 0;
  let lastActivity = Date.now();
  let exiting: EmbedderBye['reason'] | null = null;

  const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);
  // The API starts the daemon with its output discarded: the few lines it
  // writes (start, model load, exit) go to SEARCH_EMBED_LOG when that is set.
  const logFile = (process.env.SEARCH_EMBED_LOG ?? '').trim();
  const log = (message: string) => {
    const line = `${new Date().toISOString()} [embedder ${process.pid}] ${message}\n`;
    try {
      if (logFile) appendFileSync(logFile, line);
      else process.stderr.write(line);
    } catch {
      // Logging never stops the daemon.
    }
  };

  const send = (socket: Socket, message: EmbedderResponse | EmbedderBye) => {
    if (!socket.destroyed) socket.write(encodeMessage(message));
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    const decoder = new LineDecoder();
    socket.on('data', (chunk) => {
      for (const raw of decoder.push(chunk)) handle(socket, raw);
      if (decoder.overflow) socket.destroy();
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });

  /** Tells every client why, then ends the process. */
  const exit = (reason: EmbedderBye['reason'], code = 0) => {
    if (exiting && reason !== 'shutdown') return;
    exiting = reason;
    log(`exit (${reason}), rss ${rssMb()} MB`);
    for (const socket of sockets) {
      if (!socket.destroyed)
        socket.end(encodeMessage({ event: 'bye', reason }));
    }
    server.close();
    if (process.platform !== 'win32') {
      try {
        unlinkSync(address);
      } catch {
        // Already gone.
      }
    }
    // Lets the bye lines leave before the process ends.
    setTimeout(() => process.exit(code), 50);
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      for (;;) {
        if (exiting) return;
        // A shopper's query never waits behind a queue of index batches.
        const job = queries.shift() ?? passages.shift();
        if (!job) return;
        try {
          if (!model) {
            const t = Date.now();
            model = loadModel();
            await model;
            loaded = true;
            loadMs = Date.now() - t;
            log(`model loaded in ${loadMs} ms, rss ${rssMb()} MB`);
          }
          const rows = await (await model).embed(job.kind, job.texts);
          jobs++;
          send(job.socket, {
            id: job.id,
            ok: true,
            vectors: encodeVectors(rows),
          });
        } catch (err) {
          const code = err instanceof LoadError ? err.code : 'INTERNAL';
          const message = err instanceof Error ? err.message : String(err);
          send(job.socket, { id: job.id, ok: false, code, message });
          if (!loaded) {
            // The model cannot be loaded here: nothing to stay for.
            log(`model not loaded (${code}): ${message}`);
            running = false;
            exit('unavailable');
            return;
          }
        }
        lastActivity = Date.now();
        if (rssMb() > limits.maxRssMb) {
          running = false;
          exit('rss');
          return;
        }
      }
    } finally {
      running = false;
    }
  };

  const handle = (socket: Socket, raw: unknown) => {
    const parsed = parseRequest(raw);
    if (!parsed.ok) {
      send(socket, {
        id: parsed.id,
        ok: false,
        code: 'BAD_REQUEST',
        message: parsed.message,
      });
      return;
    }
    const request = parsed.request;
    switch (request.op) {
      case 'hello':
        lastActivity = Date.now();
        send(socket, {
          id: request.id,
          ok: true,
          proto: EMBEDDER_PROTO,
          model_key: MODEL_KEY,
          dims: VECTOR_DIM,
        });
        return;
      case 'stats':
        send(socket, {
          id: request.id,
          ok: true,
          stats: {
            pid: process.pid,
            rss_mb: rssMb(),
            loaded,
            load_ms: loadMs,
            jobs,
            uptime_ms: Date.now() - startedAt,
          },
        });
        return;
      case 'shutdown':
        send(socket, { id: request.id, ok: true });
        exit('shutdown');
        return;
      case 'embed':
        lastActivity = Date.now();
        (request.kind === 'query' ? queries : passages).push({
          socket,
          id: request.id,
          kind: request.kind,
          texts: request.texts,
        });
        void pump();
        return;
    }
  };

  const watch = () => {
    if (exiting) return;
    if (existsSync(pauseFile)) return exit('pause');
    // The cap holds at every moment: a job that takes the process over it
    // is given up (its caller sees the connection end).
    if (rssMb() > limits.maxRssMb) return exit('rss');
    const idle = !running && !queries.length && !passages.length;
    if (idle && Date.now() - lastActivity >= limits.idleMs) return exit('idle');
  };

  // Two daemons that find the same dead socket must not both clear it: the
  // second one would remove the socket file the first has just created.
  // Whoever creates this file clears the address; the other one leaves.
  const startLock = `${address}.lock`;
  let lockHeld = false;
  const takeStartLock = (): boolean => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        closeSync(openSync(startLock, 'wx'));
        lockHeld = true;
        return true;
      } catch {
        try {
          if (Date.now() - statSync(startLock).mtimeMs < START_LOCK_STALE_MS) {
            return false;
          }
          unlinkSync(startLock);
        } catch {
          // Gone in between: the next attempt creates it.
        }
      }
    }
    return false;
  };
  const dropStartLock = () => {
    if (!lockHeld) return;
    lockHeld = false;
    try {
      unlinkSync(startLock);
    } catch {
      // Already gone.
    }
  };

  const listen = (firstTry: boolean) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EADDRINUSE' || !firstTry) {
        log(`cannot listen on ${address}: ${err.message}`);
        dropStartLock();
        process.exit(1);
      }
      // Taken: by a live daemon (leave it to that one) or by a dead one.
      const probe = createConnection(address);
      probe.once('connect', () => {
        probe.destroy();
        process.exit(0);
      });
      probe.once('error', () => {
        if (process.platform !== 'win32') {
          // Another daemon is clearing the same dead socket right now.
          if (!takeStartLock()) process.exit(0);
          try {
            unlinkSync(address);
          } catch {
            // The second listen reports what is wrong.
          }
        }
        listen(false);
      });
    });
    server.listen(address, () => {
      dropStartLock();
      log(`listening on ${address}`);
      const timer = setInterval(
        watch,
        Math.min(WATCH_EVERY_MS, Math.max(250, Math.floor(limits.idleMs / 4))),
      );
      timer.unref();
    });
  };

  if (existsSync(pauseFile)) process.exit(0);
  // The socket file is for this user only.
  if (process.platform !== 'win32') process.umask(0o077);
  if (process.platform === 'linux') {
    try {
      // Raising the own score needs no privilege.
      writeFileSync('/proc/self/oom_score_adj', '1000');
    } catch {
      // Not allowed in this container: the watchdog above still holds.
    }
  }
  process.on('SIGTERM', () => exit('shutdown'));
  process.on('SIGINT', () => exit('shutdown'));
  listen(true);
}

main();
