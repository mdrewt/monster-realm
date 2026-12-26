// ui/i18n/catalogParity.test.ts — the §5.3 parity gate: PARITY-01..04 (I18N-26/27/28) + the
// per-locale plural-category shape + the `fr` runtime proof.
//
// ZERO RegExp anywhere in this file: every scan below is `String.indexOf` /
// `charCodeAt` / a hand-rolled char-class walk, same discipline as `catalogShape.test.ts`.
//
// Every BAD/GOOD/vacuity fixture is asserted EXACTLY ONCE — no gate-auditing-the-gate, no
// fixture reused across two assertions to inflate apparent coverage. Every assertion message
// below names the WRONG IMPLEMENTATION it kills.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// The comment stripper is IMPORTED, never copied (ADR-0215 single-owner rule). Same path as
// catalogShape.test.ts:35.
import { stripComments } from '../../../test-util/stripComments';
import { a11yCopy } from '../a11yCopy';
import { CATALOG_EN } from './catalog.en';
// NO import of './catalog.fr' — see the header. `CATALOGS`, `t`, `tf`, `setLocale`,
// `currentLocale` are the resolver's public surface; `CATALOGS.fr` is read
// dynamically below, which is `undefined` at HEAD (Catalog | undefined via the index type).
// bt-17: `tf` left the import with FR-02 (its only caller in this file).
import { CATALOGS, currentLocale, setLocale, t } from './resolver';

const I18N_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = path.resolve(I18N_DIR, '..', '..');
const MESSAGE_IDS_PATH = path.join(I18N_DIR, 'messageIds.ts');

// ---------------------------------------------------------------------------
// Shared char-class primitives (no RegExp).
// ---------------------------------------------------------------------------

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isIdentChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 || // _
    c === 36 // $
  );
}

function startsWith(s: string, prefix: string): boolean {
  if (s.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (s.charAt(i) !== prefix.charAt(i)) return false;
  }
  return true;
}

function endsWith(s: string, suffix: string): boolean {
  if (s.length < suffix.length) return false;
  return s.slice(s.length - suffix.length) === suffix;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// The code-context scanner (R1). Extends `catalogShape.test.ts`'s comment/string mask with
// TEMPLATE-LITERAL INTERPOLATION: a `${…}` payload inside a backtick is CODE, recursively (a
// call inside it is scannable), while the surrounding backtick TEXT stays literal (masked). Runs
// on already comment-stripped source (via the imported `stripComments`), so it needs no
// comment states of its own — only string/template states plus a stack of open template /
// interpolation frames.
// ---------------------------------------------------------------------------

type InterpFrame = { readonly kind: 'interp'; braceDepth: number };
type TemplateFrame = { readonly kind: 'template' };
type Frame = InterpFrame | TemplateFrame;

/** codeContextAt[i] === true iff position i (in already comment-stripped `stripped`) is reached
 *  in genuine CODE context: not inside a single/double-quoted string, and not inside backtick TEXT
 *  that is outside any `${…}` interpolation. Inside a `${…}` interpolation — at any nesting depth
 *  — is CODE (R1's fix): a checker without this recursion never finds a call planted inside a
 *  template's interpolation and silently reports zero findings for it. */
function computeCodeContext(stripped: string): boolean[] {
  const n = stripped.length;
  const codeContextAt: boolean[] = new Array<boolean>(n).fill(false);
  const stack: Frame[] = [];
  let state: 'code' | 'sq' | 'dq' = 'code';
  let i = 0;
  while (i < n) {
    const top = stack.length > 0 ? stack[stack.length - 1] : undefined;
    const inTemplateText = state === 'code' && top !== undefined && top.kind === 'template';
    codeContextAt[i] = state === 'code' && !inTemplateText;
    const ch = stripped.charAt(i);
    const next = i + 1 < n ? stripped.charAt(i + 1) : '';

    if (state === 'sq' || state === 'dq') {
      if (ch === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) state = 'code';
      i += 1;
      continue;
    }

    // state === 'code'
    if (inTemplateText) {
      if (ch === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === '$' && next === '{') {
        stack.push({ kind: 'interp', braceDepth: 0 });
        i += 2;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      state = 'sq';
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'dq';
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (top !== undefined && top.kind === 'interp') {
      if (ch === '{') {
        (top as InterpFrame).braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (top.braceDepth === 0) {
          stack.pop();
          i += 1;
          continue;
        }
        (top as InterpFrame).braceDepth -= 1;
        i += 1;
        continue;
      }
    }
    i += 1;
  }
  return codeContextAt;
}

// ---------------------------------------------------------------------------
// Import-binding resolution (R3/R4/R5): local -> {module, orig}.
// ---------------------------------------------------------------------------

interface ImportBinding {
  readonly local: string;
  readonly module: 'i18n' | 'a11y';
  readonly orig: 't' | 'tf';
}

/** R4: `/i18n/resolver`, `/i18n/resolver.ts`, `/i18n/resolver.js`, `./resolver`, `./resolver.ts`,
 *  `./resolver.js` are all accepted; a re-export or a dynamic `import()` is an accepted limit
 *  (recorded in ADR-0263), never scanned. */
function isResolverSpecifier(spec: string): boolean {
  if (spec === './resolver' || spec === './resolver.ts' || spec === './resolver.js') return true;
  return (
    endsWith(spec, '/i18n/resolver') ||
    endsWith(spec, '/i18n/resolver.ts') ||
    endsWith(spec, '/i18n/resolver.js')
  );
}

function isA11ySpecifier(spec: string): boolean {
  if (spec === '../a11yCopy' || spec === '../a11yCopy.ts' || spec === '../a11yCopy.js') return true;
  return (
    endsWith(spec, '/a11yCopy') || endsWith(spec, '/a11yCopy.ts') || endsWith(spec, '/a11yCopy.js')
  );
}

/** Splits `list` on top-level commas — the import-brace body has no nested braces/parens, so a
 *  plain split is exact. Drops empty (trailing-comma) segments. */
function splitTopLevelCommas(list: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < list.length; i++) {
    const ch = list.charAt(i);
    if (ch === ',') {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.filter((s) => s.trim().length > 0);
}

/** Reads the next whitespace-delimited identifier token starting at `i` (after skipping leading
 *  whitespace); returns `{ token, next }` where `next` is the index right after the token. */
function readToken(s: string, start: number): { token: string; next: number } {
  let i = start;
  while (i < s.length && isWhitespace(s.charAt(i))) i += 1;
  let token = '';
  while (i < s.length && isIdentChar(s.charAt(i))) {
    token += s.charAt(i);
    i += 1;
  }
  return { token, next: i };
}

/** Parses one import-list entry (`t`, `t as i18nT`, `type Catalog`, `type Catalog as C`). Returns
 *  `undefined` for a `type`-prefixed entry (R3/R4 belt: type items are IGNORED, never bound). */
function parseImportEntry(entry: string): { orig: string; local: string } | undefined {
  const first = readToken(entry, 0);
  if (first.token === 'type') return undefined; // single-item type-only import
  const maybeAs = readToken(entry, first.next);
  if (maybeAs.token === 'as') {
    const local = readToken(entry, maybeAs.next);
    return { orig: first.token, local: local.token };
  }
  return { orig: first.token, local: first.token };
}

/** Parses ONE `import …` declaration starting right after the `import` keyword (`afterImport`).
 *  Returns the index right after the statement's terminating `;` (or EOF) plus the extracted
 *  bindings for the i18n/a11y modules ONLY (every other specifier's entries are dropped — this
 *  census has no use for them). Quote-aware brace-depth scan for the statement end (R3: a
 *  multi-line `{ … }` list must not truncate the statement at an internal `;`-free newline). */
function parseImportStatement(
  stripped: string,
  afterImport: number,
): { end: number; bindings: ImportBinding[] } {
  const n = stripped.length;
  let state: 'code' | 'sq' | 'dq' = 'code';
  let depth = 0;
  let end = n;
  let j = afterImport;
  while (j < n) {
    const ch = stripped.charAt(j);
    if (state === 'sq' || state === 'dq') {
      if (ch === '\\' && j + 1 < n) {
        j += 2;
        continue;
      }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) state = 'code';
      j += 1;
      continue;
    }
    if (ch === "'") {
      state = 'sq';
      j += 1;
      continue;
    }
    if (ch === '"') {
      state = 'dq';
      j += 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      j += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      j += 1;
      continue;
    }
    if (ch === ';' && depth <= 0) {
      end = j;
      break;
    }
    j += 1;
  }
  const raw = stripped.slice(afterImport, end);

  // Whole-declaration type-only import (`import type { … } from '…'` / `import type X from '…'`):
  // no runtime binding exists at all — skip entirely (R3/R4 belt).
  const leading = readToken(raw, 0);
  if (leading.token === 'type') return { end: end + 1, bindings: [] };

  const braceStart = raw.indexOf('{');
  const braceEnd = raw.indexOf('}');
  const specFrom = raw.indexOf('from');
  if (specFrom === -1) return { end: end + 1, bindings: [] };
  let k = specFrom + 'from'.length;
  while (k < raw.length && isWhitespace(raw.charAt(k))) k += 1;
  const quote = raw.charAt(k);
  let specifier = '';
  if (quote === "'" || quote === '"') {
    let m = k + 1;
    while (m < raw.length && raw.charAt(m) !== quote) {
      specifier += raw.charAt(m);
      m += 1;
    }
  }

  const bindings: ImportBinding[] = [];
  const module: 'i18n' | 'a11y' | undefined = isResolverSpecifier(specifier)
    ? 'i18n'
    : isA11ySpecifier(specifier)
      ? 'a11y'
      : undefined;
  if (module === undefined) return { end: end + 1, bindings: [] };
  if (braceStart === -1 || braceEnd === -1 || braceEnd < braceStart)
    return { end: end + 1, bindings: [] };

  const listBody = raw.slice(braceStart + 1, braceEnd);
  for (const rawEntry of splitTopLevelCommas(listBody)) {
    const parsed = parseImportEntry(rawEntry);
    if (parsed === undefined) continue;
    if (module === 'i18n' && (parsed.orig === 't' || parsed.orig === 'tf')) {
      bindings.push({ local: parsed.local, module: 'i18n', orig: parsed.orig });
    } else if (module === 'a11y' && parsed.orig === 't') {
      bindings.push({ local: parsed.local, module: 'a11y', orig: 't' });
    }
  }
  return { end: end + 1, bindings };
}

/** Walks `stripped` for every top-level `import` keyword and returns every i18n/a11y binding it
 *  establishes. Multi-line lists (R3) and `.ts`/`.js`-suffixed specifiers (R4) resolve because
 *  `parseImportStatement` scans forward to the statement's own `;`, not to end-of-line. */
function parseImportBindings(stripped: string): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  const n = stripped.length;
  let i = 0;
  while (i < n) {
    const at = stripped.indexOf('import', i);
    if (at === -1) break;
    const before = at > 0 ? stripped.charAt(at - 1) : '';
    const afterIdx = at + 'import'.length;
    const after = afterIdx < n ? stripped.charAt(afterIdx) : '';
    if (isIdentChar(before) || isIdentChar(after)) {
      i = afterIdx;
      continue;
    }
    const { end, bindings: found } = parseImportStatement(stripped, afterIdx);
    bindings.push(...found);
    i = end;
  }
  return bindings;
}

// ---------------------------------------------------------------------------
// Call-site scanning: literal vs. DYNAMIC-KEY (R1/R2/R5).
// ---------------------------------------------------------------------------

interface CallSite {
  readonly index: number;
  readonly kind: 'literal' | 'dynamic';
  readonly literal: string | undefined;
}

/** Finds every call to `localName` in `stripped`, using `codeContextAt` to skip string/template
 *  TEXT payload (never a real call) and to admit `${…}` interpolation interiors (R1). A `.`
 *  receiver (`obj.t(`) is NOT a binding call (an accepted limit, X2) and is skipped. An optional
 *  generic `<...>` argument list and an optional `?.` (R2) before `(` are both tolerated. */
function findCalls(
  stripped: string,
  codeContextAt: readonly boolean[],
  localName: string,
): CallSite[] {
  const calls: CallSite[] = [];
  const n = stripped.length;
  let i = 0;
  while (i < n) {
    const at = stripped.indexOf(localName, i);
    if (at === -1) break;
    const before = at > 0 ? stripped.charAt(at - 1) : '';
    const afterIdx = at + localName.length;
    const after = afterIdx < n ? stripped.charAt(afterIdx) : '';
    if (isIdentChar(before) || isIdentChar(after) || before === '.' || !codeContextAt[at]) {
      i = afterIdx;
      continue;
    }
    let j = afterIdx;
    while (j < n && isWhitespace(stripped.charAt(j))) j += 1;
    if (stripped.charAt(j) === '<') {
      let depth = 0;
      while (j < n) {
        const ch = stripped.charAt(j);
        if (ch === '<') {
          depth += 1;
          j += 1;
        } else if (ch === '>') {
          depth -= 1;
          j += 1;
          if (depth === 0) break;
        } else {
          j += 1;
        }
      }
      while (j < n && isWhitespace(stripped.charAt(j))) j += 1;
    }
    if (stripped.charAt(j) === '?' && stripped.charAt(j + 1) === '.') {
      j += 2;
      while (j < n && isWhitespace(stripped.charAt(j))) j += 1;
    }
    if (stripped.charAt(j) !== '(') {
      i = afterIdx;
      continue;
    }
    j += 1;
    while (j < n && isWhitespace(stripped.charAt(j))) j += 1;
    const quote = stripped.charAt(j);
    if (quote === "'" || quote === '"') {
      let k = j + 1;
      let text = '';
      while (k < n && stripped.charAt(k) !== quote) {
        if (stripped.charAt(k) === '\\' && k + 1 < n) {
          text += stripped.charAt(k + 1);
          k += 2;
          continue;
        }
        text += stripped.charAt(k);
        k += 1;
      }
      let m = k + 1;
      while (m < n && isWhitespace(stripped.charAt(m))) m += 1;
      const nextCh = stripped.charAt(m);
      if (nextCh === ',' || nextCh === ')') {
        calls.push({ index: at, kind: 'literal', literal: text });
      } else {
        // R5: `'a.b' as const` / `('a.b')` / `'a.b' satisfies X` all land here — safe direction.
        calls.push({ index: at, kind: 'dynamic', literal: undefined });
      }
    } else {
      // Any backtick, identifier, expression, or empty argument list — always DYNAMIC-KEY.
      calls.push({ index: at, kind: 'dynamic', literal: undefined });
    }
    i = afterIdx;
  }
  return calls;
}

// ---------------------------------------------------------------------------
// Per-source pipeline (shared by the live tree walk and every fixture).
// ---------------------------------------------------------------------------

interface CallRecord {
  readonly module: 'i18n' | 'a11y';
  readonly orig: 't' | 'tf';
  readonly kind: 'literal' | 'dynamic';
  readonly literal: string | undefined;
}

function censusOfSource(raw: string): { bindings: ImportBinding[]; calls: CallRecord[] } {
  const stripped = stripComments(raw);
  const bindings = parseImportBindings(stripped);
  if (bindings.length === 0) return { bindings: [], calls: [] };
  const codeContextAt = computeCodeContext(stripped);
  const calls: CallRecord[] = [];
  for (const b of bindings) {
    for (const c of findCalls(stripped, codeContextAt, b.local)) {
      calls.push({ module: b.module, orig: b.orig, kind: c.kind, literal: c.literal });
    }
  }
  return { bindings, calls };
}

interface FileCensus {
  readonly file: string;
  readonly bindings: ImportBinding[];
  readonly calls: CallRecord[];
}

function walkClientSrc(dir: string, base: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = base === '' ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) {
      walkClientSrc(abs, rel, out);
    } else if (entry.isFile() && endsWith(entry.name, '.ts') && !endsWith(entry.name, '.test.ts')) {
      out.push(rel);
    }
  }
}

