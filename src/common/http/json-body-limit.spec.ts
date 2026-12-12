import 'reflect-metadata';
import { Body, Controller, Post, Put, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import express, { json } from 'express';
import request from 'supertest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  LARGE_JSON_BODY_LIMIT_BYTES,
  LARGE_JSON_BODY_PATHS,
  largeJsonBody,
  REQUEST_BODY_TOO_LARGE,
} from './json-body-limit';
import { RTE_DESCRIPTION_MAX_CHARS } from '../html/rich-text-limits';
import { ProductTranslationDto } from '../../modules/products/dto/product.dto';
import { CustomProductTranslationDto } from '../../modules/custom-products/dto/custom-product.dto';

// M176 review R10: product / custom-product saves carry every locale's
// description. Those routes get an explicit JSON limit and a coded 413;
// every other route keeps body-parser's 100 kb default.

/** The middleware order of main.ts: scoped parser first, Nest's default after. */
function app() {
  const a = express();
  a.use([...LARGE_JSON_BODY_PATHS], largeJsonBody());
  a.use(json()); // what Nest registers (default limit 100 kb)
  a.all(/.*/, (req, res) => {
    const body = req.body as { translations?: { description: string }[] };
    res.json({
      locales: body?.translations?.length ?? 0,
      chars: (body?.translations ?? []).reduce(
        (n, t) => n + t.description.length,
        0,
      ),
      raw: Buffer.isBuffer((req as { rawBody?: Buffer }).rawBody),
    });
  });
  return a;
}

/** A request that names a bearer token (the value is never verified here). */
const AUTH = { Authorization: 'Bearer test-token' };

/** The echo body of the test app. */
type Echo = { locales: number; chars: number; raw: boolean };
const echoOf = (res: { body: unknown }) => res.body as Echo;

const payload = (charsPerLocale: number, ch = 'x') => ({
  translations: ['en', 'ar', 'de', 'fr', 'sv', 'tr'].map((locale) => ({
    locale,
    description: ch.repeat(charsPerLocale),
  })),
});

describe('largeJsonBody', () => {
  it('covers the product, custom-product, translate-html and blog routes', () => {
    expect(LARGE_JSON_BODY_PATHS).toEqual([
      '/api/products',
      '/api/custom-products',
      '/api/translations/translate-html',
      '/api/stores/my/blog',
    ]);
    expect(LARGE_JSON_BODY_LIMIT_BYTES).toBe(2 * 1024 * 1024);
  });

  it.each([
    ['post', '/api/products'],
    ['put', '/api/products/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5'],
    ['post', '/api/custom-products'],
    ['put', '/api/custom-products/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5'],
  ] as const)(
    '%s %s accepts a long description in six locales',
    async (method, url) => {
      // 6 x 40 000 characters = 240 kb, far above the 100 kb default.
      const res = await request(app())
        [method](url)
        .set(AUTH)
        .send(payload(40_000));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ locales: 6, chars: 240_000, raw: true });
    },
  );

  it('fits the description cap in six locales, two-byte characters included', async () => {
    const body = payload(RTE_DESCRIPTION_MAX_CHARS, 'ص');
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(
      LARGE_JSON_BODY_LIMIT_BYTES,
    );
    const res = await request(app())
      .put('/api/products/p1')
      .set(AUTH)
      .send(body);
    expect(res.status).toBe(200);
    expect(echoOf(res).chars).toBe(6 * RTE_DESCRIPTION_MAX_CHARS);
  });

  it('above the limit: 413 with the stable code, in the API error envelope', async () => {
    const res = await request(app())
      .put('/api/products/p1')
      .set(AUTH)
      .send(payload(400_000));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      success: false,
      statusCode: 413,
      code: REQUEST_BODY_TOO_LARGE,
      message: 'The request is too large (max 2 MB)',
      max_bytes: LARGE_JSON_BODY_LIMIT_BYTES,
      params: { max_mb: 2 },
      timestamp: (res.body as { timestamp: string }).timestamp,
    });
    expect(typeof (res.body as { timestamp: unknown }).timestamp).toBe(
      'string',
    );
    expect(REQUEST_BODY_TOO_LARGE).toBe('REQUEST_BODY_TOO_LARGE');
  });

  it('other routes keep the 100 kb default', async () => {
    const big = payload(40_000);
    for (const url of ['/api/pages', '/api/products-export', '/api/stores/x']) {
      const res = await request(app()).post(url).send(big);
      expect(res.status).toBe(413);
    }
    const small = await request(app()).post('/api/pages').send(payload(100));
    expect(small.status).toBe(200);
    expect(echoOf(small).locales).toBe(6);
  });

  it('without a bearer token, or on a read method, the 100 kb default applies', async () => {
    const big = payload(40_000);
    const anon = await request(app()).put('/api/products/p1').send(big);
    expect(anon.status).toBe(413);
    expect((anon.body as { code?: string }).code).toBeUndefined();
    const basic = await request(app())
      .post('/api/products')
      .set('Authorization', 'Basic abc')
      .send(big);
    expect(basic.status).toBe(413);
    const del = await request(app())
      .delete('/api/products/p1')
      .set(AUTH)
      .send(big);
    expect(del.status).toBe(413);
    const small = await request(app())
      .put('/api/products/p1')
      .send(payload(10));
    expect(small.status).toBe(200);
  });

  it('malformed JSON is passed on as an error, not answered as 413', async () => {
    const res = await request(app())
      .post('/api/products')
      .set(AUTH)
      .set('Content-Type', 'application/json')
      .send('{"a":');
    expect(res.status).toBe(400);
  });

  it('a non-JSON body (multipart image upload under /api/products) is left alone', async () => {
    const res = await request(app())
      .post('/api/products/p1/images')
      .attach('file', Buffer.alloc(300_000), 'x.png');
    expect(res.status).toBe(200);
    expect(echoOf(res).locales).toBe(0);
  });

  it('is not named jsonParser (Nest would skip its own global parser)', () => {
    expect(largeJsonBody().name).not.toBe('jsonParser');
    expect(largeJsonBody().name).toBe('largeJsonBodyLimit');
  });
});

