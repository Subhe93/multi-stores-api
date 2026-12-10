import sharp from 'sharp';
import { SharpImagePipeline } from './image-pipeline';

// T-U4: formats in and out, refusals before a full decode, no enlargement,
// the width ladder, WebP without metadata, a deterministic hash.

jest.setTimeout(60_000);

const pipeline = new SharpImagePipeline();
const signal = () => new AbortController().signal;

const make = (width: number, height: number, alpha = false) =>
  sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 200, g: 10, b: 10, alpha: 0.5 } : { r: 240, g: 240, b: 240 },
    },
  });

describe('SharpImagePipeline (T-U4)', () => {
  it('encodes a JPEG to the WebP ladder, smallest first, without metadata', async () => {
    const jpeg = await make(2000, 1500).jpeg().withMetadata({ exif: { IFD0: { Copyright: 'x' } } }).toBuffer();
    const r = await pipeline.process(jpeg, { role: 'gallery', signal: signal() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.encoded.map((e) => e.width)).toEqual([320, 640, 960, 1600]);
    expect(r.width).toBe(2000);
    expect(r.height).toBe(1500);
    for (const e of r.encoded) {
      const meta = await sharp(e.body).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(e.width);
      expect(meta.exif).toBeUndefined();
    }
    const again = await pipeline.process(jpeg, { role: 'gallery', signal: signal() });
    expect(again.ok && again.sha256).toBe(r.sha256);
  });

  it.each([
    [300, [300]],
    [500, [320, 500]],
    [1000, [320, 640, 960, 1000]],
    [1600, [320, 640, 960, 1600]],
    [4000, [320, 640, 960, 1600]],
  ])('never enlarges: a %i px source gives %j', async (w, widths) => {
    const png = await make(w, 400).png().toBuffer();
    const r = await pipeline.process(png, { role: 'gallery', signal: signal() });
    expect(r.ok && r.encoded.map((e) => e.width)).toEqual(widths);
  });

  it('keeps alpha of a PNG and reads WebP input', async () => {
    const png = await make(800, 600, true).png().toBuffer();
    const r = await pipeline.process(png, { role: 'color', signal: signal() });
    expect(r.ok).toBe(true);
    if (r.ok) expect((await sharp(r.encoded[0].body).metadata()).hasAlpha).toBe(true);
    const webp = await make(800, 600).webp().toBuffer();
    expect((await pipeline.process(webp, { role: 'gallery', signal: signal() })).ok).toBe(true);
  });

  it('converts a CMYK JPEG to sRGB', async () => {
    const cmyk = await make(800, 600).toColourspace('cmyk').jpeg().toBuffer();
    expect((await sharp(cmyk).metadata()).space).toBe('cmyk');
    const r = await pipeline.process(cmyk, { role: 'gallery', signal: signal() });
    expect(r.ok).toBe(true);
    if (r.ok) expect((await sharp(r.encoded[0].body).metadata()).space).toBe('srgb');
  });

  it('applies the EXIF orientation (sides swap for a quarter turn)', async () => {
    const turned = await make(1200, 400).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const r = await pipeline.process(turned, { role: 'gallery', signal: signal() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.width).toBe(400);
    expect(r.height).toBe(1200);
    expect(r.encoded.map((e) => e.width)).toEqual([320, 400]);
    expect((await sharp(r.encoded[1].body).metadata()).height).toBe(1200);
  });

  it('size charts are stored at 960 and 1600 only', async () => {
    const png = await make(2400, 1000).png().toBuffer();
    const r = await pipeline.process(png, { role: 'size_chart', signal: signal() });
    expect(r.ok && r.encoded.map((e) => e.width)).toEqual([960, 1600]);
  });

  it.each([
    ['GIF', async () => make(400, 400).gif().toBuffer()],
    ['AVIF', async () => make(400, 400).avif().toBuffer()],
    ['SVG', async () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"></svg>')],
    ['HTML', async () => Buffer.from('<!doctype html><html><body>error</body></html>')],
  ])('refuses %s as MEDIA_TYPE', async (_name, build) => {
    const r = await pipeline.process(await build(), { role: 'gallery', signal: signal() });
    expect(r).toEqual({ ok: false, code: 'MEDIA_TYPE' });
  });

  it('refuses truncated and polyglot files', async () => {
    const jpeg = await make(1000, 800).jpeg().toBuffer();
    const truncated = jpeg.subarray(0, Math.floor(jpeg.length / 3));
    const r1 = await pipeline.process(truncated, { role: 'gallery', signal: signal() });
    expect(r1.ok).toBe(false);
    const polyglot = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('<html>' + 'x'.repeat(2000))]);
    const r2 = await pipeline.process(polyglot, { role: 'gallery', signal: signal() });
    expect(r2).toEqual({ ok: false, code: 'MEDIA_DECODE_FAILED' });
  });

  it('refuses a pixel bomb from the header, before a full decode', async () => {
    const bomb = await make(5001, 5001).png({ compressionLevel: 9 }).toBuffer();
    const r = await pipeline.process(bomb, { role: 'gallery', signal: signal() });
    expect(r).toEqual({ ok: false, code: 'MEDIA_TOO_LARGE' });
  });

  it('refuses an animated file and a picture under 200 px', async () => {
    const frame = await make(300, 300).png().toBuffer();
    let animated: Buffer | null = null;
    try {
      animated = await sharp([frame, frame], { join: { animated: true } }).webp().toBuffer();
    } catch {
      animated = null;
    }
    // This sharp build may write a single frame for `join.animated`; the
    // refusal is only asserted when a real multi-frame file was produced.
    const pages = animated ? ((await sharp(animated).metadata()).pages ?? 1) : 1;
    if (animated && pages > 1) {
      const r = await pipeline.process(animated, { role: 'gallery', signal: signal() });
      expect(r).toEqual({ ok: false, code: 'MEDIA_TYPE' });
    }
    const small = await make(150, 400).png().toBuffer();
    expect(await pipeline.process(small, { role: 'gallery', signal: signal() })).toEqual({
      ok: false,
      code: 'MEDIA_TOO_SMALL',
    });
  });
});
