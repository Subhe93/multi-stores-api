import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { HoldConnectionDto } from '../dto/schedule.dto';
import { SupplierAdminService } from './supplier-admin.service';

/**
 * Platform admin routes of the supplier sync (PHASE4-DESIGN 14.3): the
 * overview of every connection and the hold switch. ADMIN only; no answer
 * holds a credential, a token or a cost.
 */
@Controller('admin/supplier-sync')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN)
export class SupplierSyncAdminController {
  constructor(private readonly admin: SupplierAdminService) {}

  @Get('connections')
  list() {
    return this.admin.list();
  }

  @Post('connections/:id/hold')
  @HttpCode(200)
  hold(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: HoldConnectionDto,
  ) {
    return this.admin.hold(id, dto.note);
  }

  @Post('connections/:id/release')
  @HttpCode(200)
  release(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.admin.release(id);
  }
}