let cachedCensus: FileCensus[] | undefined;

/** Memoised: the tree is walked and every non-test `.ts` file read/parsed exactly once. */
function computeCensus(): FileCensus[] {
  if (cachedCensus) return cachedCensus;
  const files: string[] = [];
  walkClientSrc(CLIENT_SRC, '', files);
  files.sort();
  const out: FileCensus[] = [];
  for (const rel of files) {
    const raw = readFileSync(path.join(CLIENT_SRC, ...rel.split('/')), 'utf8');
    const { bindings, calls } = censusOfSource(raw);
    out.push({ file: rel, bindings, calls });
  }
  cachedCensus = out;
  return out;
}

// ---------------------------------------------------------------------------
// MessageId union belt (parsed from messageIds.ts source, not from the type system).
// ---------------------------------------------------------------------------

/** Parses `export type MessageId = … ;` — the FIRST occurrence only (stops at the first `;`
 *  reached after the marker, so a decoy second `export type MessageId =` block below is never
 *  parsed) — collecting every `| '<key>'` line. Runs on comment-STRIPPED source, so a commented
 *  `| 'dead.x'` row was already removed and is never seen. */
function parseMessageIdUnion(src: string): string[] {
  return parseUnionAfter(src, 'export type MessageId =');
}

/** ts-6b-9 (named intentional change, R-weekly-review-2026-10-02-F4): `A11yKey` is now a literal
 *  union of the 17 `a11y.*` keys, kept OUT of `MessageId` (so the `tf`/ParamMessageId/DEAD-KEY
 *  machinery over MessageId is untouched). Same first-occurrence-only, comment-stripped rule. */
function parseA11yKeyUnion(src: string): string[] {
  return parseUnionAfter(src, 'export type A11yKey =');
}

function parseUnionAfter(src: string, marker: string): string[] {
  const stripped = stripComments(src);
  const startIdx = stripped.indexOf(marker);
  if (startIdx === -1) return [];
  const endIdx = stripped.indexOf(';', startIdx);
  const body = endIdx === -1 ? stripped.slice(startIdx) : stripped.slice(startIdx, endIdx);
  const ids: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!startsWith(trimmed, "| '")) continue;
    const rest = trimmed.slice("| '".length);
    const closeIdx = rest.indexOf("'");
    if (closeIdx === -1) continue;
    ids.push(rest.slice(0, closeIdx));
  }
  return ids;
}

// ---------------------------------------------------------------------------
// PARITY-01 (I18N-26): key-set parity, both directions, every registered locale.
// ---------------------------------------------------------------------------

interface ParityGapFinding {
  readonly kind: 'PARITY-GAP' | 'EMPTY-REGISTRY';
  readonly locale?: string;
  readonly key?: string;
  readonly direction?: 'missing' | 'extra';
}

