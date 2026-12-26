import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { join, resolve } from 'node:path';
import { MODEL_FILES, MODEL_KEY, VECTOR_DIM } from '../embed-model';
import { fakeVector } from '../testing/fake-embedder.mockspec';
import {
  CRASH_LOOP_COOL_DOWN_MS,
  EmbedderClientService,
  EmbedderError,
  MAX_QUERIES_IN_FLIGHT,
  MISSING_COOL_DOWN_MS,
  RESPAWN_DELAY_MS,
  type EmbedderDeps,
  type EmbedderSocket,
} from './embedder-client.service';
import {
  EMBEDDER_PROTO,
  LineDecoder,
  encodeVectors,
} from './embedder-protocol';

// Pass-through mocks, so the first spec can see that nothing is called.
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof childProcess>('node:child_process');
  return { ...actual, spawn: jest.fn(actual.spawn) };
});
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof fs>('node:fs');
  return {
    ...actual,
    statSync: jest.fn(actual.statSync),
    existsSync: jest.fn(actual.existsSync),
    readFileSync: jest.fn(actual.readFileSync),
  };
});
jest.mock('node:net', () => {
  const actual = jest.requireActual<typeof net>('node:net');
  return { ...actual, createConnection: jest.fn(actual.createConnection) };
});

type Handler = (arg?: any) => void;

/** One end of a fake local socket; the other end is the FakeDaemon. */
class FakeSocket implements EmbedderSocket {
  private readonly handlers = new Map<string, Handler[]>();
  readonly decoder = new LineDecoder();
  destroyed = false;
  constructor(private readonly daemon: FakeDaemon) {}
  on(event: string, listener: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, arg?: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) handler(arg);
  }
  write(data: string): boolean {
    if (this.destroyed) throw new Error('write after destroy');
    for (const message of this.decoder.push(data)) {
      this.daemon.receive(this, message as Record<string, unknown>);
    }
    return true;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    setImmediate(() => this.emit('close'));
  }
  send(message: object): void {
    if (!this.destroyed) this.emit('data', `${JSON.stringify(message)}\n`);
  }
}

/** The daemon as the client sees it. */
class FakeDaemon {
  running = false;
  proto = EMBEDDER_PROTO;
  modelKey = MODEL_KEY;
  /** ok = answer; hang = never answer; a code = answer that error. */
  embed: 'ok' | 'hang' | 'MODEL_MISSING' | 'RUNTIME_MISSING' | 'INTERNAL' =
    'ok';
  helloHangs = false;
  /** Requests it received, by op. */
  readonly received: Record<string, unknown>[] = [];
  readonly sockets: FakeSocket[] = [];
  /** Answers held back by `embed = 'hang'`, released by `releaseHeld()`. */
  private held: (() => void)[] = [];

  connect(): FakeSocket {
    const socket = new FakeSocket(this);
    if (this.running) {
      this.sockets.push(socket);
      setImmediate(() => socket.emit('connect'));
    } else {
      setImmediate(() => {
        socket.emit('error', new Error('ECONNREFUSED'));
        socket.destroy();
      });
    }
    return socket;
  }

  receive(socket: FakeSocket, message: Record<string, unknown>): void {
    this.received.push(message);
    const id = message.id as number;
    if (message.op === 'hello') {
      // A daemon that is loading the model answers nothing for a while.
      if (this.helloHangs) return;
      socket.send({
        id,
        ok: true,
        proto: this.proto,
        model_key: this.modelKey,
        dims: VECTOR_DIM,
      });
    } else if (message.op === 'shutdown') {
      socket.send({ id, ok: true });
      this.exit(true);
    } else if (message.op === 'embed') {
      const answer = () =>
        socket.send({
          id,
          ok: true,
          vectors: encodeVectors((message.texts as string[]).map(fakeVector)),
        });
      if (this.embed === 'ok') setImmediate(answer);
      else if (this.embed === 'hang') this.held.push(answer);
      else {
        socket.send({ id, ok: false, code: this.embed, message: 'no' });
      }
    }
  }

  releaseHeld(): void {
    const held = this.held;
    this.held = [];
    for (const answer of held) answer();
  }

