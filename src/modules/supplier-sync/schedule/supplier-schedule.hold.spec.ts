import { HttpException } from '@nestjs/common';
import { classifyError } from './outcome';
import { SupplierScheduleService } from './supplier-schedule.service';

// A connection on platform hold: the owner may still switch a schedule off
// (security review N1), every other change is refused. In memory, no DB.

const HOLD_AT = new Date('2026-12-10T08:00:00Z');

function makeService(hold: Date | null) {
  const upserts: unknown[] = [];
  const prisma = {
    supplierSyncSchedule: {
      upsert: jest.fn((args: { update: { enabled: boolean } }) => {
        upserts.push(args);
        return Promise.resolve({
          id: 'sch-1',
          kind: 'STOCK',
          enabled: args.update.enabled,
          settings: {},
          due_at: null,
          last_ok_at: null,
          last_ok_run_id: null,
          last_failed_at: null,
          last_error_code: null,
          fail_streak: 0,
          down_since: null,
          throttle_level: 0,
        });
      }),
    },
  };
  const connection = {
    assertIndependent: jest.fn(() => Promise.resolve()),
    findRow: jest.fn(() =>
      Promise.resolve({
        id: 'conn-1',
        connector_key: 'roly',
        status: 'ACTIVE',
        hold_at: hold,
        hold_note: null,
      }),
    ),
  };
  const connectors = { find: jest.fn(() => ({ key: 'roly' })) };
  const service = new SupplierScheduleService(
    prisma as never,
    connection as never,
    connectors as never,
  );
  return { service, upserts };
}

const codeOf = (e: unknown): unknown =>
  e instanceof HttpException
    ? (e.getResponse() as { code?: unknown }).code
    : undefined;

describe('SupplierScheduleService.update on hold', () => {
  it('lets a schedule be switched off while the connection is on hold', async () => {
    const { service, upserts } = makeService(HOLD_AT);
    const view = await service.update('store-1', 'STOCK', {
      enabled: false,
      settings: {},
    } as never);
    expect(upserts).toHaveLength(1);
    expect(view.enabled).toBe(false);
    expect(view.next_due_at).toBeNull();
    expect(view.blocked_by).toBe('SUPPLIER_ON_HOLD');
  });

  it('refuses switching a schedule on while on hold, before any write', async () => {
    const { service, upserts } = makeService(HOLD_AT);
    let caught: unknown;
    try {
      await service.update('store-1', 'STOCK', {
        enabled: true,
        settings: {},
      } as never);
    } catch (e) {
      caught = e;
    }
    expect(codeOf(caught)).toBe('SUPPLIER_ON_HOLD');
    expect(upserts).toHaveLength(0);
  });
});

describe('classifyError: an app withdrawn mid-run', () => {
  it('treats GUARD_APP_OFF like SUPPLIER_APP_OFF (no mail), other guards stay stops', () => {
    expect(classifyError('GUARD_APP_OFF')).toBe('not_ours');
    expect(classifyError('SUPPLIER_APP_OFF')).toBe('not_ours');
    expect(classifyError('GUARD_PRICE_JUMP')).toBe('stop');
  });
});
