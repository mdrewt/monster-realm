// tactics/panelParts.ts — the DOM parts the battle frame's panels share: the element helper the
// clock, the info boxes, the deploy panel and the tactical shell build with, the hidden root and
// title of a battle panel (deploy, results, the tactical shell), and the "Still there?" countdown
// line. Each panel keeps its own children, its own title text and the tag and parent of its
// countdown line. Nothing here registers a listener.
import * as s from './strings';

/** One element with its class and, when given, its text. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export interface BattleRoot {
  readonly root: HTMLDivElement;
  readonly title: HTMLHeadingElement;
}

/** A battle panel's root, hidden and detached, holding its title as its first child. `panelClass`
 *  is the panel's own class beside the shared frame classes. The title is the OVERLAY_A11Y
 *  initialFocusSelector anchor (`ui/overlayRegistry.ts`); tabindex -1 makes it programmatically
 *  focusable without a permanent tab stop. The panel sets the title's text. */
export function battleRoot(panelClass: string): BattleRoot {
  const root = el('div', `mr-frame mr-shell mr-shell--top mr-shell--battle ${panelClass}`);
  root.style.display = 'none';
  const title = el('h2', 'tactics-title');
  title.setAttribute('data-testid', 'battle-title');
  title.setAttribute('tabindex', '-1');
  root.appendChild(title);
  return { root, title };
}

/** The "Still there?" countdown line of one panel (BT12.2), in the tag and under the parent the
 *  panel names. */
export class CountdownLine {
  readonly #tag: 'p' | 'div';
  readonly #parent: HTMLElement;
  /** The line and the whole seconds it shows; null when none shows. */
  #node: HTMLElement | null = null;
  #value: number | null = null;

  constructor(tag: 'p' | 'div', parent: HTMLElement) {
    this.#tag = tag;
    this.#parent = parent;
  }

  /** `n` seconds paints one `.tactics-countdown` line as the parent's last child, the same value
   *  writes nothing, null removes it. */
  set(seconds: number | null): void {
    if (seconds === this.#value) return;
    this.#value = seconds;
    if (seconds === null) {
      this.#node?.remove();
      this.#node = null;
      return;
    }
    if (this.#node === null) this.#node = el(this.#tag, 'tactics-countdown');
    this.#node.textContent = s.stillThere(seconds);
    // The parent's last child (appending a node already there moves it there).
    this.#parent.appendChild(this.#node);
  }
}