  /** Ends the process: announced (a bye line first) or not (a crash). */
  exit(announced: boolean, reason = 'idle'): void {
    this.running = false;
    for (const socket of this.sockets.splice(0)) {
      if (announced) socket.send({ event: 'bye', reason });
      socket.destroy();
    }
  }

  ops(op: string): Record<string, unknown>[] {
    return this.received.filter((m) => m.op === op);
  }
}

const MODEL_DIR = resolve('/srv', 'models');
const ENTRY = '/app/dist/embedder.main.js';
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await tick();
};

function build(overrides: Partial<EmbedderDeps> = {}) {
  const daemon = new FakeDaemon();
  const clock = { now: 1_000_000 };
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://secret',
    JWT_SECRET: 'secret',
    SEARCH_EMBED_MODEL_DIR: MODEL_DIR,
    SEARCH_EMBED_SOCKET: '/tmp/test-embedder.sock',
    SEARCH_EMBED_IDLE_MS: '5000',
  };
  const kill = jest.fn();
  /** What happens when the client starts the daemon. */
  const world = { startsOnSpawn: true, freeMb: 2000, paused: false };
  const sizes = new Map(
    MODEL_FILES.map((f) => [join(MODEL_DIR, MODEL_KEY, f.name), f.bytes]),
  );
  const packages = new Set(['onnxruntime-node', '@huggingface/tokenizers']);
  const spawn = jest.fn((_entry: string, _env: Record<string, string>) => {
    if (world.startsOnSpawn) daemon.running = true;
    return { kill };
  });
  const deps: EmbedderDeps = {
    env,
    now: () => clock.now,
    connect: () => daemon.connect(),
    spawn,
    freeMemMb: () => world.freeMb,
    fileSize: jest.fn((path: string) => sizes.get(path) ?? null),
    exists: (path) =>
      path === ENTRY || (world.paused && path === join(MODEL_DIR, '.pause')),
    resolvePackage: jest.fn((name: string) => packages.has(name)),
    // The poll of a start advances the clock instead of waiting.
    sleep: (ms) => {
      clock.now += ms;
      return tick();
    },
    entry: ENTRY,
    ...overrides,
  };
  const client = new EmbedderClientService();
  client.useDeps(deps);
  return {
    client,
    daemon,
    clock,
    env,
    spawn,
    kill,
    world,
    sizes,
    packages,
    deps,
  };
}

/** Starts the daemon through a passage call and returns when it is ready. */
async function warm(b: ReturnType<typeof build>) {
  await b.client.embedPassages(['warm up']);
  expect(b.client.state()).toBe('ready');
}

