import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ConflictException } from '@nestjs/common';
import {
  OPTIONAL_DEPS_METADATA,
  SELF_DECLARED_DEPS_METADATA,
} from '@nestjs/common/constants';
import {
  CATALOG_MODE_PORT,
  type CatalogModePort,
} from '../../common/ports/catalog-mode.port';
import { OrdersService } from './orders.service';
import {
  buildOrderCreate,
  HARNESS_CREATOR_ID,
  HARNESS_STORE_ID,
} from './__fixtures__/order-create.harness';

/*
 * Layer 3 of catalog mode on the order path (plans/namez-business/
 * PHASE6-DESIGN.md, section 5 and 8.2), on the in-memory order harness.
 *
 * Baseline: `__fixtures__/catalog-mode-baseline.json` holds, per scenario,
 * every call the order code made on the Prisma double (in order, with its
 * arguments), the calls on the app-state double and the answer. It was
 * recorded from the UNEDITED orders.service.ts (API commit 505a982, before
 * the port existed) with ORDERS_CATALOG_RECORD=1. With the port absent, and
 * with the port bound for a store that is not in catalog mode, the edited
 * code must reproduce it exactly: same reads, same writes, same answer.
 */

const RECORD = process.env.ORDERS_CATALOG_RECORD === '1';
const BASELINE = path.join(
  __dirname,
  '__fixtures__',
  'catalog-mode-baseline.json',
);

type Mock = jest.Mock & { mock: { invocationCallOrder: number[] } };
type Harness = ReturnType<typeof buildOrderCreate>;

/** The only values that differ between two runs of the same order. */
function stable(_key: string, value: unknown): unknown {
  if (_key === 'order_number') return 'ORD';
  if (_key === 'created_at' || _key === 'updated_at') return 'TIME';
  if (_key === 'payment_expires_at' || _key === 'expires_at') return 'TIME';
  return value;
}

const dump = (value: unknown): string =>
  JSON.stringify(value, (k, v: unknown) =>
    stable(k, v instanceof Date ? 'TIME' : v),
  );

/** Every call on a tree of jest mocks, in the order it happened. */
function callsOf(tree: Record<string, unknown>, prefix: string): string[] {
  const seen: { at: number; text: string }[] = [];
  const visit = (node: Record<string, unknown>, name: string) => {
    for (const [key, value] of Object.entries(node)) {
      const full = `${name}.${key}`;
      if (jest.isMockFunction(value)) {
        const mock = value as Mock;
        mock.mock.calls.forEach((args: unknown[], i: number) => {
          seen.push({
            at: mock.mock.invocationCallOrder[i],
            text: `${full}(${dump(args)})`,
          });
        });
      } else if (value && typeof value === 'object') {
        visit(value as Record<string, unknown>, full);
      }
    }
  };
  visit(tree, prefix);
  return seen.sort((a, b) => a.at - b.at).map((s) => s.text);
}

interface Shot {
  calls: string[];
  apps: string[];
  answer: string;
}

const PRODUCTS = {
  p1: {
    creator_id: HARNESS_CREATOR_ID,
    provider_id: null,
    base_price: 120,
    track_inventory: true,
    stock_quantity: 9,
  },
  p2: {
    creator_id: HARNESS_CREATOR_ID,
    provider_id: null,
    base_price: 80,
    track_inventory: false,
    stock_quantity: null,
  },
};
const VARIANTS = {
  v1: { product_id: 'p2', stock_quantity: 4, price_adjustment: 10 },
};
const LINES = [
  { product_id: 'p1', variant_id: null, quantity: 2 },
  { product_id: 'p2', variant_id: 'v1', quantity: 3 },
];

const SCENARIOS = ['create STRIPE', 'create COD', 'quoteLines'] as const;
type Scenario = (typeof SCENARIOS)[number];

function build(port?: CatalogModePort): Harness {
  const h = buildOrderCreate({
    products: structuredClone(PRODUCTS),
    variants: structuredClone(VARIANTS),
    storeType: 'INDEPENDENT',
  });
  if (port) {
    // The harness constructor stops before the trailing optional ports; the
    // constructor position itself is pinned by the metadata test below.
    (h.service as unknown as { catalogMode?: CatalogModePort }).catalogMode =
      port;
  }
  return h;
}

function appsDouble(h: Harness): Record<string, unknown> {
  return (
    h.service as unknown as { b2b: { storeApps: Record<string, unknown> } }
  ).b2b.storeApps;
}

