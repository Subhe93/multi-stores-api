import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_VECTOR_WINDOW,
  MODEL_FILES,
  MODEL_KEY,
  MODEL_REPO,
  MODEL_REVISION,
  embedderLimits,
  inVectorWindow,
  lastWindowStart,
  modelDir,
  pauseFilePath,
  semanticSwitchOn,
  socketPath,
  vectorWindow,
} from './embed-model';

interface ScriptFile {
  name: string;
  source: string;
  bytes: number;
  sha256: string;
  required: boolean;
}
interface FetchScript {
  MANIFEST: ScriptFile[];
  MODEL_KEY: string;
  MODEL_REPO: string;
  MODEL_REVISION: string;
  run(
    argv: string[],
    io?: { log?: (line: string) => void; manifest?: ScriptFile[] },
  ): Promise<number>;
  urlOf(file: ScriptFile): string;
}

const script =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../../../scripts/ops/fetch-search-model.js') as FetchScript;

describe('embedding model pin', () => {
  it('the fetch script and the API agree on every file, size and sha256', () => {
    expect(script.MANIFEST).toEqual(MODEL_FILES.map((f) => ({ ...f })));
    expect(script.MODEL_KEY).toBe(MODEL_KEY);
    expect(script.MODEL_REPO).toBe(MODEL_REPO);
    expect(script.MODEL_REVISION).toBe(MODEL_REVISION);
    for (const file of MODEL_FILES) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.bytes).toBeGreaterThan(0);
    }
    expect(MODEL_FILES.filter((f) => f.required).map((f) => f.name)).toEqual([
      'model_quantized.onnx',
      'tokenizer.json',
      'tokenizer_config.json',
    ]);
  });

  it('the revision is a commit id, never a branch: the URL cannot change', () => {
    expect(MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
  });

  it('downloads from the exact repository path', () => {
    expect(script.urlOf(script.MANIFEST[0])).toBe(
      `https://huggingface.co/Xenova/multilingual-e5-small/resolve/${MODEL_REVISION}/onnx/model_quantized.onnx`,
    );
  });

  it('the API never fetches the model: no source file calls the script or the host', () => {
    const src = join(__dirname, '..', '..', '..');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')
            ? [join(dir, e.name)]
            : [],
      );
    for (const file of walk(join(src, 'modules', 'smart-search'))) {
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(code).not.toMatch(/fetch-search-model|huggingface\.co|\bfetch\(/);
    }
  });
});

