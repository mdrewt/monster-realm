// ui/domParts.ts — the DOM parts the constructed view shells share (claimView, controlsView,
// privacyView, sessionView): find-or-create an element by id, and the anchor a frame is built under.
// Nothing here registers a listener or writes a global; each call reads or appends to the document.

/** Find an existing element or create a hidden one appended to `parent` (<body> by default), so
 *  the shell works whether or not index.html declares it. A created node starts `display:none`:
 *  a view shows each part it owns by writing `display` itself. */
export function ensureElement(
  id: string,
  tag = 'div',
  parent: HTMLElement = document.body,
): HTMLElement {
  const found = document.getElementById(id);
  if (found) return found;
  const el = document.createElement(tag);
  el.id = id;
  el.style.display = 'none';
  parent.appendChild(el);
  return el;
}

/** Where a constructed frame lives: the frame layer inside #game-screen, else the game screen,
 *  else <body> for a shell-less boot. */
export function frameAnchor(): HTMLElement {
  return (
    document.getElementById('frame-layer') ??
    document.getElementById('game-screen') ??
    document.body
  );
}
