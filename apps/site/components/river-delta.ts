import { landscapeVertex, landscapeFragment, particleVertex, particleFragment } from './river-delta-shaders';

export const ART_WIDTH = 2062;
export const ART_HEIGHT = 763;
export const FIELD_SCALE = 4;

export interface RiverScene {
  draw(waterCycle: number, petalCycle: number, moteCycle: number, lightSeconds: number): void;
  setImage(image: HTMLImageElement): void;
  resize(): void;
  dispose(): void;
}

// The same cover crop and focal point as .home-hero-image, in texture coordinates.
export function riverFrame(width: number, height: number) {
  const scale = Math.max(width / ART_WIDTH, height / ART_HEIGHT);
  const u = width / (ART_WIDTH * scale);
  const v = height / (ART_HEIGHT * scale);
  return [(1 - u) * .6, (1 - v) * .5, u, v];
}

// Coordinates are in the original painting, with the origin in the upper left.
// Each knot describes the center of the current and its approximate reach.
const channels: [number, number, number][][] = [
  [[-60, 180, 82], [102, 158, 86], [211, 130, 64], [314, 85, 45], [433, 77, 37], [494, 30, 55], [566, -42, 67]],
  [[-45, 204, 68], [103, 215, 82], [217, 308, 75], [349, 402, 88], [416, 478, 89], [461, 541, 64], [611, 622, 61], [778, 661, 58], [940, 724, 61], [1122, 794, 90]],
  [[255, 211, 54], [285, 287, 53], [399, 353, 48], [523, 392, 47], [604, 415, 39]],
  [[-22, 348, 38], [41, 374, 43], [154, 456, 41], [269, 478, 50], [396, 504, 64], [484, 550, 68]],
  [[425, 490, 79], [308, 530, 70], [157, 571, 49], [73, 596, 43], [-54, 617, 39]],
  [[1006, 141, 45], [918, 205, 41], [820, 265, 65], [807, 347, 75], [860, 405, 68], [973, 449, 62], [1096, 504, 36], [1193, 535, 31], [1316, 540, 39], [1440, 558, 48], [1540, 586, 41], [1643, 627, 50], [1756, 676, 46], [1937, 719, 56], [2087, 763, 73]],
  [[1269, 243, 34], [1240, 306, 63], [1220, 355, 51], [1250, 421, 44], [1320, 467, 53], [1437, 525, 48], [1561, 566, 51], [1650, 618, 49], [1774, 664, 62], [1926, 696, 62], [2110, 712, 80]],
  [[2115, 254, 72], [2005, 295, 55], [1892, 352, 45], [1776, 417, 42], [1725, 473, 36], [1743, 546, 32], [1812, 596, 27], [1933, 641, 21]],
  [[1536, 14, 45], [1533, 59, 38], [1477, 80, 28], [1402, 64, 35]],
  [[1476, 662, 25], [1409, 675, 30], [1313, 698, 37], [1252, 750, 42], [1198, 800, 50]]
];

// Accumulate a smooth direction at branch junctions. Store direction in RG
// and current strength in B. The fragment shader masks this against the blues.
export function makeCurrentMap() {
  const width = Math.ceil(ART_WIDTH / FIELD_SCALE);
  const height = Math.ceil(ART_HEIGHT / FIELD_SCALE);
  const count = width * height;
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const strength = new Float32Array(count);
  for (const path of channels) {
    for (let i = 1; i < path.length; i++) {
      const [x0, y0, r0] = path[i - 1];
      const [x1, y1, r1] = path[i];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const length = Math.hypot(dx, dy);
      const steps = Math.ceil(length / 8);
      for (let k = 0; k < steps; k++) {
        const t = (k + .5) / steps;
        const x = (x0 + t * dx) / FIELD_SCALE;
        const y = (y0 + t * dy) / FIELD_SCALE;
        const r = (r0 + (r1 - r0) * t) / FIELD_SCALE;
        const reach = r * 1.4;
        for (let row = Math.max(0, Math.floor(y - reach)); row < Math.min(height, y + reach); row++) {
          for (let col = Math.max(0, Math.floor(x - reach)); col < Math.min(width, x + reach); col++) {
            const distance = ((col - x) ** 2 + (row - y) ** 2) / (r * r);
            const influence = Math.max(0, 1 - distance * .52);
            const weight = influence ** 4;
            const index = row * width + col;
            vx[index] += weight * dx / length;
            vy[index] += weight * dy / length;
            strength[index] = Math.max(strength[index], influence);
          }
        }
      }
    }
  }

  const data = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const length = Math.hypot(vx[i], vy[i]) || 1;
    data[4 * i] = Math.round(127.5 + 127.5 * vx[i] / length);
    data[4 * i + 1] = Math.round(127.5 + 127.5 * vy[i] / length);
    data[4 * i + 2] = Math.round(255 * strength[i]);
    data[4 * i + 3] = 255;
  }
  return { width, height, data };
}