describe('fetch-search-model.js', () => {
  let root: string;
  const files: Record<string, string> = {
    'onnx/model.bin': 'model bytes',
    'tokenizer.json': '{"a":1}',
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const manifest: ScriptFile[] = [
    {
      name: 'model.bin',
      source: 'onnx/model.bin',
      bytes: files['onnx/model.bin'].length,
      sha256: sha(files['onnx/model.bin']),
      required: true,
    },
    {
      name: 'tokenizer.json',
      source: 'tokenizer.json',
      bytes: files['tokenizer.json'].length,
      sha256: sha(files['tokenizer.json']),
      required: true,
    },
  ];
  const run = async (argv: string[], m = manifest) => {
    const lines: string[] = [];
    const code = await script.run(argv, {
      log: (l) => lines.push(l),
      manifest: m,
    });
    return { code, lines };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ms-model-'));
    mkdirSync(join(root, 'from', 'onnx'), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, 'from', name), text);
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const target = () => join(root, 'models', MODEL_KEY);

  it('--from copies, verifies and writes MANIFEST.json; --verify-only passes', async () => {
    const out = await run([
      '--from',
      join(root, 'from'),
      '--dir',
      join(root, 'models'),
    ]);
    expect(out.code).toBe(0);
    expect(readdirSync(target()).sort()).toEqual([
      'MANIFEST.json',
      'model.bin',
      'tokenizer.json',
    ]);
    const written = JSON.parse(
      readFileSync(join(target(), 'MANIFEST.json'), 'utf8'),
    ) as { model_key: string; files: { name: string; sha256: string }[] };
    expect(written.model_key).toBe(MODEL_KEY);
    expect(written.files.map((f) => f.sha256)).toEqual(
      manifest.map((f) => f.sha256),
    );
    expect(
      (await run(['--verify-only', '--dir', join(root, 'models')])).code,
    ).toBe(0);
    // A second run keeps the verified files.
    const again = await run([
      '--from',
      join(root, 'from'),
      '--dir',
      join(root, 'models'),
    ]);
    expect(again.code).toBe(0);
    expect(again.lines.filter((l) => l.startsWith('kept'))).toHaveLength(2);
  });

  it('a sha256 mismatch fails and leaves no final file and no .part', async () => {
    const wrong = manifest.map((f, i) =>
      i === 0 ? { ...f, sha256: 'f'.repeat(64) } : f,
    );
    const out = await run(
      ['--from', join(root, 'from'), '--dir', join(root, 'models')],
      wrong,
    );
    expect(out.code).toBe(1);
    expect(out.lines.join('\n')).toMatch(/FAILED model\.bin: sha256/);
    expect(existsSync(join(target(), 'model.bin'))).toBe(false);
    expect(existsSync(join(target(), 'model.bin.part'))).toBe(false);
    expect(existsSync(join(target(), 'MANIFEST.json'))).toBe(false);
  });

  it('a size mismatch fails too', async () => {
    const wrong = manifest.map((f, i) => (i === 1 ? { ...f, bytes: 3 } : f));
    const out = await run(
      ['--from', join(root, 'from'), '--dir', join(root, 'models')],
      wrong,
    );
    expect(out.code).toBe(1);
    expect(existsSync(join(target(), 'tokenizer.json'))).toBe(false);
  });

  it('--verify-only exits 1 for a changed or missing file', async () => {
    await run(['--from', join(root, 'from'), '--dir', join(root, 'models')]);
    writeFileSync(join(target(), 'tokenizer.json'), '{"a":2}');
    const changed = await run(['--verify-only', '--dir', join(root, 'models')]);
    expect(changed.code).toBe(1);
    expect(changed.lines.join('\n')).toMatch(
      /MISMATCH tokenizer\.json: sha256/,
    );
    rmSync(join(target(), 'model.bin'));
    const missing = await run(['--verify-only', '--dir', join(root, 'models')]);
    expect(missing.lines.join('\n')).toMatch(/MISMATCH model\.bin: missing/);
  });

  it('--pause and --resume create and remove the pause file next to the model folders', async () => {
    const pauseFile = join(root, 'models', '.pause');
    // The file the API and the daemon look at (pauseFilePath()).
    expect(
      pauseFilePath({ SEARCH_EMBED_MODEL_DIR: join(root, 'models') }),
    ).toBe(pauseFile);
    const paused = await run(['--pause', '--dir', join(root, 'models')]);
    expect(paused.code).toBe(0);
    expect(existsSync(pauseFile)).toBe(true);
    // Nothing is fetched or copied by it.
    expect(existsSync(target())).toBe(false);
    expect((await run(['--resume', '--dir', join(root, 'models')])).code).toBe(
      0,
    );
    expect(existsSync(pauseFile)).toBe(false);
    // Resuming twice is fine.
    expect((await run(['--resume', '--dir', join(root, 'models')])).code).toBe(
      0,
    );
  });

  it('refuses unknown arguments', async () => {
    expect((await run(['--nope'])).code).toBe(2);
    expect((await run(['--from'])).code).toBe(2);
  });
});

describe('semantic environment', () => {
  it('the kill switch', () => {
    expect(semanticSwitchOn({})).toBe(true);
    expect(semanticSwitchOn({ SEARCH_SEMANTIC: 'on' })).toBe(true);
    for (const off of ['off', 'OFF', 'false', '0', 'disabled', 'none']) {
      expect(semanticSwitchOn({ SEARCH_SEMANTIC: off })).toBe(false);
    }
  });

  it('the model directory holds one folder per model key', () => {
    const dir = modelDir({ SEARCH_EMBED_MODEL_DIR: join(tmpdir(), 'm') });
    expect(dir).toBe(join(tmpdir(), 'm', MODEL_KEY));
    expect(pauseFilePath({ SEARCH_EMBED_MODEL_DIR: join(tmpdir(), 'm') })).toBe(
      join(tmpdir(), 'm', '.pause'),
    );
    expect(modelDir({})).toBe(
      join(process.cwd(), 'storage', 'models', MODEL_KEY),
    );
  });

  it('the socket address', () => {
    expect(socketPath({ SEARCH_EMBED_SOCKET: '/run/x.sock' })).toBe(
      '/run/x.sock',
    );
    expect(socketPath({})).toMatch(/ms-embedder/);
  });

  it('limits fall back to their defaults on bad values', () => {
    expect(embedderLimits({})).toEqual({
      idleMs: 120_000,
      maxRssMb: 650,
      minFreeMb: 600,
      threads: 1,
      arena: true,
      nice: 10,
    });
    expect(
      embedderLimits({
        SEARCH_EMBED_IDLE_MS: '30000',
        SEARCH_EMBED_MAX_RSS_MB: 'lots',
        SEARCH_EMBED_MIN_FREE_MB: '-5',
        SEARCH_EMBED_THREADS: '2',
        SEARCH_EMBED_ARENA: 'off',
        SEARCH_EMBED_NICE: '0',
      }),
    ).toEqual({
      idleMs: 30_000,
      maxRssMb: 650,
      minFreeMb: 600,
      threads: 2,
      arena: false,
      nice: 0,
    });
  });

  it('the nightly window', () => {
    expect(vectorWindow({})).toEqual(DEFAULT_VECTOR_WINDOW);
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: 'always' })).toBeNull();
    // `off` switches the rule off (as the operations guide says).
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: 'off' })).toBeNull();
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: ' OFF ' })).toBeNull();
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: '22-4' })).toEqual({
      start_hour: 22,
      end_hour: 4,
    });
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: 'night' })).toEqual(
      DEFAULT_VECTOR_WINDOW,
    );
    expect(vectorWindow({ SEARCH_VECTOR_WINDOW_UTC: '3-3' })).toEqual(
      DEFAULT_VECTOR_WINDOW,
    );
    const at = (hour: number) => new Date(Date.UTC(2026, 11, 26, hour, 30));
    expect(inVectorWindow(at(0), DEFAULT_VECTOR_WINDOW)).toBe(false);
    expect(inVectorWindow(at(1), DEFAULT_VECTOR_WINDOW)).toBe(true);
    expect(inVectorWindow(at(4), DEFAULT_VECTOR_WINDOW)).toBe(true);
    expect(inVectorWindow(at(5), DEFAULT_VECTOR_WINDOW)).toBe(false);
    expect(inVectorWindow(at(12), null)).toBe(true);
    const wrap = { start_hour: 22, end_hour: 4 };
    expect(inVectorWindow(at(23), wrap)).toBe(true);
    expect(inVectorWindow(at(3), wrap)).toBe(true);
    expect(inVectorWindow(at(12), wrap)).toBe(false);
    expect(lastWindowStart(at(12), DEFAULT_VECTOR_WINDOW).toISOString()).toBe(
      '2026-12-26T01:00:00.000Z',
    );
    expect(lastWindowStart(at(0), DEFAULT_VECTOR_WINDOW).toISOString()).toBe(
      '2026-12-25T01:00:00.000Z',
    );
  });
});
