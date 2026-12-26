// The Tauri driver: `tauri-driver`, a W3C WebDriver server in front of the system webview's own
// driver (WebKitWebDriver on Linux), spoken to with plain WebDriver requests. It starts the built
// app (tauri/src-tauri/target/release). Both programs are found on PATH. Linux only: no run has
// driven WebView2 through msedgedriver, and WKWebView has no WebDriver server.

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ShellApp, ShellDriver, ShellWindow, WindowKind } from './driver';

const APP = fileURLToPath(
  new URL('../tauri/src-tauri/target/release/monster-realm-desktop', import.meta.url),
);

const ORIGINS: Readonly<Record<WindowKind, string>> = {
  launcher: 'mr-shell://localhost',
  game: 'mr://localhost',
};

/** The programs a Linux desktop opens an address with. The app is started with a stand-in for
 *  each first on its PATH, which records the address and opens nothing. */
const OPENERS = ['xdg-open', 'wslview', 'gio', 'gnome-open', 'kde-open'];

/** `KeyboardEvent.key` names as WebDriver key codes; any other key is sent as its own text. */
const KEY_CODES: Readonly<Record<string, string>> = {
  ArrowDown: '\uE015',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
  ArrowUp: '\uE013',
  Enter: '\uE007',
  Escape: '\uE00C',
  Tab: '\uE004',
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Two different loopback ports that nothing listened on when they were picked. Both probes stay
 *  open until both ports are known: the system can give a closed probe's port to the next one. */
async function twoFreePorts(): Promise<[number, number]> {
  const probes: Server[] = [];
  const pick = async (): Promise<number> => {
    const probe = createServer();
    probes.push(probe);
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    return (probe.address() as AddressInfo).port;
  };
  try {
    return [await pick(), await pick()];
  } finally {
    for (const probe of probes) await new Promise((resolve) => probe.close(resolve));
  }
}

/** The ids of the processes started with `argument` among their arguments. */
function processesWith(argument: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      const args = readFileSync(join('/proc', entry, 'cmdline'), 'utf8').split('\0');
      if (args.includes(argument)) pids.push(Number(entry));
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return pids;
}

/** A request the WebDriver server refused, with the protocol's error code (`no such window`). */
class WebDriverError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** One WebDriver session: requests run one at a time, because the window a request speaks to is
 *  the session's state. */
class Session {
  private queue: Promise<unknown> = Promise.resolve();
  private id = '';

  constructor(private readonly base: string) {}

  /** Run `work` after every request already asked for. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = (await response.json().catch(() => ({}))) as { value?: unknown };
    if (!response.ok) {
      const code = (answer.value as { error?: unknown } | undefined)?.error;
      throw new WebDriverError(
        `${method} ${path}: ${response.status} ${JSON.stringify(answer.value)}`,
        typeof code === 'string' ? code : '',
      );
    }
    return answer.value as T;
  }

  async open(application: string, args: readonly string[]): Promise<void> {
    const value = await this.request<{ sessionId: string }>('POST', '/session', {
      capabilities: { alwaysMatch: { 'tauri:options': { application, args } } },
    });
    this.id = value.sessionId;
  }

  /** Every open window with the address of its page. */
  windows(): Promise<{ handle: string; url: string }[]> {
    return this.serial(async () => {
      const open: { handle: string; url: string }[] = [];
      for (const handle of await this.request<string[]>(
        'GET',
        `/session/${this.id}/window/handles`,
      )) {
        try {
          await this.request('POST', `/session/${this.id}/window`, { handle });
          open.push({ handle, url: await this.request<string>('GET', `/session/${this.id}/url`) });
        } catch (error) {
          // A window that closed between the listing and the read is not open; any other
          // failure is the caller's to see.
          if (!(error instanceof WebDriverError) || error.code !== 'no such window') throw error;
        }
      }
      return open;
    });
  }

  /** Send `method path` to the window `handle`. */
  inWindow<T>(handle: string, method: string, path: string, body: unknown): Promise<T> {
    return this.serial(async () => {
      await this.request('POST', `/session/${this.id}/window`, { handle });
      return this.request<T>(method, `/session/${this.id}${path}`, body);
    });
  }

  end(): Promise<void> {
    return this.serial(async () => {
      await this.request('DELETE', `/session/${this.id}`).catch(() => undefined);
    });
  }
}

function shellWindow(session: Session, handle: string): ShellWindow {
  const keys = async (text: string): Promise<void> => {
    const actions = [...text].flatMap((value) => [
      { type: 'keyDown', value },
      { type: 'keyUp', value },
    ]);
    await session.inWindow(handle, 'POST', '/actions', {
      actions: [{ type: 'key', id: 'keyboard', actions }],
    });
  };
  return {
    evaluate: async <T>(expression: string): Promise<T> => {
      // The expression's own JSON, so a value the protocol cannot carry never reaches a check.
      const script = `const done = arguments[arguments.length - 1];
        (async () => JSON.stringify((await (${expression})) ?? null))().then(
          (json) => done({ json }),
          (error) => done({ error: String(error) }),
        );`;
      const answer = await session.inWindow<{ json?: string; error?: string }>(
        handle,
        'POST',
        '/execute/async',
        { script, args: [] },
      );
      if (answer.json === undefined) throw new Error(answer.error ?? 'the script gave no answer');
      return JSON.parse(answer.json) as T;
    },
    press: async (key) => {
      try {
        await keys(KEY_CODES[key] ?? key);
      } catch (error) {
        // A key that closes its window ends the request without an answer: not a failure.
        const open = await session.windows().catch(() => []);
        if (open.some((window) => window.handle === handle)) throw error;
      }
    },
    type: keys,
  };
}

/** Start `tauri-driver` on two free ports and wait until it answers. */
async function startServer(
  env: NodeJS.ProcessEnv,
): Promise<{ server: ChildProcess; base: string }> {
  const [port, nativePort] = await twoFreePorts();
  const server = spawn(
    'tauri-driver',
    ['--port', String(port), '--native-port', String(nativePort)],
    { env, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const failed = new Promise<never>((_resolve, reject) => {
    server.once('error', (error) => reject(new Error(`tauri-driver did not start: ${error}`)));
    server.once('exit', (code) => reject(new Error(`tauri-driver exited with ${code}`)));
  });
  failed.catch(() => undefined);
  const base = `http://127.0.0.1:${port}`;
  const answers = async (): Promise<void> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        await fetch(`${base}/status`);
        return;
      } catch {
        if (Date.now() > deadline) throw new Error(`tauri-driver did not answer at ${base}`);
        await sleep(100);
      }
    }
  };
  try {
    await Promise.race([answers(), failed]);
  } catch (error) {
    server.kill();
    throw error;
  }
  return { server, base };
}