export function makeGrain() {
  let seed = 731215;
  const grain = new Uint8Array(256 * 256);
  for (let i = 0; i < grain.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    grain[i] = seed >>> 24;
  }
  return grain;
}

function compile(gl: WebGL2RenderingContext, vertex: string, fragment: string) {
  const program = gl.createProgram();
  if (!program) throw new Error('gl.createProgram()');
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('gl.createShader()');
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'gl.linkProgram()');
    }
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    return { program, uniform, frame: uniform('frame'), cycle: uniform('cycle') };
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  }
}

export function createRiverScene(canvas: HTMLCanvasElement, image: HTMLImageElement): RiverScene | undefined {
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power',
  });
  if (!gl) return;

  const programs: WebGLProgram[] = [];
  const textures: WebGLTexture[] = [];
  const dispose = () => {
    gl.useProgram(null);
    for (const texture of textures) gl.deleteTexture(texture);
    for (const program of programs) gl.deleteProgram(program);
  };

  try {
    const landscape = compile(gl, landscapeVertex, landscapeFragment);
    programs.push(landscape.program);
    const particles = compile(gl, particleVertex, particleFragment);
    programs.push(particles.program);
    const lightTime = landscape.uniform('lightTime');
    const petals = particles.uniform('petals');
    const petalScale = particles.uniform('petalScale');

    gl.useProgram(landscape.program);
    const bindTexture = (name: string, wrap: number) => {
      const unit = textures.length;
      const texture = gl.createTexture();
      if (!texture) throw new Error('gl.createTexture()');
      textures.push(texture);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.uniform1i(landscape.uniform(name), unit);
    };

    bindTexture('art', gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const setImage = (source: HTMLImageElement) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
    };
    setImage(image);

    const field = makeCurrentMap();
    bindTexture('channels', gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, field.width, field.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, field.data);
    bindTexture('grain', gl.REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 256, 0, gl.RED, gl.UNSIGNED_BYTE, makeGrain());
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const resize = () => {
      const { width, height } = image.getBoundingClientRect();
      if (!width || !height) return;
      // Render only the visible strip, bounding work on high-DPI and ultrawide screens.
      const ratio = Math.min(window.devicePixelRatio || 1, 2, 2560 / width, Math.sqrt(800_000 / (width * height)));
      const w = Math.max(1, Math.round(width * ratio));
      const h = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, w, h);
      const frame = riverFrame(width, height);
      for (const pass of [landscape, particles]) {
        gl.useProgram(pass.program);
        gl.uniform4fv(pass.frame, frame);
      }
      // Keep the smaller petals visible on phones without changing their paths.
      gl.uniform1f(petalScale, Math.min(2, Math.max(1, 780 / width)));
    };

    const draw = (waterCycle: number, petalCycle: number, moteCycle: number, lightSeconds: number) => {
      gl.useProgram(landscape.program);
      gl.uniform1f(landscape.cycle, waterCycle);
      gl.uniform1f(lightTime, lightSeconds);
      gl.disable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.useProgram(particles.program);
      gl.uniform1f(particles.cycle, moteCycle);
      gl.enable(gl.BLEND);
      gl.uniform1i(petals, 0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 148);
      gl.uniform1i(petals, 1);
      gl.uniform1f(particles.cycle, petalCycle);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 96, 32);
    };
    return { draw, resize, setImage, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
