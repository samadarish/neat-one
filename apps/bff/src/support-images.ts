import { fork, type ChildProcess } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import { SupportError, type SupportImageRecord } from './support-store.js';
import type { EncodedSupportImage, SupportImageRejection } from './support-image-pipeline.js';

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
/** One upload is decoded at a time; this many more may wait. */
const MAX_WAITING = 3;
/** Covers waiting and decoding, so a request never outlasts the browser's own timeout. */
const DEADLINE_MS = 20_000;
const invalid = (message: string) => new SupportError(400, 'SUPPORT_IMAGE_INVALID', message);
const busy = () => new SupportError(503, 'SUPPORT_IMAGE_BUSY', 'Images are being processed. Please retry in a moment.');
const rejection: Record<SupportImageRejection, string> = {
  unreadable: 'This image could not be opened. Choose a valid JPG, PNG, or WebP image.',
  dimensions: 'Choose one still image no larger than 32 megapixels.',
  'too-large': 'This image cannot fit within 512 KiB. Crop it or choose a smaller image.',
};

function animatedPng(source: Buffer) {
  // libvips may expose only the default frame of APNG, so check its animation control chunk.
  for (let offset = 8; offset + 12 <= source.length;) {
    const length = source.readUInt32BE(offset);
    if (length > source.length - offset - 12) return false;
    const type = source.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += length + 12;
  }
  return false;
}

type Job = { source: Buffer; resolve(image: EncodedSupportImage): void; reject(error: SupportError): void; timer: ReturnType<typeof setTimeout>; child?: ChildProcess; done: boolean };
type WorkerMessage = { ready: true } | { ok: true; bytes: Uint8Array; width: number; height: number; sha256: string } | { ok: false; reason: SupportImageRejection };
const waiting: Job[] = [];
let running: Job | undefined;
let closed = false;
// Tests exercise the same pipeline in-process; the worker needs the compiled output.
const inline = Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
const workerPath = fileURLToPath(new URL('./support-image-worker.js', import.meta.url));
/** The only variables the worker is started with: what a process needs to run, nothing that identifies or unlocks anything. */
const WORKER_VARIABLES = { PATH: true, Path: true, SystemRoot: true, SYSTEMROOT: true, windir: true, TEMP: true, TMP: true, TMPDIR: true, HOME: true, LANG: true, NODE_ENV: true };
/** The worker parses untrusted bytes, so it is given no credentials or connection strings. */
export const supportImageWorkerEnvironment = () => Object.fromEntries(
  Object.keys(WORKER_VARIABLES).flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]),
);

function settle(job: Job, outcome: () => void) {
  if (job.done) return;
  job.done = true;
  clearTimeout(job.timer);
  const position = waiting.indexOf(job);
  if (position >= 0) waiting.splice(position, 1);
  if (job.child) { job.child.removeAllListeners(); job.child.kill(constants.signals.SIGKILL); }
  outcome();
  if (running === job) { running = undefined; next(); }
}

function next() {
  if (running || closed) return;
  const job = waiting.shift();
  if (!job) return;
  running = job;
  let child: ChildProcess;
  try {
    child = fork(workerPath, [], { serialization: 'advanced', env: supportImageWorkerEnvironment(), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  } catch { settle(job, () => job.reject(busy())); return; }
  job.child = child;
  // Portal requests keep the processor when an image is being decoded.
  try { if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_LOW); } catch { /* The worker lowers itself as well. */ }
  child.on('message', raw => {
    const message = raw as WorkerMessage;
    if ('ready' in message) { child.send({ source: job.source }, error => { if (error) settle(job, () => job.reject(busy())); }); return; }
    if (message.ok) settle(job, () => job.resolve({ bytes: Buffer.from(message.bytes), width: message.width, height: message.height, sha256: message.sha256 }));
    else settle(job, () => job.reject(invalid(rejection[message.reason] ?? rejection.unreadable)));
  });
  child.once('error', () => settle(job, () => job.reject(busy())));
  // Ending without an answer means the decoder crashed or ran out of memory on these bytes.
  child.once('exit', () => settle(job, () => job.reject(invalid(rejection.unreadable))));
}

function encodeInWorker(source: Buffer): Promise<EncodedSupportImage> {
  // Checked again here, at the moment of queueing: uploads that arrive together
  // all pass the earlier check while their bodies are still being read.
  if (closed || waiting.length >= MAX_WAITING + (running ? 0 : 1)) return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    const job: Job = { source, resolve, reject, done: false, timer: setTimeout(() => settle(job, () => reject(busy())), DEADLINE_MS) };
    waiting.push(job);
    next();
  });
}

async function encodeInline(source: Buffer): Promise<EncodedSupportImage> {
  const { encodeSupportImage, SupportImageRejected } = await import('./support-image-pipeline.js');
  try { return await encodeSupportImage(source); }
  catch (error) { throw invalid(rejection[error instanceof SupportImageRejected ? error.reason : 'unreadable']); }
}

/** Process only after authentication, write limiting, and (for replies) ticket ownership checks. */
export async function prepareSupportImage(file: File): Promise<SupportImageRecord> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw invalid('Choose a JPG, PNG, or WebP image.');
  if (!file.size || file.size > MAX_SOURCE_BYTES) throw invalid('Choose a non-empty image no larger than 10 MiB.');
  if (closed || (!inline && waiting.length >= MAX_WAITING)) throw busy();
  const source = Buffer.from(await file.arrayBuffer());
  const isJpeg = source.length >= 3 && source[0] === 0xff && source[1] === 0xd8 && source[2] === 0xff;
  const isPng = source.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = source.length >= 12 && source.toString('ascii', 0, 4) === 'RIFF' && source.toString('ascii', 8, 12) === 'WEBP';
  if (!isJpeg && !isPng && !isWebp) throw invalid('Choose a valid JPG, PNG, or WebP image.');
  if (isPng && animatedPng(source)) throw invalid('Choose one still image, not an animation.');
  const image = await (inline ? encodeInline(source) : encodeInWorker(source));
  return { bytes: image.bytes, mimeType: 'image/webp', width: image.width, height: image.height, byteSize: image.bytes.length, sha256: image.sha256 };
}

/** Stops the worker during shutdown; uploads still in flight are told to retry. */
export function closeSupportImages(): void {
  closed = true;
  for (const job of [...waiting, ...(running ? [running] : [])]) settle(job, () => job.reject(busy()));
}
