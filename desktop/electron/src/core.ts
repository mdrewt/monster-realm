// The shell's rules: the wasm build of `desktop/shell-core` (`wasm-pack --target nodejs`), which
// Node instantiates when the package is required, so every function is there before the app is
// ready. This module adds no rule; it gives the package's exports their types, and runs the one
// slow export, the password hash, on a thread of its own.

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

/** What a scheme answers a request with, held by the wasm build until `free` is called. */
export interface CoreAnswer {
  readonly status: number;
  /** The index in the site's file list of the file to send; `undefined`: none. */
  readonly file: number | undefined;
  /** The response headers in order, as name, value, name, value. Each read copies the list. */
  readonly headers: string[];
  free(): void;
}

export interface ShellCore {
  /** The answer to `method url` on the site of `scheme` at `host` that may serve `files` under
   *  `policy` (`undefined`: it answers nothing); `allowlist`: its responses carry the connection
   *  allowlist. */
  answer_request(
    method: string,
    url: string,
    scheme: string,
    host: string,
    files: string[],
    policy: string | undefined,
    allowlist: boolean,
  ): CoreAnswer;
  /** Why a bundle file named `name` stops the start, or `undefined`. */
  bundle_file_refusal(name: string): string | undefined;
  /** The index in `files` of the file a scheme serves for `path`; `undefined`: answer 404. */
  served_file(path: string, files: string[]): number | undefined;
  content_type(name: string): string | undefined;
  /** `scheme://host[:port]` of the world at `uri`; throws an `Error` holding the reason. */
  world_origin(uri: string): string;
  /** The game page's policy for the world at `uri`, which also names the telemetry endpoint
   *  `telemetry` when one is given; throws as `world_origin` and `telemetry_origin` do. */
  content_security_policy(uri: string, telemetry?: string): string;
  /** `https://host[:port]` of the telemetry endpoint a build names; throws an `Error` holding
   *  the reason. */
  telemetry_origin(endpoint: string): string;
  /** `https://host[:port]`, or `http://` on this computer, of the account service a build's page
   *  signs a browser in at; throws an `Error` holding the reason. */
  account_service_origin(issuer: string): string;
  /** The policy of a page the gate serves to a browser for the world at `uri`, which signs in at
   *  `account_service`; throws as `world_origin` and `account_service_origin` do. */
  browser_page_policy(uri: string, account_service: string): string;
  /** The `Referrer-Policy` of a page that signs in at `account_service`; throws as
   *  `account_service_origin` does. */
  referrer_policy(account_service: string): string;
  launcher_policy(): string;
  permissions_policy(): string;
  /** The shell document for a typed address, as JSON; its kind is always `private`. */
  private_document(uri: string, db: string): string;
  /** The shell document for an invite that pins its server's certificate, as JSON; throws an
   *  `Error` holding the reason unless `fingerprint` is 64 lowercase hex and `uri` is `wss:`. */
  pinned_document(uri: string, db: string, fingerprint: string): string;
  /** The shell document for the official server a build names, as JSON; its kind is always
   *  `official`. Throws an `Error` holding the reason for an address `world_origin` refuses, one
   *  that is not `wss:` to a host other than this computer, and a database name outside
   *  `[A-Za-z0-9_-]`. */
  official_document(uri: string, db: string): string;
  /** Whether `url` is handed to the system browser: it is on the shell's allow-list, and the last
   *  address was handed over long enough ago (`since_last_ms`; `undefined`: none was yet). A time
   *  that is not a number or is negative counts as none passed. */
  external_open_allowed(url: string, since_last_ms?: number): boolean;
  /** Why a save is refused, or `undefined`. */
  saved_file_refusal(name: string, mime_type: string, byte_len: bigint): string | undefined;
  game_scheme(): string;
  launcher_scheme(): string;
  /** The Argon2id hash (32 bytes) of a world's password under `salt` (16 to 64 bytes); throws an
   *  `Error` holding the reason for an empty or over-long password or another salt. It takes
   *  about a tenth of a second and 19 MiB: `passwordHasher` runs it off the calling thread. */
  password_hash(password: string, salt: Uint8Array): Uint8Array;
}

// The same relative path from this file and from the built main file (electron/dist).
const load = createRequire(import.meta.url);
const PACKAGE = '../../shell-core-wasm/pkg/shell_core_wasm.js';
const core: ShellCore = load(PACKAGE);

export const {
  answer_request,
  bundle_file_refusal,
  served_file,
  content_type,
  world_origin,
  content_security_policy,
  telemetry_origin,
  account_service_origin,
  browser_page_policy,
  referrer_policy,
  launcher_policy,
  permissions_policy,
  private_document,
  pinned_document,
  official_document,
  external_open_allowed,
  saved_file_refusal,
  game_scheme,
  launcher_scheme,
  password_hash,
} = core;

export interface PasswordHasher {
  /** `password_hash`, on the hasher's own thread: one hash at a time, in the order asked.
   *  Rejects with the function's reason, and once the hasher is closed. */
  hash(password: string, salt: Uint8Array): Promise<Uint8Array>;
  /** End the thread; a hash still waiting is rejected. Safe to call more than once. */
  close(): Promise<void>;
}

/** What the hasher's thread runs: the package again, in that thread, answering one message at a
 *  time. */
const HASHER_THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
const core = require(workerData);
parentPort.on('message', ({ id, password, salt }) => {
  try {
    parentPort.postMessage({ id, hash: core.password_hash(password, salt) });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
`;

/** A thread that hashes passwords, started at the first hash. The main process never runs the
 *  hash itself: a guess at a world's door must not hold up the windows. */
export function passwordHasher(): PasswordHasher {
  type Waiting = { resolve(hash: Uint8Array): void; reject(error: Error): void };
  const waiting = new Map<number, Waiting>();
  let worker: Worker | undefined;
  let closed = false;
  let next = 0;

  const failAll = (why: string): void => {
    for (const asked of waiting.values()) asked.reject(new Error(why));
    waiting.clear();
  };

  const started = (): Worker => {
    if (worker !== undefined) return worker;
    const thread = new Worker(HASHER_THREAD, { eval: true, workerData: load.resolve(PACKAGE) });
    thread.on('message', (answer: { id: number; hash?: Uint8Array; error?: string }) => {
      const asked = waiting.get(answer.id);
      waiting.delete(answer.id);
      if (answer.hash !== undefined) asked?.resolve(answer.hash);
      else asked?.reject(new Error(answer.error ?? 'the password could not be hashed'));
    });
    // A thread that died takes its queue with it; the next hash starts another.
    const ended = (): void => {
      if (worker === thread) worker = undefined;
      failAll('the password could not be hashed');
    };
    thread.on('error', ended);
    thread.on('exit', ended);
    // The thread alone does not keep the app running.
    thread.unref();
    worker = thread;
    return thread;
  };

  return {
    hash: (password, salt) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('the password hasher is closed'));
          return;
        }
        const id = next++;
        waiting.set(id, { resolve, reject });
        started().postMessage({ id, password, salt });
      }),
    close: async () => {
      closed = true;
      const thread = worker;
      worker = undefined;
      failAll('the password hasher is closed');
      await thread?.terminate();
    },
  };
}
