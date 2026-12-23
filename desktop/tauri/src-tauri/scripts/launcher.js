// The launcher window's bridge adapter, run as an initialization script before any page script:
// the address form's one function of the shell, as a frozen, non-writable own property of the
// page global. A call the app rejects before its command runs (an entry that is not exactly a uri
// and a db, or a call the access check refuses) answers with one fixed reason, never the app's own
// message, which can repeat what was typed.
(() => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const bridge = Object.freeze({
    openWorld: (entry) =>
      invoke('open_world', { entry }).catch(() => ({
        ok: false,
        reason: 'the app did not take the address',
      })),
  });
  Object.defineProperty(globalThis, '__MR_LAUNCHER__', {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})();
