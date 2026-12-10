import type { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { PrismaService } from '../../../prisma/prisma.service';
import { SupplierTextSettingsService } from './supplier-text-settings.service';

// The supplier-text setting route (phase 8, branch (a)): defaults, the
// language checks, the refusal while a run is active, the conditional
// write, and `source_langs` following the setting.

const UPDATED = new Date('2026-12-10T10:00:00Z');

function setup(opts: {
  config?: Record<string, unknown> | null;
  primary?: string | null;
  active?: number;
  written?: number;
  last?: unknown;
  noRow?: boolean;
}) {
  const updateMany = jest.fn().mockResolvedValue({ count: opts.written ?? 1 });
  const findRun = jest
    .fn()
    .mockResolvedValue(
      opts.last === undefined
        ? null
        : { report: { text: { models: opts.last } } },
    );
  const prisma = {
    store: {
      findUnique: jest.fn().mockResolvedValue({
        language_config:
          opts.primary === null
            ? null
            : { primary_locale: opts.primary ?? 'sv' },
      }),
    },
    supplierConnection: {
      findFirst: jest.fn().mockResolvedValue(
        opts.noRow
          ? null
          : {
              id: 'conn-1',
              connector_key: 'roly',
              config: opts.config ?? { source_langs: ['en-GB'], brand: 'roly' },
              updated_at: UPDATED,
            },
      ),
      updateMany,
    },
    supplierSyncRun: {
      count: jest.fn().mockResolvedValue(opts.active ?? 0),
      findFirst: findRun,
    },
  } as unknown as PrismaService;
  const connection = {
    assertIndependent: jest.fn().mockResolvedValue(undefined),
  } as unknown as SupplierConnectionService;
  const service = new SupplierTextSettingsService(
    prisma,
    connection,
    new ConnectorRegistry(),
  );
  return { service, updateMany, prisma, connection };
}

const codeOf = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
    return null;
  } catch (e) {
    return (
      e as { getResponse(): { code: string; field?: string } }
    ).getResponse();
  }
};

describe('GET /translation', () => {
  it('answers the defaults (off) for a connection without the setting', async () => {
    const { service } = setup({});
    const view = await service.get('store-1');
    expect(view.settings).toEqual({
      enabled: false,
      mode: 'supplier_first',
      source_lang: 'en-GB',
      target_lang: 'sv-SE',
      untranslated: 'source_draft',
    });
    expect(view.source_langs).toEqual(['en-GB']);
    expect(view.primary_locale).toBe('sv');
    expect(view.last).toBeNull();
  });

  it('answers the defaults without a connection', async () => {
    const { service } = setup({ noRow: true });
    const view = await service.get('store-1');
    expect(view.settings.enabled).toBe(false);
    expect(view.source_langs).toEqual([]);
  });

  it('reads the counts of the last apply', async () => {
    const { service } = setup({
      last: { complete: 12, held: 1, untranslated: 3 },
    });
    expect((await service.get('store-1')).last).toEqual({
      complete: 12,
      held: 1,
      untranslated: 3,
    });
  });

  it('checks the store is independent first', async () => {
    const { service, connection } = setup({});
    await service.get('store-1');
    expect(connection.assertIndependent).toHaveBeenCalledWith('store-1');
  });
});

describe('PUT /translation', () => {
  it('switches on and makes the connection read both languages, source first', async () => {
    const { service, updateMany } = setup({});
    const view = await service.update('user-1', 'store-1', { enabled: true });
    expect(view.settings.enabled).toBe(true);
    expect(view.source_langs).toEqual(['en-GB', 'sv-SE']);
    const call = updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: 'conn-1', updated_at: UPDATED });
    expect(call.data.updated_by).toBe('user-1');
    expect(call.data.config).toMatchObject({
      brand: 'roly',
      source_langs: ['en-GB', 'sv-SE'],
      translation: {
        enabled: true,
        mode: 'supplier_first',
        source_lang: 'en-GB',
        target_lang: 'sv-SE',
        untranslated: 'source_draft',
      },
    });
  });

  it('switching off keeps the languages the connection reads', async () => {
    const { service, updateMany } = setup({
      config: {
        source_langs: ['en-GB', 'sv-SE'],
        translation: { enabled: true },
      },
    });
    const view = await service.update('user-1', 'store-1', { enabled: false });
    expect(view.settings.enabled).toBe(false);
    expect(updateMany.mock.calls[0][0].data.config.source_langs).toEqual([
      'en-GB',
      'sv-SE',
    ]);
  });

  it('refuses a target that is not the store language', async () => {
    const { service, updateMany } = setup({ primary: 'en' });
    expect(await codeOf(service.update('u', 's', { enabled: true }))).toEqual(
      expect.objectContaining({
        code: 'SUPPLIER_TRANSLATION_LANG_INVALID',
        field: 'target_lang',
      }),
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refuses a store without a language row', async () => {
    const { service } = setup({ primary: null });
    expect(await codeOf(service.update('u', 's', { enabled: true }))).toEqual(
      expect.objectContaining({ code: 'SUPPLIER_TRANSLATION_LANG_INVALID' }),
    );
  });

  it('refuses a language the connector does not read', async () => {
    const { service } = setup({});
    expect(
      await codeOf(service.update('u', 's', { source_lang: 'xx-XX' })),
    ).toEqual(expect.objectContaining({ field: 'source_lang' }));
    expect(
      await codeOf(service.update('u', 's', { target_lang: 'en-GB' })),
    ).toEqual(expect.objectContaining({ field: 'target_lang' }));
  });

  it('refuses while a run is queued or running', async () => {
    const { service, updateMany } = setup({ active: 1 });
    expect(await codeOf(service.update('u', 's', { enabled: true }))).toEqual(
      expect.objectContaining({ code: 'SUPPLIER_RUN_ACTIVE' }),
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('answers SUPPLIER_BUSY when the row changed meanwhile', async () => {
    const { service } = setup({ written: 0 });
    expect(await codeOf(service.update('u', 's', { enabled: true }))).toEqual(
      expect.objectContaining({ code: 'SUPPLIER_BUSY' }),
    );
  });

  it('refuses without a connection', async () => {
    const { service } = setup({ noRow: true });
    expect(await codeOf(service.update('u', 's', { enabled: true }))).toEqual(
      expect.objectContaining({ code: 'SUPPLIER_NOT_VERIFIED' }),
    );
  });

  it('keeps the untranslated policy when only it is sent', async () => {
    const { service, updateMany } = setup({});
    await service.update('u', 's', { untranslated: 'skip' });
    expect(updateMany.mock.calls[0][0].data.config.translation).toMatchObject({
      enabled: false,
      untranslated: 'skip',
    });
  });
});
