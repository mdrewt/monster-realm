// The launcher window's bridge adapter, run as an initialization script before any page script:
// the address form's one function of the shell, as a frozen, non-writable own property of the
// page global. A call the app refuses outright (an entry that is not exactly a uri and a db)
// answers with a fixed reason.
(() => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const bridge = Object.freeze({
    openWorld: (entry) =>
      invoke('open_world', { entry }).catch(() => ({
        ok: false,
        reason: 'the address must be a uri and a db and nothing else',
      })),
  });
  Object.defineProperty(globalThis, '__MR_LAUNCHER__', {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})();
