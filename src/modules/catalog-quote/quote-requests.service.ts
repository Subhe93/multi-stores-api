import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  EXPORT_MAX_ROWS,
  LIST_LIMIT_MAX,
  MAX_RESENDS_PER_TARGET,
  QUOTE_REQUEST_NOT_FOUND,
  QUOTE_RESEND_LIMIT,
  QUOTE_RESEND_SPAM,
  QUOTE_STATUSES,
  type QuoteStatus,
} from './catalog-quote.constants';
import {
  resendCount,
  toQuoteDetail,
  toQuoteListItem,
  type QuoteDetail,
  type QuoteListItem,
} from './catalog-quote.views';
import type {
  ExportQuoteRequestsQueryDto,
  ListQuoteRequestsQueryDto,
} from './dto/owner-quote.dto';
import { QuoteMailService, type QuoteMailTarget } from './quote-mail.service';

export interface QuoteListAnswer {
  items: QuoteListItem[];
  total: number;
  page: number;
  limit: number;
  /** Requests per status of the whole store (not of the filter). */
  counts: Record<QuoteStatus, number>;
}

const DEFAULT_LIMIT = 20;

/** A cell a spreadsheet could run as a formula gets a leading apostrophe. */
export function csvCell(value: unknown): string {
  let text =
    value === null || value === undefined
      ? ''
      : value instanceof Date
        ? value.toISOString()
        : String(value as string | number);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_HEADER = [
  'number',
  'created_at',
  'status',
  'company',
  'name',
  'org_number',
  'email',
  'phone',
  'needed_by',
  'print_choice',
  'total_pieces',
  'estimated_total',
  'currency',
  'locale',
  'message',
] as const;

const errorName = (err: unknown): string =>
  err instanceof Error ? err.constructor.name : typeof err;

/**
 * Owner side of the catalog_quote app: list, detail, status, note, resend,
 * delete and CSV export of the quote requests of the caller's own store.
 * Every query is scoped by the store id of the JWT; a request of another
 * store answers 404. Events carry facts only (never the note text or a
 * contact value); logs carry ids only.
 */
@Injectable()
export class QuoteRequestsService {
  private readonly logger = new Logger(QuoteRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: QuoteMailService,
  ) {}

  /** Overridable clock (specs). */
  protected now(): Date {
    return new Date();
  }

  async list(
    storeId: string,
    query: ListQuoteRequestsQueryDto,
  ): Promise<QuoteListAnswer> {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, LIST_LIMIT_MAX);
    const q = (query.q ?? '').trim();
    const where: Prisma.QuoteRequestWhereInput = {
      store_id: storeId,
      ...(query.status ? { status: query.status } : {}),
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: 'insensitive' } },
              { company: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { name: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total, grouped] = await Promise.all([
      this.prisma.quoteRequest.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.quoteRequest.count({ where }),
      this.prisma.quoteRequest.groupBy({
        by: ['status'],
        where: { store_id: storeId },
        _count: { _all: true },
      }),
    ]);
    const counts = Object.fromEntries(
      QUOTE_STATUSES.map((s) => [s, 0]),
    ) as Record<QuoteStatus, number>;
    for (const g of grouped) {
      if ((QUOTE_STATUSES as readonly string[]).includes(g.status)) {
        counts[g.status as QuoteStatus] = g._count._all;
      }
    }
    const now = this.now();
    return {
      items: rows.map((r) => toQuoteListItem(r, now)),
      total,
      page,
      limit,
      counts,
    };
  }

  async newCount(storeId: string): Promise<{ count: number }> {
    return {
      count: await this.prisma.quoteRequest.count({
        where: { store_id: storeId, status: 'NEW' },
      }),
    };
  }

  async detail(
    storeId: string,
    id: string,
    viewerId: string,
  ): Promise<QuoteDetail> {
    const row = await this.prisma.quoteRequest.findFirst({
      where: { id, store_id: storeId },
      include: {
        lines: { orderBy: { position: 'asc' } },
        events: { orderBy: [{ created_at: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!row) throw new NotFoundException(QUOTE_REQUEST_NOT_FOUND);
    return toQuoteDetail(row, this.now(), viewerId);
  }

  /** Any of the six states may follow any other; each change is an event. */
  async setStatus(
    storeId: string,
    id: string,
    status: QuoteStatus,
    actorId: string,
  ): Promise<QuoteDetail> {
    const current = await this.owned(storeId, id);
    if (current.status !== status) {
      await this.write(id, () =>
        this.prisma.$transaction([
          this.prisma.quoteRequest.updateMany({
            where: { id, store_id: storeId },
            data: { status },
          }),
          this.prisma.quoteRequestEvent.create({
            data: {
              request_id: id,
              store_id: storeId,
              actor_id: actorId,
              actor_role: 'OWNER',
              type: 'STATUS',
              data: { from: current.status, to: status },
            },
          }),
        ]),
      );
    }
    return this.detail(storeId, id, actorId);
  }

  /** The note text is stored on the request only, never in the event. */
  async setNote(
    storeId: string,
    id: string,
    note: string,
    actorId: string,
  ): Promise<QuoteDetail> {
    await this.owned(storeId, id);
    const text = note.trim();
    await this.write(id, () =>
      this.prisma.$transaction([
        this.prisma.quoteRequest.updateMany({
          where: { id, store_id: storeId },
          data: { internal_note: text || null },
        }),
        this.prisma.quoteRequestEvent.create({
          data: {
            request_id: id,
            store_id: storeId,
            actor_id: actorId,
            actor_role: 'OWNER',
            type: 'NOTE',
            data: { cleared: text === '' },
          },
        }),
      ]),
    );
    return this.detail(storeId, id, actorId);
  }

  async resend(
    storeId: string,
    id: string,
    target: 'owner' | 'customer' | 'both',
    actorId: string,
  ): Promise<QuoteDetail> {
    const row = await this.prisma.quoteRequest.findFirst({
      where: { id, store_id: storeId },
      select: {
        status: true,
        events: {
          where: { type: 'RESEND' },
          select: { type: true, data: true },
        },
      },
    });
    if (!row) throw new NotFoundException(QUOTE_REQUEST_NOT_FOUND);
    const targets: QuoteMailTarget[] =
      target === 'both' ? ['owner', 'customer'] : [target];
    if (row.status === 'SPAM' && targets.includes('customer')) {
      throw new BadRequestException(QUOTE_RESEND_SPAM);
    }
    for (const t of targets) {
      if (resendCount(row.events, t) >= MAX_RESENDS_PER_TARGET) {
        throw new ConflictException({ ...QUOTE_RESEND_LIMIT, target: t });
      }
    }
    await this.mail.send(id, targets, { id: actorId, role: 'OWNER' });
    return this.detail(storeId, id, actorId);
  }

  /** Erasure on request: the request with its lines and events (cascade). */
  async remove(storeId: string, id: string): Promise<void> {
    const deleted = await this.prisma.quoteRequest.deleteMany({
      where: { id, store_id: storeId },
    });
    if (deleted.count === 0) {
      throw new NotFoundException(QUOTE_REQUEST_NOT_FOUND);
    }
    this.logger.log(`Quote request ${id} deleted by the owner of ${storeId}`);
  }

  /** CSV of the store's requests, newest first, at most EXPORT_MAX_ROWS. */
  async exportCsv(
    storeId: string,
    query: ExportQuoteRequestsQueryDto,
  ): Promise<string> {
    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    const rows = await this.prisma.quoteRequest.findMany({
      where: {
        store_id: storeId,
        ...(query.status ? { status: query.status } : {}),
        ...(from || to
          ? {
              created_at: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: EXPORT_MAX_ROWS,
    });
    const lines = [CSV_HEADER.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.number,
          r.created_at,
          r.status,
          r.company,
          r.name,
          r.org_number,
          r.email,
          r.phone,
          r.needed_by ? r.needed_by.toISOString().slice(0, 10) : '',
          r.print_choice,
          r.total_pieces,
          Number(r.estimated_total).toFixed(2),
          r.currency,
          r.locale,
          r.message,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  private async owned(storeId: string, id: string) {
    const row = await this.prisma.quoteRequest.findFirst({
      where: { id, store_id: storeId },
      select: { id: true, status: true },
    });
    if (!row) throw new NotFoundException(QUOTE_REQUEST_NOT_FOUND);
    return row;
  }

  /** A failed write is logged by id and class only (its text can hold the row). */
  private async write(id: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(
        `Quote request ${id} could not be updated (${errorName(err)})`,
      );
      throw new InternalServerErrorException({
        code: 'QUOTE_UPDATE_FAILED',
        message: 'The request could not be updated. Please try again.',
      });
    }
  }
}
