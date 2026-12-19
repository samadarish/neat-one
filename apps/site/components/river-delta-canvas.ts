import {
  ART_HEIGHT, ART_WIDTH, FIELD_SCALE, makeCurrentMap, makeGrain, riverFrame, type RiverScene,
} from './river-delta';
import { SUNLIGHT_STRENGTH } from './river-delta-shaders';

const TAU = 2 * Math.PI;
const STEP = 7;
const roots = [[641, 348], [1359, 258], [981, 158], [543, 108], [156, 205], [74, 395], [1285, 315], [1546, 160]];
const mix = (a: number, b: number, amount: number) => a + (b - a) * amount;

function smooth(value: number) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

// Use the same painting, flow map and light cycle without requiring GPU acceleration.
// Only the visible strip is rasterized. Evaluate the lighting on a small grid, then
// interpolate it across each scanline to keep work bounded on low-power devices.
export function createCanvasScene(canvas: HTMLCanvasElement, image: HTMLImageElement): RiverScene | undefined {
  const ctx = canvas.getContext('2d', { alpha: false });
  const sampler = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!ctx || !sampler) return;

  const field = makeCurrentMap();
  const grain = makeGrain();
  let paint: ImageData;
  let pixels: ImageData;
  let grid: Float32Array;
  let row: Float32Array;
  let left = 0, top = 0, dx = 1, dy = 1, petalScale = 1;

  const setImage = (source: HTMLImageElement) => {
    sampler.canvas.width = ART_WIDTH;
    sampler.canvas.height = ART_HEIGHT;
    sampler.drawImage(source, 0, 0, ART_WIDTH, ART_HEIGHT);
    paint = sampler.getImageData(0, 0, ART_WIDTH, ART_HEIGHT);
    sampler.canvas.width = 0;
  };
  setImage(image);

  const resize = () => {
    const { width, height } = image.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, 1280 / width, Math.sqrt(165_000 / (width * height)));
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    const [u, v, spanU, spanV] = riverFrame(width, height);
    left = u * ART_WIDTH;
    top = v * ART_HEIGHT;
    dx = spanU * ART_WIDTH / w;
    dy = spanV * ART_HEIGHT / h;
    petalScale = Math.min(2, Math.max(1, 780 / width));
    if (pixels && pixels.width === w && pixels.height === h) return;
    canvas.width = w;
    canvas.height = h;
    pixels = ctx.createImageData(w, h);
    row = new Float32Array(Math.ceil(w / STEP) + 1);
    grid = new Float32Array(row.length * (Math.ceil(h / STEP) + 1));
  };

  function noise(x: number, y: number) {
    const u = Math.floor(x), v = Math.floor(y);
    const a = smooth(x - u), b = smooth(y - v);
    const x0 = u & 255, x1 = (u + 1) & 255;
    const y0 = (v & 255) * 256, y1 = ((v + 1) & 255) * 256;
    return mix(mix(grain[y0 + x0], grain[y0 + x1], a), mix(grain[y1 + x0], grain[y1 + x1], a), b) / 255;
  }

  function shadow(x: number, y: number, age: number) {
    const layer = Math.floor(age);
    const u = x + (layer % 256) * 37, v = y + (layer % 256) * 71;
    const blend = smooth(age - layer);
    const value = mix(noise(u, v), noise(u + 37, v + 71), blend);
    return .5 + (value - .5) / Math.sqrt(1 - 2 * blend * (1 - blend));
  }

  // Mirror the three independently evolving layers in the landscape shader.
  function sunlight(t: number) {
    for (let index = 0; index < grid.length; index++) {
      const x = left + (index % row.length) * STEP * dx;
      const y = top + Math.floor(index / row.length) * STEP * dy;
      const u = x + .56 * y, v = y - .15 * x;
      const breezeX = noise(x * .006 + .11 * t, y * .006 + .07 * t) - .5;
      const breezeY = noise(x * .009 - .07 * t + 49, y * .009 + .13 * t + 49) - .5;
      grid[index] = .48 * shadow(u * .0044 - .22 * t + .46 * breezeX, v * .0036 + .045 * t + .46 * breezeY, .117 * t)
        + .36 * shadow(u * .012 + .18 * t + .65 * breezeY + 11, v * .009 - .28 * t + .65 * breezeX + 11, .203 * t + .37)
        + .16 * shadow(u * .034 - .64 * t + .94 * breezeX + 73, v * .02 - .16 * t + .94 * breezeY + 73, .352 * t + .73);
    }
  }

  function particles(context: CanvasRenderingContext2D, moteCycle: number, petalCycle: number) {
    context.save();
    context.scale(1 / dx, 1 / dy);
    context.translate(-left, -top);
    for (let i = 0; i < 144; i++) {
      const a = grain[i] / 255, b = grain[i + 306] / 255, c = grain[i + 700] / 255;
      const petal = i < 32;
      const seed = grain[i + 870] / 255;
      const flight = petal ? petalCycle - ((i * 13) % 32 + seed) / 32 : moteCycle + seed;
      if (flight < 0) continue;
      const age = flight % 1;
      const spin = TAU * (age * 2 + a);
      const [sourceX, sourceY] = roots[i % roots.length];
      const x = petal
        ? sourceX + (a - .5) * 158 + (485 + 417 * b) * age + 34 * Math.sin(spin) + 14 * Math.sin(2 * spin)
        : a * 2220 - 230 + 215 * age + 29 * Math.sin(spin);
      const y = petal
        ? sourceY + (b - .5) * 115 + (190 + 290 * a) * age + 46 * Math.cos(spin) + 17 * Math.sin(3 * spin + b * TAU)
        : b * 870 - 35 - 123 * age + 25 * Math.cos(.5 * spin + 3 * a);
      const r = petal ? (3 + 7 * c) * petalScale : 1 + 2 * c;
      context.globalAlpha = Math.min(1, age * 8, (1 - age) * 5) * (petal ? .83 : .45 + .33 * Math.sin(spin));
      context.fillStyle = petal && i % roots.length < 4 ? '#ff8ecf' : '#fff3ad';
      context.beginPath();
      context.ellipse(x, y, r, petal ? r * (.1 + .47 * Math.abs(Math.sin(spin))) : r, .5 * Math.cos(spin), 0, TAU);
      context.fill();
    }
    context.restore();
  }

  const draw = (waterCycle: number, petalCycle: number, moteCycle: number, lightSeconds: number) => {
    if (!pixels) return;
    const { width, height, data } = pixels;
    const source = paint.data;
    const first = (waterCycle * 10) % 1 - .5, second = (waterCycle * 10 + .5) % 1 - .5;
    const blend = smooth(2 * Math.abs(first));
    sunlight(lightSeconds);
    for (let j = 0; j < height; j++) {
      const start = Math.floor(j / STEP) * row.length;
      for (let k = 0; k < row.length; k++) {
        row[k] = mix(grid[start + k], grid[start + row.length + k], (j % STEP) / STEP);
      }
      const y = top + (j + .5) * dy;
      for (let i = 0; i < width; i++) {
        const x = left + (i + .5) * dx;
        const col = Math.floor(i / STEP);
        const cover = mix(row[col], row[col + 1], (i % STEP) / STEP);
        const light = smooth((cover - .39) / .26);
        const clear = smooth((cover - .50) / .21);
        const p = (Math.floor(y) * ART_WIDTH + Math.floor(x)) * 4;
        const f = (Math.floor(y / FIELD_SCALE) * field.width + Math.floor(x / FIELD_SCALE)) * 4;
        const strength = field.data[f + 2] / 255;
        const blue = source[p + 2] - .73 * source[p + 1] - .27 * source[p];
        const wet = smooth((strength - .03) / .78) * smooth((blue + 28) / 57);
        let a = p, b = p;
        if (wet > .01) {
          const distance = 54 * (.5 + .5 * strength);
          const vx = distance * (field.data[f] / 127.5 - 1);
          const vy = distance * (field.data[f + 1] / 127.5 - 1);
          a = pixelIndex(x - vx * first, y - vy * first);
          b = pixelIndex(x - vx * second, y - vy * second);
        }
        const dest = 4 * (j * width + i);
        const sun = clear * (41 + .052 * source[p] + .044 * source[p + 1] + .004 * source[p + 2]);
        for (let c = 0; c < 3; c++) {
          const rgb = mix(source[p + c], mix(source[a + c], source[b + c], blend), wet);
          const exposure = c === 0 ? .78 + .52 * light : c === 1 ? .84 + .36 * light : .93 + .10 * light;
          const lit = rgb * exposure + sun * (c === 0 ? 1 : c === 1 ? .80 : .32);
          data[dest + c] = Math.min(lit, mix(rgb, lit, SUNLIGHT_STRENGTH));
        }
        data[dest + 3] = 255;
      }
    }
    ctx.putImageData(pixels, 0, 0);
    particles(ctx, moteCycle, petalCycle);
  };

  return { draw, resize, setImage, dispose: () => { canvas.width = 0; } };
}

function pixelIndex(x: number, y: number) {
  return 4 * (Math.min(ART_HEIGHT - 1, Math.max(0, Math.floor(y))) * ART_WIDTH
    + Math.min(ART_WIDTH - 1, Math.max(0, Math.floor(x))));
}
