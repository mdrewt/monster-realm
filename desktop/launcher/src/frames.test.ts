// @vitest-environment happy-dom
// The launcher page's modal frames: what one shows, which keys and clicks choose, what the page
// behind is kept from, and where the focus goes. happy-dom does not enforce `inert`, so the
// attribute is asserted here; the e2e specs show that it blocks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFrames, type FrameSpec, topFrame } from './frames';

const QUESTION: FrameSpec = {
  title: 'Take it away?',
  text: 'It cannot be brought back.',
  choices: [
    { action: 'keep', label: 'Keep' },
    { action: 'take', label: 'Take' },
  ],
};
const NOTICE: FrameSpec = {
  title: 'It closed',
  text: 'The reason why.',
  choices: [{ action: 'close', label: 'Close' }],
};

/** One for the whole file, as a page has one: its listeners stay on the window. */
const frames = createFrames(document);

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** Show `spec`, recording every answer in `answers`. */
function show(spec: FrameSpec = QUESTION) {
  const answers: string[] = [];
  const closed = frames.show(spec).then((action) => {
    answers.push(action);
  });
  return { answers, closed, frame: topFrame(document)! };
}

function choice(frame: HTMLElement, action: string): HTMLButtonElement {
  return frame.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!;
}

/** A page whose first shown, enabled control is `first`, with the focus on the later `origin`. */
function page() {
  const main = document.createElement('main');
  main.innerHTML = `
    <section hidden><button type="button">Hidden</button></section>
    <button type="button" disabled>Disabled</button>
    <input type="text" id="first">
    <section id="rows"><button type="button" id="origin">Origin</button></section>`;
  document.body.append(main);
  const origin = main.querySelector<HTMLButtonElement>('#origin')!;
  origin.focus();
  return {
    main,
    origin,
    first: main.querySelector<HTMLInputElement>('#first')!,
    rows: main.querySelector<HTMLElement>('#rows')!,
  };
}

