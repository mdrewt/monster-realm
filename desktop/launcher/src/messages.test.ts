// @vitest-environment happy-dom
// The shell's messages in the launcher's page: each one the shell holds is shown in a frame, in
// order, once, and none is lost to a slow, refused or reloaded page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessagesBridge, ShellMessage } from './bridge';
import { createFrames, topFrame } from './frames';
import { mountMessages } from './messages';

const CLOSED: ShellMessage = { id: 7, title: 'Fern Hollow closed', text: 'its host ended (test)' };
const REFUSED: ShellMessage = { id: 8, title: 'Moss Gate did not open', text: 'no room (test)' };

/** One for the file, as a page has one: its listeners stay on the window. */
const frames = createFrames(document);

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** A shell that holds each message until the page names it as closed. */
function fakeShell(...messages: ShellMessage[]) {
  const held = [...messages];
  let listeners: (() => void)[] = [];
  let gate: Promise<void> = Promise.resolve();
  let unanswered = 0;
  let mostUnanswered = 0;
  const next = vi.fn(async (closed?: number): Promise<ShellMessage | null> => {
    unanswered += 1;
    mostUnanswered = Math.max(mostUnanswered, unanswered);
    if (closed !== undefined && held[0]?.id === closed) held.shift();
    const answer = held[0] ?? null;
    await gate;
    unanswered -= 1;
    return answer;
  });
  const bridge: MessagesBridge = {
    next,
    onHeld: (listener) => {
      listeners.push(listener);
    },
  };
  const signal = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    bridge,
    next,
    held,
    signal,
    mostUnanswered: () => mostUnanswered,
    /** Hold a new message and tell the page. */
    hold: (message: ShellMessage): void => {
      held.push(message);
      signal();
    },
    /** Leave every later `next` unanswered until the returned function is called. */
    stall: (): (() => void) => {
      let release = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => release();
    },
    /** The page that listened is gone. */
    forgetPage: (): void => {
      listeners = [];
    },
  };
}

/** The title of each open frame, the top one last. */
function shownTitles(): (string | null | undefined)[] {
  return Array.from(document.querySelectorAll('[data-frame]')).map(
    (frame) => frame.querySelector('h2')?.textContent,
  );
}

async function closeMessage(): Promise<void> {
  topFrame(document)!
    .querySelector<HTMLButtonElement>('button[data-action="close-message"]')!
    .click();
  await settle();
}

afterEach(async () => {
  for (let i = 0; i < 5; i += 1) {
    topFrame(document)?.querySelector('button')?.click();
    await settle();
  }
  document.body.replaceChildren();
});

describe("the shell's messages", () => {
  it('one held before the page is mounted is shown, with one button to close it [rb-198.5]', async () => {
    mountMessages(fakeShell(CLOSED).bridge, frames);
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
    const frame = topFrame(document)!;
    expect(frame.querySelector('p')?.textContent).toBe(CLOSED.text);
    expect(Array.from(frame.querySelectorAll('button')).map((b) => b.dataset.action)).toEqual([
      'close-message',
    ]);
  });

  it('one that comes later is shown when the shell signals it [rb-198.5]', async () => {
    const shell = fakeShell();
    mountMessages(shell.bridge, frames);
    await settle();
    expect(shownTitles()).toEqual([]);
    shell.hold(CLOSED);
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
  });

  it('two held are shown in order, the second once the first is closed [rb-198.5]', async () => {
    mountMessages(fakeShell(CLOSED, REFUSED).bridge, frames);
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
    await closeMessage();
    expect(shownTitles()).toEqual([REFUSED.title]);
  });

  it('one signalled while another is shown waits until that is closed [rb-198.5]', async () => {
    const shell = fakeShell(CLOSED);
    mountMessages(shell.bridge, frames);
    await settle();
    shell.hold(REFUSED);
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
    await closeMessage();
    expect(shownTitles()).toEqual([REFUSED.title]);
  });

  it('a closed message is not shown again [rb-198.5]', async () => {
    const shell = fakeShell(CLOSED);
    mountMessages(shell.bridge, frames);
    await settle();
    await closeMessage();
    expect(shownTitles()).toEqual([]);
    expect(shell.held).toEqual([]);
    shell.signal();
    await settle();
    expect(shownTitles()).toEqual([]);
  });

  it('the shell is never asked again while it has not answered [rb-198.5]', async () => {
    const shell = fakeShell();
    const release = shell.stall();
    mountMessages(shell.bridge, frames);
    shell.signal();
    shell.signal();
    await settle();
    expect(shell.next).toHaveBeenCalledTimes(1);
    release();
    await settle();
    expect(shell.mostUnanswered()).toBe(1);
  });

  it('one that comes while "none" is on its way is still shown [rb-198.5]', async () => {
    const shell = fakeShell();
    const release = shell.stall();
    mountMessages(shell.bridge, frames);
    await settle();
    expect(shell.next).toHaveBeenCalledTimes(1);
    shell.hold(CLOSED);
    release();
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
  });

  it('a refused question shows nothing, and the next signal recovers [rb-198.5]', async () => {
    const shell = fakeShell(CLOSED);
    shell.next.mockImplementationOnce(() => Promise.reject(new Error('ipc gone (test)')));
    mountMessages(shell.bridge, frames);
    await settle();
    expect(shownTitles()).toEqual([]);
    shell.signal();
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
  });

  it('a message whose close the shell did not hear is not shown twice [rb-198.5]', async () => {
    const shell = fakeShell(CLOSED);
    mountMessages(shell.bridge, frames);
    await settle();
    shell.next.mockImplementationOnce(() => Promise.reject(new Error('ipc gone (test)')));
    await closeMessage();
    expect(shownTitles()).toEqual([]);
    shell.hold(REFUSED);
    await settle();
    expect(shownTitles()).toEqual([REFUSED.title]);
  });

  // Last: the first page's frames keep their listeners on the window, over a frame that is gone.
  it('a page loaded again shows the message the last one had not closed [rb-198.5]', async () => {
    const shell = fakeShell(CLOSED);
    mountMessages(shell.bridge, createFrames(document));
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
    shell.forgetPage();
    document.body.replaceChildren();

    mountMessages(shell.bridge, createFrames(document));
    await settle();
    expect(shownTitles()).toEqual([CLOSED.title]);
    await closeMessage();
    expect(shownTitles()).toEqual([]);
    expect(shell.held).toEqual([]);
  });
});
