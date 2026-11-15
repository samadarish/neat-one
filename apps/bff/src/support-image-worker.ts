import { writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';

// Entry point of the image worker: one process per upload, started by
// support-images.ts with no secrets in its environment. A decoder crash or a
// memory spike on hostile bytes ends this process, never the portal API.

// Lowered before the image library starts its threads, so they inherit it and
// portal requests keep the processor when both want it.
try { setPriority(constants.priority.PRIORITY_LOW); } catch { /* Best effort. */ }
// If the container runs out of memory, this process is the one to stop.
if (process.platform === 'linux') await writeFile('/proc/self/oom_score_adj', '1000').catch(() => {});

const { default: sharp } = await import('sharp');
sharp.concurrency(1);
sharp.cache(false);
const { encodeSupportImage, SupportImageRejected } = await import('./support-image-pipeline.js');

const reply = (message: unknown) => process.send?.(message, () => process.exit(0));

process.once('message', job => {
  const { source } = job as { source: Uint8Array };
  void encodeSupportImage(Buffer.isBuffer(source) ? source : Buffer.from(source))
    .then(image => reply({ ok: true, ...image }))
    .catch(error => reply({ ok: false, reason: error instanceof SupportImageRejected ? error.reason : 'unreadable' }));
});
process.once('disconnect', () => process.exit(0));
// The listener above is attached; the parent sends the upload only after this.
process.send?.({ ready: true });
