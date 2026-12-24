// What the driver evaluates inside a page, as expressions. They are the same text under every
// shell and driver, so each app is read by the same code.

/** When the page first painted content, as Unix milliseconds; `null` until it has. */
export const FIRST_PAINT = `(() => {
  const entry = performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint');
  return entry === undefined ? null : performance.timeOrigin + entry.startTime;
})()`;

/** Which control of the launcher holds the focus (`uri`, `db`, …), or `null`. */
export const LAUNCHER_FOCUS = `(() => {
  const el = document.activeElement;
  return el instanceof HTMLElement ? (el.dataset.field ?? el.dataset.action ?? null) : null;
})()`;

/** The launcher's status line: the reason an address was refused, or ''. */
export const LAUNCHER_STATUS = `(document.querySelector('[data-status]')?.textContent ?? '')`;

/**
 * Start recording the interval between successive animation frames. Idempotent: a second call
 * leaves the first recorder running.
 */
export const START_FRAMES = `(() => {
  if (globalThis.__mrShellCompare !== undefined) return true;
  const state = { intervals: [], last: 0, firstAt: null };
  const step = (now) => {
    if (state.firstAt === null) state.firstAt = performance.timeOrigin + now;
    if (state.last !== 0) state.intervals.push(now - state.last);
    state.last = now;
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  globalThis.__mrShellCompare = state;
  return true;
})()`;

/**
 * Forget the intervals recorded so far: the measured window starts here. A page that replaced
 * the one the recorder was started in (a window that goes from the launcher to the game) has no
 * recorder yet, so this starts one first.
 */
export const RESET_FRAMES = `(() => { ${START_FRAMES}; globalThis.__mrShellCompare.intervals.length = 0; return true; })()`;

/** The intervals recorded since the last reset, in milliseconds. */
export const READ_FRAMES = `globalThis.__mrShellCompare.intervals`;

/** What the page itself can tell of where it draws. */
export const PAGE_FACTS = `(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const canvas = document.querySelector('canvas');
  return {
    origin: location.origin,
    userAgent: navigator.userAgent,
    renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
    canvases: document.querySelectorAll('canvas').length,
    canvasSize: canvas ? canvas.width + 'x' + canvas.height : null,
    // What the game's own canvas draws through: a canvas gives back the context it already has
    // and no context of another kind.
    gameCanvasContext: !canvas ? null : canvas.getContext('webgl2') ? 'webgl2' : canvas.getContext('webgl') ? 'webgl' : canvas.getContext('2d') ? '2d' : null,
    devicePixelRatio,
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    shellKind: globalThis.__MR_SHELL_CONFIG__?.connection?.kind ?? null,
    shellHost: globalThis.__MR_SHELL_CONFIG__?.host ?? null,
  };
})()`;

/** The origin of each page under each shell and system (`docs/refactors/desktop-shells.md`). */
export function pageOrigins(shell, platform) {
  if (shell === 'electron') return { launcher: 'mr-shell://app', game: 'mr://app' };
  if (shell === 'tauri') {
    return platform === 'windows'
      ? { launcher: 'http://mr-shell.localhost', game: 'http://mr.localhost' }
      : { launcher: 'mr-shell://localhost', game: 'mr://localhost' };
  }
  throw new Error(`no shell ${JSON.stringify(shell)}: electron or tauri`);
}