function checkKeyParity(
  messageIds: readonly string[],
  catalogs: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ParityGapFinding[] {
  const locales = Object.keys(catalogs);
  if (locales.length === 0) return [{ kind: 'EMPTY-REGISTRY' }];
  const idSet = new Set(messageIds);
  const findings: ParityGapFinding[] = [];
  for (const locale of locales) {
    const keys = new Set(Object.keys(catalogs[locale]));
    for (const id of messageIds) {
      if (!keys.has(id)) {
        findings.push({ kind: 'PARITY-GAP', locale, key: id, direction: 'missing' });
      }
    }
    for (const key of keys) {
      if (!idSet.has(key)) {
        findings.push({ kind: 'PARITY-GAP', locale, key, direction: 'extra' });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// PARITY-03/UNDEFINED-KEY + PARITY-04/DEAD-KEY classifiers.
// ---------------------------------------------------------------------------

// ctl-7a (named intentional change): the roster was exactly ['chrome.helpHint'] (a key resolved by
// no call site). ctl-7a deletes that key together with the #help-hint button it labelled, so the
// exemption roster is now EMPTY: every MessageId must have a literal requester.
const DEAD_KEY_EXEMPT: readonly string[] = [];

interface UndefinedKeyFinding {
  readonly kind: 'UNDEFINED-KEY';
  readonly module: 'i18n' | 'a11y';
  readonly key: string;
}

function checkUndefinedKeys(
  calls: readonly CallRecord[],
  messageIds: ReadonlySet<string>,
  a11yKeys: ReadonlySet<string>,
): UndefinedKeyFinding[] {
  const findings: UndefinedKeyFinding[] = [];
  for (const c of calls) {
    if (c.kind !== 'literal' || c.literal === undefined) continue;
    if (c.module === 'i18n' && !messageIds.has(c.literal)) {
      findings.push({ kind: 'UNDEFINED-KEY', module: 'i18n', key: c.literal });
    } else if (c.module === 'a11y' && !a11yKeys.has(c.literal)) {
      findings.push({ kind: 'UNDEFINED-KEY', module: 'a11y', key: c.literal });
    }
  }
  return findings;
}

interface DeadKeyFinding {
  readonly kind: 'DEAD-KEY' | 'STALE-EXEMPTION';
  readonly key: string;
}

function checkDeadKeys(
  messageIds: readonly string[],
  requested: ReadonlySet<string>,
  exempt: readonly string[],
): DeadKeyFinding[] {
  const exemptSet = new Set(exempt);
  const findings: DeadKeyFinding[] = [];
  for (const id of messageIds) {
    const isRequested = requested.has(id);
    if (exemptSet.has(id)) {
      if (isRequested) findings.push({ kind: 'STALE-EXEMPTION', key: id });
    } else if (!isRequested) {
      findings.push({ kind: 'DEAD-KEY', key: id });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Plural-category table.
// ---------------------------------------------------------------------------

const PLURAL_CATEGORIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  en: ['one', 'other'],
  fr: ['one', 'many', 'other'],
});

// ---------------------------------------------------------------------------
// Proxy field-set equality (FR-01, R7).
// ---------------------------------------------------------------------------

// battle.weather.banner WAS the one key authored through the plural seam (ADR-0263 D6, plan §1
// "DECISION (option B)"): its fr closure called `selectPlural('fr', p.turns, …)` and needed a real
// NUMBER for `p.turns`, so the generic Proxy loop below excluded it. bt-17 (named intentional change,
// BT17.1): the key is deleted with the 1v1 weather banner and NO French plural key remains in the
// product, so the exclusion set is EMPTY — every tf key now runs through the Proxy field-set loop.
// (Today the key still exists, so the loop feeds its fr closure a Proxy `turns`: whatever that
// does, the FR-01 outcome on it is not a bt-17 claim — the bt-17 RED in this file is PARITY-02's
// roster, which still lists ui/battleView.ts.)
const PLURAL_PARAM_KEYS: ReadonlySet<string> = new Set<string>([]);

function makeFieldTrackingProxy(family: string, accessed: Set<string>): Record<string, unknown> {
  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'string') accessed.add(prop);
        return `${family}::${String(prop)}`;
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

describe('catalogParity (M24 S7, ADR-0263 §5.3)', () => {
  it('m24s7 PARITY-01: I18N-26 — key-set parity, both directions, every registered locale', () => {
    const messageIds = parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8'));
    expect(messageIds.length, 'the MessageId belt must parse >100 entries').toBeGreaterThan(100);
    // ts-6b-9 (named intentional change): the catalogs are total over `MessageId | A11yKey`, so the
    // expected key set is the union of BOTH parsed unions (the a11y keys are plain strings and are
    // not MessageIds; they are reached dynamically through OVERLAY_A11Y[id].labelKey).
    const a11yIds = parseA11yKeyUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8'));
    expect(a11yIds.length, 'the A11yKey belt must parse the 17 a11y.* keys').toBe(17);
    expect(
      a11yIds.filter((k) => !startsWith(k, 'a11y.')),
      'every A11yKey is in the a11y.* namespace',
    ).toEqual([]);
    expect(
      a11yIds.filter((k) => messageIds.includes(k)),
      'A11yKey stays OUT of MessageId (no key in both unions)',
    ).toEqual([]);
    const allIds = [...messageIds, ...a11yIds];
    expect(
      allIds.length,
      'the MessageId + A11yKey belts must equal Object.keys(CATALOG_EN).length — a parser that ' +
        'stops early or double-counts a line diverges from the real catalog roster',
    ).toBe(Object.keys(CATALOG_EN as Record<string, unknown>).length);

    // WRONG IMPL KILLED: a registry that never widens past `{ en: CATALOG_EN }`.
    expect(
      Object.keys(CATALOGS as Record<string, unknown>).sort(),
      'the registry must be exactly [en, fr] — S7 ships catalog.fr.ts AND registers it',
    ).toEqual(['en', 'fr']);

    const catalogs = CATALOGS as unknown as Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >;
    const findings = checkKeyParity(allIds, catalogs);
    expect(findings, `key-parity findings: ${JSON.stringify(findings)}`).toEqual([]);
    // Stowaway teeth survive the widening: a key in NEITHER union is still an `extra` gap.
    const withStowaway = checkKeyParity(allIds, {
      en: { ...(catalogs.en as Record<string, unknown>), 'a11y.ghost.title': 'x' },
    });
    expect(
      withStowaway.filter((f) => f.direction === 'extra'),
      'an a11y.* key in neither union must be reported as extra',
    ).toEqual([{ kind: 'PARITY-GAP', locale: 'en', key: 'a11y.ghost.title', direction: 'extra' }]);
  });

  it('m24s7 PARITY-01: fixtures — proof-of-teeth for key-set parity + the union parser', () => {
    const ids = ['a.one', 'a.two', 'a.three'];

    // BAD: fr is missing one key — kills a checker that only walks the union, never the
    // catalog's own key set.
    const missing = checkKeyParity(ids, { fr: { 'a.one': 'x', 'a.two': 'y' } });
    expect(
      missing,
      'a catalog missing one MessageId must report exactly one missing PARITY-GAP',
    ).toEqual([{ kind: 'PARITY-GAP', locale: 'fr', key: 'a.three', direction: 'missing' }]);

    // BAD: fr carries a stowaway key not in the union — kills a checker that only walks the
    // union in ONE direction.
    const extra = checkKeyParity(ids, {
      fr: { 'a.one': 'x', 'a.two': 'y', 'a.three': 'z', 'legacy.old': 'w' },
    });
    expect(
      extra,
      'a stowaway catalog key not in MessageId must report exactly one extra PARITY-GAP',
    ).toEqual([{ kind: 'PARITY-GAP', locale: 'fr', key: 'legacy.old', direction: 'extra' }]);

    // BAD: an empty registry — kills a checker that treats "no locales" as vacuously OK.
    expect(
      checkKeyParity(ids, {}),
      'an empty registry must itself be a finding, never a vacuous pass',
    ).toEqual([{ kind: 'EMPTY-REGISTRY' }]);

    // GOOD: en-only, exact match — zero findings.
    expect(
      checkKeyParity(ids, { en: { 'a.one': 'x', 'a.two': 'y', 'a.three': 'z' } }),
      'an exact single-locale match must produce zero findings',
    ).toEqual([]);

    // Union parser: a decoy SECOND `export type MessageId =` block below the real one must
    // NEVER be parsed — kills a parser that keeps scanning past the first `;`.
    const twoBlocks = [
      'export type MessageId =',
      "  | 'real.one'",
      "  | 'real.two';",
      'export type MessageId =',
      "  | 'decoy.one';",
    ].join('\n');
    expect(
      parseMessageIdUnion(twoBlocks),
      'a second export type MessageId block must never be parsed — only the first counts',
    ).toEqual(['real.one', 'real.two']);

    // Union parser: a commented-out `| 'dead.x'` row inside the union body must not be parsed —
    // kills a parser that scans the RAW (non-comment-stripped) source.
    const withCommentedRow = [
      'export type MessageId =',
      "  | 'alive.one'",
      "  // | 'dead.x'",
      "  | 'alive.two';",
    ].join('\n');
    expect(
      parseMessageIdUnion(withCommentedRow),
      'a commented-out union member must never be parsed',
    ).toEqual(['alive.one', 'alive.two']);

    // ts-6b-9: the A11yKey parser reads ONLY its own union (never MessageId's rows) and ignores a
    // decoy second block / a commented row.
    const both = [
      'export type MessageId =',
      "  | 'real.one';",
      'export type A11yKey =',
      "  | 'a11y.one'",
      "  // | 'a11y.dead'",
      "  | 'a11y.two';",
      'export type A11yKey =',
      "  | 'a11y.decoy';",
    ].join('\n');
    expect(parseA11yKeyUnion(both), 'only the first A11yKey block, no MessageId rows').toEqual([
      'a11y.one',
      'a11y.two',
    ]);
    expect(parseMessageIdUnion(both), 'MessageId parse ignores the A11yKey rows').toEqual([
      'real.one',
    ]);
  });

  it('m24s7/21r-b PARITY-02: I18N-27 — import-binding resolution + the resolver roster + the main.ts and shell/feedback.ts keys per binding', () => {
    const census = computeCensus();
    const i18nRoster = census
      .filter((f) => f.bindings.some((b) => b.module === 'i18n'))
      .map((f) => f.file)
      .sort();
    // WRONG IMPL KILLED: a bare global `t(`/`tf(` text scan (never resolving import specifiers)
    // would either miss every file (bindings always empty) or over-match unrelated `t(` calls
    // (e.g. `total(`) — the exact 28-file roster below (21r-b added ui/careAction.ts and
    // ui/sessionModel.ts; 21r-b2 adds ui/claimModel.ts and ui/privacyBanner.ts; ctl-5 adds
    // ui/menuModel.ts; ctl-6c adds ui/screens/mainMenuScreen.ts; ctl-12 adds input/glyphs.ts and
    // ui/controlsModel.ts; ctl-12b adds ui/controlsView.ts, while the pure
    // ui/screens/optionsScreen.ts imports no resolver; ctl-13 adds ui/hintBar.ts and
    // ui/hintBarModel.ts; ctl-14 adds ui/helpModel.ts, while the pure ui/screens/helpScreen.ts
    // imports no resolver) is only reachable via real binding resolution.
    expect(i18nRoster, `resolver-importing roster: ${JSON.stringify(i18nRoster)}`).toEqual([
      'input/glyphs.ts',
      // gp-4 (named intentional change): the pad glyph of a button index resolves View, Menu, the
      // D-pad and the generic button name (`pad.*`).
      'input/padGlyphs.ts',
      'main.ts',
      // The account screens' owner: the export download's blocked line and the export-complete
      // announcement.
      'shell/account.ts',
      // The bug report's owner: the bundle download's blocked line.
      'shell/bugReport.ts',
      // The commands' owner: the care, shop and rename outcome lines, the party-full and
      // battle-refusal lines, and the conversation-ended lines.
      'shell/commands.ts',
      // The world interaction's owner: the world chip, its picker and sheet rows, and their words.
      'shell/interact.ts',
      // The own character's owner: the zone switch resolves its failure report and its zone cue.
      'shell/movement.ts',
      // The world notices' owner: the request line resolves its challenge and trade lines.
      'shell/notices.ts',
      // The screens' owner: the closed-trade toast and the two quest-completion lines.
      'shell/screens.ts',
      // The server link's owner: the guarded send resolves its disconnected line.
      'shell/session.ts',
      // bt-10 (named intentional change, BT10.6): the tactical client's ONE resolver importer; every
      // other tactics/*.ts module takes its text from it (tactics/strings.test.ts scans for that).
      'tactics/strings.ts',
      // bt-17 (named intentional change, BT17.1): 'ui/battleView.ts' leaves with the 1v1 view.
      'ui/boxView.ts',
      'ui/careAction.ts',
      'ui/claimModel.ts',
      'ui/claimView.ts',
      'ui/controlsModel.ts',
      'ui/controlsView.ts',
      'ui/dialogueView.ts',
      'ui/errorOverlayView.ts',
      'ui/evolutionNotice.ts',
      'ui/evolutionView.ts',
      'ui/healView.ts',
      'ui/helpModel.ts',
      'ui/helpView.ts',
      'ui/hintBar.ts',
      'ui/hintBarModel.ts',
      'ui/leaderboardView.ts',
      'ui/menuModel.ts',
      // The player tag and the name-with-tag join resolve through `identity.tag` /
      // `identity.taggedName`.
      'ui/playerTag.ts',
      'ui/privacyBanner.ts',
      'ui/privacyView.ts',
      // uif-16b (named intentional change): the one Profile frame resolves its title and Close row
      // (`menu.profile.title`, `privacy.close`); the three section files keep their rows.
      'ui/profileView.ts',
      'ui/pvpView.ts',
      'ui/questLogView.ts',
      'ui/raisingView.ts',
      // wr261127-b (named intentional change): the rename model resolves the empty-name stand-in
      // (`rename.unnamed`).
      'ui/renameModel.ts',
      'ui/renameView.ts',
      'ui/screens/mainMenuScreen.ts',
      'ui/sessionModel.ts',
      'ui/shopView.ts',
      // ts-3 (named intentional change, the Strangler rename): 'ui/tradeProposeView.ts' left with
      // the wizard; the session editor's view resolves its own rows, marks and prompts.
      'ui/tradeSessionView.ts',
      'ui/tradeView.ts',
    ]);

    const main = census.find((f) => f.file === 'main.ts');
    if (main === undefined) throw new Error('main.ts missing from the census walk');
    const feedback = census.find((f) => f.file === 'shell/feedback.ts');
    if (feedback === undefined) throw new Error('shell/feedback.ts missing from the census walk');
    const session = census.find((f) => f.file === 'shell/session.ts');
    if (session === undefined) throw new Error('shell/session.ts missing from the census walk');
    const notices = census.find((f) => f.file === 'shell/notices.ts');
    if (notices === undefined) throw new Error('shell/notices.ts missing from the census walk');
    const movement = census.find((f) => f.file === 'shell/movement.ts');
    if (movement === undefined) throw new Error('shell/movement.ts missing from the census walk');
    const account = census.find((f) => f.file === 'shell/account.ts');
    if (account === undefined) throw new Error('shell/account.ts missing from the census walk');
    const screens = census.find((f) => f.file === 'shell/screens.ts');
    if (screens === undefined) throw new Error('shell/screens.ts missing from the census walk');
    const interact = census.find((f) => f.file === 'shell/interact.ts');
    if (interact === undefined) throw new Error('shell/interact.ts missing from the census walk');
    const bugReport = census.find((f) => f.file === 'shell/bugReport.ts');
    if (bugReport === undefined) throw new Error('shell/bugReport.ts missing from the census walk');
    const commands = census.find((f) => f.file === 'shell/commands.ts');
    if (commands === undefined) throw new Error('shell/commands.ts missing from the census walk');
    // Each `t` binding is pinned on its own file: main.ts imports the resolver's `t` ALIASED to
    // `i18nT` (with `tf`), and shell/feedback.ts imports a11yCopy's `t` BARE. A scanner keyed on
    // the literal name `t` alone would miss the aliased binding, or read main.ts's `i18nT` calls as
    // a11y ones. The same-file shape (both `t` functions in one file) is fixture (j) of the next
    // test.
    const i18nLiteralKeys = new Set(
      main.calls
        .filter((c) => c.module === 'i18n' && c.kind === 'literal' && c.literal !== undefined)
        .map((c) => c.literal as string),
    );
    // 21r-b adds 9 literal-key call sites in main.ts: the frozen-link disconnected line (shop
    // onBuy/onSell, trade onAccept/onReject/onConfirm/onCancel, tradePropose onSubmit — one
    // literal key, many call sites), the rename-success line, the two shop-outcome lines, the
    // four trade-outcome lines, and the trade-propose "sent" line. pgcc-a then moved the
    // disconnected line into careAction.ts's core (only the core resolves it now, so it leaves this
    // set) and added the care success key, which main.ts's care adapter resolves.
    // ctl-7d (named intentional change, CTL7D.4): the two fixed shop-outcome lines
    // (`shop.feedback.purchased` / `.sold`) are deleted; dispatch's buy / sell cases resolve one of
    // the four `shop.feedback.{buy,sell}.{item,count}` lines from the formatter's result instead,
    // each through its own literal `tf` call.
    // ctl-10a (named intentional change, CTL10A.3): main.ts renders the world interaction chip and
    // the picker / sheet rows, so it gains 8 literal keys: `tf('interact.chip', …)`,
    // `tf('interact.choose', …)`, `tf('interact.entry', …)`, the three verbs through a literal
    // switch (`i18nT('interact.verb.talk')` etc.), `i18nT('interact.healer')` for a heal location's
    // name, and `i18nT('key.enter')` for an Enter / NumpadEnter A keycap. (`box.heal` leaves
    // boxView.ts, not main.ts, so nothing leaves this list.)
    // ctl-10b (named intentional change, CTL10B.1): main.ts also names a faced player's picker rows
    // and the Challenge confirm, so it gains 5 literal keys: `interact.verb.trade` and
    // `interact.verb.challenge` (the verb switch), `interact.confirm.challenge` (the question) and
    // the Yes / No rows of that confirm (`prompt.yes`, `prompt.no`, via `confirmRowLabel`).
    // ctl-12 (named intentional change, CTL12.5): `key.enter` leaves main.ts — the A keycap now reads
    // `glyph()` (input/glyphs.ts), whose named-key table resolves it.
    // ctl-13 (named intentional change, CTL13.1/CTL13.3): the Start / Select chip labels leave
    // main.ts (ui/hintBarModel.ts resolves every chip verb); main.ts gains `chrome.chip.ok` (A's
    // verb beside a picker), the request sheet's three rows and the two request lines.
    // qf-6 (named intentional change, QF6.2/QF6.4): main.ts gains 5 literal keys — the three
    // conversation-ended lines a refused advance shows (`dialogue.ended.{walkedAway,leftZone,
    // npcGone}`, through a literal switch) and the two quest-completion lines
    // (`quest.complete.{reward,done}`, each through its own literal `tf` call).
    // qf-15 (named intentional change, QF15.1): main.ts gains 1 literal key, the zone cue
    // `chrome.status.zoneEntered` (one literal `tf` call in `switchZone` after a real zone change).
    // bt-15 (named intentional change, BT15.1): the Challenge confirm is no longer Yes / No — it is
    // the party-size pick (`challengeLayout`: one `size-<n>` row per offered size, then No), so
    // `prompt.yes` LEAVES main.ts (the Options / Controls confirms that still show Yes resolve it in
    // their own modules) and `interact.challenge.size` JOINS it (one literal `tf` call naming each
    // size row, `{ n }`). `prompt.no` stays: the pick's last row is No.
    // uif-12 (named intentional change, UIF12.2): main.ts gains 1 literal key, `kit.sheet.close` —
    // the Close row every world picker / action sheet / request sheet now ends with, painted
    // through `closeRowLabel()` (the kit's existing word; no new catalog key).
    // ts-3 (named intentional change, plan "main.ts"): `tradePropose.feedback.sent` leaves with the
    // wizard (no success toast: the editor is the feedback); main.ts gains `notice.request.trades`
    // (the banner line when several trade requests collapse into one) and
    // `tradeSession.notice.closed` (the one "Trade closed." toast per batch).
    // lpw-9 (named intentional change, lpw-9.6): main.ts gains 1 literal key,
    // `chrome.status.privateHostNotice` (one literal `i18nT` call in `onReady`, the first join of a
    // private target whose host notice is still due).
    // `chrome.status.disconnected` is not in this list: the guarded send that resolves it is
    // shell/session.ts's, pinned on that file below.
    // `notice.request.{challenge,trade,trades}` are not in this list: the request line that resolves
    // them is shell/notices.ts's, pinned on that file below.
    // `chrome.status.{contentStale,zoneEntered}` are not in this list: the zone switch that
    // resolves them is shell/movement.ts's, pinned on that file below.
    // `chrome.status.exportBlocked` and `privacy.export.complete` are not in this list: the export
    // download and the export-complete announcement that resolve them are shell/account.ts's,
    // pinned on that file below.
    // `quest.complete.{done,reward}` and `tradeSession.notice.closed` are not in this list: the
    // quest-completion acknowledgement and the trade-session listener that resolve them are
    // shell/screens.ts's, pinned on that file below.
    // `chrome.status.bugBundleBlocked` is not in this list: the bundle download that resolves it is
    // shell/bugReport.ts's, pinned on that file below.
    // `chrome.chip.ok`, `interact.challenge.size`, `interact.chip`, `interact.healer`, the five
    // `interact.verb.*`, `kit.sheet.close`, `notice.sheet.{accept,decline,view}` and `prompt.no`
    // are not in this list: the world chip, its rows and their words that resolve them are
    // shell/interact.ts's, pinned on that file below. `interact.choose` is in both lists: the
    // world chip's text resolves it there, and `main()`'s prompt paint resolves it here for the
    // picker's accessible name.
    // `chrome.rename.updated`, `chrome.status.partyFull`, the three `dialogue.ended.*`,
    // `menu.disabled.inBattle`, `raising.feedback.cared` and the four
    // `shop.feedback.{buy,sell}.{item,count}` are not in this list: the commands that resolve them
    // are shell/commands.ts's, pinned on that file below.
    expect(Array.from(i18nLiteralKeys).sort(), 'main.ts i18n-bound literal keys').toEqual([
      // uif-16b (named intentional change, WF1-A10): 'chrome.status.privacyOverlayBusy' leaves
      // main.ts with `reportError('privacy-busy', …)` (Profile is one dialog).
      'chrome.status.privateHostNotice', // lpw-9: a friends server's once-per-server host notice
      'chrome.status.serverNewer', // the protocol mismatch line, the game must update
      'chrome.status.serverOlder', // the protocol mismatch line, the server must update
      'interact.choose', // ctl-10a: the world chip, a choice
      'interact.confirm.challenge', // ctl-10b: the Challenge confirm question
      'interact.entry', // ctl-10a: a picker / sheet row
      // ts-4.6: no `trade.feedback.*` line (no offer-based trade command settles in main.ts).
    ]);
    // main.ts resolves nothing through a11yCopy: the world region's name is the announcement
    // pump's, in shell/feedback.ts.
    expect(
      main.calls.filter((c) => c.module === 'a11y'),
      'main.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/feedback.ts resolves exactly the world region's name, through a11yCopy, and nothing
    // through the i18n resolver.
    expect(
      feedback.calls.filter((c) => c.module === 'i18n'),
      'shell/feedback.ts makes no i18n-bound call',
    ).toEqual([]);
    expect(
      feedback.calls.filter((c) => c.module === 'a11y'),
      'shell/feedback.ts resolves exactly the world region name, as a literal key',
    ).toEqual([{ module: 'a11y', orig: 't', kind: 'literal', literal: 'a11y.world.region' }]);
    // shell/session.ts resolves the guarded send's disconnected line and the world gate's lines,
    // through the i18n resolver's `t` and `tf`, and nothing through a11yCopy.
    // Named intentional change:+ the world gate view's and status line's keys, 7
    // `claim.gate.*` and 10 plain `world.gate.*` through `t`, `world.gate.{moved,refused}.body`
    // through `tf`. Compared as a sorted set of (kind, binding, key): a key may be resolved at more
    // than one call site and the source order is the implementation's.
    expect(
      Array.from(
        new Set(
          session.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/session.ts resolves exactly the disconnected line and the world gate lines, as literal keys',
    ).toEqual([
      'literal t claim.gate.notOwned.body',
      'literal t claim.gate.notOwned.title',
      'literal t claim.gate.signIn.desc',
      'literal t claim.gate.signIn.title',
      'literal t claim.gate.stays',
      'literal t claim.gate.store.desc',
      'literal t claim.gate.store.title',
      'literal t world.gate.again.desc',
      'literal t world.gate.again.row',
      'literal t world.gate.check.title',
      'literal t world.gate.failed.body',
      'literal t world.gate.moved.title',
      'literal t world.gate.retry.desc',
      'literal t world.gate.retry.row',
      'literal t world.gate.signIn.body',
      'literal t world.gate.signIn.row',
      'literal t world.gate.unreachable.body',
      'literal tf chrome.status.disconnected',
      'literal tf world.gate.moved.body',
      'literal tf world.gate.refused.body',
    ]);
    expect(
      session.calls.filter((c) => c.module === 'a11y'),
      'shell/session.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/notices.ts resolves the request line's three keys through the i18n resolver's `tf`, and
    // nothing through a11yCopy. Compared as a sorted set of (kind, binding, key).
    expect(
      Array.from(
        new Set(
          notices.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/notices.ts resolves exactly the request line keys, as literal keys',
    ).toEqual([
      'literal tf notice.request.challenge',
      'literal tf notice.request.trade',
      'literal tf notice.request.trades',
    ]);
    expect(
      notices.calls.filter((c) => c.module === 'a11y'),
      'shell/notices.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/movement.ts resolves the zone switch's two keys, the failure report through the i18n
    // resolver's `t` (bound as `i18nT`) and the zone cue through its `tf`, and nothing through
    // a11yCopy. Compared as a sorted set of (kind, binding, key).
    expect(
      Array.from(
        new Set(
          movement.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/movement.ts resolves exactly the zone switch keys, as literal keys',
    ).toEqual(['literal t chrome.status.contentStale', 'literal tf chrome.status.zoneEntered']);
    expect(
      movement.calls.filter((c) => c.module === 'a11y'),
      'shell/movement.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/account.ts resolves the export download's blocked line through the i18n resolver's `t`
    // (bound as `i18nT`) and the export-complete announcement through its `tf`, and nothing through
    // a11yCopy. Compared as a sorted set of (kind, binding, key).
    expect(
      Array.from(
        new Set(
          account.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/account.ts resolves exactly the export keys, as literal keys',
    ).toEqual(['literal t chrome.status.exportBlocked', 'literal tf privacy.export.complete']);
    expect(
      account.calls.filter((c) => c.module === 'a11y'),
      'shell/account.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/screens.ts resolves the closed-trade toast through the i18n resolver's `t` (bound as
    // `i18nT`) and the two quest-completion lines through its `tf`, and nothing through a11yCopy.
    // Compared as a sorted set of (kind, binding, key).
    expect(
      Array.from(
        new Set(
          screens.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/screens.ts resolves exactly the closed-trade and quest-completion keys, as literal keys',
    ).toEqual([
      'literal t tradeSession.notice.closed',
      'literal tf quest.complete.done',
      'literal tf quest.complete.reward',
    ]);
    expect(
      screens.calls.filter((c) => c.module === 'a11y'),
      'shell/screens.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/interact.ts resolves the world chip, its picker and sheet rows and their words through
    // the i18n resolver's `t` (bound as `i18nT`) and its `tf`, and nothing through a11yCopy.
    // Compared as a sorted set of (kind, binding, key).
    expect(
      Array.from(
        new Set(
          interact.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/interact.ts resolves exactly the world interaction keys, as literal keys',
    ).toEqual([
      'literal t chrome.chip.ok',
      'literal t interact.healer',
      'literal t interact.verb.challenge',
      'literal t interact.verb.heal',
      'literal t interact.verb.shop',
      'literal t interact.verb.talk',
      'literal t interact.verb.trade',
      'literal t kit.sheet.close',
      'literal t notice.sheet.accept',
      'literal t notice.sheet.decline',
      'literal t notice.sheet.view',
      'literal t prompt.no',
      'literal tf interact.challenge.size',
      'literal tf interact.chip',
      'literal tf interact.choose',
    ]);
    expect(
      interact.calls.filter((c) => c.module === 'a11y'),
      'shell/interact.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/bugReport.ts resolves the bundle download's blocked line through the i18n resolver's
    // `t` (bound as `i18nT`), and nothing through a11yCopy. Compared as a sorted set of (kind,
    // binding, key).
    expect(
      Array.from(
        new Set(
          bugReport.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/bugReport.ts resolves exactly the bundle download key, as a literal key',
    ).toEqual(['literal t chrome.status.bugBundleBlocked']);
    expect(
      bugReport.calls.filter((c) => c.module === 'a11y'),
      'shell/bugReport.ts makes no a11y-bound call',
    ).toEqual([]);
    // shell/commands.ts resolves the command outcome lines through the i18n resolver's `t` (bound
    // as `i18nT`) and its `tf`, and nothing through a11yCopy. Compared as a sorted set of (kind,
    // binding, key).
    expect(
      Array.from(
        new Set(
          commands.calls
            .filter((c) => c.module === 'i18n')
            .map((c) => `${c.kind} ${c.orig} ${String(c.literal)}`),
        ),
      ).sort(),
      'shell/commands.ts resolves exactly the command outcome keys, as literal keys',
    ).toEqual([
      'literal t chrome.rename.updated',
      'literal t chrome.status.partyFull',
      'literal t dialogue.ended.leftZone',
      'literal t dialogue.ended.npcGone',
      'literal t dialogue.ended.walkedAway',
      'literal t menu.disabled.inBattle',
      'literal t raising.feedback.cared',
      'literal tf shop.feedback.buy.count',
      'literal tf shop.feedback.buy.item',
      'literal tf shop.feedback.sell.count',
      'literal tf shop.feedback.sell.item',
    ]);
    expect(
      commands.calls.filter((c) => c.module === 'a11y'),
      'shell/commands.ts makes no a11y-bound call',
    ).toEqual([]);
    // The union of the literal keys the seven files resolve, per binding, is a fixed list written
    // out here (never computed from one of the files): main.ts's i18n list above plus
    // shell/session.ts's, shell/notices.ts's, shell/movement.ts's, shell/account.ts's and
    // shell/screens.ts's keys, and `a11y.world.region`, whichever of the seven files resolves a
    // key. A key that leaves main.ts
    // for one of the shell modules keeps the union; a key that is dropped on the way shrinks it.
    // The spread also takes shell/interact.ts, the eighth file; its keys are not main.ts's.
    // And shell/bugReport.ts, the ninth: its one key left main.ts's list, so the union keeps it.
    // And shell/commands.ts, the tenth: its eleven keys are not main.ts's; the union has them.
    const unionOfLiteralKeys = (module: 'i18n' | 'a11y'): string[] =>
      Array.from(
        new Set(
          [
            ...main.calls,
            ...feedback.calls,
            ...session.calls,
            ...notices.calls,
            ...movement.calls,
            ...account.calls,
            ...screens.calls,
            ...interact.calls,
            ...bugReport.calls,
            ...commands.calls,
          ]
            .filter((c) => c.module === module && c.kind === 'literal' && c.literal !== undefined)
            .map((c) => c.literal as string),
        ),
      ).sort();
    expect(
      unionOfLiteralKeys('i18n'),
      'the i18n keys main.ts, shell/feedback.ts, shell/session.ts, shell/notices.ts, shell/movement.ts, shell/account.ts and shell/screens.ts resolve together',
    ).toEqual([
      // Named intentional change:+ the 19 keys shell/session.ts's world gate resolves
      // (7 `claim.gate.*`, 12 `world.gate.*`).
      'chrome.chip.ok',
      'chrome.rename.updated',
      'chrome.status.bugBundleBlocked',
      'chrome.status.contentStale',
      'chrome.status.disconnected',
      'chrome.status.exportBlocked',
      'chrome.status.partyFull',
      'chrome.status.privateHostNotice',
      'chrome.status.serverNewer',
      'chrome.status.serverOlder',
      'chrome.status.zoneEntered',
      'claim.gate.notOwned.body',
      'claim.gate.notOwned.title',
      'claim.gate.signIn.desc',
      'claim.gate.signIn.title',
      'claim.gate.stays',
      'claim.gate.store.desc',
      'claim.gate.store.title',
      'dialogue.ended.leftZone',
      'dialogue.ended.npcGone',
      'dialogue.ended.walkedAway',
      'interact.challenge.size',
      'interact.chip',
      'interact.choose',
      'interact.confirm.challenge',
      'interact.entry',
      'interact.healer',
      'interact.verb.challenge',
      'interact.verb.heal',
      'interact.verb.shop',
      'interact.verb.talk',
      'interact.verb.trade',
      'kit.sheet.close',
      'menu.disabled.inBattle',
      'notice.request.challenge',
      'notice.request.trade',
      'notice.request.trades',
      'notice.sheet.accept',
      'notice.sheet.decline',
      'notice.sheet.view',
      'privacy.export.complete',
      'prompt.no',
      'quest.complete.done',
      'quest.complete.reward',
      'raising.feedback.cared',
      'shop.feedback.buy.count',
      'shop.feedback.buy.item',
      'shop.feedback.sell.count',
      'shop.feedback.sell.item',
      'tradeSession.notice.closed',
      'world.gate.again.desc',
      'world.gate.again.row',
      'world.gate.check.title',
      'world.gate.failed.body',
      'world.gate.moved.body',
      'world.gate.moved.title',
      'world.gate.refused.body',
      'world.gate.retry.desc',
      'world.gate.retry.row',
      'world.gate.signIn.body',
      'world.gate.signIn.row',
      'world.gate.unreachable.body',
    ]);
    expect(
      unionOfLiteralKeys('a11y'),
      'the a11y keys main.ts, shell/feedback.ts, shell/session.ts, shell/notices.ts, shell/movement.ts, shell/account.ts and shell/screens.ts resolve together',
    ).toEqual(['a11y.world.region']);

    // I18N-27 over the LIVE tree: every resolver-bound call's first argument is a literal.
    // WRONG IMPL KILLED (the verifier's own mutant): a roster + main.ts-only assertion lets a call
    // site swap `t('claim.privacyButton')` for a backtick key while a SECOND literal requester of
    // the same key survives — DEAD-KEY never fires, UNDEFINED-KEY never fires, and the whole
    // §5.3 gate stayed green over 3368 tests. The census must be asked directly.
    const dynamicSites = census.flatMap((f) =>
      f.calls.filter((c) => c.kind === 'dynamic').map((c) => `${f.file}:${c.module}.${c.orig}`),
    );
    expect(
      dynamicSites.filter((s) => endsWith(s, ':i18n.t') || endsWith(s, ':i18n.tf')),
      `DYNAMIC-KEY findings over the live tree (i18n binding): ${JSON.stringify(dynamicSites)}`,
    ).toEqual([]);
    // The a11y binding is M23's `t(key: string)` seam, and two of its sites are REGISTRY-DRIVEN by
    // design (`OVERLAY_A11Y[id].labelKey`) — a finding, never a skip: the roster below is
    // exact, so a THIRD dynamic a11y site (or a resolver-bound one) is a loud red, not a pass.
    expect(
      dynamicSites.filter((s) => endsWith(s, ':a11y.t')).sort(),
      'the only dynamic a11y.t sites are the two M23 registry lookups — exact roster',
    ).toEqual(['ui/announcements.ts:a11y.t', 'ui/overlayA11y.ts:a11y.t']);
    const literalTotal = census.reduce(
      (n, f) => n + f.calls.filter((c) => c.kind === 'literal').length,
      0,
    );
    expect(
      literalTotal,
      'anti-vacuity: the live census must classify well over 100 literal call sites',
    ).toBeGreaterThan(100);
  });

  it('m24s7 PARITY-02: fixtures — proof-of-teeth for DYNAMIC-KEY detection + binding resolution', () => {
    // (a) a11y binding, backtick WITH interpolation -> DYNAMIC-KEY.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture IS source text, not a template
    const a = censusOfSource("import { t } from '../a11yCopy';\nt(`a11y.${x}`);");
    expect(a.calls, '(a) a template literal with interpolation must be DYNAMIC-KEY').toEqual([
      { module: 'a11y', orig: 't', kind: 'dynamic', literal: undefined },
    ]);

    // (b) i18n binding, backtick WITHOUT interpolation -> still DYNAMIC-KEY (ANY backtick).
    const b = censusOfSource("import { t } from './i18n/resolver';\nt(`box.title`);");
    expect(
      b.calls,
      '(b) a plain (non-interpolated) template literal must STILL be DYNAMIC-KEY — kills a ' +
        'checker that only flags backticks carrying a dollar-brace placeholder',
    ).toEqual([{ module: 'i18n', orig: 't', kind: 'dynamic', literal: undefined }]);

    // (c) identifier first argument (`as const` variable) -> DYNAMIC-KEY.
    const c = censusOfSource(
      "import { tf } from './i18n/resolver';\nconst k = 'a11y.x' as const;\ntf(k, {});",
    );
    expect(c.calls, '(c) an identifier first argument must be DYNAMIC-KEY').toEqual([
      { module: 'i18n', orig: 'tf', kind: 'dynamic', literal: undefined },
    ]);

    // (d) string concatenation -> DYNAMIC-KEY (R5 safe direction).
    const d = censusOfSource("import { t } from './i18n/resolver';\nt('shop.' + x);");
    expect(
      d.calls,
      "(d) 'shop.' + x concatenation must be DYNAMIC-KEY, never a false LITERAL",
    ).toEqual([{ module: 'i18n', orig: 't', kind: 'dynamic', literal: undefined }]);

    // (e) ternary BETWEEN TWO CALLS (not two keys) — each call is independently literal, so this
    // also proves the scanner does not conflate the ternary's outer shape with either call.
    const e = censusOfSource(
      "import { t } from './i18n/resolver';\nconst s = cond ? t('a.one') : t('a.two');",
    );
    expect(e.calls, '(e) a ternary between two literal calls yields two literal findings').toEqual([
      { module: 'i18n', orig: 't', kind: 'literal', literal: 'a.one' },
      { module: 'i18n', orig: 't', kind: 'literal', literal: 'a.two' },
    ]);

    // (f) GOOD: dynamic PARAMS beside a literal KEY stay literal — only the key is classified.
    const f = censusOfSource(
      "import { tf } from './i18n/resolver';\ntf('leaderboard.row', {...vm});",
    );
    expect(f.calls, '(f) dynamic params must never taint a literal key').toEqual([
      { module: 'i18n', orig: 'tf', kind: 'literal', literal: 'leaderboard.row' },
    ]);

    // (g) decoy: an apostrophe INSIDE a double-quoted string must not desynchronise the sq/dq
    // state machine into reading the "t(" that follows it as a real call.
    const g = censusOfSource("import { t } from './i18n/resolver';\nconst s = \"isn't(x)\";");
    expect(g.calls, '(g) apostrophe-inside-dq must not produce a phantom call').toEqual([]);

    // (h) decoy: a `.`-receiver call is not the binding (accepted limit, X2).
    const h = censusOfSource(
      "import { t } from './i18n/resolver';\nconst obj = { t: (k: string) => k };\nobj.t('a11y.x');",
    );
    expect(h.calls, '(h) a `.`-receiver call must never be counted').toEqual([]);

    // (i) decoy: word-boundary protection against substring false-positives.
    const i = censusOfSource(
      "import { t } from './i18n/resolver';\nconst total = 5;\nconst at = 1;\nconst wait = 2;\n",
    );
    expect(i.calls, "(i) total(/at(/wait( must never match the localName 't'").toEqual([]);

    // (j) the dual-import shape: bare a11y `t` + aliased i18n `i18nT`/`tf`, multi-line list, in one
    // file. No live file imports both `t` functions, so this fixture carries the same-file proof.
    const j = censusOfSource(
      [
        "import { t } from '../a11yCopy';",
        'import {',
        '  CATALOGS,',
        '  t as i18nT,',
        '  tf,',
        "} from './i18n/resolver';",
        "i18nT('chrome.help.title');",
        "t('a11y.world.region');",
        "tf('leaderboard.row', { rating: 1, wins: 0, losses: 0 });",
      ].join('\n'),
    );
    expect(
      j.bindings.slice().sort((x, y) => x.local.localeCompare(y.local)),
      '(j) the dual-import fixture must resolve THREE distinct bindings',
    ).toEqual([
      { local: 'i18nT', module: 'i18n', orig: 't' },
      { local: 't', module: 'a11y', orig: 't' },
      { local: 'tf', module: 'i18n', orig: 'tf' },
    ]);
    expect(j.calls.length, '(j) all three planted calls must be found as LITERAL').toBe(3);
    expect(
      j.calls.every((call) => call.kind === 'literal'),
      '(j) every planted call in the dual-import fixture is a literal',
    ).toBe(true);
    // Each call is credited to the import it calls through: a census that tags every call of a
    // two-import file with one module fails here.
    expect(
      j.calls.map((call) => [call.module, call.orig, call.literal]).sort(),
      '(j) each planted call is credited to its own binding`s module',
    ).toEqual(
      [
        ['a11y', 't', 'a11y.world.region'],
        ['i18n', 't', 'chrome.help.title'],
        ['i18n', 'tf', 'leaderboard.row'],
      ].sort(),
    );

    // (k) a file with NO resolver/a11y import produces zero census entries even though its raw
    // text contains `t('x')` — the census never falls back to a bare-global scan.
    const k = censusOfSource("t('x');");
    expect(k.bindings, '(k) no-import file must resolve zero bindings').toEqual([]);
    expect(k.calls, '(k) no-import file must produce zero calls').toEqual([]);

    // (l) `import type { t } from …` is a type-only declaration — it establishes NO runtime
    // binding, so the literal `t('shop.title')` text below it is never scanned.
    const l = censusOfSource("import type { t } from './i18n/resolver';\nt('shop.title');");
    expect(l.bindings, '(l) a type-only import must resolve zero bindings').toEqual([]);
    expect(l.calls, '(l) a type-only import must leave the following calls unscanned').toEqual([]);

    // (m) the walk the live census runs, over a tree two directories deep.
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-parity-walk-'));
    try {
      mkdirSync(path.join(root, 'one', 'two'), { recursive: true });
      writeFileSync(path.join(root, 'top.ts'), '');
      writeFileSync(path.join(root, 'one', 'middle.ts'), '');
      writeFileSync(path.join(root, 'one', 'two', 'deep.ts'), '');
      writeFileSync(path.join(root, 'one', 'two', 'deep.test.ts'), '');
      const files: string[] = [];
      walkClientSrc(root, '', files);
      expect(
        files.sort(),
        '(m) every non-test .ts file at every depth, by relative path — kills a walk that stays ' +
          'in the top directory, one that descends a single level, and one that returns test files',
      ).toEqual(['one/middle.ts', 'one/two/deep.ts', 'top.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('m24s7 PARITY-03: I18N-27 — UNDEFINED-KEY is per-binding (i18n vs. a11y), live tree is clean', () => {
    const messageIds = new Set(parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8')));
    const a11yKeys = new Set(Object.keys(a11yCopy));
    const census = computeCensus();
    const allCalls: CallRecord[] = [];
    for (const f of census) allCalls.push(...f.calls);
    const findings = checkUndefinedKeys(allCalls, messageIds, a11yKeys);
    expect(findings, `live-tree UNDEFINED-KEY findings: ${JSON.stringify(findings)}`).toEqual([]);
  });

  it('m24s7 PARITY-03: fixtures — proof-of-teeth for UNDEFINED-KEY, one finding per fixture', () => {
    const messageIds = new Set(parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8')));
    const a11yKeys = new Set(Object.keys(a11yCopy));

    // t('shop.notAKey') — i18n binding, not a MessageId.
    const f1 = censusOfSource("import { t } from './i18n/resolver';\nt('shop.notAKey');");
    expect(
      checkUndefinedKeys(f1.calls, messageIds, a11yKeys),
      "t('shop.notAKey') must produce exactly one UNDEFINED-KEY",
    ).toEqual([{ kind: 'UNDEFINED-KEY', module: 'i18n', key: 'shop.notAKey' }]);

    // a11y t('a11y.nope') — a11y binding, not an a11yCopy key.
    const f2 = censusOfSource("import { t } from '../a11yCopy';\nt('a11y.nope');");
    expect(
      checkUndefinedKeys(f2.calls, messageIds, a11yKeys),
      "a11y t('a11y.nope') must produce exactly one UNDEFINED-KEY",
    ).toEqual([{ kind: 'UNDEFINED-KEY', module: 'a11y', key: 'a11y.nope' }]);

    // i18nT('a11y.world.region') — the key is an a11y key (ts-6b-9: it now lives in the catalogs
    // too, as an `A11yKey`, not a `MessageId`), and this call is the i18n binding checked against the
    // MessageId set — proves per-binding checking, not "known anywhere across both catalogs".
    const f3 = censusOfSource(
      "import { t as i18nT } from './i18n/resolver';\ni18nT('a11y.world.region');",
    );
    expect(
      checkUndefinedKeys(f3.calls, messageIds, a11yKeys),
      "i18nT('a11y.world.region') must be UNDEFINED-KEY against the i18n set even though the " +
        'key is a real a11yCopy key',
    ).toEqual([{ kind: 'UNDEFINED-KEY', module: 'i18n', key: 'a11y.world.region' }]);

    // `${t('shop.notAKey')}` — R1: the call INSIDE the interpolation must be found and classified.
    // The fixture IS source text, not a template: the placeholder is spliced from two pieces so no
    // single literal carries a dollar-brace (biome noTemplateCurlyInString).
    const f4 = censusOfSource(
      `import { t } from './i18n/resolver';\nconst s = \`$` + `{t('shop.notAKey')}\`;`,
    );
    expect(
      f4.calls,
      'the call inside the dollar-brace interpolation must be found as a literal call',
    ).toEqual([{ module: 'i18n', orig: 't', kind: 'literal', literal: 'shop.notAKey' }]);
    expect(
      checkUndefinedKeys(f4.calls, messageIds, a11yKeys),
      'a call planted inside a template interpolation must still produce exactly one UNDEFINED-KEY',
    ).toEqual([{ kind: 'UNDEFINED-KEY', module: 'i18n', key: 'shop.notAKey' }]);

    // t?.('a11y.nope') — R2: the optional-call operator must be recognised as a call.
    const f5 = censusOfSource("import { t } from '../a11yCopy';\nt?.('a11y.nope');");
    expect(
      checkUndefinedKeys(f5.calls, messageIds, a11yKeys),
      "t?.('a11y.nope') must be recognised as a call and produce exactly one UNDEFINED-KEY",
    ).toEqual([{ kind: 'UNDEFINED-KEY', module: 'a11y', key: 'a11y.nope' }]);
  });

  it('m24s7 PARITY-04: I18N-28 — DEAD-KEY over the live tree; the exemption roster is exactly [] (ctl-7a deleted chrome.helpHint)', () => {
    const messageIds = parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8'));
    const census = computeCensus();
    const requested = new Set<string>();
    for (const f of census) {
      for (const c of f.calls) {
        if (c.module === 'i18n' && c.kind === 'literal' && c.literal !== undefined) {
          requested.add(c.literal);
        }
      }
    }
    // WRONG IMPL KILLED: a hand-widened exemption roster ({'shop.title', …}) would silently mask
    // real DEAD-KEY findings — pin the roster EXACTLY (empty since ctl-7a).
    expect(DEAD_KEY_EXEMPT, 'the DEAD-KEY exemption roster must be empty').toEqual([]);
    const findings = checkDeadKeys(messageIds, requested, DEAD_KEY_EXEMPT);
    expect(findings, `live-tree DEAD-KEY findings: ${JSON.stringify(findings)}`).toEqual([]);
  });

  it('m24s7 PARITY-04: fixtures — proof-of-teeth for DEAD-KEY and STALE-EXEMPTION', () => {
    const ids = ['a.one', 'a.two', 'chrome.helpHint'];

    // BAD: 'a.two' has zero requesters — kills a checker that only walks REQUESTED keys forward
    // (a set-difference the other direction) instead of walking the full MessageId roster.
    const dead = checkDeadKeys(ids, new Set(['a.one']), ['chrome.helpHint']);
    expect(dead, "'a.two' with zero call sites must produce exactly one DEAD-KEY").toEqual([
      { kind: 'DEAD-KEY', key: 'a.two' },
    ]);

    // BAD: 'legacy.old' dead — same shape, a distinct key name (ledger's named fixture).
    const legacyDead = checkDeadKeys(['legacy.old', 'a.one'], new Set(['a.one']), []);
    expect(
      legacyDead,
      "'legacy.old' with zero call sites must produce exactly one DEAD-KEY",
    ).toEqual([{ kind: 'DEAD-KEY', key: 'legacy.old' }]);

    // BAD: chrome.helpHint IS requested despite being the exemption — a real requester means the
    // exemption itself is now stale and must be flagged, not silently accepted.
    const stale = checkDeadKeys(ids, new Set(['a.one', 'a.two', 'chrome.helpHint']), [
      'chrome.helpHint',
    ]);
    expect(stale, 'a requested exempt key must produce exactly one STALE-EXEMPTION').toEqual([
      { kind: 'STALE-EXEMPTION', key: 'chrome.helpHint' },
    ]);

    // GOOD: every non-exempt key requested, the exempt key never requested — zero findings.
    expect(
      checkDeadKeys(ids, new Set(['a.one', 'a.two']), ['chrome.helpHint']),
      'full coverage plus an unrequested exemption must produce zero findings',
    ).toEqual([]);
  });

  it('m24s7 PLURAL-01: per-locale Intl.PluralRules category set matches the registry', () => {
    // WRONG IMPL KILLED: a table whose key set never widens to match the registry.
    expect(
      Object.keys(PLURAL_CATEGORIES).sort(),
      "the plural-category table's locale set must equal Object.keys(CATALOGS)",
    ).toEqual(Object.keys(CATALOGS as Record<string, unknown>).sort());

    for (const locale of Object.keys(PLURAL_CATEGORIES)) {
      const supported = Intl.PluralRules.supportedLocalesOf([locale]);
      expect(supported.length, `Intl must have plural data for '${locale}'`).toBeGreaterThan(0);
      const actual = Array.from(
        new Intl.PluralRules(locale).resolvedOptions().pluralCategories,
      ).sort();
      const expected = [...PLURAL_CATEGORIES[locale]].sort();
      expect(actual, `'${locale}' plural categories`).toEqual(expected);
    }
  });

  describe('catalogFr (the fr runtime proof — CATALOGS.fr, S7)', () => {
    it("m24s7/21r-b FR-01: every fr closure reads exactly en's param fields, interpolates each, and >=100/178 values differ from en", () => {
      const en = CATALOG_EN as Record<string, unknown>;
      const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
      // WRONG IMPL KILLED: CATALOGS.fr undefined (unregistered / missing catalog.fr.ts).
      // A plain property read below would throw with a less legible message; this assertion
      // fails cleanly instead.
      expect(
        fr,
        'CATALOGS.fr must be defined once S7 ships catalog.fr.ts and registers it',
      ).not.toBe(undefined);
      const safeFr = fr as Record<string, unknown>;
      expect(Object.isFrozen(safeFr), 'CATALOG_FR must be Object.freeze()d').toBe(true);

      let differCount = 0;
      let checked = 0;
      // ASSUMPTION (R7, stated per plan §8): every en closure today is BRANCH-FREE — one
      // unconditional template literal per key. FR-02 below is the real backstop for the one
      // plural key this slice adds (battle.weather.banner), where that assumption does not hold.
      for (const key of Object.keys(en)) {
        checked += 1;
        const enValue = en[key];
        const frValue = safeFr[key];
        if (typeof enValue === 'function') {
          expect(typeof frValue, `'${key}' must be a closure in fr too (en is one)`).toBe(
            'function',
          );
          const enFn = enValue as (p: unknown) => string;
          const frFn = frValue as (p: unknown) => string;
          if (PLURAL_PARAM_KEYS.has(key)) {
            // Concrete params (real number for `turns`), not a sentinel proxy — see the
            // PLURAL_PARAM_KEYS comment above. FR-02 is the deep proof for this key; here we only
            // need a crash-free string output to fold into the >=100/112 differ tally.
            const sampleParams = { label: 'Sample', turns: 3 };
            const outputEn = enFn(sampleParams as never);
            const outputFr = frFn(sampleParams as never);
            expect(typeof outputFr, `'${key}' must return a string`).toBe('string');
            if (outputEn !== outputFr) differCount += 1;
            continue;
          }
          let lastEnOutput = '';
          let lastFrOutput = '';
          for (const family of ['SENTINEL_A', 'SENTINEL_B']) {
            const accessedEn = new Set<string>();
            const outputEn = enFn(makeFieldTrackingProxy(family, accessedEn));
            expect(
              accessedEn.size,
              `'${key}' en closure must read >=1 param field`,
            ).toBeGreaterThan(0);
            const accessedFr = new Set<string>();
            const outputFr = frFn(makeFieldTrackingProxy(family, accessedFr));
            expect(
              setsEqual(accessedEn, accessedFr),
              `'${key}' fr closure must read EXACTLY en's param field set (en: ` +
                `${Array.from(accessedEn).sort().join(',')}; fr: ${Array.from(accessedFr).sort().join(',')})` +
                ` under sentinel family '${family}' — this kills a closure that drops or adds a field`,
            ).toBe(true);
            for (const field of accessedEn) {
              expect(
                outputFr.includes(`${family}::${field}`),
                `'${key}' fr closure accessed '${field}' but never interpolated it into its ` +
                  `output — this kills a closure that reads a field only to discard it`,
              ).toBe(true);
            }
            lastEnOutput = outputEn;
            lastFrOutput = outputFr;
          }
          if (lastEnOutput !== lastFrOutput) differCount += 1;
        } else {
          expect(typeof frValue, `'${key}' must be a plain string in fr too (en is one)`).toBe(
            'string',
          );
          if (frValue !== enValue) differCount += 1;
        }
      }
      expect(
        checked,
        // 21r-b grew the roster from 118 to 133 keys and 21r-b2 grows it to 178 — the threshold
        // below (>=100) is intentionally UNCHANGED: it is a lower bound that only gets easier to
        // clear as the roster grows, never weakened.
        'anti-vacuity: the full 178-entry en catalog must have been walked',
      ).toBeGreaterThan(100);
      expect(
        differCount,
        `only ${differCount}/${checked} fr values differ from en — at least 100 of ${checked} must differ`,
      ).toBeGreaterThanOrEqual(100);
    });

    // bt-17 (named intentional change, BT17.1 / BT17.2): 'm24s7 FR-02: battle.weather.banner
    // selects French plural forms (0≡1, 1≠2, 1e6 -> many)' is deleted with the key — no French
    // plural key remains in the product. Survivors: ui/i18n/plural.test.ts's `selectPlural` cases
    // (the seam itself; named in memory/projects/monster-realm-bt-17-deletions.md).

    it("m24s7 FR-03: box.hint quotes its own locale's box.sheet.move (the Monsters sheet's Move row); setLocale(fr) redirects t()", () => {
      // qf-8 (named intentional change, QF8.1): the quoted control was the Box card's "To Party"
      // button (`box.card.toParty`), retired with the button; the hint now names the Monsters
      // sheet's Move row, so it must quote THAT label, in its own locale.
      try {
        setLocale('fr');
        expect(currentLocale(), 'currentLocale() must reflect the switch').toBe('fr');
        const fr = CATALOGS.fr as unknown as Record<string, unknown>;
        const en = CATALOG_EN as Record<string, unknown>;
        const boxHint = fr['box.hint'] as string;
        const move = fr['box.sheet.move'] as string;
        expect(typeof move, "fixture: fr's box.sheet.move is a plain string").toBe('string');
        expect(move, 'fixture: the French Move label is a translation').not.toBe(
          en['box.sheet.move'],
        );
        expect(
          boxHint.indexOf(move) !== -1,
          "fr's box.hint must quote fr's OWN box.sheet.move verbatim, never the English string",
        ).toBe(true);
        expect(
          boxHint.indexOf(en['box.sheet.move'] as string),
          "fr's box.hint must not quote the English Move label",
        ).toBe(-1);
        expect(
          t('chrome.help.title' as never),
          't() must read CATALOGS.fr once the locale is switched — a resolver that caches the ' +
            'first-read catalog would still return the en value here',
        ).toBe(fr['chrome.help.title']);
      } finally {
        setLocale('en');
      }
    });

    it('21r-b FR-04: every one of the 8 surviving 21r-b keys has a CATALOG_FR value strictly different from CATALOG_EN, and the retired tradePropose.feedback.sent and the four trade.feedback.* lines are in neither catalog (kills an untranslated copy-through, red-team S3)', () => {
      // The aggregate FR-01 tally (>=100/133 differ) can pass even while ONE specific key was
      // copy-pasted from en into fr — this test names each of the 21r-b keys individually so a
      // single untranslated copy-through (e.g. 'chrome.rename.updated': 'Name updated!' left
      // unchanged in catalog.fr.ts) fails BY NAME, not just a lowered aggregate count.
      // `shop.feedback.{purchased,sold}` are not catalog ids: CTL7D-4-CATALOG-BYTES below pins the
      // exact en and fr bytes of the four `shop.feedback.{buy,sell}.{item,count}` lines instead.
      const NEW_KEYS_21R_B: readonly string[] = [
        'chrome.feedback.disconnected',
        'chrome.rename.updated',
        'chrome.session.expired.title',
        'chrome.session.expired.body',
        'chrome.session.unreachable.title',
        'chrome.session.unreachable.body',
        'chrome.session.continue',
        'chrome.session.confirmPrompt',
      ];
      expect(NEW_KEYS_21R_B.length, 'ANTI-VACUITY: the 21r-b keys that are still catalog ids').toBe(
        8,
      );
      /** The 21r-b keys no catalog carries: the wizard's "sent" line (ts-3) and the four
       *  offer-based trade outcome lines (ts-4.6). */
      const RETIRED_21R_B: readonly string[] = [
        'tradePropose.feedback.sent',
        'trade.feedback.accepted',
        'trade.feedback.rejected',
        'trade.feedback.completed',
        'trade.feedback.cancelled',
      ];

      const en = CATALOG_EN as Record<string, unknown>;
      const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
      expect(fr, 'CATALOGS.fr must be defined').not.toBe(undefined);
      const safeFr = fr as Record<string, unknown>;
      // WRONG IMPL KILLED: a retired line left behind in either catalog (a dead key nothing
      // requests).
      for (const retired of RETIRED_21R_B) {
        expect(retired in en, `${retired} retired from en`).toBe(false);
        expect(retired in safeFr, `${retired} retired from fr`).toBe(false);
      }

      let checked = 0;
      for (const key of NEW_KEYS_21R_B) {
        expect(typeof en[key], `${key} must be a plain string in en`).toBe('string');
        expect(typeof safeFr[key], `${key} must be a plain string in fr`).toBe('string');
        expect(
          safeFr[key],
          `${key}: fr must differ from en — an untranslated copy-through (e.g. leaving ` +
            `'${key}' as the English bytes in catalog.fr.ts) must fail HERE, by name`,
        ).not.toBe(en[key]);
        checked += 1;
      }
      expect(checked, 'ANTI-VACUITY: all 8 keys must have been checked').toBe(8);
    });

    // -------------------------------------------------------------------------------------------
    // ts-3 — the trade session keys. Key list and en bytes hand-transcribed from
    // memory/projects/monster-realm-ts-3-plan.md "i18n" ADDED table (spec §ts-3, ts-3.7).
    // -------------------------------------------------------------------------------------------

    /** U+00B7 MIDDLE DOT, the separator in `trade.row.marks`, built from its code point. */
    const MIDDOT = String.fromCharCode(0x00b7);

    /** The 18 plain keys ts-3 adds, with their exact en text. */
    const TS3_PLAIN: ReadonlyArray<readonly [string, string]> = [
      ['trade.status.open', 'Open trades'],
      ['tradeSession.side.mine', 'Your offer'],
      ['tradeSession.side.theirs', 'Their offer'],
      ['tradeSession.mark.confirmed', 'Confirmed'],
      ['tradeSession.mark.unconfirmed', 'Not confirmed'],
      ['tradeSession.reason.fainted', 'fainted'],
      ['tradeSession.reason.inAnotherTrade', 'in another trade'],
      ['tradeSession.reason.inBattle', 'in battle'],
      ['tradeSession.reason.limit', 'offer is full'],
      ['tradeSession.reason.unsent', 'update your offer first'],
      ['tradeSession.reason.nothingToSend', 'no changes'],
      ['tradeSession.row.apply', 'Update offer'],
      ['tradeSession.row.confirm', 'Confirm trade'],
      ['tradeSession.row.cancel', 'Cancel trade'],
      ['tradeSession.prompt.confirm', 'Confirm this trade? A completed trade cannot be undone.'],
      ['tradeSession.prompt.cancel', 'Cancel this trade?'],
      ['tradeSession.notice.changed', 'The offer changed. Review it before you confirm.'],
      ['tradeSession.notice.closed', 'Trade closed.'],
    ];

    /** The 7 parameterised keys ts-3 adds: [key, one concrete sample, the exact en output]. The
     *  sample values are distinct tokens so a fr closure that drops or swaps a field is visible. */
    const TS3_PARAM: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>, string]> = [
      ['trade.row.title', { name: 'Ann' }, 'Trade with Ann'],
      [
        'trade.row.marks',
        { mine: 'MINEMARK', theirs: 'THEIRMARK' },
        `You: MINEMARK ${MIDDOT} Them: THEIRMARK`,
      ],
      ['tradeSession.title', { name: 'Ann' }, 'Trade with Ann'],
      ['tradeSession.row.blocked', { label: 'Pip Lv.5', reason: 'REASON' }, 'Pip Lv.5 (REASON)'],
      ['tradeSession.row.item', { name: 'Potion', qty: 2, held: 7 }, 'Potion: 2 of 7'],
      ['tradeSession.row.coins', { amount: 40n, balance: 900n }, 'Coins: 40 of 900'],
      ['notice.request.trades', { count: 3 }, '3 trade requests'],
    ];

    it('ts-6b-10 the bond-reset confirm key is a MessageId resolving in en and fr to the exact warning, and the retired Players placeholder is in neither catalog nor the union', () => {
      // WRONG IMPL KILLED: the new key added to one catalog only, or missing from the union; a fr
      // copy-through of the en text; a fr string that drops the bond-reset warning; the
      // placeholder key left behind in messageIds or either catalog (a dead key nothing requests).
      const E_ACUTE = String.fromCharCode(0x00e9);
      const RIGHT = String.fromCharCode(0x2019);
      const key = 'tradeSession.prompt.confirmMonsters';
      const enText =
        'Confirm this trade? A completed trade cannot be undone. Traded monsters lose their trust and quality time with you, even if traded back.';
      const E_CIRC = String.fromCharCode(0x00ea);
      const frText =
        `Confirmer cet ${E_ACUTE}change ? Un ${E_ACUTE}change conclu est d${E_ACUTE}finitif. ` +
        `Les monstres ${E_ACUTE}chang${E_ACUTE}s perdent leur confiance et leur temps de ` +
        `qualit${E_ACUTE} avec vous, m${E_CIRC}me s${RIGHT}ils vous reviennent.`;
      const messageIds = parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8'));
      const en = CATALOG_EN as Record<string, unknown>;
      const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
      expect(fr, 'CATALOGS.fr must be defined').not.toBe(undefined);
      const safeFr = fr as Record<string, unknown>;
      expect(messageIds.includes(key), `${key} is a MessageId`).toBe(true);
      expect(en[key], 'en: the exact warning').toBe(enText);
      expect(safeFr[key], 'fr: the exact warning').toBe(frText);
      expect(safeFr[key], 'fr differs from en').not.toBe(en[key]);
      const retired = 'social.players.placeholder';
      expect(messageIds.includes(retired), 'retired from messageIds').toBe(false);
      expect(retired in en, 'retired from en').toBe(false);
      expect(retired in safeFr, 'retired from fr').toBe(false);
    });

    it('ts-3.7 TS3-I18N: no tradePropose.* / chrome.tradePropose.* id survives in messageIds or either catalog, and every key of the ts-3 ADDED table is a MessageId resolving in en (exact bytes) and fr (distinct from en, every param interpolated)', () => {
      // WRONG IMPL KILLED: (1) a wizard key left behind (`tradePropose.step.review`,
      // `chrome.tradePropose.submit`, ...) in messageIds.ts or in one catalog; (2) a new key added
      // to en only (fr missing it, or the union missing it); (3) fr copied from en (an untranslated
      // line); (4) a fr closure that hard-codes or drops a param (`Échanger avec ?` ignoring
      // {name}); (5) en text that drifts from the plan's table.
      const messageIds = parseMessageIdUnion(readFileSync(MESSAGE_IDS_PATH, 'utf8'));
      const en = CATALOG_EN as Record<string, unknown>;
      const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
      expect(fr, 'CATALOGS.fr must be defined').not.toBe(undefined);
      const safeFr = fr as Record<string, unknown>;

      const isWizardKey = (k: string): boolean =>
        startsWith(k, 'tradePropose.') || startsWith(k, 'chrome.tradePropose.');
      expect(messageIds.filter(isWizardKey), 'wizard ids left in messageIds.ts').toEqual([]);
      expect(Object.keys(en).filter(isWizardKey), 'wizard keys left in catalog.en.ts').toEqual([]);
      expect(Object.keys(safeFr).filter(isWizardKey), 'wizard keys left in catalog.fr.ts').toEqual(
        [],
      );
      // ANTI-VACUITY: the predicate sees a real wizard id (a predicate that never matches would
      // pass the three empties above for nothing), and the union really parsed.
      expect(isWizardKey('tradePropose.review.summary')).toBe(true);
      expect(isWizardKey('chrome.tradePropose.submit')).toBe(true);
      expect(isWizardKey('trade.status.open'), 'a ts-3 key is not a wizard key').toBe(false);
      expect(messageIds.length, 'the MessageId union parsed').toBeGreaterThan(100);

      const ids = new Set(messageIds);
      let checked = 0;
      for (const [key, enText] of TS3_PLAIN) {
        expect(ids.has(key), `${key} is a MessageId`).toBe(true);
        expect(en[key], `${key}: the plan's en text`).toBe(enText);
        expect(typeof safeFr[key], `${key} must be a plain string in fr`).toBe('string');
        expect(safeFr[key], `${key}: fr must differ from en (untranslated copy-through)`).not.toBe(
          enText,
        );
        expect((safeFr[key] as string).length, `${key}: fr is not empty`).toBeGreaterThan(0);
        checked += 1;
      }
      for (const [key, sample, enText] of TS3_PARAM) {
        expect(ids.has(key), `${key} is a MessageId`).toBe(true);
        expect(typeof en[key], `${key} must be a closure in en`).toBe('function');
        expect(typeof safeFr[key], `${key} must be a closure in fr`).toBe('function');
        const enOut = (en[key] as (p: Readonly<Record<string, unknown>>) => string)(sample);
        const frOut = (safeFr[key] as (p: Readonly<Record<string, unknown>>) => string)(sample);
        expect(enOut, `${key}: the plan's en text`).toBe(enText);
        expect(frOut, `${key}: fr must differ from en`).not.toBe(enOut);
        for (const value of Object.values(sample)) {
          expect(frOut.includes(String(value)), `${key}: fr interpolates ${String(value)}`).toBe(
            true,
          );
        }
        checked += 1;
      }
      expect(checked, 'ANTI-VACUITY: all 25 ADDED keys were checked').toBe(25);
      expect(
        new Set([...TS3_PLAIN.map(([k]) => k), ...TS3_PARAM.map(([k]) => k)]).size,
        'ANTI-VACUITY: no key listed twice',
      ).toBe(25);

      // Through the resolver itself, both locales: a plain key resolves to its catalog value.
      try {
        setLocale('fr');
        expect(t('tradeSession.notice.closed' as never)).toBe(safeFr['tradeSession.notice.closed']);
        setLocale('en');
        expect(t('tradeSession.notice.closed' as never)).toBe('Trade closed.');
      } finally {
        setLocale('en');
      }
    });

    // -------------------------------------------------------------------------------------------
    // 21r-b2 — the 45 claim.* / privacy.* keys (claimModel.ts + privacyBanner.ts). Key lists are
    // hand-transcribed from memory/projects/monster-realm-21r-b2-plan.md's roster table.
    // -------------------------------------------------------------------------------------------

    /** U+00A0 NO-BREAK SPACE and U+2019 RIGHT SINGLE QUOTATION MARK, built from their code points
     *  so neither can be pasted as (or mistaken for) a plain space / an ASCII apostrophe. */
    const NBSP = String.fromCharCode(0x00a0);
    const RSQUO = String.fromCharCode(0x2019);

    /** The 38 plain keys 21r-b2 adds. */
    const NEW_PLAIN_KEYS_21R_B2: readonly string[] = [
      'claim.feedback.veto',
      'claim.nudge',
      'claim.decline.confirmPrompt',
      'claim.pending.title',
      'claim.pending.body',
      'claim.awaiting.title',
      'claim.awaiting.body',
      'claim.claimed.title',
      'claim.claimed.body',
      'claim.signInFailed.title',
      'claim.signInFailed.rejected',
      'claim.signInFailed.expired',
      'claim.signInFailed.declined',
      'claim.signInFailed.unreachable',
      'claim.signInFailed.fallback',
      'claim.reject.unusable.title',
      'claim.reject.unusable.body',
      'claim.reject.destination.title',
      'claim.reject.destination.body',
      'claim.reject.transient.title',
      'claim.reject.transient.body',
      'claim.reject.generic.title',
      'claim.reject.generic.body',
      'privacy.countdown.dark',
      'privacy.countdown.due',
      'privacy.notice.terminal',
      'privacy.notice.disconnected',
      'privacy.status.active',
      'privacy.status.unknown',
      'privacy.status.terminal',
      'privacy.export.none',
      'privacy.export.incompleteDark',
      'privacy.export.inconsistent',
      'privacy.action.delete',
      'privacy.confirm.prompt',
      'privacy.action.cancel',
      'privacy.action.export',
      'privacy.action.download',
    ];

    /** The 7 parameterised keys 21r-b2 adds, each with ONE concrete sample (no punctuation, so the
     *  typography sweep below judges only the catalog's own text). */
    const NEW_PARAM_SAMPLES_21R_B2: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['privacy.countdown.grace', { duration: 'SAMPLE' }],
      ['privacy.countdown.days', { n: 7n }],
      ['privacy.countdown.hours', { n: 7n }],
      ['privacy.countdown.minutes', { n: 7n }],
      ['privacy.countdown.seconds', { n: 7n }],
      ['privacy.export.incomplete', { received: 2, total: 5 }],
      ['privacy.export.complete', { received: 5 }],
    ];

    /** [key, fr text, en text] for all 45 keys — each value asserted to be the right KIND (plain
     *  string / closure) in BOTH catalogs first, so no comparison below runs on `undefined`. */
    function newKeyTexts21rB2(): Array<readonly [string, string, string]> {
      const en = CATALOG_EN as Record<string, unknown>;
      const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
      expect(fr, 'CATALOGS.fr must be defined').not.toBe(undefined);
      const safeFr = fr as Record<string, unknown>;
      const out: Array<readonly [string, string, string]> = [];
      for (const key of NEW_PLAIN_KEYS_21R_B2) {
        expect(typeof en[key], `${key} must be a plain string in en`).toBe('string');
        expect(typeof safeFr[key], `${key} must be a plain string in fr`).toBe('string');
        out.push([key, safeFr[key] as string, en[key] as string]);
      }
      for (const [key, sample] of NEW_PARAM_SAMPLES_21R_B2) {
        expect(typeof en[key], `${key} must be a closure in en`).toBe('function');
        expect(typeof safeFr[key], `${key} must be a closure in fr`).toBe('function');
        const enText = (en[key] as (p: Record<string, unknown>) => string)(sample);
        const frText = (safeFr[key] as (p: Record<string, unknown>) => string)(sample);
        expect(typeof frText, `${key}(sample) must return a string in fr`).toBe('string');
        out.push([key, frText, enText]);
      }
      return out;
    }

    it('[21R-B2-FR-DIFFERS] every one of the 45 new claim.* / privacy.* keys has a CATALOG_FR value strictly different from CATALOG_EN (parameterised keys compared through one concrete sample)', () => {
      // The aggregate FR-01 tally can pass while ONE of these keys was copied through from en —
      // this names each key, so an untranslated line fails BY NAME.
      // WRONG IMPL KILLED ★: e.g. 'privacy.status.terminal': 'This account has been permanently
      //   deleted.' left English in catalog.fr.ts, or a fr unit closure left as `${p.n}s`.
      const allKeys = [...NEW_PLAIN_KEYS_21R_B2, ...NEW_PARAM_SAMPLES_21R_B2.map(([key]) => key)];
      expect(allKeys.length, 'ANTI-VACUITY: the 21r-b2 plan names exactly 45 new keys').toBe(45);
      expect(new Set(allKeys).size, 'ANTI-VACUITY: no key may be listed twice').toBe(45);

      let checked = 0;
      for (const [key, frText, enText] of newKeyTexts21rB2()) {
        expect(
          frText,
          `${key}: fr must differ from en — an untranslated copy-through of the English bytes ` +
            'in catalog.fr.ts must fail HERE, by name',
        ).not.toBe(enText);
        checked += 1;
      }
      expect(checked, 'ANTI-VACUITY: all 45 keys must have been checked').toBe(45);
    });

    it('21r-b2 FR-TYPO: every new fr value puts U+00A0 before each ? ! : ; and uses no ASCII apostrophe', () => {
      // catalog.fr.ts's own convention (its header): a REAL no-break space before `:` `;` `!` `?`
      // and `’` U+2019 for the apostrophe.
      // WRONG IMPL KILLED (1) ★: "Confirmer la suppression ?" typed with an ordinary space — the
      //   browser may wrap the "?" of an irreversible-deletion prompt onto a line of its own.
      // WRONG IMPL KILLED (2): an ASCII apostrophe ("d'invité") — off-convention, and it would
      //   also close the single-quoted value in the catalog source.
      let marks = 0;
      let checked = 0;
      for (const [key, frText] of newKeyTexts21rB2()) {
        for (let i = 0; i < frText.length; i++) {
          const ch = frText.charAt(i);
          if (ch !== '?' && ch !== '!' && ch !== ':' && ch !== ';') continue;
          marks += 1;
          const before = i > 0 ? frText.charAt(i - 1) : '';
          expect(
            before === NBSP,
            `${key}: ${JSON.stringify(frText)} has "${ch}" at index ${i} preceded by ` +
              `${before === '' ? 'nothing' : `code point ${before.charCodeAt(0)}`}, not U+00A0`,
          ).toBe(true);
        }
        expect(
          frText.indexOf("'"),
          `${key}: ${JSON.stringify(frText)} uses an ASCII apostrophe — fr uses U+2019`,
        ).toBe(-1);
        checked += 1;
      }
      expect(checked, 'ANTI-VACUITY: all 45 keys must have been swept').toBe(45);
      expect(
        marks,
        'ANTI-VACUITY: both confirmation prompts end in a question mark, so the sweep must have ' +
          'judged at least two marks',
      ).toBeGreaterThanOrEqual(2);
    });

    it('21r-b2 FR-PINS: every new plain fr value carries its exact reviewed French bytes', () => {
      // FR-DIFFERS only proves each line is not English, and the model sweeps compare against
      // CATALOG_FR itself — so without these pins a placeholder or meaning-inverted French catalog
      // passes every other test. Every expectation is transcribed from the 21r-b2 plan's French
      // table, NEVER from catalog.fr.ts. The four destructive labels come first.
      // WRONG IMPL KILLED (1) ★: the delete and cancel labels swapped in catalog.fr.ts — a French
      //   player presses "Supprimer mon compte" believing it stops a deletion.
      // WRONG IMPL KILLED (2): a softened prompt that drops the irreversibility ("Confirmer ?", or
      //   a decline prompt that no longer says the code is deleted for good).
      // WRONG IMPL KILLED (3): a placeholder fr catalog ("FR: …", "TODO") that differs from en and
      //   satisfies every sweep that reads CATALOG_FR back.
      // WRONG IMPL KILLED (4): a meaning-inverted line (an active status that reads "supprimé", a
      //   claimed body that says the progress was lost) — fluent, non-English, and wrong.
      // WRONG IMPL KILLED (5): a parameterised closure that drops the U+00A0 unit spacing, swaps
      //   received / total, or re-adds a count-before-noun shape that needs a 0/1 singular.
      const fr = CATALOGS.fr as unknown as Record<string, unknown>;
      const PLAIN_PINS: ReadonlyArray<readonly [string, string]> = [
        // The four destructive / irreversible labels.
        ['privacy.action.delete', 'Supprimer mon compte'],
        ['privacy.action.cancel', 'Annuler la suppression du compte'],
        [
          'privacy.confirm.prompt',
          `Cette action est irréversible. Confirmer la suppression${NBSP}?`,
        ],
        [
          'claim.decline.confirmPrompt',
          `Refuser supprime définitivement ce code de transfert — votre progression d${RSQUO}invité ` +
            'ne pourra plus être transférée vers un compte une fois le code disparu. Refuser et ' +
            'continuer en tant ' +
            `qu${RSQUO}invité${NBSP}?`,
        ],
        // The rest of the claim overlay.
        [
          'claim.feedback.veto',
          'Terminez ou refusez le transfert en attente avant de rejoindre la partie.',
        ],
        [
          'claim.nudge',
          `La progression d${RSQUO}invité ne se transfère que depuis l${RSQUO}appareil sur lequel ` +
            'vous la récupérez.',
        ],
        ['claim.pending.title', `Conservez votre progression d${RSQUO}invité`],
        [
          'claim.pending.body',
          `Connectez-vous pour récupérer la progression réalisée en tant qu${RSQUO}invité, ou ` +
            `refusez pour continuer à jouer en tant qu${RSQUO}invité sur cet appareil.`,
        ],
        ['claim.awaiting.title', 'Finalisation du transfert'],
        [
          'claim.awaiting.body',
          'En attente que votre compte soit prêt avant que votre progression ' +
            `d${RSQUO}invité puisse être transférée.`,
        ],
        ['claim.claimed.title', 'Progression récupérée'],
        [
          'claim.claimed.body',
          `Votre progression d${RSQUO}invité est désormais rattachée à votre compte.`,
        ],
        ['claim.signInFailed.title', `La connexion n${RSQUO}a pas abouti`],
        [
          'claim.signInFailed.rejected',
          'La connexion a été refusée. Veuillez réessayer de vous connecter.',
        ],
        [
          'claim.signInFailed.expired',
          'Ce lien de connexion a expiré. Veuillez réessayer de vous connecter.',
        ],
        [
          'claim.signInFailed.declined',
          'La connexion a été annulée. Vous pourrez réessayer quand vous le souhaitez.',
        ],
        [
          'claim.signInFailed.unreachable',
          'Impossible de joindre le service de connexion. Veuillez réessayer dans un instant — ' +
            `votre progression d${RSQUO}invité est en sécurité.`,
        ],
        [
          'claim.signInFailed.fallback',
          `La connexion ne s${RSQUO}est pas terminée. Veuillez réessayer — votre progression ` +
            `d${RSQUO}invité est en sécurité.`,
        ],
        ['claim.reject.unusable.title', `Ce code de transfert n${RSQUO}est plus utilisable`],
        [
          'claim.reject.unusable.body',
          `Ce code de transfert ne peut pas être utilisé${NBSP}: il a déjà servi, il a expiré ` +
            `ou la progression d${RSQUO}invité ne compte aucun monstre à transférer. Vous ` +
            'pouvez continuer à jouer sur cet appareil.',
        ],
        ['claim.reject.destination.title', 'Ce compte ne peut pas recevoir cette progression'],
        [
          'claim.reject.destination.body',
          'Ce compte possède déjà des données de jeu, la progression ' +
            `d${RSQUO}invité ne peut donc pas y être transférée. Le code de transfert reste ` +
            'valable sur un autre compte.',
        ],
        ['claim.reject.transient.title', 'Transfert pas encore possible'],
        [
          'claim.reject.transient.body',
          `Le transfert n${RSQUO}a pas pu aboutir pour le moment — fermez votre autre onglet ou ` +
            'terminez votre combat en cours, puis réessayez.',
        ],
        ['claim.reject.generic.title', 'Impossible de finaliser le transfert'],
        [
          'claim.reject.generic.body',
          'Vous devez vous connecter avant de pouvoir récupérer cette progression. Votre ' +
            `progression d${RSQUO}invité est en sécurité.`,
        ],
        // The rest of the privacy surface.
        ['privacy.countdown.dark', 'Suppression du compte en attente — temps restant indisponible'],
        ['privacy.countdown.due', 'Suppression du compte imminente'],
        [
          'privacy.notice.terminal',
          'Ce compte a déjà été définitivement supprimé. Il ne peut pas être restauré.',
        ],
        [
          'privacy.notice.disconnected',
          `Non connecté — votre demande n${RSQUO}a pas été envoyée. Réessayez.`,
        ],
        ['privacy.status.active', 'Ce compte est actif.'],
        ['privacy.status.unknown', 'Statut du compte indisponible.'],
        ['privacy.status.terminal', 'Ce compte a été définitivement supprimé.'],
        [
          'privacy.export.none',
          `Aucun export de données n${RSQUO}est encore arrivé sur cet appareil.`,
        ],
        [
          'privacy.export.incompleteDark',
          'Export de données incomplet — certains fragments manquent.',
        ],
        [
          'privacy.export.inconsistent',
          `L${RSQUO}export de données n${RSQUO}a pas pu être assemblé — les fragments livrés ne ` +
            'décrivent pas une seule demande. Demandez-le à nouveau.',
        ],
        ['privacy.action.export', `Demander l${RSQUO}export de mes données`],
        ['privacy.action.download', `Télécharger l${RSQUO}export de mes données`],
      ];
      /** The 7 closures, each through the ONE sample `NEW_PARAM_SAMPLES_21R_B2` already feeds the
       *  other 21r-b2 tests. */
      const PARAM_PINS: ReadonlyArray<readonly [string, string]> = [
        ['privacy.countdown.grace', 'Suppression du compte dans SAMPLE'],
        ['privacy.countdown.days', `7${NBSP}j`],
        ['privacy.countdown.hours', `7${NBSP}h`],
        ['privacy.countdown.minutes', `7${NBSP}min`],
        ['privacy.countdown.seconds', `7${NBSP}s`],
        [
          'privacy.export.incomplete',
          `Export de données incomplet — fragments livrés${NBSP}: 2 sur 5.`,
        ],
        ['privacy.export.complete', `Export de données prêt — fragments reçus${NBSP}: 5.`],
      ];

      // ANTI-VACUITY: the pins cover EXACTLY the 21r-b2 key lists above — none missing, none extra.
      expect(PLAIN_PINS.length, 'ANTI-VACUITY: all 38 new plain keys must be pinned').toBe(38);
      expect(
        PLAIN_PINS.map(([key]) => key).sort(),
        'the plain pins must cover exactly NEW_PLAIN_KEYS_21R_B2',
      ).toEqual([...NEW_PLAIN_KEYS_21R_B2].sort());
      expect(
        PARAM_PINS.map(([key]) => key).sort(),
        'the parameterised pins must cover exactly NEW_PARAM_SAMPLES_21R_B2',
      ).toEqual(NEW_PARAM_SAMPLES_21R_B2.map(([key]) => key).sort());

      let checked = 0;
      for (const [key, expected] of PLAIN_PINS) {
        expect(fr[key], `${key} must carry its exact reviewed French text`).toBe(expected);
        checked += 1;
      }
      const sampleOf = new Map(NEW_PARAM_SAMPLES_21R_B2);
      for (const [key, expected] of PARAM_PINS) {
        const closure = fr[key];
        expect(typeof closure, `${key} must be a closure in fr`).toBe('function');
        expect(
          (closure as (p: Record<string, unknown>) => string)(sampleOf.get(key) ?? {}),
          `${key}(sample) must render its exact reviewed French text`,
        ).toBe(expected);
        checked += 1;
      }
      expect(checked, 'ANTI-VACUITY: 38 plain + 7 parameterised pins must have run').toBe(45);
    });
  });
});

// ---------------------------------------------------------------------------
// ctl-7d — the shop success lines (CTL7D.4), en and fr. They replace the two fixed lines FR-04
// used to name ('shop.feedback.purchased' / 'shop.feedback.sold'), so their exact bytes are
// pinned here, in both locales, through the closures themselves:
//   shop.feedback.buy.item   { qty, name, gold }  en "✓ Bought {qty} {name} (−{gold}g)"
//                                                 fr "✓ Acheté {qty} {name} (−{gold} or)"
//   shop.feedback.sell.item  { qty, name, gold }  en "✓ Sold {qty} {name} (+{gold}g)"
//                                                 fr "✓ Vendu {qty} {name} (+{gold} or)"
//   shop.feedback.buy.count  { qty }              en "✓ Bought ×{qty}"   fr "✓ Acheté ×{qty}"
//   shop.feedback.sell.count { qty }              en "✓ Sold ×{qty}"     fr "✓ Vendu ×{qty}"
// with ✓ U+2713, − U+2212 (never the ASCII hyphen) and × U+00D7. Every expectation below is
// built by code point, never read back from a catalog.
// ---------------------------------------------------------------------------

describe('ctl-7d: the shop success lines in both catalogs', () => {
  /** U+2713 CHECK MARK, U+2212 MINUS SIGN, U+00D7 MULTIPLICATION SIGN, U+00E9 (e acute),
   *  U+00A0 NO-BREAK SPACE and U+002D HYPHEN-MINUS, built from their code points so no
   *  expectation holds a pasted glyph. */
  const CHECK = String.fromCharCode(0x2713);
  const MINUS = String.fromCharCode(0x2212);
  const TIMES = String.fromCharCode(0x00d7);
  const E_ACUTE = String.fromCharCode(0x00e9);
  const NO_BREAK = String.fromCharCode(0x00a0);
  const HYPHEN = String.fromCharCode(0x002d);

  it('CTL7D-4-CATALOG-BYTES: the four shop.feedback.{buy,sell}.{item,count} closures render their exact en and fr lines; fr differs from en and buy from sell; the gold carries U+2212 on a buy and + on a sell; no line holds an ASCII hyphen, a U+00A0 or ! : ; ?', () => {
    // WRONG IMPL KILLED: a fr closure left as the English copy (every fr line must differ); a buy
    // and a sell that share one line ("Bought" for both, or "Sold" for both); a buy written with
    // the ASCII hyphen "-40g" instead of U+2212, or with no sign at all, and a sell written with a
    // minus; the quantity, the item or the gold dropped or swapped (one param set where every
    // field shows); a count line that prints the ASCII `x` instead of U+00D7; a French line that
    // adds typographic punctuation (": 40 or", "!") and with it a U+00A0 the line has no use for;
    // and an "Achete" whose e acute is not the precomposed U+00E9.
    const en = CATALOG_EN as Record<string, unknown>;
    const fr = CATALOGS.fr as unknown as Record<string, unknown> | undefined;
    expect(fr, 'CATALOGS.fr must be defined').not.toBe(undefined);
    const safeFr = fr as Record<string, unknown>;
    const render = (
      catalog: Record<string, unknown>,
      locale: string,
      id: string,
      params: Record<string, unknown>,
    ): string => {
      const closure = catalog[id];
      expect(typeof closure, `${locale} ${id} must be a closure`).toBe('function');
      return (closure as (p: Record<string, unknown>) => string)(params);
    };

    // The same params for the buy and the sell line, so the two lines are compared like for like.
    const ITEM = { qty: 2, name: 'Bait', gold: 40n };
    const COUNT = { qty: 3 };
    const PINS: ReadonlyArray<{
      readonly id: string;
      readonly params: Record<string, unknown>;
      readonly en: string;
      readonly fr: string;
    }> = [
      {
        id: 'shop.feedback.buy.item',
        params: ITEM,
        en: `${CHECK} Bought 2 Bait (${MINUS}40g)`,
        fr: `${CHECK} Achet${E_ACUTE} 2 Bait (${MINUS}40 or)`,
      },
      {
        id: 'shop.feedback.sell.item',
        params: ITEM,
        en: `${CHECK} Sold 2 Bait (+40g)`,
        fr: `${CHECK} Vendu 2 Bait (+40 or)`,
      },
      {
        id: 'shop.feedback.buy.count',
        params: COUNT,
        en: `${CHECK} Bought ${TIMES}3`,
        fr: `${CHECK} Achet${E_ACUTE} ${TIMES}3`,
      },
      {
        id: 'shop.feedback.sell.count',
        params: COUNT,
        en: `${CHECK} Sold ${TIMES}3`,
        fr: `${CHECK} Vendu ${TIMES}3`,
      },
    ];

    const out = new Map<string, { readonly en: string; readonly fr: string }>();
    for (const pin of PINS) {
      const enLine = render(en, 'en', pin.id, pin.params);
      const frLine = render(safeFr, 'fr', pin.id, pin.params);
      expect(enLine, `en ${pin.id}: its exact line`).toBe(pin.en);
      expect(frLine, `fr ${pin.id}: its exact line`).toBe(pin.fr);
      expect(frLine, `${pin.id}: fr is a translation, not the English copy`).not.toBe(enLine);
      out.set(pin.id, { en: enLine, fr: frLine });
    }
    expect(out.size, 'ANTI-VACUITY: all four ids rendered').toBe(4);

    for (const locale of ['en', 'fr'] as const) {
      const line = (id: string): string => out.get(id)?.[locale] ?? '';
      expect(
        line('shop.feedback.buy.item'),
        `${locale}: the buy line is not the sell line`,
      ).not.toBe(line('shop.feedback.sell.item'));
      expect(
        line('shop.feedback.buy.count'),
        `${locale}: the buy count line is not the sell count line`,
      ).not.toBe(line('shop.feedback.sell.count'));
      // The sign right before the gold digits.
      const signBefore40 = (text: string): string => text.charAt(text.indexOf('40') - 1);
      expect(signBefore40(line('shop.feedback.buy.item')), `${locale}: a buy spends gold`).toBe(
        MINUS,
      );
      expect(signBefore40(line('shop.feedback.sell.item')), `${locale}: a sell earns gold`).toBe(
        '+',
      );
    }

    // The eight lines: no ASCII hyphen, no U+00A0, no ! : ; ? anywhere.
    const lines = [...out.values()].flatMap((pair) => [pair.en, pair.fr]);
    expect(lines, 'ANTI-VACUITY: eight lines').toHaveLength(8);
    for (const text of lines) {
      expect(text.indexOf(HYPHEN), `${JSON.stringify(text)}: no ASCII hyphen-minus`).toBe(-1);
      expect(text.indexOf(NO_BREAK), `${JSON.stringify(text)}: no U+00A0`).toBe(-1);
      for (const mark of ['!', ':', ';', '?']) {
        expect(text.indexOf(mark), `${JSON.stringify(text)}: no "${mark}"`).toBe(-1);
      }
    }
  });
});