describe('EmbedderClientService: boot', () => {
  it('does nothing at construction: no file access, no process, no socket', () => {
    const watched = [
      childProcess.spawn,
      fs.statSync,
      fs.existsSync,
      fs.readFileSync,
      net.createConnection,
    ] as unknown as jest.Mock[];
    for (const fn of watched) fn.mockClear();
    const client = new EmbedderClientService();
    expect(client.state()).toBe('down');
    for (const fn of watched) expect(fn).not.toHaveBeenCalled();
    // No module-init hook exists that could do it later.
    expect('onModuleInit' in client).toBe(false);
  });

  it('never loads the optional packages itself (the daemon does)', () => {
    const code = fs
      .readFileSync(join(__dirname, 'embedder-client.service.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/require\(['"]/);
    expect(code).not.toMatch(/from 'onnxruntime-node'|from '@huggingface/);
    expect(code).toMatch(/require\.resolve\(name\)/);
  });
});

describe('EmbedderClientService: availability', () => {
  it('is available with both packages and the three pinned files', () => {
    const b = build();
    expect(b.client.availability()).toEqual({ available: true });
    expect(b.spawn).not.toHaveBeenCalled();
  });

  it('reports why not', () => {
    const off = build();
    off.env.SEARCH_SEMANTIC = 'off';
    expect(off.client.availability()).toEqual({
      available: false,
      reason: 'disabled',
    });

    const noRuntime = build();
    noRuntime.packages.delete('onnxruntime-node');
    expect(noRuntime.client.availability()).toEqual({
      available: false,
      reason: 'runtime_missing',
    });

    const noModel = build();
    noModel.sizes.delete(join(MODEL_DIR, MODEL_KEY, 'tokenizer.json'));
    expect(noModel.client.availability()).toEqual({
      available: false,
      reason: 'model_missing',
    });

    // A file of another size is not the pinned model.
    const wrongSize = build();
    wrongSize.sizes.set(join(MODEL_DIR, MODEL_KEY, 'model_quantized.onnx'), 12);
    expect(wrongSize.client.availability().reason).toBe('model_missing');
  });

  it('is checked at most once a minute', () => {
    const b = build();
    b.client.availability();
    b.client.availability();
    expect(b.deps.resolvePackage).toHaveBeenCalledTimes(2);
    b.clock.now += 61_000;
    b.client.availability();
    expect(b.deps.resolvePackage).toHaveBeenCalledTimes(4);
  });
});

describe('EmbedderClientService: queries', () => {
  it('a cold call answers null at once and starts the daemon once', async () => {
    const b = build();
    const late: Int8Array[] = [];
    const started = Date.now();
    const first = await b.client.embedQuery('kaffe kopp', 150, (v) =>
      late.push(v),
    );
    const second = await b.client.embedQuery('kaffe kopp', 150, (v) =>
      late.push(v),
    );
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(Date.now() - started).toBeLessThan(50);
    expect(b.client.state()).toBe('starting');

    await settle();
    expect(b.spawn).toHaveBeenCalledTimes(1);
    expect(b.client.state()).toBe('ready');
    // The texts asked for while it started were embedded in the background.
    expect(late).toHaveLength(2);
    expect([...late[0]]).toEqual([...fakeVector('kaffe kopp')]);
    expect(b.daemon.ops('embed')).toHaveLength(1);
    expect(b.daemon.ops('embed')[0]).toMatchObject({
      kind: 'query',
      texts: ['kaffe kopp'],
    });

    // Warm now: the vector comes back inside the budget.
    const vector = await b.client.embedQuery('kaffe kopp', 150);
    expect([...vector!]).toEqual([...fakeVector('kaffe kopp')]);
  });

  it('uses a daemon another process started, without starting one', async () => {
    const b = build();
    b.daemon.running = true;
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await settle();
    expect(b.client.state()).toBe('ready');
    expect(b.spawn).not.toHaveBeenCalled();
    expect(await b.client.embedQuery('mugg', 150)).not.toBeNull();
  });

  it('a slow daemon answers null within the budget; the late vector still reaches the listener', async () => {
    const b = build();
    await warm(b);
    b.daemon.embed = 'hang';
    const late: Int8Array[] = [];
    const started = Date.now();
    const answer = await b.client.embedQuery('paraply', 40, (v) =>
      late.push(v),
    );
    const took = Date.now() - started;
    expect(answer).toBeNull();
    expect(took).toBeGreaterThanOrEqual(35);
    expect(took).toBeLessThan(140);
    expect(late).toEqual([]);
    b.daemon.releaseHeld();
    await settle();
    expect(late).toHaveLength(1);
  });

  it('skips a query when too many are in flight', async () => {
    const b = build();
    await warm(b);
    b.daemon.embed = 'hang';
    const running = Array.from({ length: MAX_QUERIES_IN_FLIGHT }, (_, i) =>
      b.client.embedQuery(`q${i}`, 30),
    );
    const before = b.daemon.ops('embed').length;
    expect(await b.client.embedQuery('one more', 30)).toBeNull();
    // It was never sent.
    expect(b.daemon.ops('embed')).toHaveLength(before);
    expect(await Promise.all(running)).toEqual(
      new Array(MAX_QUERIES_IN_FLIGHT).fill(null),
    );
  });

  it('never throws: an empty text, the kill switch, a broken connect', async () => {
    const b = build();
    expect(await b.client.embedQuery('', 150)).toBeNull();
    b.env.SEARCH_SEMANTIC = 'off';
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await settle();
    expect(b.spawn).not.toHaveBeenCalled();

    const broken = build({
      connect: () => {
        throw new Error('EACCES');
      },
    });
    broken.world.startsOnSpawn = false;
    expect(await broken.client.embedQuery('mugg', 150)).toBeNull();
  });
});

describe('EmbedderClientService: when no daemon may be started', () => {
  it.each([
    [
      'memory is low',
      (b: ReturnType<typeof build>) => (b.world.freeMb = 300),
      'EMBEDDER_LOW_MEMORY',
    ],
    [
      'the pause file exists',
      (b: ReturnType<typeof build>) => (b.world.paused = true),
      'EMBEDDER_PAUSED',
    ],
    [
      'the runtime is missing',
      (b: ReturnType<typeof build>) => b.packages.clear(),
      'EMBEDDER_RUNTIME_MISSING',
    ],
    [
      'the model is missing',
      (b: ReturnType<typeof build>) => b.sizes.clear(),
      'EMBEDDER_MODEL_MISSING',
    ],
  ])(
    '%s: no spawn, the query answers null, passages say why',
    async (_name, arrange, code) => {
      const b = build();
      arrange(b);
      expect(await b.client.embedQuery('mugg', 150)).toBeNull();
      await settle();
      expect(b.spawn).not.toHaveBeenCalled();
      expect(b.client.state()).toBe('down');
      // Asked again inside the retry delay: still nothing, and no new try.
      await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
        code,
      });
      expect(b.spawn).not.toHaveBeenCalled();
    },
  );

  it('tries again a minute later', async () => {
    const b = build();
    b.world.freeMb = 300;
    await b.client.embedQuery('mugg', 150);
    await settle();
    b.world.freeMb = 2000;
    await b.client.embedQuery('mugg', 150);
    await settle();
    expect(b.spawn).not.toHaveBeenCalled();
    b.clock.now += RESPAWN_DELAY_MS + 1;
    await b.client.embedQuery('mugg', 150);
    await settle();
    expect(b.spawn).toHaveBeenCalledTimes(1);
    expect(b.client.state()).toBe('ready');
  });

  it('the kill switch: passages are refused, nothing is started', async () => {
    const b = build();
    b.env.SEARCH_SEMANTIC = 'off';
    await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
      code: 'EMBEDDER_UNAVAILABLE',
    });
    expect(b.spawn).not.toHaveBeenCalled();
    expect(b.daemon.received).toEqual([]);
  });
});

