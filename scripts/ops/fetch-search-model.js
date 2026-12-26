#!/usr/bin/env node
'use strict';

/**
 * Fetches the local embedding model of the smart_search app (stage 2,
 * plans/smart-search/PLAN.md) and verifies it. Run by ops, once per server,
 * at deploy:
 *
 *   node scripts/ops/fetch-search-model.js                 download + verify
 *   node scripts/ops/fetch-search-model.js --verify-only   re-hash what is there
 *   node scripts/ops/fetch-search-model.js --from <dir>    copy from a local
 *        directory with the Hugging Face layout (air-gapped install, dev)
 *   node scripts/ops/fetch-search-model.js --pause         create <dir>/.pause: the
 *        embedder process exits within seconds and is not started again
 *        (before a build or any other heavy job on the machine)
 *   node scripts/ops/fetch-search-model.js --resume        remove <dir>/.pause
 *   --dir <path>   model directory (default: SEARCH_EMBED_MODEL_DIR, else
 *                  <cwd>/storage/models)
 *
 * Never run at boot, by the API or by a request. Every file is pinned by
 * size and sha256: it is written to `<name>.part`, hashed while it streams,
 * and only renamed into place when both match. A mismatch is a hard failure
 * (exit 1) and leaves no final file. No dependency: Node 22 only.
 *
 * MANIFEST must equal MODEL_FILES of
 * src/modules/smart-search/semantic/embed-model.ts (a spec checks).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MODEL_KEY = 'me5s-q8-v1';
const MODEL_REPO = 'Xenova/multilingual-e5-small';
/** Commit of the repository (the same as in embed-model.ts): immutable URLs. */
const MODEL_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
/** No answer from the server for this long fails the fetch. */
const CONNECT_TIMEOUT_MS = 30_000;
/** One file must be complete within this long. */
const FILE_TIMEOUT_MS = 20 * 60_000;

const MANIFEST = [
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
];

const urlOf = (file) =>
  `https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_REVISION}/${file.source}`;

