import type { PrismaService } from '../../../prisma/prisma.service';

/**
 * In-memory PushDevice / Order / Store tables for the devices specs. Only
 * the calls DevicesService and OrderPushService make are implemented.
 */

export interface DeviceRow {
  id: string;
  user_id: string;
  expo_push_token: string;
  platform: string;
  locale: string;
  created_at: Date;
  last_seen_at: Date;
}

export interface OrderRow {
  id: string;
  order_number: string;
  total: number;
  currency: string;
  store_id: string | null;
  deleted_at: Date | null;
  // Present on the row so a spec can prove none of it reaches a push.
  customer?: Record<string, unknown>;
  address?: Record<string, unknown>;
  items?: Record<string, unknown>[];
}

export interface StoreRow {
  id: string;
  owner: { id: string; role: string; status: string } | null;
}

type DeviceWhere = {
  expo_push_token?: string | { in: string[] };
  user_id?: string;
  last_seen_at?: { lt: Date };
};

/** The relation path OrderPushService reads: Store -> creator -> user. */
type StoreOwnerSelect = {
  creator?: { select?: { user?: { select?: Record<string, unknown> } } };
};

function pick<T extends object>(
  row: T,
  select?: Record<string, unknown>,
): Partial<T> {
  if (!select) return { ...row };
  const out: Partial<T> = {};
  for (const key of Object.keys(select) as (keyof T)[]) {
    if (select[key as string]) out[key] = row[key];
  }
  return out;
}

export function buildPushPrisma(seed: {
  devices?: (Omit<DeviceRow, 'id' | 'created_at' | 'last_seen_at'> &
    Partial<Pick<DeviceRow, 'last_seen_at'>>)[];
  orders?: OrderRow[];
  stores?: StoreRow[];
}) {
  let nextId = 1;
  const devices: DeviceRow[] = (seed.devices ?? []).map((d) => ({
    id: `d${nextId++}`,
    created_at: new Date('2020-01-01T00:00:00Z'),
    // Registered a minute ago unless the spec says otherwise (rows idle for
    // too long are pruned by the push service).
    last_seen_at: new Date(Date.now() - 60_000),
    ...d,
  }));
  const orders = seed.orders ?? [];
  const stores = seed.stores ?? [];

  const matches = (row: DeviceRow, where: DeviceWhere) => {
    const token = where.expo_push_token;
    if (typeof token === 'string' && row.expo_push_token !== token) {
      return false;
    }
    if (
      token &&
      typeof token === 'object' &&
      !token.in.includes(row.expo_push_token)
    ) {
      return false;
    }
    if (where.user_id !== undefined && row.user_id !== where.user_id) {
      return false;
    }
    if (
      where.last_seen_at &&
      !(row.last_seen_at.getTime() < where.last_seen_at.lt.getTime())
    ) {
      return false;
    }
    return true;
  };

  const prisma = {
    pushDevice: {
      upsert: jest.fn(
        (args: {
          where: { expo_push_token: string };
          create: Omit<DeviceRow, 'id' | 'created_at' | 'last_seen_at'>;
          update: Partial<DeviceRow>;
          select?: Record<string, unknown>;
        }) => {
          let row = devices.find(
            (d) => d.expo_push_token === args.where.expo_push_token,
          );
          if (row) {
            Object.assign(row, args.update);
          } else {
            const now = new Date();
            row = {
              id: `d${nextId++}`,
              created_at: now,
              last_seen_at: now,
              ...args.create,
            };
            devices.push(row);
          }
          return Promise.resolve(pick(row, args.select));
        },
      ),
      findMany: jest.fn(
        (args: { where: DeviceWhere; select?: Record<string, unknown> }) =>
          Promise.resolve(
            devices
              .filter((d) => matches(d, args.where))
              .map((d) => pick(d, args.select)),
          ),
      ),
      deleteMany: jest.fn((args: { where: DeviceWhere }) => {
        const doomed = devices.filter((d) => matches(d, args.where));
        for (const row of doomed) devices.splice(devices.indexOf(row), 1);
        return Promise.resolve({ count: doomed.length });
      }),
    },
    order: {
      findUnique: jest.fn(
        (args: { where: { id: string }; select?: Record<string, unknown> }) => {
          const row = orders.find((o) => o.id === args.where.id);
          return Promise.resolve(row ? pick(row, args.select) : null);
        },
      ),
    },
    store: {
      findUnique: jest.fn(
        (args: { where: { id: string }; select?: StoreOwnerSelect }) => {
          const row = stores.find((s) => s.id === args.where.id);
          if (!row) return Promise.resolve(null);
          // Like Prisma, only what the query selects comes back: a query
          // that does not walk creator -> user gets no owner at all.
          const userSelect = args.select?.creator?.select?.user?.select;
          if (!userSelect) return Promise.resolve({});
          return Promise.resolve({
            creator: row.owner ? { user: pick(row.owner, userSelect) } : null,
          });
        },
      ),
    },
  };

  return {
    prisma,
    asPrisma: prisma as unknown as PrismaService,
    devices,
    tokensOf: (userId: string) =>
      devices
        .filter((d) => d.user_id === userId)
        .map((d) => d.expo_push_token)
        .sort(),
  };
}
