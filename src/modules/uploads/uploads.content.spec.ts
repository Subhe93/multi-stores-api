import { HttpException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { RTE_CONTENT_UPLOAD_FOLDER } from '@multi-stores/core/rich-content';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { lastValueFrom, of } from 'rxjs';
import sharp from 'sharp';
import type { PrismaService } from '../../prisma/prisma.service';
import { PublicStorage } from '../storage/public-storage';
import {
  CONTENT_UPLOAD_RATE,
  FolderUploadPolicyInterceptor,
  UploadRateWindow,
} from './upload-limit.interceptor';
import {
  cleanOriginalName,
  CONTENT_UPLOAD_MAX_BYTES,
  folderAllowedForRole,
  uploadFolderPolicy,
  UploadsService,
} from './uploads.service';
import {
  VIDEO_CONTENT_FOLDER,
  videoFolderAllowedForRole,
} from './video-upload.config';
import { buildMp4 } from './__fixtures__/mp4-builder';

// M176: the rich-text `content` folder. Its limits live on the server
// (review R9), uploads report and record their pixel size, and a description
// video may only be uploaded by a creator or an admin.

const statusOf = (e: unknown) => (e as HttpException).getStatus();
const bodyOf = (e: unknown) =>
  (e as HttpException).getResponse() as Record<string, unknown>;

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

const file = (name: string, buffer: Buffer, size = buffer.length) =>
  ({ originalname: name, buffer, size }) as Express.Multer.File;

const png = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer();

describe('content folder: who may write it', () => {
  it('is the shared folder name', () => {
    expect(RTE_CONTENT_UPLOAD_FOLDER).toBe('content');
    expect(VIDEO_CONTENT_FOLDER).toBe(RTE_CONTENT_UPLOAD_FOLDER);
  });

  it('images: creators and providers (and admins), never customers', () => {
    expect(folderAllowedForRole(UserRole.CREATOR, 'content')).toBe(true);
    expect(folderAllowedForRole(UserRole.PROVIDER, 'content')).toBe(true);
    expect(folderAllowedForRole(UserRole.ADMIN, 'content')).toBe(true);
    expect(folderAllowedForRole(UserRole.CUSTOMER, 'content')).toBe(false);
  });

  it('video: creators and admins only, providers and customers never', () => {
    expect(videoFolderAllowedForRole(UserRole.CREATOR, 'content')).toBe(true);
    expect(videoFolderAllowedForRole(UserRole.ADMIN, 'content')).toBe(true);
    expect(videoFolderAllowedForRole(UserRole.PROVIDER, 'content')).toBe(false);
    expect(videoFolderAllowedForRole(UserRole.CUSTOMER, 'content')).toBe(false);
    // The gallery folder is unchanged.
    expect(videoFolderAllowedForRole(UserRole.PROVIDER, 'products')).toBe(true);
    expect(videoFolderAllowedForRole(UserRole.CREATOR, 'general')).toBe(false);
  });
});

describe('content folder: server-side policy', () => {
  let root: string;
  let service: UploadsService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'content-root-'));
    service = new UploadsService(PublicStorage.local(root));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('has a policy; other folders do not', () => {
    expect(uploadFolderPolicy('content')).toEqual({
      exts: ['.png', '.jpg', '.jpeg', '.webp'],
      maxBytes: 15 * 1024 * 1024,
    });
    expect(uploadFolderPolicy('products')).toBeNull();
    expect(uploadFolderPolicy('general')).toBeNull();
    expect(uploadFolderPolicy('constructor')).toBeNull();
    expect(uploadFolderPolicy('__proto__')).toBeNull();
  });

  it.each(['.png', '.jpg', '.jpeg', '.webp'])(
    'accepts %s and stores WebP with its pixel size',
    async (ext) => {
      const src = sharp({
        create: { width: 320, height: 200, channels: 3, background: '#aa0000' },
      });
      const buf =
        ext === '.png'
          ? await src.png().toBuffer()
          : ext === '.webp'
            ? await src.webp().toBuffer()
            : await src.jpeg().toBuffer();
      const res = await service.uploadFile(file(`x${ext}`, buf), 'content');
      expect(res.url).toMatch(/^\/uploads\/content\/[0-9a-f-]{36}\.webp$/);
      expect(res).toMatchObject({ file_type: 'webp', width: 320, height: 200 });
    },
  );

  it.each([
    ['x.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['x.pdf', Buffer.from('%PDF-1.7 x')],
    ['x.ai', Buffer.from('%PDF-1.7 x')],
    ['x.gif', Buffer.from('GIF89a')],
    ['x.mp4', Buffer.from('....ftypisom')],
    ['x.html', Buffer.from('<html></html>')],
    ['x', Buffer.from('x')],
  ])('refuses %s with UPLOAD_TYPE_NOT_ALLOWED', async (name, buf) => {
    const e = await caught(service.uploadFile(file(name, buf), 'content'));
    expect(statusOf(e)).toBe(400);
    expect(bodyOf(e)).toMatchObject({
      code: 'UPLOAD_TYPE_NOT_ALLOWED',
      allowed: ['png', 'jpg', 'jpeg', 'webp'],
    });
    await expect(fs.readdir(path.join(root, 'content'))).rejects.toThrow();
  });

  it('the same SVG / PDF is still accepted in a folder without a policy', async () => {
    const res = await service.uploadFile(
      file('x.pdf', Buffer.from('%PDF-1.7 x')),
      'general',
    );
    expect(res).toMatchObject({ file_type: 'pdf', width: null, height: null });
  });

  it('refuses an SVG renamed to .png (content sniffing still runs)', async () => {
    const e = await caught(
      service.uploadFile(
        file('x.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
        'content',
      ),
    );
    expect(bodyOf(e)).toMatchObject({ code: 'UPLOAD_TYPE_MISMATCH' });
  });

  it('refuses more than 15 MB with the coded 413', async () => {
    const small = await png(4, 4);
    for (const f of [
      file('x.png', small, CONTENT_UPLOAD_MAX_BYTES + 1),
      file('x.png', Buffer.alloc(CONTENT_UPLOAD_MAX_BYTES + 1)),
    ]) {
      const e = await caught(service.uploadFile(f, 'content'));
      expect(statusOf(e)).toBe(413);
      expect(bodyOf(e)).toEqual({
        code: 'UPLOAD_FILE_TOO_LARGE',
        message: 'File too large (max 15 MB)',
        max_bytes: 15 * 1024 * 1024,
        params: { max_mb: 15 },
      });
    }
    // The same declared size is fine in a generic folder (50 MB cap).
    await expect(
      service.uploadFile(
        file('x.png', small, CONTENT_UPLOAD_MAX_BYTES + 1),
        'general',
      ),
    ).resolves.toMatchObject({ file_type: 'webp' });
  });

  it('the policy cannot be dodged with a folder spelling', async () => {
    const e = await caught(
      service.uploadFile(file('x.svg', Buffer.from('<svg/>')), 'content/'),
    );
    // Either the folder sanitizes to `content` (policy applies) or to another
    // name; it must never store an SVG under uploads/content.
    if (e instanceof HttpException) {
      expect(bodyOf(e).code).toBeDefined();
    }
    await expect(fs.readdir(path.join(root, 'content'))).rejects.toThrow();
  });
});

describe('upload response and UploadedFile row carry dimensions', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'content-dim-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function prismaMock() {
    const rows: Array<Record<string, unknown>> = [];
    const prisma = {
      creator: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'c1', store: { id: 's1' } }),
      },
      uploadedFile: {
        upsert: jest.fn(
          (q: {
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            rows.push(q.create);
            expect(q.update).toMatchObject({
              width: q.create.width,
              height: q.create.height,
              original_name: q.create.original_name,
            });
            return Promise.resolve(q.create);
          },
        ),
      },
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        Promise.resolve(
          strings.join('?').includes('SUM(uf."size")') ? [{ used: 0n }] : [],
        ),
      ),
    } as unknown as PrismaService;
    return { prisma, rows };
  }

  it('reports the size AFTER the 2000px resize', async () => {
    const { prisma, rows } = prismaMock();
    const service = new UploadsService(PublicStorage.local(root), prisma);
    const res = await service.uploadFile(
      file('Photo 1.PNG', await png(3000, 1500)),
      'content',
      { id: 'u1', role: UserRole.CREATOR },
    );
    expect(res.url).toMatch(/^\/uploads\/content\/[0-9a-f-]{36}\.webp$/);
    expect(res.file_size).toBeGreaterThan(0);
    expect(res).toEqual({
      url: res.url,
      file_type: 'webp',
      file_size: res.file_size,
      width: 2000,
      height: 1000,
    });
    expect(rows).toEqual([
      {
        key: res.url,
        user_id: 'u1',
        store_id: 's1',
        folder: 'content',
        size: res.file_size,
        content_type: 'image/webp',
        width: 2000,
        height: 1000,
        original_name: 'Photo 1.PNG',
      },
    ]);
  });

  it('honours EXIF-free portrait input and small images (no upscale)', async () => {
    const service = new UploadsService(PublicStorage.local(root));
    const res = await service.uploadFile(
      file('p.png', await png(120, 480)),
      'content',
    );
    expect([res.width, res.height]).toEqual([120, 480]);
    const meta = await sharp(
      await fs.readFile(path.join(root, res.url.replace('/uploads/', ''))),
    ).metadata();
    expect([meta.width, meta.height]).toEqual([120, 480]);
  });

  it('an animated WebP reports one frame, not the stacked height', async () => {
    const frame = (background: string) =>
      sharp({
        create: { width: 40, height: 30, channels: 4, background },
      })
        .png()
        .toBuffer();
    const animated = await sharp(
      [await frame('#ff0000'), await frame('#00ff00'), await frame('#0000ff')],
      { join: { animated: true } },
    )
      .webp({ loop: 0, delay: [100, 100, 100] })
      .toBuffer();
    const meta = await sharp(animated, { animated: true }).metadata();
    expect(meta.pages).toBe(3);
    const service = new UploadsService(PublicStorage.local(root));
    const res = await service.uploadFile(file('a.webp', animated), 'content');
    expect([res.width, res.height]).toEqual([40, 30]);
  });

  it('a description video records its size and name, in the content folder', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'content-vid-'));
    const savedTmp = process.env.UPLOAD_VIDEO_TMP_DIR;
    process.env.UPLOAD_VIDEO_TMP_DIR = tmp;
    try {
      const { prisma, rows } = prismaMock();
      const service = new UploadsService(PublicStorage.local(root), prisma);
      service.videoStatfs = () =>
        Promise.resolve({ bavail: 100 * 1024 * 1024 * 1024, bsize: 1 });
      const buf = buildMp4().file;
      const p = path.join(tmp, 'a.upload');
      await fs.writeFile(p, buf);
      const res = await service.uploadVideo(
        { path: p, originalname: 'clip.mp4', size: buf.length } as never,
        'content',
        { id: 'u1', role: UserRole.CREATOR },
      );
      expect(res.url).toMatch(/^\/uploads\/content\/[0-9a-f-]{36}\.mp4$/);
      expect(res.content_type).toBe('video/mp4');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        key: res.url,
        folder: 'content',
        store_id: 's1',
        content_type: 'video/mp4',
        width: res.width,
        height: res.height,
        original_name: 'clip.mp4',
      });

      // A provider is refused before anything is stored.
      const p2 = path.join(tmp, 'b.upload');
      await fs.writeFile(p2, buf);
      const e = await caught(
        service.uploadVideo(
          { path: p2, originalname: 'clip.mp4', size: buf.length } as never,
          'content',
          { id: 'u2', role: UserRole.PROVIDER },
        ),
      );
      expect(statusOf(e)).toBe(403);
      expect(bodyOf(e)).toMatchObject({ code: 'UPLOAD_FOLDER_FORBIDDEN' });
      expect(rows).toHaveLength(1);
      await expect(
        service.assertVideoPrecheck(
          { id: 'u2', role: UserRole.PROVIDER },
          'content',
          1000,
        ),
      ).rejects.toMatchObject({
        response: { code: 'UPLOAD_FOLDER_FORBIDDEN' },
      });
    } finally {
      if (savedTmp === undefined) delete process.env.UPLOAD_VIDEO_TMP_DIR;
      else process.env.UPLOAD_VIDEO_TMP_DIR = savedTmp;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('cleanOriginalName', () => {
  it('keeps a plain name, drops paths and control characters, caps the length', () => {
    expect(cleanOriginalName('photo.png')).toBe('photo.png');
    expect(cleanOriginalName('C:\\Users\\x\\photo.png')).toBe('photo.png');
    expect(cleanOriginalName('../../etc/passwd')).toBe('passwd');
    expect(cleanOriginalName('a\u0000b\r\n.png')).toBe('ab.png');
    expect(cleanOriginalName('x'.repeat(400))).toHaveLength(255);
    expect(cleanOriginalName('   ')).toBeNull();
    expect(cleanOriginalName('dir/')).toBeNull();
    expect(cleanOriginalName(undefined)).toBeNull();
    expect(cleanOriginalName(42)).toBeNull();
  });

  it('recovers a UTF-8 name multer decoded as latin1', () => {
    const utf8 = 'bild-åäö.png';
    const mangled = Buffer.from(utf8, 'utf8').toString('latin1');
    expect(cleanOriginalName(mangled)).toBe(utf8);
    // A real latin1 name that is not valid UTF-8 stays as it is.
    expect(cleanOriginalName('caf\u00e9.png')).toBe('caf\u00e9.png');
    expect(cleanOriginalName(utf8)).toBe(utf8);
  });
});

describe('FolderUploadPolicyInterceptor', () => {
  const next = { handle: () => of('ok') };
  const ctx = (req: Record<string, unknown>) =>
    ({ switchToHttp: () => ({ getRequest: () => req }) }) as never;
  const run = (req: Record<string, unknown>) =>
    lastValueFrom(
      new FolderUploadPolicyInterceptor().intercept(ctx(req), next),
    );

  it('folders without a policy pass through untouched', async () => {
    await expect(
      run({
        query: { folder: 'products' },
        headers: { 'content-length': String(40 * 1024 * 1024) },
        user: { id: 'pass-1' },
      }),
    ).resolves.toBe('ok');
    await expect(run({ query: {}, headers: {} })).resolves.toBe('ok');
  });

  it('refuses a declared body above the content cap before it is read', () => {
    let e: unknown;
    try {
      void run({
        query: { folder: 'content' },
        headers: {
          'content-length': String(CONTENT_UPLOAD_MAX_BYTES + 70_000),
        },
        user: { id: 'size-1' },
      });
    } catch (err) {
      e = err;
    }
    expect(statusOf(e)).toBe(413);
    expect(bodyOf(e)).toMatchObject({
      code: 'UPLOAD_FILE_TOO_LARGE',
      max_bytes: CONTENT_UPLOAD_MAX_BYTES,
    });
  });

  it('a file of exactly the cap (plus multipart framing) is let through', async () => {
    await expect(
      run({
        query: { folder: 'content' },
        headers: { 'content-length': String(CONTENT_UPLOAD_MAX_BYTES + 1000) },
        user: { id: 'size-2' },
      }),
    ).resolves.toBe('ok');
  });

  it('limits the upload rate per account, with a coded 429', async () => {
    const req = () => ({
      query: { folder: 'content' },
      headers: { 'content-length': '1000' },
      user: { id: 'rate-1' },
    });
    for (let i = 0; i < CONTENT_UPLOAD_RATE.limit; i++) {
      await expect(run(req())).resolves.toBe('ok');
    }
    let e: unknown;
    try {
      void run(req());
    } catch (err) {
      e = err;
    }
    expect(statusOf(e)).toBe(429);
    expect(bodyOf(e)).toMatchObject({ code: 'UPLOAD_RATE_LIMITED' });
    expect(bodyOf(e).retry_after_s).toBeGreaterThan(0);
    // Another account is not affected.
    await expect(run({ ...req(), user: { id: 'rate-2' } })).resolves.toBe('ok');
  });
});

describe('UploadRateWindow', () => {
  it('opens a new window after the old one ends', () => {
    const w = new UploadRateWindow(2, 1000);
    expect(w.hit('k', 0)).toBe(0);
    expect(w.hit('k', 10)).toBe(0);
    expect(w.hit('k', 20)).toBe(1);
    expect(w.hit('k', 999)).toBe(1);
    expect(w.hit('k', 1000)).toBe(0);
  });

  it('stays bounded', () => {
    const w = new UploadRateWindow(1, 1000, 3);
    for (let i = 0; i < 50; i++) w.hit(`k${i}`, i);
    expect(
      (w as unknown as { hits: Map<string, unknown> }).hits.size,
    ).toBeLessThanOrEqual(3);
  });
});
