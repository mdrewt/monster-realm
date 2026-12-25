// The shared vector files (desktop/shell-core/vectors), run against the wasm build through ./core.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OWNERSHIP_STORE_URL } from '../../../client/src/ui/claimModel';
import * as core from './core';

interface NamedCase {
  readonly name: string;
}

function readCases<T extends NamedCase>(file: string): readonly T[] {
  const text = readFileSync(
    new URL(`../../shell-core/vectors/${file}.json`, import.meta.url),
    'utf8',
  );
  return JSON.parse(text) as T[];
}

/** Runs every case; returns one line per failing case so a failure lists them all. */
function failures<T extends NamedCase>(
  cases: readonly T[],
  run: (c: T) => string | undefined,
): string[] {
  const out: string[] = [];
  for (const c of cases) {
    let why: string | undefined;
    try {
      why = run(c);
    } catch (error) {
      why = `threw ${String(error)}`;
    }
    if (why !== undefined) out.push(`${c.name}: ${why}`);
  }
  return out;
}

function same(expected: unknown, got: unknown): string | undefined {
  return Object.is(expected, got)
    ? undefined
    : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`;
}

/** A refusal's reason, or a marker that the throw was not an Error. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : `<not an Error: ${String(error)}>`;
}

function expectAllPass<T extends NamedCase>(file: string, run: (c: T) => string | undefined): void {
  const cases = readCases<T>(file);
  expect(cases.length).toBeGreaterThan(0);
  expect(failures(cases, run)).toEqual([]);
}

interface ServedFileCase extends NamedCase {
  readonly path: string;
  readonly files: string[];
  readonly expect: number | null;
}
interface ContentTypeCase extends NamedCase {
  readonly file: string;
  readonly expect: string | null;
}
interface WorldOriginCase extends NamedCase {
  readonly uri: string;
  readonly expect: { readonly origin: string } | { readonly refused: string };
}
interface PolicyCase extends NamedCase {
  readonly uri?: string;
  readonly launcher?: boolean;
  readonly expect: string;
}
interface PrivateDocumentCase extends NamedCase {
  readonly uri: string;
  readonly db: string;
  readonly expect: string;
}
interface PinnedDocumentCase extends NamedCase {
  readonly uri: string;
  readonly db: string;
  readonly fingerprint: string;
  readonly expect: { readonly document: string } | { readonly refused: string };
}
interface ExternalCase extends NamedCase {
  readonly url: string;
  readonly expect: boolean;
}
interface SavedFileCase extends NamedCase {
  readonly file_name: string;
  readonly mime_type: string;
  readonly byte_len: number;
  readonly expect: string | null;
}

describe('shell-core vectors through the wasm build', () => {
  it('[lpw-11.4] served_file answers only listed, typed, non-config names byte for byte', () => {
    expectAllPass<ServedFileCase>('served_file', (c) =>
      same(c.expect ?? undefined, core.served_file(c.path, [...c.files])),
    );
  });

  it('[lpw-11.4] content_type answers by the exact lower-case extension', () => {
    expectAllPass<ContentTypeCase>('content_type', (c) =>
      same(c.expect ?? undefined, core.content_type(c.file)),
    );
  });

  it('[lpw-11.3] world_origin answers the canonical origin or throws the exact reason', () => {
    expectAllPass<WorldOriginCase>('world_origin', (c) => {
      let got: { origin: string } | { refused: string };
      try {
        got = { origin: core.world_origin(c.uri) };
      } catch (error) {
        got = { refused: reasonOf(error) };
      }
      return JSON.stringify(got) === JSON.stringify(c.expect)
        ? undefined
        : `expected ${JSON.stringify(c.expect)}, got ${JSON.stringify(got)}`;
    });
  });

  it('[lpw-11.3] the game policy names only its world in connect-src and the launcher policy connects nowhere', () => {
    expectAllPass<PolicyCase>('policy', (c) => {
      if (c.launcher === true) return same(c.expect, core.launcher_policy());
      if (c.uri === undefined) return 'the case has neither uri nor launcher';
      return same(c.expect, core.content_security_policy(c.uri));
    });
  });

  it('[lpw-11.5] private_document is the exact private, desktop document', () => {
    expectAllPass<PrivateDocumentCase>('private_document', (c) =>
      same(c.expect, core.private_document(c.uri, c.db)),
    );
  });

  it('[lpw-18.3] pinned_document is the exact document with its fingerprint or throws the exact reason', () => {
    expectAllPass<PinnedDocumentCase>('pinned_document', (c) => {
      let got: { document: string } | { refused: string };
      try {
        got = { document: core.pinned_document(c.uri, c.db, c.fingerprint) };
      } catch (error) {
        got = { refused: reasonOf(error) };
      }
      return same(JSON.stringify(c.expect), JSON.stringify(got));
    });
  });

  it('[lpw-11.3] external_allowed admits only the store page', () => {
    expectAllPass<ExternalCase>('external', (c) => same(c.expect, core.external_allowed(c.url)));
  });

  it('[lpw-11.3] saved_file_refusal gives the first failing reason, or none', () => {
    expectAllPass<SavedFileCase>('saved_file', (c) =>
      same(
        c.expect ?? undefined,
        core.saved_file_refusal(c.file_name, c.mime_type, BigInt(c.byte_len)),
      ),
    );
  });
});

describe('the client store link', () => {
  it('[lpw-11.3] the store page the client opens is allowed out of the shell', () => {
    expect(core.external_allowed(OWNERSHIP_STORE_URL)).toBe(true);
  });
});
