import * as lib from './qshot-store-lib';
import { main } from './qshot-test-launch';

describe('trial store slug', () => {
  it('is qshot unless the run names qshot-test, and nothing else', () => {
    expect(lib.resolveStoreSlug({})).toBe('qshot');
    expect(lib.resolveStoreSlug({ QSHOT_STORE_SLUG: 'qshot-test' })).toBe(
      'qshot-test',
    );
    expect(() => lib.resolveStoreSlug({ QSHOT_STORE_SLUG: 'namez-se' })).toThrow(
      'must be',
    );
  });
});

describe('qshot-test-launch', () => {
  const run = async (slug: string, store: object, ...extra: string[]) => {
    const writes: string[] = [];
    const logs: string[] = [];
    const fetchImpl = (url: string, init: { method: string }) => {
      const route = new URL(url).pathname.replace(/^\/api/, '');
      if (init.method !== 'GET' && route !== '/auth/login')
        writes.push(`${init.method} ${route}`);
      const body =
        route === '/auth/login'
          ? { access_token: 'tok-secret' }
          : route === '/stores/my/golive'
            ? { status: 'LIVE' }
            : store;
      return Promise.resolve(new Response(JSON.stringify(body)));
    };
    const args = ['--expect-env=local', '--api=http://localhost:4000/api'];
    await main([...args, '--password-stdin', ...extra], {
      fetch: fetchImpl,
      log: (l: string) => logs.push(l),
      stdin: () => 'Dashboard login email: a@b.co\nPassword: pw-secret\n',
      storeSlug: slug,
    });
    return { writes, logs: logs.join('\n') };
  };
  const trial = { slug: 'qshot-test', status: 'DRAFT', cod_enabled: false };

  it('refuses the real store and an account of another store', async () => {
    await expect(run('qshot', trial, '--apply')).rejects.toThrow('Only for');
    await expect(
      run('qshot-test', { ...trial, slug: 'qshot' }, '--apply'),
    ).rejects.toThrow('nothing written');
  });

  it('writes nothing on a dry run and both steps on apply', async () => {
    expect((await run('qshot-test', trial)).writes).toEqual([]);
    const res = await run('qshot-test', trial, '--apply');
    expect(res.writes).toEqual([
      'PUT /stores/my/store',
      'POST /stores/my/golive',
    ]);
    expect(res.logs).not.toMatch(/pw-secret|tok-secret/);
  });
});
