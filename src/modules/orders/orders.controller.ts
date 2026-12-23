import {
  Controller,
  Delete,
  Get,
  Post,
  Put,
  Param,
  Body,
  Query,
  UseGuards,
  Headers,
  BadRequestException,
  ForbiddenException,
  Inject,
  Optional,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { OrdersService } from './orders.service';
import {
  BulkOrderIdsDto,
  CreateOrderDto,
  DeleteOrderDto,
  SetOrderTestFlagDto,
  UpdateOrderInternalNoteDto,
  UpdateOrderStatusDto,
  UpdateFulfillmentDto,
} from './dto/order.dto';
import { CurrentUser, Roles, type RequestUser } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { OrderStatus, UserRole } from '@prisma/client';
import {
  STOREFRONT_VIEWER_HEADER,
  StorefrontGateService,
} from '../storefront/storefront-gate.service';
import { ReqMeta, type RequestMeta } from '../security/request-meta';
import { buildTrackingContext } from '../meta-capi/tracking-context';
import {
  AB_ATTRIBUTION_PORT,
  fireAbAttribution,
  type AbAttributionPort,
} from '../../common/ports/ab-attribution.port';

/** `?deleted=1|true` of GET /orders (order trash, M69). */
function parseDeletedFlag(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true';
}

@Controller('orders')
@UseGuards(AuthGuard('jwt'))
export class OrdersController {
  constructor(
    private ordersService: OrdersService,
    private gate: StorefrontGateService,
    // A/B experiments (M181): optional and trailing, so positional spec
    // constructors stay valid. Absent = no order is ever attributed.
    @Optional()
    @Inject(AB_ATTRIBUTION_PORT)
    private abAttribution?: AbAttributionPort,
  ) {}

  // Customer — إنشاء طلب من السلة
  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.CUSTOMER)
  // Optional `X-Storefront-Viewer: Bearer <token>` (FIXES-1 item 4): on a
  // store that is not LIVE the owner / an admin may place a Stripe order
  // paid through the store's TEST own key (created with is_test).
  create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateOrderDto,
    @ReqMeta() meta: RequestMeta,
    @Headers(STOREFRONT_VIEWER_HEADER) viewerHeader?: string,
  ) {
    const preLiveViewer = this.gate.preLiveCheck(viewerHeader);
    // Optional `tracking` body field (Meta Conversions API): kept with the
    // client IP / user agent; null when the storefront sent none.
    const trackingContext = buildTrackingContext(dto.tracking, meta);
    const created = this.ordersService.create(userId, dto, {
      // Terms checkbox (M190): the IP / user agent travel only with an
      // acceptance, to be stored with it; nothing else reads them.
      ...(dto.terms_accepted === true ? { requestMeta: meta } : {}),
      ...(preLiveViewer ? { preLiveViewer } : {}),
      ...(trackingContext ? { trackingContext } : {}),
    });
    // A/B experiments (M181): only with an `ab` body field, after the order
    // exists, never awaited. The answer below is the untouched promise.
    fireAbAttribution(this.abAttribution, created, dto.ab, (port, order) =>
      port.attributeOrder((order as { id?: string })?.id ?? '', dto.ab),
    );
    return created;
  }

  // Customer — طلباتي
  @Get('my')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CUSTOMER)
  findMyOrders(
    @CurrentUser('id') userId: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.ordersService.findByCustomer(
      userId,
      page ? +page : undefined,
      limit ? +limit : undefined,
    );
  }

  // All orders — Admin sees all, Provider/Creator sees their own
  @Get()
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.PROVIDER, UserRole.CREATOR)
  async findAll(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('status') status?: string,
    // Markets app: only orders placed in this market (key).
    @Query('market') market?: string,
    // b2b app: 'company' | 'person' (anything else is ignored).
    @Query('buyer') buyer?: string,
    // Production app (creators only): 'in_production' | 'ready' |
    // 'not_started'; ignored for other values, roles and stores without it.
    @Query('production') production?: string,
    // Order trash (M69): `1` / `true` = only trashed orders (the Deleted
    // tab, creators and admins); absent / `0` = live orders only.
    @Query('deleted') deleted?: string,
  ) {
    // Validate the optional status filter against the OrderStatus enum so an
    // unknown value gets a friendly 400 instead of a database error.
    let statusFilter: OrderStatus | undefined;
    if (status) {
      if (!Object.values(OrderStatus).includes(status as OrderStatus)) {
        throw new BadRequestException({
          code: 'ORDER_INVALID_STATUS_FILTER',
          message: `"${status}" is not a valid order status. Allowed values: ${Object.values(OrderStatus).join(', ')}.`,
        });
      }
      statusFilter = status as OrderStatus;
    }
    const onlyDeleted = parseDeletedFlag(deleted);
    // A provider never sees trashed orders: say so instead of silently
    // answering the live list.
    if (onlyDeleted && role === UserRole.PROVIDER) {
      throw new ForbiddenException({
        code: 'ORDER_TRASH_FORBIDDEN',
        message: 'Only the store owner or an admin can list deleted orders.',
      });
    }

    if (role === UserRole.ADMIN) {
      return this.ordersService.findAll(
        page ? +page : undefined,
        limit ? +limit : undefined,
        statusFilter,
        market || undefined,
        buyer || undefined,
        onlyDeleted,
      );
    }
    // Provider/Creator — find relevant orders
    return this.ordersService.findByRole(
      userId,
      role,
      page ? +page : undefined,
      limit ? +limit : undefined,
      statusFilter,
      market || undefined,
      buyer || undefined,
      production || undefined,
      onlyDeleted,
    );
  }

  // Provider/Creator — الطلبات الواردة
  @Get('fulfiller/:fulfillerId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  findByFulfiller(
    @Param('fulfillerId') fulfillerId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.ordersService.findByFulfiller(
      fulfillerId,
      userId,
      role,
      page ? +page : undefined,
      limit ? +limit : undefined,
    );
  }

  // ── Order trash (M69) ─────────────────────────────────────────────────────
  // The `bulk/*` routes are declared before every `:id` route so "bulk" is
  // never read as an order id.

  // Creator (own store) / Admin — trash several orders; one transaction per
  // order, non-deletable ones are reported in `skipped`.
  @Post('bulk/delete')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CREATOR, UserRole.ADMIN)
  bulkDelete(
    @Body() dto: BulkOrderIdsDto,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.bulkDeleteOrders(dto.ids, user, dto.reason, meta);
  }

  // Creator (own store) / Admin — restore several trashed orders.
  @Post('bulk/restore')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CREATOR, UserRole.ADMIN)
  bulkRestore(
    @Body() dto: BulkOrderIdsDto,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.bulkRestoreOrders(dto.ids, user, meta);
  }

  @Get(':id')
  findById(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: UserRole,
  ) {
    return this.ordersService.findById(id, userId, role);
  }

  // Creator (own store) / Admin — soft delete (409 ORDER_NOT_DELETABLE for
  // a paid / invoiced / paid-out real order).
  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CREATOR, UserRole.ADMIN)
  deleteOrder(
    @Param('id') id: string,
    @Body() dto: DeleteOrderDto,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.deleteOrder(id, user, dto?.reason, meta);
  }

  // Creator (own store) / Admin — restore a trashed order.
  @Post(':id/restore')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CREATOR, UserRole.ADMIN)
  restoreOrder(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.restoreOrder(id, user, meta);
  }

  // Admin — mark an order as test (leaves the statistics, becomes
  // deletable) or remove the flag again.
  @Put(':id/test-flag')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  setTestFlag(
    @Param('id') id: string,
    @Body() dto: SetOrderTestFlagDto,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.setTestFlag(id, dto.is_test, user, meta);
  }

  // Creator (own store) / Admin — set, change or clear the staff-only
  // internal note of an order (M187). Never shown to the customer.
  @Put(':id/internal-note')
  @UseGuards(RolesGuard)
  @Roles(UserRole.CREATOR, UserRole.ADMIN)
  updateInternalNote(
    @Param('id') id: string,
    @Body() dto: UpdateOrderInternalNoteDto,
    @CurrentUser() user: RequestUser,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.ordersService.updateInternalNote(
      id,
      dto.internal_note,
      dto.expected_updated_at,
      user,
      meta,
    );
  }

  // Provider/Creator/Admin — تحديث حالة الطلب
  @Put(':id/status')
  @UseGuards(RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR, UserRole.ADMIN)
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: UserRole,
  ) {
    return this.ordersService.updateStatus(id, dto, userId, userRole);
  }

  // Provider/Creator — تحديث حالة التنفيذ لعنصر
  @Put(':orderId/items/:itemId/fulfillment')
  @UseGuards(RolesGuard)
  @Roles(UserRole.PROVIDER, UserRole.CREATOR)
  updateFulfillment(
    @Param('orderId') orderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateFulfillmentDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: UserRole,
  ) {
    return this.ordersService.updateFulfillment(
      orderId,
      itemId,
      dto,
      userId,
      userRole,
    );
  }
}
