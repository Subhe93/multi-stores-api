import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import sharp from 'sharp';
import {
  inspectRaster,
  RasterInspectError,
} from '../../../common/uploads/raster-inspect';
import { sniffImage } from '../../importer/media/sniff';
import {
  MEDIA_DECODE_TIMEOUT_S,
  MEDIA_MAX_PIXELS,
  MEDIA_MAX_SIDE,
  MEDIA_MIN_SIDE,
  MEDIA_WEBP_EFFORT,
  MEDIA_WEBP_QUALITY,
  type MediaIssueCode,
  type MediaRole,
} from './media.constants';
import { MediaFetchAbortedError } from './media-http';
import { ladderWidths } from './media-keys';
import {
  ImagePipeline,
  type EncodedImage,
  type PipelineResult,
} from './media.types';

/*
 * Decode and resize of one downloaded picture (PHASE5-DESIGN 5.4, 6.1). In
 * the runner process only, never in the API. Order of work:
 *
 *   1. magic bytes (sniffImage): JPEG, PNG or WebP, nothing else;
 *   2. header inspection (inspectRaster, no full decode): at most 25 million
 *      pixels, longest side at most 12,000, shortest side at least 200
 *      (MEDIA_TOO_SMALL), one frame;
 *   3. sharp with a pixel cap, first frame only, `failOn: 'error'`,
 *      sequential read, EXIF rotation, sRGB, a 20 s time limit per output;
 *      metadata is dropped (sharp's default), so no EXIF, GPS or embedded
 *      thumbnail is stored;
 *   4. WebP quality 80, effort 4, alpha kept, at the widths of the ladder
 *      below the source plus min(1600, source width); never enlarged.
 *
 * The process settings sharp.concurrency(1) and sharp.cache(false) are set
 * once in the runner entry (integration).
 */

const SHARP_INPUT = {
  limitInputPixels: MEDIA_MAX_PIXELS,
  animated: false,
  failOn: 'error',
  sequentialRead: true,
} as const;

function inspectCode(e: unknown): MediaIssueCode {
  if (!(e instanceof RasterInspectError)) return 'MEDIA_DECODE_FAILED';
  switch (e.code) {
    case 'RASTER_TOO_SMALL':
      return 'MEDIA_TOO_SMALL';
    case 'RASTER_TOO_MANY_PIXELS':
    case 'RASTER_TOO_LARGE':
      return 'MEDIA_TOO_LARGE';
    case 'RASTER_ANIMATED':
    case 'RASTER_FORMAT_NOT_ALLOWED':
      return 'MEDIA_TYPE';
    default:
      return 'MEDIA_DECODE_FAILED';
  }
}

@Injectable()
export class SharpImagePipeline extends ImagePipeline {
  async process(
    bytes: Buffer,
    opts: { role: MediaRole; signal: AbortSignal },
  ): Promise<PipelineResult> {
    const kind = sniffImage(bytes);
    if (kind !== 'jpeg' && kind !== 'png' && kind !== 'webp') {
      return { ok: false, code: 'MEDIA_TYPE' };
    }
    let info: { width: number; height: number };
    try {
      info = await inspectRaster(bytes, {
        maxPixels: MEDIA_MAX_PIXELS,
        maxSide: MEDIA_MAX_SIDE,
        minShortSide: MEDIA_MIN_SIDE,
        allowAnimated: false,
        formats: ['jpeg', 'png', 'webp'],
      });
    } catch (e) {
      return { ok: false, code: inspectCode(e) };
    }
    let orientation = 1;
    try {
      orientation = (await sharp(bytes, SHARP_INPUT).metadata()).orientation ?? 1;
    } catch {
      return { ok: false, code: 'MEDIA_DECODE_FAILED' };
    }
    // EXIF orientations 5 to 8 turn the picture a quarter: sides swap.
    const turned = orientation >= 5 && orientation <= 8;
    const width = turned ? info.height : info.width;
    const height = turned ? info.width : info.height;
    const widths = ladderWidths(width, opts.role);
    if (!widths.length) return { ok: false, code: 'MEDIA_DECODE_FAILED' };

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const encoded: EncodedImage[] = [];
    for (const w of widths) {
      if (opts.signal.aborted) throw new MediaFetchAbortedError();
      try {
        const body = await sharp(bytes, SHARP_INPUT)
          .rotate()
          .toColourspace('srgb')
          .resize({ width: w, withoutEnlargement: true })
          .webp({ quality: MEDIA_WEBP_QUALITY, effort: MEDIA_WEBP_EFFORT })
          .timeout({ seconds: MEDIA_DECODE_TIMEOUT_S })
          .toBuffer();
        encoded.push({ width: w, body });
      } catch {
        return { ok: false, code: 'MEDIA_DECODE_FAILED' };
      }
    }
    return { ok: true, sha256, width, height, encoded };
  }
}