export function tauriDriver(): ShellDriver {
  return {
    shell: 'tauri',
    origins: ORIGINS,
    start: async (userDataDir) => {
      if (process.platform !== 'linux') {
        throw new Error(
          'the Tauri e2e driver runs on Linux only (tauri-driver over WebKitWebDriver)',
        );
      }
      if (!existsSync(APP)) throw new Error(`no built Tauri app at ${APP}`);
      // Directories of the run's own: the stand-in openers and their record, and where a
      // download that got through would land (the machine's real one is never read).
      const scratch = mkdtempSync(join(tmpdir(), 'mr-desktop-tauri-'));
      const bin = join(scratch, 'bin');
      const config = join(scratch, 'config');
      const downloads = join(scratch, 'downloads');
      const opened = join(scratch, 'opened.log');
      for (const dir of [bin, config, downloads]) mkdirSync(dir);
      // The system browser's place: the app's own check has passed by the time one of these runs.
      const record = `#!/bin/sh\nfor last in "$@"; do :; done\nprintf '%s\\n' "$last" >> '${opened}'\n`;
      for (const name of OPENERS) {
        writeFileSync(join(bin, name), record);
        chmodSync(join(bin, name), 0o755);
      }
      writeFileSync(join(config, 'user-dirs.dirs'), `XDG_DOWNLOAD_DIR="${downloads}"\n`);
      const { server, base } = await startServer({
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        XDG_CONFIG_HOME: config,
      });
      const dataDirArgument = `--user-data-dir=${userDataDir}`;
      const session = new Session(base);
      try {
        await session.open(APP, [dataDirArgument]);
      } catch (error) {
        server.kill();
        throw error;
      }
      const running = (): boolean => processesWith(dataDirArgument).length > 0;
      const gone = async (timeoutMs: number): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (running()) {
          if (Date.now() > deadline) return false;
          await sleep(50);
        }
        return true;
      };
      const ofKind = async (kind: WindowKind): Promise<string[]> =>
        (await session.windows())
          .filter((window) => window.url.startsWith(`${ORIGINS[kind]}/`))
          .map((window) => window.handle);
      let closed = false;
      const app: ShellApp = {
        downloadDirs: [downloads],
        window: async (kind, timeoutMs = 30_000) => {
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            const [handle] = await ofKind(kind).catch(() => []);
            if (handle !== undefined) {
              const win = shellWindow(session, handle);
              const loaded = await win.evaluate<string>('document.readyState').catch(() => 'gone');
              if (loaded === 'complete') return win;
            }
            if (Date.now() > deadline) {
              const open = await session.windows().catch(() => []);
              throw new Error(
                `no ${kind} window within ${timeoutMs} ms; open pages: ${JSON.stringify(open.map((window) => window.url))}`,
              );
            }
            await sleep(100);
          }
        },
        count: async (kind) => (running() ? (await ofKind(kind)).length : 0),
        externalOpens: async () =>
          existsSync(opened) ? readFileSync(opened, 'utf8').split('\n').filter(Boolean) : [],
        exited: async (timeoutMs) => {
          if (!(await gone(timeoutMs))) {
            throw new Error(`the app had not exited after ${timeoutMs} ms`);
          }
        },
        close: async () => {
          if (closed) return;
          closed = true;
          // Ending the session ends the app it started.
          if (running()) await session.end();
          if (!(await gone(10_000))) {
            for (const pid of processesWith(dataDirArgument)) process.kill(pid, 'SIGKILL');
          }
          server.kill();
        },
      };
      return app;
    },
  };
}
