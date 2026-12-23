// The relayed Shift+Tab, added to the game window's initialization script only when the app
// initialised Steam. Steam's own Shift+Tab does not reach its overlay while the page holds the
// keyboard, so the page reports the keys and the app asks Steam. The page's own handlers do not
// see that Tab, as under a shell whose window Steam reads the keys from.
(() => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Tab' || !event.shiftKey) return;
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) invoke('open_overlay').catch(() => {});
    },
    true,
  );
})();
