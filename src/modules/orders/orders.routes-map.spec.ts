import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/*
 * Map of the order and payment routes named in plan 3.7 (plans/
 * namez-business/PHASE6-DESIGN.md, section 5.4), checked on the source:
 * each route still leads to the service method where catalog mode is
 * enforced, every path that can write an order row passes the one port
 * call, and the payment routes still need an existing order. A refactor
 * that opens a way around the port fails here.
 */

const SRC = resolve(__dirname, '..', '..');
const MODULES = join(SRC, 'modules');

/** Source text without comments. */
function code(file: string): string {
  return readFileSync(join(MODULES, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** Text of the route handler under `@Post(<path>)` of a controller file. */
function handler(file: string, verb: string, path: string): string {
  const text = code(file);
  const decorator = path ? `@${verb}('${path}')` : `@${verb}()`;
  const start = text.indexOf(decorator);
  if (start < 0) throw new Error(`${file}: ${decorator} not found`);
  const rest = text.slice(start + decorator.length);
  const next = rest.search(/\n {2}@(Post|Get|Put|Patch|Delete)\(/);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Text of a class method, from its signature to the next method. */
function method(file: string, signature: string): string {
  const text = code(file);
  const start = text.indexOf(`\n  ${signature}`);
  if (start < 0) throw new Error(`${file}: ${signature} not found`);
  const rest = text.slice(start + 3 + signature.length);
  const next = rest.search(
    /\n {2}(?:private |protected |public )?(?:async )?[A-Za-z_]\w*\(/,
  );
  return next < 0 ? rest : rest.slice(0, next);
}

const controllerPath = (file: string) =>
  /@Controller\('([^']+)'\)/.exec(code(file))?.[1];

const before = (
  text: string,
  first: string | RegExp,
  then: string | RegExp,
) => {
  const a = text.search(first instanceof RegExp ? first : escape(first));
  const b = text.search(then instanceof RegExp ? then : escape(then));
  return a >= 0 && b >= 0 && a < b;
};
function escape(s: string): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}
const PRODUCTION = walk(SRC).filter(
  (f) =>
    !/\.(spec|mockspec)\.ts$/.test(f) &&
    !/__fixtures__|[\\/]testing[\\/]/.test(f),
);

describe('the port call inside the orders service', () => {
  const service = 'orders/orders.service.ts';

  it('loadOrderStore makes the one port call, right after the awaited app read', () => {
    const body = method(service, 'private async loadOrderStore(');
    expect(body.match(/this\.catalogMode\?\.assertOrderable\(/g)).toHaveLength(
      1,
    );
    expect(
      before(
        body,
        'await this.b2b.isEnabled(orderStore.id)',
        'this.catalogMode?.assertOrderable(orderStore.id)',
      ),
    ).toBe(true);
    // Not awaited, and nothing else of the store is read between the two.
    expect(body).not.toMatch(/await\s+this\.catalogMode/);
  });

  it('create: loadOrderStore comes before the payment-method checks, pricing, stock and the order row', () => {
    const body = method(service, 'async create(');
    const at = 'this.loadOrderStore(';
    expect(body.match(/this\.loadOrderStore\(/g)).toHaveLength(1);
    for (const later of [
      'ORDER_COD_DISABLED',
      'ORDER_KUSTOM_UNAVAILABLE',
      'this.core.loadContexts(',
      '$transaction(',
    ]) {
      expect([later, before(body, at, later)]).toEqual([later, true]);
    }
    // No write of any kind before the store step.
    const head = body.slice(0, body.indexOf(at));
    expect(head).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/,
    );
  });

  it('create: gap F1, the awaited port call follows the store step and comes before every write', () => {
    const body = method(service, 'async create(');
    const check = 'await this.catalogMode?.ensureOrderable(orderStore.id)';
    expect(body.split(check)).toHaveLength(2);
    expect(before(body, 'this.loadOrderStore(', check)).toBe(true);
    // Nothing but the closing of the loadOrderStore call between the two.
    const between = body.slice(
      body.indexOf('this.loadOrderStore('),
      body.indexOf(check),
    );
    expect(between).not.toMatch(/await /);
    for (const later of [
      'this.promotionsService.claimRedemption(',
      'this.prisma.productVariant.updateMany(',
      'this.prisma.product.updateMany(',
      'client.order.create(',
      '$transaction(',
    ]) {
      expect([later, before(body, check, later)]).toEqual([later, true]);
    }
  });

  it('quoteLines: loadOrderStore is the first store step, before pricing', () => {
    const body = method(service, 'async quoteLines(');
    expect(body.match(/this\.loadOrderStore\(/g)).toHaveLength(1);
    expect(
      before(body, 'this.loadOrderStore(', 'this.core.loadContexts('),
    ).toBe(true);
    expect(method(service, 'async quote(')).toMatch(/this\.quoteLines\(/);
  });

  it('order rows are created in one place of the whole API, inside the orders service', () => {
    const writers = PRODUCTION.filter((f) =>
      /\.order\.(create|createMany|createManyAndReturn|upsert)\(/.test(
        readFileSync(f, 'utf8'),
      ),
    ).map((f) => relative(SRC, f).replace(/\\/g, '/'));
    expect(writers).toEqual(['modules/orders/orders.service.ts']);
    expect(
      code(service).match(/\.order\.(create|createMany|upsert)\(/g),
    ).toHaveLength(1);
    // No raw insert either.
    for (const f of PRODUCTION) {
      expect([
        relative(SRC, f),
        /INSERT INTO "Order"/.test(readFileSync(f, 'utf8')),
      ]).toEqual([relative(SRC, f), false]);
    }
  });

  it('create and quoteLines of the orders service have exactly the known callers', () => {
    const callers = (re: RegExp) =>
      PRODUCTION.filter((f) => re.test(readFileSync(f, 'utf8')))
        .map((f) => relative(MODULES, f).replace(/\\/g, '/'))
        .sort();
    expect(
      callers(/(?:this\.orders|this\.ordersService)\s*\.create\(/),
    ).toEqual([
      'orders/guest-order.service.ts',
      'orders/orders.controller.ts',
      'payments/kustom/kustom-checkout.service.ts',
    ]);
    expect(
      callers(/(?:this\.orders|this\.ordersService)\s*\.quoteLines\(/),
    ).toEqual(['payments/kustom/kustom-checkout.service.ts']);
  });
});

describe('order routes', () => {
  it('POST /orders -> OrdersService.create', () => {
    expect(controllerPath('orders/orders.controller.ts')).toBe('orders');
    expect(handler('orders/orders.controller.ts', 'Post', '')).toMatch(
      /this\.ordersService\.create\(userId, dto,/,
    );
  });

  it('POST /orders/guest -> GuestOrderService.place -> OrdersService.create', () => {
    expect(controllerPath('orders/orders-guest.controller.ts')).toBe('orders');
    expect(
      handler('orders/orders-guest.controller.ts', 'Post', 'guest'),
    ).toMatch(/this\.guestOrders\.place\(dto,/);
    const place = method('orders/guest-order.service.ts', 'async place(');
    expect(place.match(/this\.orders\.create\(/g)).toHaveLength(1);
    expect(
      before(
        place,
        'this.auth.resolveGuestOrderCustomer(',
        'this.orders.create(',
      ),
    ).toBe(true);
    // Gap F2 (closed): the port is asked before the guest's User, Customer
    // and Address rows are written, and nothing is awaited before it.
    // The sent id is lower-cased first (security review M3).
    const check = 'await this.catalogMode.ensureOrderable(sentStoreId)';
    expect(place.split(check)).toHaveLength(2);
    expect(before(place, check, 'this.auth.resolveGuestOrderCustomer(')).toBe(
      true,
    );
    expect(before(place, check, 'this.addressFor(')).toBe(true);
    expect(place.slice(0, place.indexOf(check))).not.toMatch(
      /await (?!this\.catalogMode\.ensureOrderable)/,
    );
  });

  it('POST /orders/quote -> OrdersService.quote -> quoteLines', () => {
    expect(controllerPath('orders/orders-quote.controller.ts')).toBe('orders');
    expect(
      handler('orders/orders-quote.controller.ts', 'Post', 'quote'),
    ).toMatch(/this\.ordersService\.quote\(/);
  });
});

describe('Kustom routes', () => {
  const checkout = 'payments/kustom/kustom-checkout.service.ts';

  it('POST /payments/kustom/checkout/session: the Kustom setup check comes before the session row', () => {
    expect(
      controllerPath('payments/kustom/kustom-checkout.controller.ts'),
    ).toBe('payments/kustom/checkout');
    expect(
      handler(
        'payments/kustom/kustom-checkout.controller.ts',
        'Post',
        'session',
      ),
    ).toMatch(/this\.checkout\.createSession\(/);
    const body = method(checkout, 'async createSession(');
    expect(
      before(
        body,
        'await this.clientFor(ctx)',
        'this.prisma.kustomCheckoutSession.create(',
      ),
    ).toBe(true);
    const head = body.slice(0, body.indexOf('await this.clientFor(ctx)'));
    expect(head).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/,
    );
    expect(method(checkout, 'private async clientFor(')).toMatch(
      /ORDER_KUSTOM_UNAVAILABLE/,
    );
    // Gap F3 (closed): the port is asked right after the Kustom setup check
    // and before the stale-session purge and the session row.
    const check = 'await this.catalogMode?.ensureOrderable(ctx.id)';
    expect(body.split(check)).toHaveLength(2);
    expect(before(body, 'await this.clientFor(ctx)', check)).toBe(true);
    expect(before(body, check, 'this.purgeStaleSessions()')).toBe(true);
    expect(
      before(body, check, 'this.prisma.kustomCheckoutSession.create('),
    ).toBe(true);
  });

  it('the Kustom-first session prices through quoteLines and orders through create (both pass the port)', () => {
    expect(method(checkout, 'private async priceSession(')).toMatch(
      /this\.orders\.quoteLines\(session\.store_id,/,
    );
    expect(method(checkout, 'async handleValidation(')).toMatch(
      /this\.orders\.create\(/,
    );
  });

  it('POST /payments/kustom/session (order first) needs an existing order of the customer', () => {
    expect(controllerPath('payments/kustom/kustom.controller.ts')).toBe(
      'payments/kustom',
    );
    expect(
      handler('payments/kustom/kustom.controller.ts', 'Post', 'session'),
    ).toMatch(/this\.kustom\.createSession\(userId, dto\.order_id\)/);
    const body = method(
      'payments/kustom/kustom.service.ts',
      'async createSession(',
    );
    const lookup = 'await this.prisma.order.findUnique(';
    expect(body.indexOf(lookup)).toBeGreaterThanOrEqual(0);
    expect(body.slice(0, body.indexOf(lookup))).not.toMatch(/await /);
    expect(
      before(
        body,
        "throw new NotFoundException('Order not found')",
        /\.(create|update|upsert)\(/,
      ),
    ).toBe(true);
  });
});

describe('card payment routes need an existing order', () => {
  const controller = 'payments/payments.controller.ts';
  const service = 'payments/payments.service.ts';

  it.each(['create-intent', 'guest/create-intent'])(
    'POST /payments/%s -> createPaymentIntentForOrder',
    (path) => {
      expect(controllerPath(controller)).toBe('payments');
      expect(handler(controller, 'Post', path)).toMatch(
        /this\.paymentsService\.createPaymentIntentForOrder\(/,
      );
    },
  );

  it.each(['confirm', 'guest/confirm'])(
    'POST /payments/%s -> confirmOrderPayment',
    (path) => {
      expect(handler(controller, 'Post', path)).toMatch(
        /this\.paymentsService\.confirmOrderPayment\(/,
      );
    },
  );

  it.each(['async createPaymentIntentForOrder(', 'async confirmOrderPayment('])(
    '%s: the order lookup and its 404 come first',
    (signature) => {
      const body = method(service, signature);
      const lookup = 'await this.prisma.order.findUnique(';
      const notFound =
        "if (!order) throw new NotFoundException('Order not found')";
      expect(body.indexOf(lookup)).toBeGreaterThanOrEqual(0);
      expect(body.slice(0, body.indexOf(lookup))).not.toMatch(/await /);
      expect(before(body, lookup, notFound)).toBe(true);
      const between = body.slice(
        body.indexOf(lookup) + lookup.length,
        body.indexOf(notFound),
      );
      expect(between).not.toMatch(/await /);
    },
  );

  it('the payments module does not create order rows and names the app only for gap F3', () => {
    const kustomCheckout = join(
      MODULES,
      'payments/kustom/kustom-checkout.service.ts',
    );
    for (const f of PRODUCTION.filter((p) =>
      /[\\/]modules[\\/]payments[\\/]/.test(p),
    )) {
      if (f === kustomCheckout) continue;
      const text = readFileSync(f, 'utf8');
      expect([
        relative(SRC, f),
        /catalog[-_]quote|CATALOG_MODE/i.test(text),
      ]).toEqual([relative(SRC, f), false]);
    }
    // The Kustom checkout service: the port import, its injection and the
    // one awaited call of createSession; nothing of the app module itself.
    const text = readFileSync(kustomCheckout, 'utf8');
    expect(text).not.toMatch(/catalog[-_]quote|CatalogQuote/);
    expect(text.match(/CATALOG_MODE_PORT/g)).toHaveLength(2);
    expect(text.match(/this\.catalogMode/g)).toHaveLength(1);
  });
});