async function run(scenario: Scenario, h: Harness): Promise<unknown> {
  if (scenario === 'create STRIPE') return h.place(LINES);
  if (scenario === 'create COD')
    return h.place(LINES, { payment_method: 'COD' });
  return h.quote(LINES);
}

async function shoot(
  scenario: Scenario,
  port?: CatalogModePort,
): Promise<Shot> {
  const h = build(port);
  const answer = await run(scenario, h);
  return {
    calls: callsOf(h.prisma as unknown as Record<string, unknown>, 'prisma'),
    apps: callsOf(appsDouble(h), 'storeApps'),
    answer: dump(answer),
  };
}

type PortDouble = CatalogModePort & {
  assertOrderable: jest.Mock;
  ensureOrderable: jest.Mock;
};

const refusing = (): PortDouble => ({
  assertOrderable: jest.fn(() => {
    throw new ConflictException({
      code: 'STORE_CATALOG_MODE',
      message: 'This store does not take orders. Please send a quote request.',
    });
  }),
  ensureOrderable: jest.fn(() => Promise.resolve()),
});

const passing = (): PortDouble => ({
  assertOrderable: jest.fn(() => undefined),
  ensureOrderable: jest.fn(() => Promise.resolve()),
});

describe('catalog mode port on the order path', () => {
  if (RECORD) {
    it('records the baseline from the code as it is', async () => {
      const out: Record<string, Shot> = {};
      for (const scenario of SCENARIOS) out[scenario] = await shoot(scenario);
      fs.writeFileSync(BASELINE, `${JSON.stringify(out, null, 1)}\n`);
      expect(Object.keys(out)).toHaveLength(SCENARIOS.length);
    });
    return;
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as Record<
    Scenario,
    Shot
  >;

  it('the baseline is a real order: reads, stock writes and the order row', () => {
    const create = baseline['create STRIPE'].calls.join('\n');
    expect(create).toMatch(/prisma\.store\.findUnique/);
    expect(create).toMatch(/prisma\.product\.updateMany/);
    expect(create).toMatch(/prisma\.productVariant\.updateMany/);
    expect(create).toMatch(/prisma\.order\.create/);
    expect(baseline.quoteLines.calls.join('\n')).not.toMatch(
      /\.(create|update|updateMany|delete)\(/,
    );
  });

  describe.each(SCENARIOS)('%s', (scenario) => {
    it('port absent: the same calls and the same answer as before the edit', async () => {
      expect(await shoot(scenario)).toEqual(baseline[scenario]);
    });

    it('port bound, store not in catalog mode: the same calls and the same answer', async () => {
      const port = passing();
      expect(await shoot(scenario, port)).toEqual(baseline[scenario]);
      // One synchronous call with the store id, nothing awaited.
      expect(port.assertOrderable.mock.calls).toEqual([[HARNESS_STORE_ID]]);
      expect(port.assertOrderable.mock.results[0].value).toBeUndefined();
      // Gap F1: an order (never a quote) asks once more, awaited, with the
      // same store id; it makes no call of its own on the Prisma double.
      expect(port.ensureOrderable.mock.calls).toEqual(
        scenario === 'quoteLines' ? [] : [[HARNESS_STORE_ID]],
      );
    });

    if (scenario !== 'quoteLines') {
      it('gap F1: ensureOrderable refusing: 409 before pricing, stock, coupon and the order row', async () => {
        const port = passing();
        port.ensureOrderable.mockImplementation(() =>
          Promise.reject(
            new ConflictException({
              code: 'STORE_CATALOG_MODE',
              message:
                'This store does not take orders. Please send a quote request.',
            }),
          ),
        );
        const h = build(port);
        await expect(run(scenario, h)).rejects.toMatchObject({
          response: { code: 'STORE_CATALOG_MODE' },
        });
        const p = h.prisma;
        expect(p.product.findUnique).not.toHaveBeenCalled();
        expect(p.productVariant.findUnique).not.toHaveBeenCalled();
        expect(p.product.updateMany).not.toHaveBeenCalled();
        expect(p.productVariant.updateMany).not.toHaveBeenCalled();
        expect(p.order.create).not.toHaveBeenCalled();
        expect(p.orderCommission.create).not.toHaveBeenCalled();
        const calls = callsOf(
          p as unknown as Record<string, unknown>,
          'prisma',
        );
        expect(calls).toEqual(baseline[scenario].calls.slice(0, calls.length));
        expect(
          calls.some((c) => /\.(create|update|updateMany)\(/.test(c)),
        ).toBe(false);
      });
    }

    it('port refusing: 409 STORE_CATALOG_MODE before any product read, stock move or order row', async () => {
      const port = refusing();
      const h = build(port);
      let error: unknown;
      try {
        await run(scenario, h);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getStatus()).toBe(409);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'STORE_CATALOG_MODE',
      });
      expect(port.assertOrderable).toHaveBeenCalledTimes(1);

      const p = h.prisma;
      // Pricing inputs (core.loadContexts, product and variant rows).
      expect(p.productCustomField.findMany).not.toHaveBeenCalled();
      expect(p.product.findUnique).not.toHaveBeenCalled();
      expect(p.productVariant.findUnique).not.toHaveBeenCalled();
      expect(p.customProduct.findUnique).not.toHaveBeenCalled();
      expect(p.productMarketPrice.findMany).not.toHaveBeenCalled();
      // Stock.
      expect(p.product.updateMany).not.toHaveBeenCalled();
      expect(p.productVariant.updateMany).not.toHaveBeenCalled();
      expect(p.product.update).not.toHaveBeenCalled();
      expect(p.productVariant.update).not.toHaveBeenCalled();
      // Order rows.
      expect(p.order.create).not.toHaveBeenCalled();
      expect(p.orderCommission.create).not.toHaveBeenCalled();
      // Stock counts of the catalogue are untouched.
      expect(h.products.get('p1')?.stock_quantity).toBe(9);
      expect(h.variants.get('v1')?.stock_quantity).toBe(4);
      // Everything that did run is a prefix of the normal order's reads:
      // the refusal adds no call of its own.
      const calls = callsOf(p as unknown as Record<string, unknown>, 'prisma');
      expect(calls).toEqual(baseline[scenario].calls.slice(0, calls.length));
      expect(calls.some((c) => /\.(create|update|updateMany)\(/.test(c))).toBe(
        false,
      );
    });
  });

  it('the refusal comes before the payment-method checks (config mistake: COD on)', async () => {
    // The harness store has cod_enabled: true, so only layer 3 can refuse.
    const h = build(refusing());
    await expect(
      h.place(LINES, { payment_method: 'COD' }),
    ).rejects.toMatchObject({ response: { code: 'STORE_CATALOG_MODE' } });
    await expect(
      h.place(LINES, { payment_method: 'KUSTOM' }),
    ).rejects.toMatchObject({ response: { code: 'STORE_CATALOG_MODE' } });
    expect(h.prisma.order.create).not.toHaveBeenCalled();
  });

  it('the port is the last constructor parameter, optional, injected by its symbol', () => {
    const declared = (Reflect.getMetadata(
      SELF_DECLARED_DEPS_METADATA,
      OrdersService,
    ) ?? []) as { index: number; param: unknown }[];
    const optional = (Reflect.getMetadata(
      OPTIONAL_DEPS_METADATA,
      OrdersService,
    ) ?? []) as number[];
    const entry = declared.find((d) => d.param === CATALOG_MODE_PORT);
    expect(entry).toBeDefined();
    expect(entry!.index).toBe(OrdersService.length - 1);
    expect(optional).toContain(entry!.index);
  });

  it('orders.service.ts names the port in four places only', () => {
    const text = fs.readFileSync(
      path.join(__dirname, 'orders.service.ts'),
      'utf8',
    );
    expect(text.match(/catalog-mode\.port'/g)).toHaveLength(1);
    expect(text.match(/@Inject\(CATALOG_MODE_PORT\)/g)).toHaveLength(1);
    expect(text.match(/this\.catalogMode/g)).toHaveLength(2);
    expect(text).toMatch(
      /const b2bEnabled = await this\.b2b\.isEnabled\(orderStore\.id\);\s*\n(?:\s*\/\/[^\n]*\n)*\s*this\.catalogMode\?\.assertOrderable\(orderStore\.id\);/,
    );
    // Gap F1: the awaited form directly follows the store step of create().
    expect(text).toMatch(
      /paymentMethod: dto\.payment_method \|\| PaymentMethod\.COD,\s*\},\s*\);\s*\n(?:\s*\/\/[^\n]*\n)*\s*await this\.catalogMode\?\.ensureOrderable\(orderStore\.id\);/,
    );
    // The orders module imports nothing of the app itself.
    for (const file of fs.readdirSync(__dirname)) {
      if (!file.endsWith('.ts') || /\.spec\.ts$/.test(file)) continue;
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      expect([
        file,
        /modules\/catalog-quote|\.\.\/catalog-quote/.test(source),
      ]).toEqual([file, false]);
    }
  });
});
