import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { KustomService } from './kustom/kustom.service';
import { KustomController } from './kustom/kustom.controller';
import { KustomCheckoutService } from './kustom/kustom-checkout.service';
import { KustomCheckoutController } from './kustom/kustom-checkout.controller';
import { OrdersModule } from '../orders/orders.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { TaxesModule } from '../taxes/taxes.module';
import { MarketsModule } from '../markets/markets.module';
import { B2bModule } from '../b2b/b2b.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { DesignerRenderModule } from '../designer/designer-render.module';
import { DesignerCoreModule } from '../designer/designer-core.module';
import { MagicLinkModule } from '../auth/magic-link.module';
import { GuestOrderTokenModule } from '../auth/guest-order-token.module';
import { AbTestingModule } from '../ab-testing/ab-testing.module';
import { DevicesModule } from '../devices/devices.module';
import { TransferReversalService } from './transfer-reversal.service';
import { StorefrontGateModule } from '../storefront/storefront-gate.service';

// PrismaModule, CryptoModule and MailModule are @Global, so PrismaService,
// CryptoService and MailService are injectable here without importing them.
// Shipping and coupons are reached through OrdersService (quoteLines), which
// keeps the session total on exactly the code path that prices the order.
// TaxesModule (no imports of its own, so no cycle) provides TaxService for the
// order-first tax backfill in KustomService.createSession. MarketsModule
// (no imports of its own either) provides MarketsContextService so the
// public config and both Kustom flows can resolve a market. B2bModule
// (imports nothing) provides B2bService for the buyer type / company
// wiring of both Kustom flows. InvoicesModule (imports only globals)
// provides InvoiceTriggersService for the paid / refund call sites.
// DesignerRenderModule (imports only globals + the designer assets module)
// provides DesignerTriggersService for the paid call sites (M4.2 WP5).
// DesignerCoreModule (cycle-free, imports only the designer asset / render
// modules) provides DesignerCartService for the Kustom session ownership
// check of designer lines. MagicLinkModule (imports only globals) provides
// AccountCredentialsService for the credentials email of Kustom guest
// accounts.
@Module({
  imports: [
    ConfigModule,
    MagicLinkModule,
    OrdersModule,
    NotificationsModule,
    TaxesModule,
    MarketsModule,
    B2bModule,
    InvoicesModule,
    DesignerRenderModule,
    DesignerCoreModule,
    // Optional-auth viewer of GET /payments/config (test-key preview).
    StorefrontGateModule,
    // Guest checkout: the order-bound token of the two guest payment routes.
    GuestOrderTokenModule,
    // M181: checkout attribution port of the A/B experiments app (imports
    // only globals, no cycle).
    AbTestingModule,
    // M191: push of a paid order (Stripe / Kustom) to the store owner's
    // phones (imports only globals, no cycle).
    DevicesModule,
  ],
  controllers: [PaymentsController, KustomController, KustomCheckoutController],
  providers: [
    PaymentsService,
    KustomService,
    KustomCheckoutService,
    TransferReversalService,
  ],
  exports: [PaymentsService, KustomService, KustomCheckoutService],
})
export class PaymentsModule {}
