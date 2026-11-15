import type { LiveTrafficEngine } from './live-traffic-engine';

type DocumentPictureInPicture = { requestWindow(options: { width: number; height: number; preferInitialWindowPlacement?: boolean }): Promise<Window> };

const isTopWindow = () => { try { return window.self === window.top; } catch { return false; } };

/** Whether this browser can open a real, always-on-top window for the pop-out. */
export function canOpenDocumentPopout(): boolean {
  return isTopWindow() && 'documentPictureInPicture' in window;
}

/** The console's stylesheets, copied into the pop-out window so it looks the same. */
function copyStyles(from: Document, to: Document) {
  for (const sheet of Array.from(from.styleSheets)) {
    try {
      const style = to.createElement('style');
      style.textContent = Array.from(sheet.cssRules).map(rule => rule.cssText).join('\n');
      to.head.append(style);
    } catch {
      if (!sheet.href) continue;
      const link = to.createElement('link');
      link.rel = 'stylesheet';
      link.href = sheet.href;
      to.head.append(link);
    }
  }
}

/**
 * Opens the pop-out as a real window that stays on top of other apps (Chrome, Edge and other
 * Chromium browsers, and Firefox where it is available). The browser draws its own frame around it.
 */
export async function openDocumentPopout(engine: LiveTrafficEngine, title: string, onClosed: () => void): Promise<() => void> {
  const api = (window as Window & { documentPictureInPicture?: DocumentPictureInPicture }).documentPictureInPicture;
  if (!api || !isTopWindow()) throw new TypeError();
  // Small by default; preferInitialWindowPlacement stops Chromium reusing a larger size from an earlier pop-out.
  const win = await api.requestWindow({ width: 380, height: 230, preferInitialWindowPlacement: true });
  const doc = win.document, root = document.documentElement;
  doc.title = title;
  copyStyles(document, doc);
  const syncTheme = () => { doc.documentElement.className = root.className; doc.documentElement.style.colorScheme = root.style.colorScheme; };
  syncTheme();
  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
  doc.body.className = 'live-pip-body';
  const canvas = doc.createElement('canvas');
  canvas.className = 'live-pip-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', title);
  doc.body.append(canvas);
  const view = engine.addView(canvas, 'pip');
  engine.pipWindow = win;
  engine.kick();
  win.addEventListener('pagehide', () => {
    themeObserver.disconnect();
    engine.removeView(view);
    engine.pipWindow = null;
    engine.kick();
    onClosed();
  }, { once: true });
  return () => win.close();
}

/** Whether this browser can show the scene as a picture-in-picture video (Chromium and Safari). */
export function canOpenVideoPopout(): boolean {
  return typeof document !== 'undefined' && !!document.pictureInPictureEnabled && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

/**
 * The fallback pop-out: the scene drawn into a video the browser shows in its own floating player.
 * It has no frame, but nothing inside it can be clicked, so pause and play use the browser's media controls.
 */
export async function openVideoPopout(engine: LiveTrafficEngine, video: HTMLVideoElement, title: string, onPause: (paused: boolean) => void, onClosed: () => void): Promise<() => void> {
  const canvas = document.createElement('canvas');
  const view = engine.addView(canvas, 'pip', { w: 400, h: 240, dpr: 1.5 });
  if (!view) throw new TypeError();
  engine.paint(view);
  const stream = canvas.captureStream(30);
  const stopStream = () => { stream.getTracks().forEach(track => track.stop()); video.srcObject = null; };
  try {
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    await video.requestPictureInPicture();
  } catch (error) {
    engine.removeView(view); stopStream();
    throw error;
  }
  const media = navigator.mediaSession;
  const handle = (action: MediaSessionAction, run: MediaSessionActionHandler | null) => { try { media?.setActionHandler(action, run); } catch { /* not offered by this browser */ } };
  try { if (media && typeof MediaMetadata !== 'undefined') media.metadata = new MediaMetadata({ title }); } catch { /* optional */ }
  handle('play', () => { void video.play().catch(() => {}); onPause(false); });
  handle('pause', () => { video.pause(); onPause(true); });
  engine.videoActive = true;
  engine.kick();
  const leave = () => {
    video.removeEventListener('leavepictureinpicture', leave);
    handle('play', null); handle('pause', null);
    engine.removeView(view); engine.videoActive = false; stopStream(); engine.kick();
    onClosed();
  };
  video.addEventListener('leavepictureinpicture', leave);
  return () => { void document.exitPictureInPicture().catch(() => {}); };
}
