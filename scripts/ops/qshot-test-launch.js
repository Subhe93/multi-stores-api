/**
 * Online trial of the QShot purchase flow: turns on cash on delivery and asks
 * for go-live for the TEST store `qshot-test`, through the owner API. Refused
 * for every other store: the real store gets its payment and go-live by hand.
 *
 *   QSHOT_STORE_SLUG=qshot-test node scripts/ops/qshot-test-launch.js --expect-env=local --api=<base> --password-stdin < <access file>   (dry run)
 *   ... --apply
 *
 * The password comes from the access file of qshot-store-create.js and is
 * never printed. When the platform does not approve by itself, an
 * administrator approves the request in the admin queue.
 */
const fs = require('fs');
const lib = require('./qshot-store-lib');
const { createClient, parseCredentials } = require('./qshot-store-setup');

async function main(argv, deps = {}) {
  const log = deps.log || console.log;
  const args = lib.parseArgs(argv, { values: ['expect-env', 'api', 'email'], flags: ['apply', 'password-stdin'] });
  const slug = deps.storeSlug || lib.STORE_SLUG;
  if (slug !== lib.TEST_STORE_SLUG) throw new Error(`Only for the store ${lib.TEST_STORE_SLUG} (set QSHOT_STORE_SLUG); nothing written.`);
  const base = lib.assertApiEnv(args['expect-env'], args.api);
  if (!args['password-stdin']) throw new Error('--password-stdin is required: redirect the access file into the script.');
  const client = createClient(base, deps.fetch || fetch);
  const creds = parseCredentials(deps.stdin ? deps.stdin() : fs.readFileSync(0, 'utf8'));
  client.secrets.add(creds.password);
  try {
    await client.login((args.email || creds.email).toLowerCase(), creds.password);
    const store = await client.get('/stores/my/store');
    if (store?.slug !== slug) throw new Error(`This account owns store "${store?.slug}", not "${slug}"; nothing written.`);
    log(`store ${slug}: status ${store.status}, cash on delivery ${store.cod_enabled ? 'on' : 'off'}`);
    log(`go-live checklist: ${JSON.stringify(store.golive_checklist ?? null)}`);
    if (!args.apply) return void log('Dry run: nothing written. Re-run with --apply to write.');
    if (!store.cod_enabled) {
      await client.put('/stores/my/store', { cod_enabled: true });
      log('cash on delivery: saved');
    }
    if (store.status === 'LIVE') return void log('Already LIVE.');
    const res = await client.post('/stores/my/golive');
    log(`go-live requested: status ${res?.status}${res?.status === 'LIVE' ? '' : ' (an administrator must approve it)'}`);
  } catch (err) {
    throw new Error(client.redact(err.message));
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
