import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CryptoModule } from '../../../common/crypto/crypto.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { DryRunExecutor } from '../runs/dry-run.executor';
import { LedgerWriter } from '../runs/ledger-writer';
import { RunClaimService } from '../runs/run-claim.service';
import { SupplierRunner } from './supplier-runner';

/**
 * Module of the sync runner process (design 3.1, 3.2). Loaded ONLY by
 * runner/supplier-runner.main.ts, never by AppModule.
 *
 * It must not import AppModule: the platform's workers (importer, retention,
 * backup, designer queue) are on when their flag is unset, so a second
 * process that loaded AppModule would start all of them. This module holds
 * config, the database client, the crypto service and the runner's own
 * providers, and nothing else.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    CryptoModule,
  ],
  providers: [
    ConnectorRegistry,
    LedgerWriter,
    RunClaimService,
    DryRunExecutor,
    SupplierRunner,
  ],
})
export class SupplierRunnerModule {}
