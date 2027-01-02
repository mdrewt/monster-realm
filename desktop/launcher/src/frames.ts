// The launcher's modal frames: a question or a message over the page, answered with the pointer,
// the keys or a pad. They run under the launcher's content security policy, so they set no `style`
// attribute, and they write every string as text.

export type Control =
  | HTMLButtonElement
  | HTMLInputElement
  | HTMLSelectElement
  | HTMLTextAreaElement;

/** The controls a player can use now: shown, enabled and not behind a frame, in document order. */
export const usableControls = (doc: Document): Control[] =>
  [...doc.querySelectorAll<Control>('button, input, select, textarea')].filter(
    (el) => !el.disabled && el.closest('[hidden], [inert]') === null,
  );

export interface FrameChoice {
  readonly action: string;
  readonly label: string;
}

export interface FrameSpec {
  readonly title: string;
  readonly text: string;
  /** The first has the focus when the frame opens, and is what Escape chooses. */
  readonly choices: readonly [FrameChoice, ...FrameChoice[]];
}

export interface Frames {
  /** Open a frame over the page, and over a frame that is open; resolves with the `action` of the
   *  choice made, once the frame has closed. */
  show(frame: FrameSpec): Promise<string>;
}

/** The frame that takes the input now; `null`: none is open. */
export const topFrame = (doc: Document): HTMLElement | null =>
  [...doc.querySelectorAll<HTMLElement>('[data-frame]')].at(-1) ?? null;

interface OpenFrame {
  readonly root: HTMLElement;
  readonly first: HTMLButtonElement;
}

/**
 * The frames of the page `doc`; a page makes them once.
 *
 * While a frame is open everything else of the page is `inert`, an earlier frame too, so the
 * browser gives it no click and no focus, and a key aimed elsewhere goes no further than the
 * window. Closing a frame gives the focus back to the control that had it, or to the page's first
 * where that one is gone.
 *
 * The rest of a press made before a frame opened or closed acts on nothing: neither the repeats of
 * a key held down since, nor the later clicks of a double click. They would answer a question
 * nobody has read, or press what stood behind the frame they closed.
 */
export function createFrames(doc: Document): Frames {
  const open: OpenFrame[] = [];
  let staleKey = false;
  let staleClick = false;
  const changed = (): void => {
    staleKey = true;
    staleClick = true;
  };

  const swallow = (event: Event): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  doc.defaultView?.addEventListener(
    'keydown',
    (event) => {
      if (!event.repeat) staleKey = false;
      const top = open.at(-1);
      if (staleKey) {
        swallow(event);
      } else if (top !== undefined && event.key === 'Escape') {
        swallow(event);
        top.first.click();
      } else if (top !== undefined && !top.root.contains(event.target as Node | null)) {
        swallow(event);
        top.first.focus();
      }
    },
    true,
  );
  doc.defaultView?.addEventListener(
    'click',
    (event) => {
      if (event.detail <= 1) staleClick = false;
      if (staleClick) swallow(event);
    },
    true,
  );

  const show = ({ title, text, choices }: FrameSpec): Promise<string> =>
    new Promise((resolve) => {
      const from = doc.activeElement;
      const behind = [...doc.body.children].filter((el) => !el.hasAttribute('inert'));

      const root = doc.createElement('div');
      root.dataset.frame = '';
      root.setAttribute('role', 'alertdialog');
      root.setAttribute('aria-modal', 'true');
      const id = `frame-${open.length}`;
      root.setAttribute('aria-labelledby', `${id}-title`);
      root.setAttribute('aria-describedby', `${id}-text`);
      // A press on the frame itself would take the focus off its buttons.
      root.addEventListener('mousedown', (event) => event.preventDefault());

      const heading = doc.createElement('h2');
      heading.id = `${id}-title`;
      heading.textContent = title;
      const said = doc.createElement('p');
      said.id = `${id}-text`;
      said.textContent = text;
      const close = (action: string): void => {
        open.pop();
        root.remove();
        for (const el of behind) el.removeAttribute('inert');
        const usable = usableControls(doc);
        (usable.find((control) => control === from) ?? usable[0])?.focus();
        changed();
        resolve(action);
      };
      const button = ({ action, label }: FrameChoice): HTMLButtonElement => {
        const control = doc.createElement('button');
        control.type = 'button';
        control.dataset.action = action;
        control.textContent = label;
        control.addEventListener('click', () => close(action));
        return control;
      };
      const first = button(choices[0]);
      const panel = doc.createElement('div');
      panel.append(heading, said, first, ...choices.slice(1).map(button));
      root.append(panel);

      for (const el of behind) el.setAttribute('inert', '');
      doc.body.append(root);
      open.push({ root, first });
      first.focus();
      changed();
    });

  return { show };
}
