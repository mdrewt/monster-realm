// The shell's rules: the wasm build of `desktop/shell-core` (`wasm-pack --target nodejs`), which
// Node instantiates when the package is required, so every function is there before the app is
// ready. This module adds no rule; it gives the package's exports their types.

import { createRequire } from 'node:module';

export interface ShellCore {
  /** The index in `files` of the file a scheme serves for `path`; `undefined`: answer 404. */
  served_file(path: string, files: string[]): number | undefined;
  content_type(name: string): string | undefined;
  /** `scheme://host[:port]` of the world at `uri`; throws an `Error` holding the reason. */
  world_origin(uri: string): string;
  /** The game page's policy for the world at `uri`; throws as `world_origin` does. */
  content_security_policy(uri: string): string;
  launcher_policy(): string;
  permissions_policy(): string;
  /** The shell document for a typed address, as JSON; its kind is always `private`. */
  private_document(uri: string, db: string): string;
  /** The shell document for an invite that pins its server's certificate, as JSON; throws an
   *  `Error` holding the reason unless `fingerprint` is 64 lowercase hex and `uri` is `wss:`. */
  pinned_document(uri: string, db: string, fingerprint: string): string;
  external_allowed(url: string): boolean;
  /** Why a save is refused, or `undefined`. */
  saved_file_refusal(name: string, mime_type: string, byte_len: bigint): string | undefined;
  game_scheme(): string;
  launcher_scheme(): string;
}

// The same relative path from this file and from the built main file (electron/dist).
const core: ShellCore = createRequire(import.meta.url)(
  '../../shell-core-wasm/pkg/shell_core_wasm.js',
);

export const {
  served_file,
  content_type,
  world_origin,
  content_security_policy,
  launcher_policy,
  permissions_policy,
  private_document,
  pinned_document,
  external_allowed,
  saved_file_refusal,
  game_scheme,
  launcher_scheme,
} = core;