describe('description MaxLength', () => {
  const errors = async (cls: new () => object, description: string) =>
    (
      await validate(
        plainToInstance(cls, {
          locale: 'en',
          title: 'x',
          slug: 'x',
          description,
        }),
      )
    ).map((e) => e.property);

  it('product and custom-product descriptions are capped per locale', async () => {
    const ok = 'x'.repeat(RTE_DESCRIPTION_MAX_CHARS);
    const over = `${ok}x`;
    expect(await errors(ProductTranslationDto, ok)).toEqual([]);
    expect(await errors(ProductTranslationDto, over)).toEqual(['description']);
    expect(await errors(CustomProductTranslationDto, ok)).toEqual([]);
    expect(await errors(CustomProductTranslationDto, over)).toEqual([
      'description',
    ]);
  });
});

describe('largeJsonBody inside a Nest application (the main.ts wiring)', () => {
  @Controller()
  class EchoController {
    @Put('products/:id')
    product(@Body() body: { d?: string }, @Req() req: { rawBody?: Buffer }) {
      return { chars: body.d?.length ?? 0, raw: Buffer.isBuffer(req.rawBody) };
    }

    @Post('other')
    other(@Body() body: { d?: string }, @Req() req: { rawBody?: Buffer }) {
      return { chars: body.d?.length ?? 0, raw: Buffer.isBuffer(req.rawBody) };
    }
  }

  let nest: NestExpressApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
    }).compile();
    nest = moduleRef.createNestApplication<NestExpressApplication>({
      rawBody: true,
    });
    nest.setGlobalPrefix('api');
    nest.use([...LARGE_JSON_BODY_PATHS], largeJsonBody());
    await nest.init();
  });
  afterAll(async () => {
    await nest.close();
  });

  const server = () => nest.getHttpServer() as Parameters<typeof request>[0];

  it('a product save above 100 kb reaches the controller, rawBody kept', async () => {
    const res = await request(server())
      .put('/api/products/p1')
      .set(AUTH)
      .send({ d: 'x'.repeat(500_000) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chars: 500_000, raw: true });
  });

  it('a product save above the limit gets the coded 413', async () => {
    const res = await request(server())
      .put('/api/products/p1')
      .set(AUTH)
      .send({ d: 'x'.repeat(LARGE_JSON_BODY_LIMIT_BYTES + 10) });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      success: false,
      statusCode: 413,
      code: REQUEST_BODY_TOO_LARGE,
    });
  });

  it("Nest's own parser still serves every other route with its default limit", async () => {
    const ok = await request(server())
      .post('/api/other')
      .send({ d: 'x'.repeat(1000) });
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({ chars: 1000, raw: true });
    const big = await request(server())
      .post('/api/other')
      .send({ d: 'x'.repeat(500_000) });
    expect(big.status).toBe(413);
  });
});
