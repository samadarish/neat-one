// Exercises the real image worker process against the compiled BFF.
// Vitest runs the same pipeline in-process, so this is the only test of the
// process boundary. Run with: npm run test:image-worker
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import sharp from 'sharp';

delete process.env.VITEST;
process.env.NODE_ENV = 'development';
const dist = resolve(import.meta.dirname, '../apps/bff/dist');
const { prepareSupportImage, closeSupportImages, supportImageWorkerEnvironment } = await import(pathToFileURL(resolve(dist, 'support-images.js')).href);
const { encodeSupportImage } = await import(pathToFileURL(resolve(dist, 'support-image-pipeline.js')).href);

const png = (width, height, background = '#123456') => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
const file = (bytes, type = 'image/png') => new File([new Uint8Array(bytes)], 'upload', { type });
function noise(width, height) {
  const pixels = Buffer.alloc(width * height * 3);
  let state = 0x12345678;
  for (let index = 0; index < pixels.length; index++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; pixels[index] = state & 255; }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

after(() => closeSupportImages());

test('a worker process returns the same image the pipeline produces in-process', async () => {
  const source = await png(640, 360);
  const [fromWorker, direct] = await Promise.all([prepareSupportImage(file(source)), encodeSupportImage(source)]);
  assert.equal(fromWorker.mimeType, 'image/webp');
  assert.deepEqual([fromWorker.width, fromWorker.height], [640, 360]);
  assert.equal(fromWorker.sha256, direct.sha256);
  assert.ok(Buffer.isBuffer(fromWorker.bytes));
  assert.ok(fromWorker.bytes.equals(direct.bytes));
  assert.equal(fromWorker.byteSize, fromWorker.bytes.length);
});

test('a large detailed image is reduced to fit the stored size', async () => {
  const source = await noise(2400, 1800);
  assert.ok(source.length < 10 * 1024 * 1024);
  const image = await prepareSupportImage(file(source, 'image/jpeg'));
  assert.ok(image.byteSize <= 512 * 1024);
  assert.ok(Math.max(image.width, image.height) <= 1600);
});

test('bytes the decoder cannot open are refused as an invalid image, and the API process survives', async () => {
  const truncated = (await png(40, 20)).subarray(0, 65);
  await assert.rejects(prepareSupportImage(file(truncated)), { code: 'SUPPORT_IMAGE_INVALID', status: 400 });
  const svg = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]);
  await assert.rejects(prepareSupportImage(file(svg)), { code: 'SUPPORT_IMAGE_INVALID', status: 400 });
  // The next upload still works: each one gets a fresh worker.
  assert.equal((await prepareSupportImage(file(await png(20, 12)))).width, 20);
});

test('uploads beyond one running and three waiting are told to retry, and the rest complete in turn', async () => {
  const source = await noise(1800, 1200);
  const attempts = await Promise.allSettled(Array.from({ length: 7 }, () => prepareSupportImage(file(source, 'image/jpeg'))));
  const done = attempts.filter(attempt => attempt.status === 'fulfilled');
  const refused = attempts.filter(attempt => attempt.status === 'rejected');
  assert.equal(done.length, 4);
  assert.equal(refused.length, 3);
  for (const attempt of refused) assert.equal(attempt.reason.code, 'SUPPORT_IMAGE_BUSY');
});

test('the worker is started without the API process credentials and does not need them', async () => {
  const secrets = { SESSION_ENCRYPTION_KEY: 'must-not-reach-the-image-worker-process', ANALYTICS_DATABASE_URL: 'postgresql://secret@example.invalid/db', REDIS_URL: 'redis://secret@example.invalid' };
  Object.assign(process.env, secrets);
  const passed = supportImageWorkerEnvironment();
  for (const name of Object.keys(secrets)) assert.equal(name in passed, false);
  assert.equal(Object.values(passed).some(value => Object.values(secrets).includes(value)), false);
  // The worker does not load configuration, so it runs with none of them set.
  assert.equal((await prepareSupportImage(file(await png(32, 32)))).height, 32);
});

test('after shutdown new uploads are told to retry', async () => {
  closeSupportImages();
  await assert.rejects(prepareSupportImage(file(await png(20, 12))), { code: 'SUPPORT_IMAGE_BUSY', status: 503 });
});
