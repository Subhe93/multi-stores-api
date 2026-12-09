#!/usr/bin/env node
// Measures how long the withdrawal of the catalog_quote app takes to reach
// every local process (plans/namez-business/PHASE6-DESIGN.md, section 8.4).
//
// LOCAL ONLY: every URL must be on 127.0.0.1 or localhost, anything else is
// refused before the first request. The admin bearer is taken from the
// environment variable ADMIN_BEARER of the shell that starts the script; it
// is never read from a file and never printed.
//
// Usage (two local API processes on the throwaway database, one local
// `next start`):
//   ADMIN_BEARER=... node scripts/measure-app-rollback.mjs \
//     --api http://127.0.0.1:3001,http://127.0.0.1:3002 \
//     --web http://127.0.0.1:3000 \
//     --slug <store slug> --creator <creator id> [--runs 5] [--timeout 90000]
//
// One run: the app is made available, the script waits until every target
// sees it, then withdraws it. T0 = the admin call returns. Every 100 ms it
// asks each API process for the public preview route until it answers the
// neutral 404, and (when --web is given) the cart page of the store until it
// stops redirecting. Prints minimum, median and maximum per target in ms.
// For the cache-lifetime case start the second API process with
// STORE_APPS_LISTEN=off and run again.

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .map((a, i, all) => (a.startsWith('--') ? [a.slice(2), all[i + 1]] : null))
    .filter(Boolean),
);

function localUrl(raw, name) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`REFUSED: ${name} is not a URL`);
  }
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error(`REFUSED: ${name} host ${url.hostname} is not local`);
  }
  return raw.replace(/\/+$/, '');
}

const apis = String(args.api ?? '')
  .split(',')
  .filter(Boolean)
  .map((u, i) => localUrl(u, `--api[${i}]`));
const web = args.web ? localUrl(args.web, '--web') : null;
const slug = args.slug;
const creator = args.creator;
const runs = Number(args.runs ?? 5);
const timeoutMs = Number(args.timeout ?? 90_000);
const bearer = process.env.ADMIN_BEARER;

if (!apis.length || !slug || !creator) {
  console.error(
    'usage: --api <url[,url]> --slug <slug> --creator <id> [--web <url>] [--runs 5]',
  );
  process.exit(2);
}
if (!bearer) {
  console.error('ADMIN_BEARER is not set in this shell');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function setAvailable(available) {
  const res = await fetch(
    `${apis[0]}/stores/by-creator/${creator}/apps/catalog_quote/available`,
    {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ available }),
    },
  );
  if (!res.ok) throw new Error(`admin call answered ${res.status}`);
}

/** true while the app is in effect on this API process. */
async function apiSeesApp(base) {
  const res = await fetch(`${base}/storefront/${slug}/quote-requests/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lines: [] }),
  });
  return res.status !== 404;
}

/** true while the web still redirects the cart page of the store. */
async function webRedirects() {
  const res = await fetch(`${web}/store/${slug}/cart`, { redirect: 'manual' });
  return res.status >= 300 && res.status < 400;
}

const targets = [
  ...apis.map((base, i) => [`api[${i}]`, () => apiSeesApp(base)]),
  ...(web ? [['web /cart', webRedirects]] : []),
];

async function waitAll(expected) {
  const t0 = performance.now();
  const done = new Map();
  while (done.size < targets.length) {
    for (const [name, probe] of targets) {
      if (done.has(name)) continue;
      let state;
      try {
        state = await probe();
      } catch {
        state = null;
      }
      if (state === expected) done.set(name, performance.now() - t0);
    }
    if (performance.now() - t0 > timeoutMs) break;
    await sleep(100);
  }
  return done;
}

const samples = new Map(targets.map(([name]) => [name, []]));
for (let run = 1; run <= runs; run++) {
  await setAvailable(true);
  await waitAll(true);
  await setAvailable(false);
  const done = await waitAll(false);
  for (const [name] of targets) {
    samples.get(name).push(done.has(name) ? Math.round(done.get(name)) : null);
  }
  console.log(`run ${run}: ${JSON.stringify(Object.fromEntries(done))}`);
}

for (const [name, values] of samples) {
  const ok = values.filter((v) => v !== null).sort((a, b) => a - b);
  const line = ok.length
    ? `min ${ok[0]} ms, median ${ok[Math.floor(ok.length / 2)]} ms, max ${ok[ok.length - 1]} ms`
    : 'never reached';
  console.log(
    `${name}: ${line}${ok.length < values.length ? ` (${values.length - ok.length} timed out)` : ''}`,
  );
}
