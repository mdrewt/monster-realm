import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type ElectronApplication, expect } from '@playwright/test';

// quit.ts: how the specs quit an Electron app, and what they say of a quit that went wrong. What a
// quit leaves is read from /proc, so all but `quitApp` and `quitFault` work on Linux only.

/** How long an app may take to quit before it is ended by force. */
const QUIT_MS = 20_000;

interface Quittable {
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
}

/** An app whose processes, and those of the hosts it starts, name its user-data directory. */
type QuittableIn = Quittable & { readonly userDataDir: string };

/** How the main process of an app that was told to quit ended. */
interface Ending {
  /** From the quit to the exit; `undefined` when the app had ended before. */
  readonly ms: number | undefined;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Whether the test ended it, after QUIT_MS. */
  readonly forced: boolean;
  /** What the app answered when it could not be asked to quit; only of a quit that was forced. */
  readonly unasked?: string;
}

/** A process a quit left. */
interface LeftProcess {
  readonly pid: number;
  readonly kind: string;
  readonly parent: number;
}

export function commandLine(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    // A process that ended, or one this user may not read.
    return [];
  }
}

/** Every process whose command line holds `text`. */
export function processesHolding(text: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => commandLine(pid).some((arg) => arg.includes(text)));
}

/** What a process is, from its command line: Chromium's name for a child of the app, with its
 *  service for a utility process, else the name of the program. Chromium writes a child's command
 *  line as one text with spaces between the arguments. */
export function kindOf(args: readonly string[]): string {
  const line = args.join(' ');
  const type = / --type=(\S+)/.exec(line)?.[1];
  if (type === undefined) return basename(args[0] ?? '');
  const service = / --utility-sub-type=(\S+)/.exec(line)?.[1];
  return service === undefined ? type : `${type} ${service}`;
}

/** The parent pid of `pid`; 0 when it has ended. */
function parentOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  } catch {
    return 0;
  }
}

/** Every process whose command line holds `text`, with what it is and what started it. */
function leftHolding(text: string): LeftProcess[] {
  return processesHolding(text).map((pid) => ({
    pid,
    kind: kindOf(commandLine(pid)),
    parent: parentOf(pid),
  }));
}

export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Ask the app to quit from a turn of its own loop; end it by force after QUIT_MS. Resolves once
 *  the main process has ended.
 *
 *  Never `app.close()`: that runs `app.quit()` as an interrupt, nested in whatever JavaScript the
 *  main process is running. Inside the read callback of a socket the world's gate holds, the quit
 *  destroys that socket and Node throws a RangeError out of the callback; Electron shows its modal
 *  error box and the main process never runs again. A callback of `setImmediate` is nested in
 *  nothing. */
export async function quitApp({ app, main }: Quittable): Promise<Ending> {
  const ending = (ms: number | undefined, forced: boolean): Ending => ({
    ms,
    code: main.exitCode,
    signal: main.signalCode,
    forced,
  });
  if (hasExited(main)) return ending(undefined, false);
  const asked = performance.now();
  const exited = new Promise<void>((resolve) => {
    main.once('exit', () => resolve());
  });
  const refusal: { unasked?: string } = {};
  void app
    .evaluate(({ app: electron }) => {
      setImmediate(() => electron.quit());
    })
    .catch((error: unknown) => {
      refusal.unasked = error instanceof Error ? error.message : String(error);
    });
  await Promise.race([exited, sleep(QUIT_MS, undefined, { ref: false })]);
  const forced = !hasExited(main);
  // An app that ends rejects an ask that is still waiting, though it was asked: so nothing is kept
  // of a quit that was not forced, and a forced one is read before the kill.
  const refused = forced ? { ...refusal } : {};
  if (forced) main.kill('SIGKILL');
  await exited;
  return { ...ending(Math.round(performance.now() - asked), forced), ...refused };
}

/** What was wrong with a quit that `left` these processes: how the main process ended, and each
 *  process with what it is; `undefined` when it ended by itself and left none. */
export function quitFault(
  { ms, code, signal, forced, unasked }: Ending,
  left: readonly LeftProcess[],
): string | undefined {
  if (!forced && left.length === 0) return undefined;
  const how = signal === null ? `exit code ${code}` : `signal ${signal}`;
  const when =
    ms === undefined ? 'before the quit was asked for' : `${ms} ms after it was asked to`;
  const by = forced
    ? `, ended by force by the test after ${QUIT_MS} ms`
    : ', not forced by the test';
  const processes = left.map(({ pid, kind, parent }) => `${pid} (${kind}, parent ${parent})`);
  const why = unasked === undefined ? '' : `; the app could not be asked to quit: ${unasked}`;
  return `the app's main process ended ${when}, with ${how}${by}; processes left: ${
    processes.join(', ') || 'none'
  }${why}`;
}

/** What is left holding `text` once nothing is, or `goneMs` have passed. */
async function leftAfterWait(text: string, goneMs: number): Promise<LeftProcess[]> {
  let left = leftHolding(text);
  const count = (): number => {
    left = leftHolding(text);
    return left.length;
  };
  await expect
    .poll(count, { timeout: goneMs })
    .toBe(0)
    .catch(() => undefined);
  return left;
}

/** Quit the app and wait until no process holds `text` on its command line; fails when the app had
 *  to be ended by force or such a process is left. */
export async function quitAndCheck(
  running: Quittable,
  text: string,
  goneMs: number,
): Promise<void> {
  const ending = await quitApp(running);
  const fault = quitFault(ending, await leftAfterWait(text, goneMs));
  if (fault !== undefined) throw new Error(fault);
}

/** Quit the app and wait until it and every host it started are gone; fails when it had to be
 *  ended by force or left a process. */
export function quit(running: QuittableIn, goneMs: number): Promise<void> {
  return quitAndCheck(running, running.userDataDir, goneMs);
}

/** Quit every app in `launched`, which is emptied, and end what still holds `root`, whatever state
 *  the tests left it in; fails when an app had to be ended by force or left a process. */
export async function endAll(launched: QuittableIn[], root: string, goneMs: number): Promise<void> {
  const endings: { userDataDir: string; ending: Ending }[] = [];
  for (const running of launched.splice(0)) {
    endings.push({ userDataDir: running.userDataDir, ending: await quitApp(running) });
  }
  await leftAfterWait(root, goneMs);
  // What a directory's last app left; the apps before it there share the directory.
  const last = new Map(endings.map((ended) => [ended.userDataDir, ended]));
  const faults = endings.flatMap((ended) => {
    const left = last.get(ended.userDataDir) === ended ? leftHolding(ended.userDataDir) : [];
    return quitFault(ended.ending, left) ?? [];
  });
  for (const pid of processesHolding(root)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It ended in the meantime.
    }
  }
  await expect.poll(() => processesHolding(root), { timeout: goneMs }).toEqual([]);
  if (faults.length > 0) throw new Error(faults.join('\n'));
}
