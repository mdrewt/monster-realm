// A DevTools-protocol client small enough to read: the pages of an app whose browser was started
// with `--remote-debugging-port`, over Node's own WebSocket and fetch. Chromium serves it in
// Electron and in WebView2 alike, so one driver reads both Windows apps the same way.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SEND_TIMEOUT_MS = 30_000;

/** One protocol connection: `send` answers with the method's result or rejects with its error. */
export class CdpSession {
  #socket;
  #nextId = 1;
  #pending = new Map();

  /** Resolves once the socket at `url` is open. */
  static open(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolve(new CdpSession(socket));
      socket.onerror = () => reject(new Error(`no DevTools socket at ${url}`));
    });
  }

  constructor(socket) {
    this.#socket = socket;
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiting = this.#pending.get(message.id);
      if (waiting === undefined) return;
      this.#pending.delete(message.id);
      if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
      else waiting.resolve(message.result);
    };
    socket.onclose = () => {
      for (const waiting of this.#pending.values()) {
        waiting.reject(new Error(`${waiting.method}: the DevTools socket closed`));
      }
      this.#pending.clear();
    };
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      // A page that hangs never answers: the wait ends, and the start is recorded as failed.
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method}: no answer within ${SEND_TIMEOUT_MS} ms`));
      }, SEND_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        method,
      });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.#socket.close();
  }
}

/** `KeyboardEvent.key` names the driver presses, with what the protocol needs beside the name. */
const KEYS = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
};

function keyEvent(type, key) {
  const known = KEYS[key];
  if (known === undefined) throw new Error(`the driver has no key ${JSON.stringify(key)}`);
  const { text, ...rest } = known;
  return { type, key, ...rest, ...(type === 'keyDown' && text ? { text } : {}) };
}

/** A page of the app, driven through its own protocol socket. */
function cdpPage(session) {
  return {
    /** Evaluate an expression (it may be a promise) and answer its value through JSON. */
    evaluate: async (expression) => {
      const result = await session.send('Runtime.evaluate', {
        expression: `(async () => JSON.stringify((await (${expression})) ?? null))()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails;
        throw new Error(`the page threw: ${detail.exception?.description ?? detail.text}`);
      }
      return JSON.parse(result.result.value);
    },
    keyDown: (key) => session.send('Input.dispatchKeyEvent', keyEvent('keyDown', key)),
    keyUp: (key) => session.send('Input.dispatchKeyEvent', keyEvent('keyUp', key)),
    type: (text) => session.send('Input.insertText', { text }),
    /** The page's own pixels, as PNG bytes. */
    screenshot: async () => {
      const shot = await session.send('Page.captureScreenshot', { format: 'png' });
      return Buffer.from(shot.data, 'base64');
    },
    /** Seconds the page's main thread has spent in tasks and in script since it started. */
    threadSeconds: async () => {
      await session.send('Performance.enable');
      const { metrics } = await session.send('Performance.getMetrics');
      const read = (name) => metrics.find((metric) => metric.name === name)?.value ?? null;
      return { task: read('TaskDuration'), script: read('ScriptDuration') };
    },
    close: () => session.close(),
  };
}

/**
 * The driver of an app whose browser listens on `port`. `origins` names the launcher's and the
 * game's page origin under that shell.
 */
export function cdpDriver(port, origins) {
  const base = `http://127.0.0.1:${port}`;
  const list = async () => {
    const response = await fetch(`${base}/json/list`);
    return (await response.json()).filter((target) => target.type === 'page');
  };
  return {
    kind: 'cdp',
    /** The open page of `kind` (`launcher` or `game`), waiting up to `timeoutMs` for it. */
    page: async (kind, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = await list()
          .then((targets) => targets.find((target) => target.url.startsWith(`${origins[kind]}/`)))
          .catch(() => undefined);
        if (found !== undefined) return cdpPage(await CdpSession.open(found.webSocketDebuggerUrl));
        if (Date.now() > deadline) throw new Error(`no ${kind} page within ${timeoutMs} ms`);
        await sleep(25);
      }
    },
    /** What the browser reports of its GPU: the devices, the feature status and its own
     *  command line. */
    gpu: async () => {
      const version = await (await fetch(`${base}/json/version`)).json();
      const session = await CdpSession.open(version.webSocketDebuggerUrl);
      try {
        const info = await session.send('SystemInfo.getInfo');
        return {
          browser: version.Browser,
          devices: info.gpu.devices.map(
            (device) => `${device.vendorString} ${device.deviceString}`,
          ),
          featureStatus: info.gpu.featureStatus ?? null,
          auxAttributes: info.gpu.auxAttributes ?? null,
          commandLine: info.commandLine,
        };
      } finally {
        session.close();
      }
    },
    close: async () => undefined,
  };
}
