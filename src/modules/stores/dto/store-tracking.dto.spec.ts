import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateStoreDto } from './store.dto';
import { normalizeStoreUpdate } from '../stores.service';

// Tracking ids on PUT /stores/my/store (Namez go-live 3.9): GA4 measurement
// id, Meta pixel id (digits), TikTok pixel id, plus the consent toggle.

async function errorsFor(body: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(UpdateStoreDto, body), {
    skipMissingProperties: true,
  });
  return errors.map((e) => e.property);
}

describe('UpdateStoreDto tracking ids (3.9)', () => {
  it('accepts a GA4 measurement id of the form G-XXXXXXXX (or empty to clear)', async () => {
    for (const ok of [
      'G-ABCD1234',
      'G-1234',
      'g-abcd1234',
      'G-XYZ123456789',
      '',
      null,
    ]) {
      expect(await errorsFor({ ga4_measurement_id: ok })).toEqual([]);
    }
    for (const bad of [
      'UA-12345-1',
      'G-ABC',
      'G-123',
      'GTM-ABCD',
      'abc',
      12,
      true,
    ]) {
      expect(await errorsFor({ ga4_measurement_id: bad })).toEqual([
        'ga4_measurement_id',
      ]);
    }
  });

  it('accepts a Meta pixel id made of digits only (or empty to clear)', async () => {
    for (const ok of ['123456789012345', '12345', '', null]) {
      expect(await errorsFor({ meta_pixel_id: ok })).toEqual([]);
    }
    for (const bad of ['1234', 'abc123', '12 34', 123456, true]) {
      expect(await errorsFor({ meta_pixel_id: bad })).toEqual([
        'meta_pixel_id',
      ]);
    }
  });

  it('accepts a TikTok pixel id of letters and digits (or empty to clear)', async () => {
    for (const ok of [
      'CABCDEF1234567890',
      'ABCDEFGH',
      'cabcdef1234567890',
      '',
      null,
    ]) {
      expect(await errorsFor({ tiktok_pixel_id: ok })).toEqual([]);
    }
    for (const bad of ['short', 'has-dash1', 'has space1', 1234567890, true]) {
      expect(await errorsFor({ tiktok_pixel_id: bad })).toEqual([
        'tiktok_pixel_id',
      ]);
    }
  });

  it('accepts a Microsoft Clarity project id of 8-12 letters/digits (or empty to clear)', async () => {
    for (const ok of [
      'sxtuobatm6',
      'SXTUOBATM6',
      'abcd1234',
      'abcdef123456',
      '',
      null,
    ]) {
      expect(await errorsFor({ clarity_project_id: ok })).toEqual([]);
    }
    for (const bad of [
      'abc1234',
      'abcdefghij123',
      'sxtuo-atm6',
      'sxtuo atm6',
      '<script>x',
      'https://www.clarity.ms/tag/sxtuobatm6',
      1234567890,
      true,
    ]) {
      expect(await errorsFor({ clarity_project_id: bad })).toEqual([
        'clarity_project_id',
      ]);
    }
  });

  it('the service trims and lower-cases the Clarity id; empty / null clears it', () => {
    const enc = (s: string) => s;
    const norm = (v: string | null) =>
      normalizeStoreUpdate({ clarity_project_id: v } as UpdateStoreDto, enc)
        .clarity_project_id;
    expect(norm(' SXTUOBATM6 ')).toBe('sxtuobatm6');
    expect(norm('')).toBeNull();
    expect(norm(null)).toBeNull();
    // Not sent: the column is left untouched.
    expect(normalizeStoreUpdate({} as UpdateStoreDto, enc)).not.toHaveProperty(
      'clarity_project_id',
    );
  });

  it('accepts a GTM container id of the form GTM-XXXX (or empty to clear)', async () => {
    for (const ok of [
      'GTM-WH48P24B',
      'gtm-abc1',
      'GTM-ABCDEFGHIJKL',
      '',
      null,
    ]) {
      expect(await errorsFor({ gtm_container_id: ok })).toEqual([]);
    }
    for (const bad of [
      'GTM-AB',
      'GTM-ABCDEFGHIJKLM',
      'G-ABC123',
      'WH48P24B',
      'GTM_ABCD',
      'GTM-AB CD',
      '<script>',
      1234,
      true,
    ]) {
      expect(await errorsFor({ gtm_container_id: bad })).toEqual([
        'gtm_container_id',
      ]);
    }
  });

  it('accepts gtm_mode off / preview / live only', async () => {
    for (const ok of ['off', 'preview', 'live']) {
      expect(await errorsFor({ gtm_mode: ok })).toEqual([]);
    }
    for (const bad of ['on', '', 'LIVE', 1, true]) {
      expect(await errorsFor({ gtm_mode: bad })).toEqual(['gtm_mode']);
    }
  });

  it('the service trims and upper-cases the GTM id; empty / null clears it; mode passes through', () => {
    const enc = (s: string) => s;
    const norm = (v: string | null) =>
      normalizeStoreUpdate({ gtm_container_id: v } as UpdateStoreDto, enc)
        .gtm_container_id;
    expect(norm(' gtm-wh48p24b ')).toBe('GTM-WH48P24B');
    expect(norm('')).toBeNull();
    expect(norm(null)).toBeNull();
    expect(
      normalizeStoreUpdate({ gtm_mode: 'preview' } as UpdateStoreDto, enc)
        .gtm_mode,
    ).toBe('preview');
    // null passes @IsOptional; it resets to off (the column is NOT NULL).
    expect(
      normalizeStoreUpdate({ gtm_mode: null } as unknown as UpdateStoreDto, enc)
        .gtm_mode,
    ).toBe('off');
    const untouched = normalizeStoreUpdate({} as UpdateStoreDto, enc);
    expect(untouched).not.toHaveProperty('gtm_container_id');
    expect(untouched).not.toHaveProperty('gtm_mode');
  });

  it('accepts only a boolean for consent_required', async () => {
    for (const ok of [true, false]) {
      expect(await errorsFor({ consent_required: ok })).toEqual([]);
    }
    for (const bad of ['true', 1, 'yes']) {
      expect(await errorsFor({ consent_required: bad })).toEqual([
        'consent_required',
      ]);
    }
  });
});
