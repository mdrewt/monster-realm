// The game window's bridge adapter, run as an initialization script before any page script: the
// shell bridge the client reads, as a frozen, non-writable own property of the page global. Each
// function is one command of the app; the checks behind it run in the app's own process.
(() => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const bridge = Object.freeze({
    openExternal: (url) =>
      invoke('open_external', { url }).then(
        (opened) => opened === true,
        () => false,
      ),
    saveFile: (file) =>
      invoke('save_file', { file }).then(
        (result) => result,
        () => 'refused',
      ),
  });
  Object.defineProperty(globalThis, '__MR_SHELL_HOST__', {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})();