describe('EmbedderClientService: the daemon process', () => {
  it('gets PATH, NODE_ENV and the SEARCH_EMBED_* settings only: no secret', async () => {
    const b = build();
    await warm(b);
    const [entry, childEnv] = b.spawn.mock.calls[0];
    expect(entry).toBe('/app/dist/embedder.main.js');
    expect(Object.keys(childEnv).sort()).toEqual([
      'NODE_ENV',
      'PATH',
      'SEARCH_EMBED_IDLE_MS',
      'SEARCH_EMBED_MODEL_DIR',
      'SEARCH_EMBED_SOCKET',
    ]);
    expect(JSON.stringify(childEnv)).not.toMatch(/secret/);
    expect(childEnv.SEARCH_EMBED_SOCKET).toBe('/tmp/test-embedder.sock');
  });

  it('a daemon that never answers is killed and counted as a crash', async () => {
    const b = build();
    b.world.startsOnSpawn = false;
    await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
      code: 'EMBEDDER_START_TIMEOUT',
    });
    expect(b.spawn).toHaveBeenCalledTimes(1);
    expect(b.kill).toHaveBeenCalledTimes(1);
    // No second start inside the delay.
    await expect(b.client.embedPassages(['a'])).rejects.toBeInstanceOf(
      EmbedderError,
    );
    expect(b.spawn).toHaveBeenCalledTimes(1);
  });

  it('a daemon of another deploy is told to leave and ours is started', async () => {
    const b = build();
    b.daemon.running = true;
    b.daemon.modelKey = 'old-model';
    // The old one leaves after the shutdown; the new one speaks our model.
    b.spawn.mockImplementation(() => {
      b.daemon.modelKey = MODEL_KEY;
      b.daemon.running = true;
      return { kill: b.kill };
    });
    const vectors = await b.client.embedPassages(['a']);
    expect(vectors).toHaveLength(1);
    expect(b.daemon.ops('shutdown')).toHaveLength(1);
    expect(b.spawn).toHaveBeenCalledTimes(1);
    expect(b.client.state()).toBe('ready');
  });

  it('an announced exit (idle) costs nothing: the next need starts it at once', async () => {
    const b = build();
    await warm(b);
    b.daemon.exit(true);
    await settle();
    expect(b.client.state()).toBe('down');
    const vectors = await b.client.embedPassages(['again']);
    expect([...vectors[0]]).toEqual([...fakeVector('again')]);
    expect(b.spawn).toHaveBeenCalledTimes(2);
  });

  it.each(['pause', 'shutdown'])(
    'an exit announced as %s costs nothing either',
    async (reason) => {
      const b = build();
      await warm(b);
      b.daemon.exit(true, reason);
      await settle();
      await warm(b);
      expect(b.spawn).toHaveBeenCalledTimes(2);
    },
  );

  // The daemon leaves over the memory cap after a job, or because the
  // model cannot be loaded: a new start would end the same way, so it must
  // not follow every search (one model load per keystroke otherwise).
  it.each(['rss', 'unavailable'])(
    'an exit announced as %s is not followed by a start per query',
    async (reason) => {
      const b = build();
      await warm(b);
      b.daemon.exit(true, reason);
      await settle();
      expect(b.client.state()).toBe('down');
      for (let i = 0; i < 20; i++) {
        b.clock.now += 1000;
        expect(await b.client.embedQuery(`q ${i}`, 150)).toBeNull();
        await settle();
      }
      expect(b.spawn).toHaveBeenCalledTimes(1);
      // The index worker is told why, without a new process either.
      await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
        code: `EMBEDDER_EXIT_${reason.toUpperCase()}`,
      });
      expect(b.spawn).toHaveBeenCalledTimes(1);

      b.clock.now += RESPAWN_DELAY_MS + 1;
      await warm(b);
      expect(b.spawn).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['rss', 'unavailable'])(
    'three exits announced as %s in ten minutes switch the layer off for thirty',
    async (reason) => {
      const b = build();
      for (let i = 0; i < 3; i++) {
        await warm(b);
        b.daemon.exit(true, reason);
        await settle();
        b.clock.now += RESPAWN_DELAY_MS + 1;
      }
      expect(b.client.state()).toBe('unavailable');
      expect(b.spawn).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 20; i++) {
        b.clock.now += 1000;
        expect(await b.client.embedQuery(`q ${i}`, 150)).toBeNull();
        await settle();
      }
      expect(b.spawn).toHaveBeenCalledTimes(3);
    },
  );

  it('a model that fails to load (INTERNAL, then the daemon leaves) is not reloaded per query', async () => {
    const b = build();
    b.daemon.embed = 'INTERNAL';
    const batch = b.client.embedPassages(['a']);
    await expect(batch).rejects.toMatchObject({ code: 'INTERNAL' });
    b.daemon.exit(true, 'unavailable');
    await settle();
    b.daemon.embed = 'ok';
    for (let i = 0; i < 20; i++) {
      b.clock.now += 1000;
      expect(await b.client.embedQuery(`q ${i}`, 150)).toBeNull();
      await settle();
    }
    expect(b.spawn).toHaveBeenCalledTimes(1);
  });

  it('a running daemon that is slow to answer hello is never doubled or put on hold', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const b = build();
      // Another API process started it; it is loading the model.
      b.daemon.running = true;
      b.daemon.helloHangs = true;
      b.world.freeMb = 10;
      const first = b.client.embedPassages(['a']);
      const refused = expect(first).rejects.toMatchObject({
        code: 'EMBEDDER_BUSY',
      });
      await settle();
      jest.advanceTimersByTime(2100);
      await refused;
      expect(b.spawn).not.toHaveBeenCalled();
      // No delay was set: once it answers, the very next call is served.
      b.daemon.helloHangs = false;
      const vectors = await b.client.embedPassages(['b']);
      expect(vectors).toHaveLength(1);
      expect(b.spawn).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('without the compiled daemon file nothing is started (a run from source)', async () => {
    const b = build({ exists: () => false });
    expect(b.client.availability()).toEqual({
      available: false,
      reason: 'runtime_missing',
    });
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await settle();
    await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
      code: 'EMBEDDER_RUNTIME_MISSING',
    });
    expect(b.spawn).not.toHaveBeenCalled();
  });

  it('a batch sent in the moment of an announced exit is sent again', async () => {
    const b = build();
    await warm(b);
    b.daemon.embed = 'hang';
    const batch = b.client.embedPassages(['in flight']);
    await tick();
    b.daemon.embed = 'ok';
    b.daemon.exit(true);
    const vectors = await batch;
    expect([...vectors[0]]).toEqual([...fakeVector('in flight')]);
    expect(b.spawn).toHaveBeenCalledTimes(2);
  });

  it('a crash rejects what was pending and delays the restart', async () => {
    const b = build();
    await warm(b);
    b.daemon.embed = 'hang';
    const batch = b.client.embedPassages(['lost']);
    const query = b.client.embedQuery('lost query', 1000);
    await tick();
    b.daemon.exit(false);
    await expect(batch).rejects.toMatchObject({ code: 'EMBEDDER_DOWN' });
    expect(await query).toBeNull();
    expect(b.client.state()).toBe('down');

    // Inside the delay: lexical only, no new process.
    b.daemon.embed = 'ok';
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await settle();
    expect(b.spawn).toHaveBeenCalledTimes(1);

    b.clock.now += RESPAWN_DELAY_MS + 1;
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await settle();
    expect(b.spawn).toHaveBeenCalledTimes(2);
    expect(b.client.state()).toBe('ready');
  });

  it('three crashes in ten minutes switch the layer off for thirty', async () => {
    const b = build();
    for (let i = 0; i < 3; i++) {
      await warm(b);
      b.daemon.exit(false);
      await settle();
      b.clock.now += RESPAWN_DELAY_MS + 1;
    }
    expect(b.client.state()).toBe('unavailable');
    const spawned = b.spawn.mock.calls.length;
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
      code: 'EMBEDDER_UNAVAILABLE',
    });
    await settle();
    expect(b.spawn).toHaveBeenCalledTimes(spawned);

    b.clock.now += CRASH_LOOP_COOL_DOWN_MS + 1;
    await warm(b);
    expect(b.spawn).toHaveBeenCalledTimes(spawned + 1);
  });

  it('MODEL_MISSING from the daemon switches the layer off for ten minutes', async () => {
    const b = build();
    b.daemon.embed = 'MODEL_MISSING';
    await expect(b.client.embedPassages(['a'])).rejects.toMatchObject({
      code: 'MODEL_MISSING',
    });
    expect(b.client.state()).toBe('unavailable');
    b.daemon.embed = 'ok';
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
    b.clock.now += MISSING_COOL_DOWN_MS + 1;
    expect(b.client.state()).not.toBe('unavailable');
  });

  it('closing the module closes this connection, not the daemon', async () => {
    const b = build();
    await warm(b);
    b.client.onModuleDestroy();
    await settle();
    expect(b.daemon.ops('shutdown')).toEqual([]);
    expect(b.daemon.running).toBe(true);
    expect(await b.client.embedQuery('mugg', 150)).toBeNull();
  });
});

describe('EmbedderClientService: passages', () => {
  it('returns one vector per text, in order', async () => {
    const b = build();
    const vectors = await b.client.embedPassages(['kaffe', 'te', 'paraply']);
    expect(vectors.map((v) => v.length)).toEqual([
      VECTOR_DIM,
      VECTOR_DIM,
      VECTOR_DIM,
    ]);
    expect([...vectors[1]]).toEqual([...fakeVector('te')]);
    expect(b.daemon.ops('embed')[0]).toMatchObject({ kind: 'passage' });
    expect(await b.client.embedPassages([])).toEqual([]);
  });

  it('refuses a batch over the protocol cap', async () => {
    const b = build();
    await expect(
      b.client.embedPassages(new Array<string>(17).fill('a')),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
