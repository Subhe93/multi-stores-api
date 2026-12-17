import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  htmlVars,
  substitute,
} from '../../src/modules/notification-templates/notification-templates.service';
import {
  EVENTS,
  LOCALES,
  buildTemplates,
  main,
  readEmailCatalog,
  sampleVars,
} from './seed-qshot-email-templates';

const seller = {
  legal_name: 'Test & Co AB',
  business_type: 'company',
  org_number: '556000-0001',
  address_line1: 'Street 1',
  postal_code: '111 11',
  city: 'City',
  country: 'NO',
  phone: '+47 00000000',
  support_email: 'help@example.com',
};
const catalog = {
  store: { slug: 'qshot', name: 'Qshot', name_ar: 'كيو شوت' },
  approvals: { email_texts: true },
  emails: { activation_steps: { en: ['Open <it>'], ar: ['افتحها'] } },
};
const input = {
  storeName: { en: 'Qshot', ar: 'كيو شوت' },
  seller,
  activationSteps: { en: ['Open <it>'], ar: ['افتحها'] },
};

describe('qshot email templates', () => {
  const templates = buildTemplates(input);
  const cases = templates.flatMap((t) =>
    LOCALES.map((l) => [t.event, l, t] as const),
  );
  const render = (
    t: (typeof templates)[number],
    l: 'en' | 'ar',
    extra: Record<string, string> = {},
  ) =>
    substitute(
      t.body_html[l],
      htmlVars({ ...sampleVars(t.event, l, catalog), ...extra }),
    );

  it.each(cases)('%s (%s) renders completely', (event, l, t) => {
    const html = render(t, l);
    const text = substitute(t.body_text[l], sampleVars(event, l, catalog));
    const subject = substitute(t.subject[l], sampleVars(event, l, catalog));
    for (const out of [html, text, subject]) {
      expect(out).not.toMatch(/\{\{|\}\}|undefined|MISSING/);
    }
    expect(subject).toContain('ORD-SAMPLE-0001');
    expect(html).toContain(`dir="${l === 'ar' ? 'rtl' : 'ltr'}"`);
    expect(html).not.toContain('letter-spacing');
    // Address lines such as "11122 Stockholm" keep their own order in Arabic.
    expect(html.includes('unicode-bidi:plaintext')).toBe(l === 'ar');
    expect(html).toContain(
      '<span dir="ltr" style="unicode-bidi:isolate;">ORD-SAMPLE-0001</span>',
    );
    expect(html).toContain('Test &amp; Co AB');
    const prefix = l === 'ar' ? '/ar' : '';
    expect(html).toContain(`https://example.com${prefix}/legal/terms`);
    expect(html).toContain(`https://example.com${prefix}/legal/refund`);
  });

  it('shows the tracking button only with a link and the steps only where they help', () => {
    const shipped = templates.find((t) => t.event === 'order_shipped')!;
    expect(render(shipped, 'en')).toContain('Track your package');
    expect(render(shipped, 'en')).toContain('Open &lt;it&gt;');
    const bare = render(shipped, 'en', {
      tracking_url: '',
      tracking_number: '',
    });
    expect(bare).not.toContain('Track your package');
    expect(bare).not.toContain('Tracking number');
    const withSteps = templates
      .filter((t) => t.body_html.ar.includes('افتحها'))
      .map((t) => t.event);
    expect(withSteps).toEqual(['order_shipped', 'order_delivered']);
  });

  // The mail service has no escaped copies of these variables, and a guest can
  // type anything into them.
  it.each(cases)(
    '%s (%s) never puts a shopper-typed name into the HTML',
    (_event, l, t) => {
      const markup = '<a href="https://evil.example">Pay now</a>';
      const html = render(t, l, {
        customer_name: markup,
        customer_first_name: markup,
        customer_email: markup,
      });
      expect(html).not.toContain('evil.example');
      expect(t.subject[l]).not.toContain('customer_');
    },
  );

  it('reads the activation steps: undecided, none, malformed', () => {
    expect(readEmailCatalog(catalog)).toMatchObject({ open: [], problems: [] });
    expect(readEmailCatalog({}).open).toHaveLength(2);
    expect(
      readEmailCatalog({ emails: { activation_steps: 'none' } }).steps,
    ).toEqual({ en: [], ar: [] });
    expect(
      readEmailCatalog({ emails: { activation_steps: { en: 'x', ar: ['y'] } } })
        .problems,
    ).toHaveLength(1);
  });

  describe('run', () => {
    const env = { DATABASE_URL: 'postgresql://u:p@localhost/throwaway' };
    let dir: string;
    let rows: any[];
    const out: string[] = [];
    const db = (trader: unknown = seller) => ({
      store: {
        findUnique: () =>
          Promise.resolve({
            id: 's1',
            store_type: 'INDEPENDENT',
            trader_details: trader,
            mail_templates: rows,
          }),
      },
      storeNotificationTemplate: {
        upsert: ({ create }: any) => {
          rows = [...rows.filter((r) => r.event !== create.event), create];
          return Promise.resolve(create);
        },
      },
      $transaction: (list: Promise<unknown>[]) => Promise.all(list),
    });
    const run = (prisma: any, c: any, ...extra: string[]) => {
      const file = join(dir, 'catalog.json');
      writeFileSync(file, JSON.stringify(c));
      return main(
        [`--catalog=${file}`, `--backup-dir=${dir}`, ...extra],
        env as any,
        { prisma, log: (l) => void out.push(l) },
      );
    };
    const backups = () =>
      readdirSync(dir).filter((f) => f.endsWith('.before.json'));

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'qshot-mail-'));
      rows = [];
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('dry run writes nothing, apply writes six rows, a re-run none', async () => {
      await run(db(), catalog, '--expect-env=local', '--dry-run');
      expect(rows).toEqual([]);
      await run(db(), catalog, '--expect-env=local', '--apply');
      expect(rows.map((r) => r.event)).toEqual(EVENTS);
      expect(backups()).toHaveLength(1);
      await run(db(), catalog, '--expect-env=local', '--apply');
      expect(backups()).toHaveLength(1);
    });

    it('refuses to store texts with an open question', async () => {
      const apply = ['--expect-env=local', '--apply'];
      await expect(run(db(), {}, ...apply)).rejects.toThrow('[I9]');
      await expect(run(db(null), catalog, ...apply)).rejects.toThrow('[I4]');
      expect(rows).toEqual([]);
    });

    it('needs --expect-env for everything but an offline preview', async () => {
      await expect(run(null, catalog, '--apply')).rejects.toThrow(
        '--expect-env',
      );
      await expect(run(null, catalog)).rejects.toThrow('--expect-env');
      await run(null, {}, `--preview=${join(dir, 'p')}`);
      expect(readdirSync(join(dir, 'p'))).toHaveLength(EVENTS.length * 4);
      expect(existsSync(join(dir, 'p', 'order_shipped.ar.html'))).toBe(true);
    });
  });
});
