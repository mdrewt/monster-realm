// @vitest-environment happy-dom
// The launcher's entry for the official server: shown only when the shell offers one, one open
// request at a time, and a refusal shown as the shell's own reason.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpenWorldResult } from './bridge';
import { mountOfficialEntry } from './officialEntry';

interface HarnessOptions {
  readonly offered?: () => Promise<boolean>;
  readonly answer?: () => Promise<OpenWorldResult>;
}

/** Drain the microtask queue so a settled answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function pageRoot(): HTMLElement {
  const root = document.createElement('div');
  document.body.appendChild(root);
  return root;
}

async function harness(options: HarnessOptions = {}) {
  const root = pageRoot();
  const official = {
    offered: vi.fn(options.offered ?? (async (): Promise<boolean> => true)),
    open: vi.fn(options.answer ?? (async (): Promise<OpenWorldResult> => ({ ok: true }))),
  };
  mountOfficialEntry(root, { official });
  await settle();
  return { root, ...official };
}

const entry = (root: HTMLElement): HTMLButtonElement =>
  root.querySelector<HTMLButtonElement>('button[data-action="official"]')!;
const status = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>('p[data-status="official"]')!;

afterEach(() => {
  document.body.replaceChildren();
});

describe('official entry', () => {
  it('[acs-12.1] shows one button and one empty status line when the server is offered', async () => {
    const { root, offered, open } = await harness();
    expect(root.querySelectorAll('button')).toHaveLength(1);
    expect(root.querySelectorAll('p')).toHaveLength(1);
    expect(entry(root).getAttribute('type')).toBe('button');
    expect(entry(root).textContent).toBe('Play on the official server');
    expect(status(root).getAttribute('role')).toBe('status');
    expect(status(root).textContent).toBe('');
    expect(offered).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('[acs-12.2] shows nothing in a shell with no official bridge', async () => {
    const root = pageRoot();
    mountOfficialEntry(root, { official: undefined });
    await settle();
    expect(root.childNodes).toHaveLength(0);
  });

  it.each([
    { label: 'false', offered: async () => false },
    { label: 'the number 1', offered: async () => 1 as unknown as boolean },
    { label: 'the text true', offered: async () => 'true' as unknown as boolean },
    { label: 'an object', offered: async () => ({}) as unknown as boolean },
    {
      label: 'a rejection',
      offered: (): Promise<boolean> => Promise.reject(new Error('ipc gone (test)')),
    },
  ])('[acs-12.2] shows nothing when the offer is $label', async ({ offered }) => {
    const { root } = await harness({ offered });
    expect(root.childNodes).toHaveLength(0);
  });

  it('[acs-12.1] a click opens the official server once and leaves the status empty', async () => {
    const { root, open } = await harness();
    entry(root).click();
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    expect(status(root).textContent).toBe('');
    expect(entry(root).disabled).toBe(false);
  });

  it('[acs-12.1] opens nothing more while one request is pending, then accepts again', async () => {
    let release: (result: OpenWorldResult) => void = () => undefined;
    const answer = (): Promise<OpenWorldResult> =>
      new Promise((resolve) => {
        release = resolve;
      });
    const { root, open } = await harness({ answer });
    entry(root).click();
    expect(entry(root).disabled).toBe(true);
    entry(root).click();
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await settle();
    expect(entry(root).disabled).toBe(false);
    entry(root).click();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('[acs-12.2] shows the reason of a refusal as text and accepts again', async () => {
    const reason = '<b>a world is already open</b>';
    const { root } = await harness({ answer: async () => ({ ok: false, reason }) });
    entry(root).click();
    await settle();
    expect(status(root).textContent).toBe(reason);
    expect(root.querySelector('b')).toBeNull();
    expect(entry(root).disabled).toBe(false);
  });

  it('[acs-12.2] says the server could not be opened when the shell does not answer', async () => {
    const answer = (): Promise<OpenWorldResult> => Promise.reject(new Error('ipc gone (test)'));
    const { root } = await harness({ answer });
    entry(root).click();
    await settle();
    expect(status(root).textContent).toBe('the official server could not be opened');
    expect(entry(root).disabled).toBe(false);
  });

  it('[acs-12.2] empties the last refusal when the player tries again', async () => {
    const { root, open } = await harness({ answer: async () => ({ ok: false, reason: 'no' }) });
    entry(root).click();
    await settle();
    expect(status(root).textContent).toBe('no');
    open.mockImplementation(() => new Promise(() => undefined));
    entry(root).click();
    expect(status(root).textContent).toBe('');
  });
});