function keydown(target: Element, key: string, repeat = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function click(target: Element, detail: number): MouseEvent {
  const event = new MouseEvent('click', { detail, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

/** Record the events of `type` that reach `target`. */
function heard(target: EventTarget, type: string) {
  const listener = vi.fn((_event: Event): void => undefined);
  target.addEventListener(type, listener);
  cleanups.push(() => target.removeEventListener(type, listener));
  return listener;
}

const cleanups: (() => void)[] = [];

beforeEach(() => {
  // A new press ends whatever the last test's frames still held back.
  keydown(document.body, 'Shift');
  click(document.body, 1);
});

afterEach(async () => {
  for (let i = 0; i < 5; i += 1) topFrame(document)?.querySelector('button')?.click();
  await settle();
  for (const cleanup of cleanups.splice(0)) cleanup();
  (document.activeElement as HTMLElement | null)?.blur();
  document.body.replaceChildren();
});

describe('frames: what is shown', () => {
  it('a frame is a modal alert dialog named by its title and described by its text [rb-198.1]', () => {
    const { frame } = show();
    expect(frame.getAttribute('role')).toBe('alertdialog');
    expect(frame.getAttribute('aria-modal')).toBe('true');
    const named = document.getElementById(frame.getAttribute('aria-labelledby')!);
    const described = document.getElementById(frame.getAttribute('aria-describedby')!);
    expect(named).toBe(frame.querySelector('h2'));
    expect(named?.textContent).toBe(QUESTION.title);
    expect(described).toBe(frame.querySelector('p'));
    expect(described?.textContent).toBe(QUESTION.text);
  });

  it('a frame has one button per choice, in order [rb-198.1]', () => {
    const { frame } = show();
    const buttons = Array.from(frame.querySelectorAll('button'));
    expect(buttons.map((b) => ({ action: b.dataset.action, label: b.textContent }))).toEqual(
      QUESTION.choices,
    );
  });

  it('markup in the title and the text is shown as text [rb-198.1]', () => {
    const title = 'Delete "<img src=x>"?';
    const text = '<b>gone</b> &amp; over';
    const { frame } = show({ ...QUESTION, title, text });
    expect(frame.querySelector('h2')?.textContent).toBe(title);
    expect(frame.querySelector('p')?.textContent).toBe(text);
    expect(frame.querySelector('img, b')).toBeNull();
  });

  it('the first choice has the focus when a frame opens [rb-198.1]', () => {
    page();
    const { frame } = show();
    expect(document.activeElement).toBe(choice(frame, 'keep'));
  });
});

describe('frames: choosing', () => {
  it.each([
    'keep',
    'take',
  ])('a click on %s answers with it and closes [rb-198.5]', async (action) => {
    const { frame, answers, closed } = show();
    choice(frame, action).click();
    await closed;
    expect(answers).toEqual([action]);
    expect(frame.isConnected).toBe(false);
    expect(topFrame(document)).toBeNull();
  });

  it.each([
    { from: 'the other choice', target: (frame: HTMLElement) => choice(frame, 'take') },
    { from: 'the body', target: () => document.body },
  ])('Escape from $from is the first choice and reaches nothing else [rb-198.3]', async (row) => {
    const behind = heard(document, 'keydown');
    const { frame, answers, closed } = show();
    const target = row.target(frame);
    (document.activeElement as HTMLElement).blur();
    target.focus();
    expect(keydown(target, 'Escape').defaultPrevented).toBe(true);
    await closed;
    expect(answers).toEqual(['keep']);
    expect(topFrame(document)).toBeNull();
    expect(behind).not.toHaveBeenCalled();
  });

  it.each([
    'Enter',
    ' ',
    'Tab',
  ])('the key "%s" on a choice is left to its button [rb-198.2]', (key) => {
    const { frame } = show();
    const target = choice(frame, 'take');
    target.focus();
    expect(keydown(target, key).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(target);
  });
});

describe('frames: what is behind', () => {
  it.each([
    'Enter',
    'Delete',
    'ArrowDown',
    'a',
  ])('the key "%s" at a control behind does nothing there and brings the focus back [rb-198.6]', async (key) => {
    const { origin } = page();
    const behind = heard(origin, 'keydown');
    const { frame, answers } = show();
    origin.focus();
    expect(keydown(origin, key).defaultPrevented).toBe(true);
    expect(behind).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(choice(frame, 'keep'));
    await settle();
    expect(answers).toEqual([]);
  });

  it('the rest of the page is inert while a frame is open, and as it was after [rb-198.6]', async () => {
    const { main } = page();
    const before = document.createElement('div');
    before.setAttribute('inert', '');
    document.body.append(before);
    const { frame, closed } = show();
    expect(frame.parentElement).toBe(document.body);
    expect(main.hasAttribute('inert')).toBe(true);
    expect(before.hasAttribute('inert')).toBe(true);
    expect(frame.hasAttribute('inert')).toBe(false);
    choice(frame, 'take').click();
    await closed;
    expect(main.hasAttribute('inert')).toBe(false);
    expect(before.hasAttribute('inert')).toBe(true);
  });

  it('a mouse press on a frame does not take the focus from its choice [rb-198.6]', () => {
    const { frame } = show();
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    frame.querySelector('p')!.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });
});

describe('frames: the focus after one closes', () => {
  it('goes back to the control it came from [rb-198.6]', async () => {
    const { origin } = page();
    const { frame, closed } = show();
    choice(frame, 'take').click();
    await closed;
    expect(document.activeElement).toBe(origin);
  });

  it.each([
    { label: 'removed', lose: (at: ReturnType<typeof page>) => at.origin.remove() },
    { label: 'hidden', lose: (at: ReturnType<typeof page>) => at.rows.setAttribute('hidden', '') },
    {
      label: 'disabled',
      lose: (at: ReturnType<typeof page>) => at.origin.setAttribute('disabled', ''),
    },
  ])("goes to the page's first shown, enabled control when that one is $label [rb-198.6]", async ({
    lose,
  }) => {
    const at = page();
    const { frame, closed } = show();
    lose(at);
    choice(frame, 'keep').click();
    await closed;
    expect(document.activeElement).toBe(at.first);
  });

  it("goes to the page's first shown, enabled control when no control had it [rb-198.6]", async () => {
    const { origin, first } = page();
    origin.blur();
    const { frame, closed } = show();
    choice(frame, 'keep').click();
    await closed;
    expect(document.activeElement).toBe(first);
  });
});

describe('frames: one over another', () => {
  it('the later frame takes the input, under its own name [rb-198.6]', () => {
    const below = show();
    const above = show(NOTICE);
    expect(above.frame).not.toBe(below.frame);
    expect(below.frame.isConnected).toBe(true);
    expect(below.frame.hasAttribute('inert')).toBe(true);
    expect(above.frame.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(choice(above.frame, 'close'));
    const named = document.getElementById(above.frame.getAttribute('aria-labelledby')!);
    expect(named?.textContent).toBe(NOTICE.title);
  });

  it('closing it gives the first its focus back and leaves the page inert [rb-198.6]', async () => {
    const { main, origin } = page();
    const below = show();
    choice(below.frame, 'take').focus();
    const above = show(NOTICE);
    keydown(document.activeElement!, 'Escape');
    await above.closed;
    expect(topFrame(document)).toBe(below.frame);
    expect(below.answers).toEqual([]);
    expect(below.frame.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(choice(below.frame, 'take'));
    expect(main.hasAttribute('inert')).toBe(true);

    choice(below.frame, 'take').click();
    await below.closed;
    expect(main.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(origin);
  });
});

describe('frames: the rest of a press made before', () => {
  it('a key held since before a frame opened chooses nothing until pressed anew [rb-198.6]', async () => {
    const { frame, answers, closed } = show();
    const first = choice(frame, 'keep');
    expect(keydown(first, 'Enter', true).defaultPrevented).toBe(true);
    expect(keydown(first, 'Escape', true).defaultPrevented).toBe(true);
    await settle();
    expect(answers).toEqual([]);
    expect(topFrame(document)).toBe(frame);
    keydown(first, 'Escape');
    await closed;
    expect(answers).toEqual(['keep']);
  });

  it('a key held since before a frame closed reaches nothing until pressed anew [rb-198.6]', async () => {
    const { origin } = page();
    const behind = heard(origin, 'keydown');
    const { closed } = show();
    keydown(document.activeElement!, 'Escape');
    await closed;
    expect(keydown(origin, 'Escape', true).defaultPrevented).toBe(true);
    expect(keydown(origin, 'Escape', true).defaultPrevented).toBe(true);
    expect(behind).not.toHaveBeenCalled();
    expect(keydown(origin, 'ArrowDown').defaultPrevented).toBe(false);
    expect(keydown(origin, 'ArrowDown', true).defaultPrevented).toBe(false);
    expect(behind).toHaveBeenCalledTimes(2);
  });

  it('the second click of a double click that opened a frame chooses nothing [rb-198.6]', async () => {
    const { frame, answers, closed } = show();
    expect(click(choice(frame, 'take'), 2).defaultPrevented).toBe(true);
    await settle();
    expect(answers).toEqual([]);
    expect(topFrame(document)).toBe(frame);
    click(choice(frame, 'take'), 1);
    await closed;
    expect(answers).toEqual(['take']);
  });

  it('the second click of a double click that closed a frame reaches nothing [rb-198.6]', async () => {
    const { origin } = page();
    const behind = heard(origin, 'click');
    const { frame, closed } = show();
    click(choice(frame, 'keep'), 1);
    await closed;
    expect(click(origin, 2).defaultPrevented).toBe(true);
    expect(behind).not.toHaveBeenCalled();
    click(origin, 1);
    click(origin, 2);
    expect(behind).toHaveBeenCalledTimes(2);
  });
});
