import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TurnstileService } from '../../common/security/turnstile.service';
import { ReviewsStorefrontController } from './reviews-storefront.controller';
import { ReviewsCreatorController } from './reviews-creator.controller';
import { ReviewsService } from './reviews.service';
import { ReviewLinkTokenService } from './review-link-token.service';
import { ReviewNotificationsService } from './review-notifications.service';

// M171 product reviews (store app `reviews`). Imports only globals (Prisma,
// Config, StoreApps, Revalidation) plus an option-less JwtModule (the secret
// is passed per call, rotation aware), so OrdersModule can import it for the
// hideForOrders hook without a cycle. TurnstileService is stateless (config
// only), provided here as in AuthModule. M183: ReviewNotificationsService
// (review request + owner mails) uses the global MailModule and the global,
// optional RetentionModule.
@Module({
  imports: [JwtModule.register({})],
  controllers: [ReviewsStorefrontController, ReviewsCreatorController],
  providers: [
    ReviewsService,
    ReviewLinkTokenService,
    TurnstileService,
    ReviewNotificationsService,
  ],
  exports: [ReviewsService],
})
export class ReviewsModule {}