function parseArgs(argv) {
  const out = {
    verifyOnly: false,
    from: null,
    dir: null,
    help: false,
    pause: false,
    resume: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--verify-only') out.verifyOnly = true;
    else if (arg === '--pause') out.pause = true;
    else if (arg === '--resume') out.resume = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--from' || arg === '--dir') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a path`);
      out[arg.slice(2)] = value;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  return out;
}

/** Directory of the model's files: <base>/<MODEL_KEY>. */
function targetDir(dirArg, env = process.env) {
  const base =
    dirArg ||
    (env.SEARCH_EMBED_MODEL_DIR || '').trim() ||
    path.join(process.cwd(), 'storage', 'models');
  return path.join(path.resolve(base), MODEL_KEY);
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** Problems of the files in `dir` against the manifest; empty = verified. */
async function verifyDir(dir, manifest = MANIFEST) {
  const problems = [];
  for (const file of manifest) {
    const full = path.join(dir, file.name);
    if (!fs.existsSync(full)) {
      problems.push(`${file.name}: missing`);
      continue;
    }
    const got = await hashFile(full);
    if (got.bytes !== file.bytes) {
      problems.push(`${file.name}: ${got.bytes} bytes, expected ${file.bytes}`);
    } else if (got.sha256 !== file.sha256) {
      problems.push(`${file.name}: sha256 ${got.sha256}, expected ${file.sha256}`);
    }
  }
  return problems;
}

/**
 * Streams one file into `<dir>/<name>.part` while hashing it, then renames
 * it into place only when size and sha256 are the pinned ones.
 */
async function installFile(file, dir, open) {
  const final = path.join(dir, file.name);
  const part = `${final}.part`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    const source = await open(file);
    source.on('data', (chunk) => {
      hash.update(chunk);
      bytes += chunk.length;
    });
    await pipeline(source, fs.createWriteStream(part));
    const sha256 = hash.digest('hex');
    if (bytes !== file.bytes) {
      throw new Error(`${file.name}: ${bytes} bytes, expected ${file.bytes}`);
    }
    if (sha256 !== file.sha256) {
      throw new Error(`${file.name}: sha256 ${sha256}, expected ${file.sha256}`);
    }
    fs.renameSync(part, final);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

const openLocal = (fromDir) => (file) => {
  const full = path.join(fromDir, ...file.source.split('/'));
  if (!fs.existsSync(full)) throw new Error(`${file.name}: not found in ${fromDir}`);
  return fs.createReadStream(full);
};

const openRemote = async (file) => {
  const abort = new AbortController();
  const stop = (why) => abort.abort(new Error(`${file.name}: ${why} (${urlOf(file)})`));
  const connect = setTimeout(() => stop('no answer in time'), CONNECT_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(urlOf(file), { redirect: 'follow', signal: abort.signal });
  } finally {
    clearTimeout(connect);
  }
  if (!response.ok || !response.body) {
    throw new Error(`${file.name}: HTTP ${response.status} from ${urlOf(file)}`);
  }
  // A stalled download ends too: the stream fails and no file is kept.
  const whole = setTimeout(() => stop('download took too long'), FILE_TIMEOUT_MS);
  const body = Readable.fromWeb(response.body);
  body.once('close', () => clearTimeout(whole));
  return body;
};

/**
 * @param {string[]} argv
 * @param {{ log?: (line: string) => void, env?: NodeJS.ProcessEnv, manifest?: typeof MANIFEST }} [io]
 * @returns {Promise<number>} exit code
 */
async function run(argv, io = {}) {
  const log = io.log || ((line) => console.log(line));
  const manifest = io.manifest || MANIFEST;
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    log(String(err.message || err));
    return 2;
  }
  if (args.help) {
    log(
      'Usage: node scripts/ops/fetch-search-model.js [--verify-only | --pause | --resume] [--from <dir>] [--dir <path>]',
    );
    return 0;
  }
  const dir = targetDir(args.dir, io.env);
  if (args.pause || args.resume) {
    // The pause file lives next to the model folders (pauseFilePath()).
    const pauseFile = path.join(path.dirname(dir), '.pause');
    if (args.pause) {
      fs.mkdirSync(path.dirname(pauseFile), { recursive: true });
      fs.writeFileSync(pauseFile, `${new Date().toISOString()}\n`);
      log(`PAUSED ${pauseFile}`);
    } else {
      fs.rmSync(pauseFile, { force: true });
      log(`RESUMED ${pauseFile}`);
    }
    return 0;
  }
  if (args.verifyOnly) {
    const problems = await verifyDir(dir, manifest);
    for (const problem of problems) log(`MISMATCH ${problem}`);
    log(problems.length ? `FAILED ${dir}` : `OK ${dir} (${MODEL_KEY})`);
    return problems.length ? 1 : 0;
  }

  fs.mkdirSync(dir, { recursive: true });
  const open = args.from ? openLocal(path.resolve(args.from)) : openRemote;
  try {
    for (const file of manifest) {
      const full = path.join(dir, file.name);
      // A file that is already there and verifies is kept.
      if (fs.existsSync(full)) {
        const got = await hashFile(full);
        if (got.bytes === file.bytes && got.sha256 === file.sha256) {
          log(`kept    ${file.name}`);
          continue;
        }
        fs.rmSync(full, { force: true });
      }
      log(`${args.from ? 'copy   ' : 'fetch  '} ${file.name} (${file.bytes} bytes)`);
      await installFile(file, dir, open);
    }
  } catch (err) {
    log(`FAILED ${String(err.message || err)}`);
    return 1;
  }
  fs.writeFileSync(
    path.join(dir, 'MANIFEST.json'),
    `${JSON.stringify(
      {
        model_key: MODEL_KEY,
        repo: MODEL_REPO,
        revision: MODEL_REVISION,
        files: manifest.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
      },
      null,
      2,
    )}\n`,
  );
  log(`OK ${dir} (${MODEL_KEY})`);
  return 0;
}

module.exports = {
  MANIFEST,
  MODEL_KEY,
  MODEL_REPO,
  MODEL_REVISION,
  run,
  targetDir,
  urlOf,
  verifyDir,
};

if (require.main === module) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
