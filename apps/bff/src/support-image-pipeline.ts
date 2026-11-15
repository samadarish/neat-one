import { createHash } from 'node:crypto';
import sharp from 'sharp';

// This module decodes untrusted bytes. It runs in the image worker process and
// must not import configuration, stores, or anything that holds a secret.

export const SUPPORT_IMAGE_MAX_BYTES = 512 * 1024;
const MAX_SOURCE_PIXELS = 32_000_000;
const MAX_EDGE = 1600;

export type EncodedSupportImage = { bytes: Buffer; width: number; height: number; sha256: string };
/** Why an image was refused; the caller owns the customer-facing wording. */
export type SupportImageRejection = 'unreadable' | 'dimensions' | 'too-large';
export class SupportImageRejected extends Error {
  constructor(readonly reason: SupportImageRejection) { super(reason); }
}

/** Normalizes one still JPG, PNG, or WebP into a WebP of at most 512 KiB and 1600 px. */
export async function encodeSupportImage(source: Buffer): Promise<EncodedSupportImage> {
  const options = { limitInputPixels: MAX_SOURCE_PIXELS, failOn: 'warning' as const, sequentialRead: true };
  const metadata = await sharp(source, options).metadata();
  if (!['jpeg', 'png', 'webp'].includes(metadata.format ?? '') || !metadata.width || !metadata.height
    || metadata.width * metadata.height > MAX_SOURCE_PIXELS || (metadata.pages ?? 1) > 1) {
    throw new SupportImageRejected('dimensions');
  }
  // Retry identity uses uploaded bytes so it stays stable across encoder upgrades.
  // Only the digest and normalized pixels are retained; source bytes are never persisted.
  const sha256 = createHash('sha256').update(source).digest('hex');
  // The source is decoded once, straight from the uploaded bytes: browser canvas
  // protection cannot alter its pixels. rotate() applies EXIF orientation and Sharp
  // strips metadata by default. Every size and quality attempt below then works from
  // these pixels, at most 1600 px on a side, instead of decoding the upload again.
  const base = await sharp(source, options).rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .raw().timeout({ seconds: 8 }).toBuffer({ resolveWithObject: true });
  const pixels = { raw: { width: base.info.width, height: base.info.height, channels: base.info.channels } };
  let previousEdge = Infinity;
  for (const edge of [MAX_EDGE, 1280, 1024]) {
    const outputEdge = Math.min(edge, Math.max(base.info.width, base.info.height));
    if (outputEdge === previousEdge) continue;
    previousEdge = outputEdge;
    for (const quality of [80, 70, 60]) {
      const result = await sharp(base.data, pixels)
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
        .webp({ quality, effort: 3 }).timeout({ seconds: 5 }).toBuffer({ resolveWithObject: true });
      if (result.data.length <= SUPPORT_IMAGE_MAX_BYTES) {
        return { bytes: result.data, width: result.info.width, height: result.info.height, sha256 };
      }
    }
  }
  throw new SupportImageRejected('too-large');
}
