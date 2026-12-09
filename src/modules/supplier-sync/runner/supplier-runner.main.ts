import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SupplierRunner } from './supplier-runner';
import { SupplierRunnerModule } from './supplier-runner.module';

/**
 * Entry of the supplier sync runner (design 3.2). Started by hand by the
 * platform operator:
 *
 *   npm run supplier:runner              claim at most one QUEUED run, exit
 *   npm run supplier:runner -- --run=ID  only that run
 *
 * Its own process: no HTTP port, a minimal Nest context (NOT AppModule), a
 * bounded heap (--max-old-space-size=768 in the npm script, as plan 3.4 sets for the sync process). On SIGTERM /
 * SIGINT the run is handed back (QUEUED, cursor kept) and the process exits.
 */
async function main(): Promise<number> {
  const logger = new Logger('SupplierRunnerMain');
  const args = process.argv.slice(2);
  const runArg = args.find((a) => a.startsWith('--run='));
  const runId = runArg ? runArg.slice('--run='.length).trim() : undefined;
  const unknown = args.filter((a) => a !== '--once' && !a.startsWith('--run='));
  if (unknown.length || (runArg && !runId)) {
    logger.error('Usage: supplier-runner [--once] [--run=<run id>]');
    return 2;
  }

  const app = await NestFactory.createApplicationContext(SupplierRunnerModule, {
    logger: ['log', 'warn', 'error'],
  });
  const controller = new AbortController();
  const stop = () => controller.abort('shutdown');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const result = await app
      .get(SupplierRunner)
      .runOnce({ runId, signal: controller.signal });
    if (result.outcome === 'idle') logger.log('No queued run.');
    return result.outcome === 'finished' && result.status === 'FAILED' ? 1 : 0;
  } finally {
    await app.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    // Only the error class is printed: nothing of a request can leak.
    process.stderr.write(
      `Supplier runner failed (${e instanceof Error ? e.name : 'Error'}).\n`,
    );
    process.exitCode = 1;
  },
);
