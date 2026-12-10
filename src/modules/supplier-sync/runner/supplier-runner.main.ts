import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import sharp from 'sharp';
import { logJobTick } from '../../../common/ops/job-log';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierMaintenancePort } from '../maintenance/maintenance.types';
import { SYNC_JOB_NAME, SYNC_WORKER_ENV } from '../supplier-sync.constants';
import { registerSyncTickSink } from './job-tick.sink';
import { RUNNER_USAGE, parseRunnerArgs, syncWorkerOn } from './runner-args';
import { SupplierRunner } from './supplier-runner';
import { SupplierRunnerModule } from './supplier-runner.module';

/**
 * Entry of the supplier sync runner (PHASE1-DESIGN 3.2, PHASE2-DESIGN 13).
 *
 *   npm run supplier:runner              claim at most one QUEUED run, exit
 *   npm run supplier:runner -- --run=ID  only that run
 *   npm run supplier:sync                the sync process: pass, wait, pass
 *   ... supplier-runner --maintain       the retention pass once, exit
 *
 * Its own process: no HTTP port, a minimal Nest context (NOT AppModule), a
 * bounded heap (--max-old-space-size=768 in the npm scripts). On SIGTERM /
 * SIGINT the run is handed back (QUEUED, cursor kept) and the process exits.
 *
 * `--loop` starts only when SUPPLIER_SYNC_WORKER is exactly `on` in the
 * environment of this process: otherwise one log line and exit code 0,
 * before anything is loaded or connected. The two hand modes do not ask.
 */
async function main(): Promise<number> {
  const logger = new Logger('SupplierRunnerMain');
  const args = parseRunnerArgs(process.argv.slice(2));
  if (!args.ok) {
    logger.error(RUNNER_USAGE);
    return 2;
  }
  if (args.mode === 'loop' && !syncWorkerOn(process.env)) {
    logger.log(
      `${SYNC_WORKER_ENV} is not "on": the sync process does not start.`,
    );
    return 0;
  }

  // One image at a time and no decoder cache in this process
  // (PHASE5-DESIGN 5.4): set before anything can load a picture.
  sharp.concurrency(1);
  sharp.cache(false);

  const app = await NestFactory.createApplicationContext(SupplierRunnerModule, {
    logger: ['log', 'warn', 'error'],
  });
  const controller = new AbortController();
  const stop = () => controller.abort('shutdown');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const runner = app.get(SupplierRunner);
  let removeSink: (() => void) | null = null;
  try {
    if (args.mode === 'maintain') {
      // No beacon sink here: a hand pass must not look like a live sync
      // process on the owner's screen. The counts go to the process log.
      const counts = await app
        .get(SupplierMaintenancePort)
        .run(new Date(), controller.signal);
      logJobTick(SYNC_JOB_NAME, { outcome: 'ran', maintenance: counts });
      logger.log(`Maintenance pass done (${counts.stopped ?? 'complete'}).`);
      return 0;
    }
    if (args.mode === 'loop') {
      removeSink = registerSyncTickSink(app.get(PrismaService));
      logger.log('Sync process started.');
      const { passes } = await runner.runLoop({ signal: controller.signal });
      logger.log(`Sync process stopped after ${passes} pass(es).`);
      return 0;
    }
    const result = await runner.runOnce({
      runId: args.runId,
      signal: controller.signal,
    });
    if (result.outcome === 'idle') logger.log('No queued run.');
    return result.outcome === 'finished' && result.status === 'FAILED' ? 1 : 0;
  } finally {
    removeSink?.();
    // Closing the context flushes a storefront revalidation still waiting.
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
