'use client';

import { useEffect, useRef, useState } from 'react';
import type { RiverScene } from './river-delta';

const WATER_LOOP_MS = 12_000;
const PETAL_LOOP_MS = 12_000;
const MOTE_LOOP_MS = 6_000;
const RAMP_MS = 600;
const REVEAL_MS = 700;

// Integrate a linear ramp from rest to normal speed on each play.
function motionTime(ms: number) {
  return ms < RAMP_MS ? ms * ms / (2 * RAMP_MS) : ms - RAMP_MS / 2;
}

function animate(image: HTMLImageElement, canvas: HTMLCanvasElement, software: boolean, fallback: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let scene: RiverScene | undefined;
  let inView = !window.IntersectionObserver;
  let playing = false;
  let loading = false;
  let contextLost = false;
  // Sunlight has its own continuous clock, independent of the river loop.
  const lightStart = Math.random() * 256;
  let pausedAt = 0;
  let runTime = 0;
  let lastTime: number | undefined;
  let frame = 0;

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    pausedAt += motionTime(runTime);
    runTime = 0;
    lastTime = undefined;
  }

  function reset() {
    stop();
    canvas.style.removeProperty('opacity');
    canvas.removeAttribute('data-ready');
    scene?.dispose();
    scene = undefined;
  }

  function tick(now: number) {
    if (!scene) return;
    const delta = now - (lastTime ?? now);
    if (lastTime === undefined || delta >= 1000 / (software ? 30 : 60) - 1) {
      // A slow first draw or a stalled tab shouldn't skip the opening frames.
      runTime += Math.min(delta, 100);
      const elapsed = pausedAt + motionTime(runTime);
      lastTime = now;
      try {
        const water = (elapsed % WATER_LOOP_MS) / WATER_LOOP_MS;
        // Keep the first pass distinct so petals can start at their branches.
        const petals = elapsed / PETAL_LOOP_MS;
        const motes = (elapsed % MOTE_LOOP_MS) / MOTE_LOOP_MS;
        scene.draw(water, petals, motes, lightStart + elapsed / 1000);
      } catch {
        reset();
        if (!software) fallback();
        return;
      }
      // Fade from the painting just once. Pausing also freezes a partial fade.
      if (!canvas.hasAttribute('data-ready')) {
        if (elapsed < REVEAL_MS) {
          canvas.style.opacity = String(1 - (1 - elapsed / REVEAL_MS) ** 2);
        } else {
          canvas.style.removeProperty('opacity');
          canvas.setAttribute('data-ready', '');
        }
      }
    }
    frame = requestAnimationFrame(tick);
  }

  function canPlay() {
    return !signal.aborted && inView && !document.hidden && playing && !contextLost &&
      image.complete && image.naturalWidth > 0;
  }

  async function sync() {
    if (!canPlay()) {
      stop();
      return;
    }
    if (loading || frame) return;
    if (!scene) {
      loading = true;
      try {
        // The picture paints immediately. Load the renderer only for a visible, animated hero.
        const create = software
          ? (await import('./river-delta-canvas')).createCanvasScene
          : (await import('./river-delta')).createRiverScene;
        if (!canPlay()) return;
        scene = create(canvas, image);
        if (!scene && !software) fallback();
      } catch {
        reset();
        if (!signal.aborted && !software) fallback();
        return;
      } finally {
        loading = false;
      }
    }
    if (scene) {
      scene.resize();
      frame = requestAnimationFrame(tick);
    }
  }

  const visibility = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    void sync();
  });
  const resize = () => {
    // The old texture can still be on screen while a larger source is loading.
    if (frame) scene?.resize();
  };
  const size = window.ResizeObserver && new ResizeObserver(resize);
  visibility?.observe(image);
  if (size) size.observe(image);
  else window.addEventListener('resize', resize, { signal });
  document.addEventListener('visibilitychange', sync, { signal });
  // A viewport or DPR change can make <picture> choose a new source.
  image.addEventListener('load', () => {
    scene?.setImage(image);
    void sync();
  }, { signal });
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    contextLost = true;
    reset();
  }, { signal });
  canvas.addEventListener('webglcontextrestored', () => {
    contextLost = false;
    void sync();
  }, { signal });
  return {
    play(value: boolean) {
      playing = value;
      void sync();
    },
    dispose() {
      controller.abort();
      visibility?.disconnect();
      size?.disconnect();
      reset();
    },
  };
}

export function HomeHeroArtwork({ avif, webp, src }: { avif: string; webp: string; src: string }) {
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<ReturnType<typeof animate> | null>(null);
  const [software, setSoftware] = useState(false);
  const [playing, setPlaying] = useState<boolean | null>(null);

  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion:reduce)');
    const followPreference = () => setPlaying(!reduced.matches);
    followPreference();
    reduced.addEventListener('change', followPreference);
    return () => reduced.removeEventListener('change', followPreference);
  }, []);

  useEffect(() => {
    if (!image.current || !canvas.current) return;
    const instance = animate(image.current, canvas.current, software, () => setSoftware(true));
    player.current = instance;
    return () => instance.dispose();
  }, [software]);

  useEffect(() => {
    player.current?.play(playing === true);
  }, [playing, software]);

  return <>
    <picture>
      <source type="image/avif" srcSet={avif} sizes="100vw" />
      <img ref={image} src={src} srcSet={webp} sizes="100vw" width={2062} height={763}
        alt="" aria-hidden="true" loading="eager" fetchPriority="high" decoding="async"
        className="home-hero-image" />
    </picture>
    {/* A canvas that acquired WebGL cannot later acquire a 2D context. */}
    <canvas key={software ? '2d' : 'webgl'} ref={canvas} aria-hidden="true" className="home-hero-image home-hero-motion" />
    {playing !== null && <button type="button" className="home-hero-playback" data-playing={playing}
      aria-label={playing ? 'Pause animation' : 'Play animation'} onClick={() => setPlaying(!playing)}>
      <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
        {playing ? <path d="M5 4h3v12H5zm7 0h3v12h-3z" /> : <path d="M6 3.5 16 10 6 16.5z" />}
      </svg>
    </button>}
  </>;
}
