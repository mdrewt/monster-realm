// Link traces: the file format and its check, the round-trip-to-one-way conversion, the seeded
// transforms and the in-order replay lane. A trace is a header of labels and numbers plus rows of
// [ms since start, delay in ms]; it never holds an address, a host name, a URL or a wall-clock
// time. Runbook: docs/net-capture.md. Plain Node 24, no dependencies.
//
//   node scripts/net-profiles.mjs convert <rtt.json> --split half|up|down --out-up <f> --out-down <f>
//   node scripts/net-profiles.mjs transform <src.json> --transform <name> --param k=v … --seed N
//       [--with <second.json>] --out <f>
//   node scripts/net-profiles.mjs check [dir]
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

export const FORMAT_VERSION = 1;
export const PROFILES_DIR = resolve(import.meta.dirname, '..', 'client', 'e2e', 'net-profiles');

const MAX_DELAY_MS = 600_000;
const MAX_DURATION_MS = 86_400_000;
const MAX_ROWS = 1_000_000;
const MAX_COUNT = 10_000_000;
const MAX_PARAM = 100_000_000;
const MAX_SEED = 4_294_967_295;

/** Rounds to the format's precision (a microsecond); -0 becomes 0. */
export const round3 = (x) => Math.round(x * 1000) / 1000 + 0;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && round3(v) === v;
const inRange = (lo, hi) => (v) => isNum(v) && v >= lo && v <= hi;
const intRange = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isPlain = (v) =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;

/** The header allow-list in canonical order: [key, required, check]. */
const HEADER = [
  ['format', true, (v) => v === FORMAT_VERSION],
  ['label', true, (v) => typeof v === 'string' && v.length >= 1 && v.length <= 64],
  ['network', true, oneOf('wifi', 'hotspot', 'loopback', 'synthetic')],
  ['side', true, oneOf('windows', 'wsl', 'none')],
  ['timeOfDay', true, oneOf('peak', 'night', 'none')],
  ['route', true, oneOf('near', 'cross-continent', 'overseas', 'local', 'none')],
  ['mode', true, oneOf('http', 'ws', 'synthetic')],
  ['direction', true, oneOf('rtt', 'up', 'down')],
  ['linkLoad', true, oneOf('idle', 'download', 'upload')],
  ['rateHz', true, (v) => inRange(0, 1000)(v) && v > 0],
  ['durationMs', true, (v) => inRange(0, MAX_DURATION_MS)(v) && v > 0],
  ['toolVersion', true, intRange(1, 1000)],
  ['cpuBusyPct', true, inRange(0, 100)],
  ['skipped', true, intRange(0, MAX_COUNT)],
  ['reconnects', true, intRange(0, MAX_COUNT)],
  ['speedIdleMs', false, inRange(0, MAX_DELAY_MS)],
  ['speedJitterMs', false, inRange(0, MAX_DELAY_MS)],
  ['speedLoadedMs', false, inRange(0, MAX_DELAY_MS)],
  ['minRttMs', false, inRange(0, MAX_DELAY_MS)],
  ['baseMs', false, inRange(0, MAX_DELAY_MS)],
  ['split', false, oneOf('half', 'up', 'down')],
  ['sourceSha256', false, isSha],
  ['source2Sha256', false, isSha],
  ['transform', false, oneOf('scale', 'shift', 'stretch', 'splice', 'stall', 'step')],
  ['params', false, isPlain],
  ['seed', false, intRange(0, MAX_SEED)],
];
const HEADER_KEYS = HEADER.map(([k]) => k);
/** The keys a derived trace copies from its source: labels, never an earlier step's provenance. */
const LABEL_KEYS = HEADER_KEYS.slice(0, HEADER_KEYS.indexOf('speedLoadedMs') + 1);

const PARAMS = {
  scale: ['factor'],
  shift: ['deltaMs'],
  stretch: ['factor'],
  splice: ['segmentMs'],
  stall: ['atMs', 'holdMs'],
  step: ['atMs', 'deltaMs'],
};

/** Text shapes that must never sit in a label or a file name, by kind. */
const DETECTORS = [
  ['url', /[a-z][a-z0-9+.-]*:\/\//i],
  ['ipv4', /\d{1,3}(?:[.\-_ ]\d{1,3}){3}/],
  ['ipv6', /(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}/i],
  ['datetime', /\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|\d{4,}/],
  ['host', /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}|localhost/i],
];
const LABEL_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A file name's dotted tags after its label-like stem: a direction or a transform and seed. */
const TAG_RE = /^(?:rtt|up|down|(?:scale|shift|stretch|splice|stall|step)(?:-\d{1,10})?)$/;

const quote = (k) => JSON.stringify(String(k)).slice(0, 40);

/** Every problem with a trace value, each `<kind>: <detail>`; [] when it is a valid trace. */
export function traceProblems(value) {
  if (!isPlain(value)) return ['shape: a trace is an object with header and rows'];
  const out = [];
  for (const k of Object.keys(value)) {
    if (k !== 'header' && k !== 'rows') out.push(`shape: unknown top-level key ${quote(k)}`);
  }
  const h = value.header;
  if (!isPlain(h)) out.push('shape: header is not an object');
  else out.push(...headerProblems(h));
  out.push(...rowProblems(value.rows, isPlain(h) ? h.durationMs : undefined));
  return out;
}

function headerProblems(h) {
  const out = [];
  for (const k of Object.keys(h)) {
    if (!HEADER_KEYS.includes(k)) out.push(`unknown key: ${quote(k)}`);
  }
  for (const [k, required, ok] of HEADER) {
    if (!Object.hasOwn(h, k)) {
      if (required) out.push(`missing key: ${k}`);
    } else if (!ok(h[k])) out.push(`type: ${k}`);
  }
  if (typeof h.label === 'string') out.push(...labelProblems(h.label));
  const has = (k) => Object.hasOwn(h, k);
  if (has('split')) {
    for (const k of ['minRttMs', 'baseMs', 'sourceSha256']) {
      if (!has(k)) out.push(`cross-key: split needs ${k}`);
    }
    if (h.direction !== 'up' && h.direction !== 'down') {
      out.push('cross-key: split needs direction up or down');
    }
  }
  if (has('transform')) {
    for (const k of ['sourceSha256', 'params', 'seed']) {
      if (!has(k)) out.push(`cross-key: transform needs ${k}`);
    }
  } else {
    for (const k of ['params', 'seed']) {
      if (has(k)) out.push(`cross-key: ${k} needs transform`);
    }
  }
  if (has('source2Sha256') !== (h.transform === 'splice')) {
    out.push('cross-key: source2Sha256 goes with splice only');
  }
  if (isPlain(h.params) && Object.hasOwn(PARAMS, h.transform)) {
    const want = PARAMS[h.transform];
    const got = Object.keys(h.params);
    if (got.length !== want.length || !want.every((k) => got.includes(k))) {
      out.push(`cross-key: ${h.transform} params are ${want.join(', ')}`);
    }
    for (const [k, v] of Object.entries(h.params)) {
      if (!isNum(v) || Math.abs(v) > MAX_PARAM) out.push(`type: params ${quote(k)}`);
    }
  }
  return out;
}

function textProblems(text, detectors) {
  return detectors.filter(([, re]) => re.test(text)).map(([kind]) => kind);
}

function labelProblems(label) {
  const out = textProblems(label, DETECTORS).map((kind) => `${kind}: in the label`);
  if (!LABEL_RE.test(label)) out.push('label: lowercase letters, digits and single hyphens only');
  return out;
}

function rowProblems(rows, durationMs) {
  if (!Array.isArray(rows)) return ['shape: rows is not an array'];
  if (rows.length < 1 || rows.length > MAX_ROWS) return [`rows: count ${rows.length}`];
  const out = [];
  let prev = -1;
  for (let i = 0; i < rows.length && out.length < 5; i += 1) {
    const r = rows[i];
    if (!Array.isArray(r) || r.length !== 2 || !isNum(r[0]) || !isNum(r[1])) {
      out.push(`rows: row ${i} is not [ms, delay]`);
      continue;
    }
    const [t, d] = r;
    if (t < 0 || t <= prev) out.push(`rows: row ${i} time is not increasing from 0`);
    if (isNum(durationMs) && t >= durationMs) out.push(`rows: row ${i} time is past durationMs`);
    if (d < 0 || d > MAX_DELAY_MS) out.push(`rows: row ${i} delay out of range`);
    prev = t;
  }
  return out;
}

/** Parses and checks a trace file's text; throws listing the problems. */
export function parseTrace(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`json: ${err.message}`);
  }
  const problems = traceProblems(value);
  if (problems.length > 0) throw new Error(`not a valid trace:\n  ${problems.join('\n  ')}`);
  return value;
}

/** The canonical text of a trace: header keys in allow-list order, one row per line. */
export function serializeTrace(trace) {
  const problems = traceProblems(trace);
  if (problems.length > 0) throw new Error(`not a valid trace:\n  ${problems.join('\n  ')}`);
  const h = {};
  for (const k of HEADER_KEYS) {
    if (!Object.hasOwn(trace.header, k)) continue;
    const v = trace.header[k];
    h[k] =
      k === 'params'
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v;
  }
  const head = JSON.stringify(h, null, 2).replace(/\n/g, '\n  ');
  const rows = trace.rows.map(([t, d]) => `    [${JSON.stringify(t)}, ${JSON.stringify(d)}]`);
  return `{\n  "header": ${head},\n  "rows": [\n${rows.join(',\n')}\n  ]\n}\n`;
}

export const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A source's labels, without any earlier derivation step's keys. */
const labelsOf = (header) =>
  Object.fromEntries(LABEL_KEYS.filter((k) => Object.hasOwn(header, k)).map((k) => [k, header[k]]));

function minDelay(rows) {
  let min = Number.POSITIVE_INFINITY;
  for (const [, d] of rows) if (d < min) min = d;
  return min;
}

const SPLITS = { half: [0.5, 0.5], up: [1, 0], down: [0, 1] };

/**
 * Round trips to one-way delays: the session minimum, halved, is each direction's base; the rest
 * of each round trip is the variation, split between the directions by `split`.
 */
export function convertTrace(rttText, split) {
  if (!Object.hasOwn(SPLITS, split)) throw new Error(`unknown split ${quote(split)}`);
  const src = parseTrace(rttText);
  if (src.header.direction !== 'rtt') throw new Error('convert needs a round-trip (rtt) trace');
  const min = minDelay(src.rows);
  const base = round3(min / 2);
  const sourceSha256 = sha256Hex(serializeTrace(src));
  const [shareUp, shareDown] = SPLITS[split];
  const side = (direction, share) =>
    serializeTrace({
      header: {
        ...labelsOf(src.header),
        direction,
        minRttMs: min,
        baseMs: base,
        split,
        sourceSha256,
      },
      rows: src.rows.map(([t, d]) => [t, round3(base + share * (d - min))]),
    });
  return { up: side('up', shareUp), down: side('down', shareDown) };
}

/** mulberry32: a small seeded generator of uniform draws in [0, 1). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function checkSpec(spec, secondText) {
  if (!isPlain(spec) || !Object.hasOwn(PARAMS, spec.transform)) {
    throw new Error(`unknown transform ${quote(spec?.transform)}`);
  }
  const want = PARAMS[spec.transform];
  const params = spec.params;
  if (!isPlain(params)) throw new Error('params must be an object');
  const got = Object.keys(params);
  if (got.length !== want.length || !want.every((k) => got.includes(k))) {
    throw new Error(`${spec.transform} takes exactly ${want.join(', ')}`);
  }
  for (const k of got) {
    if (!isNum(params[k]) || Math.abs(params[k]) > MAX_PARAM) {
      throw new Error(`param ${k} must be a finite number with at most 3 decimals`);
    }
  }
  if (!intRange(0, MAX_SEED)(spec.seed)) throw new Error('seed must be an integer 0..4294967295');
  if ((spec.transform === 'splice') !== (secondText !== undefined)) {
    throw new Error('a second trace goes with splice, and only with splice');
  }
}

/**
 * Applies one seeded transform. The output header names the source's SHA-256, the transform, its
 * parameters and seed; the same inputs give the same bytes. A result with a negative delay is
 * refused, never clamped.
 */
export function transformTrace(sourceText, spec, secondText) {
  checkSpec(spec, secondText);
  const src = parseTrace(sourceText);
  const second = secondText === undefined ? undefined : parseTrace(secondText);
  const { transform, params, seed } = spec;
  const header = { ...labelsOf(src.header) };
  if (Object.hasOwn(src.header, 'baseMs')) header.baseMs = src.header.baseMs;
  let rows = src.rows;
  if (transform === 'scale') {
    if (params.factor < 0) throw new Error('scale factor must be ≥ 0');
    const b = header.baseMs ?? minDelay(rows);
    rows = rows.map(([t, d]) => [t, round3(b + (d - b) * params.factor)]);
  } else if (transform === 'shift') {
    rows = rows.map(([t, d]) => [t, round3(d + params.deltaMs)]);
    if (header.baseMs !== undefined) {
      header.baseMs = round3(header.baseMs + params.deltaMs);
      if (header.baseMs < 0) throw new Error('shift makes the base delay negative');
    }
  } else if (transform === 'stretch') {
    if (params.factor <= 0) throw new Error('stretch factor must be > 0');
    rows = rows.map(([t, d]) => [round3(t * params.factor), d]);
    for (let i = 1; i < rows.length; i += 1) {
      if (rows[i][0] <= rows[i - 1][0]) throw new Error('stretch merges two rows onto one instant');
    }
    header.durationMs = round3(header.durationMs * params.factor);
    header.rateHz = round3(header.rateHz / params.factor);
  } else if (transform === 'splice') {
    rows = splice(src, second, params.segmentMs, seed, header);
  } else if (transform === 'stall') {
    const { atMs, holdMs } = params;
    if (holdMs <= 0 || atMs < 0 || atMs >= header.durationMs) {
      throw new Error('stall needs holdMs > 0 and 0 ≤ atMs < durationMs');
    }
    const end = atMs + holdMs;
    rows = rows.map(([t, d]) => [t, t >= atMs && t < end ? round3(d + end - t) : d]);
  } else {
    if (params.atMs < 0 || params.atMs >= header.durationMs) {
      throw new Error('step needs 0 ≤ atMs < durationMs');
    }
    rows = rows.map(([t, d]) => [t, t >= params.atMs ? round3(d + params.deltaMs) : d]);
  }
  if (rows.some(([, d]) => d < 0)) throw new Error(`${transform} makes a delay negative`);
  header.sourceSha256 = sha256Hex(serializeTrace(src));
  if (second !== undefined) header.source2Sha256 = sha256Hex(serializeTrace(second));
  Object.assign(header, { transform, params: { ...params }, seed });
  return serializeTrace({ header, rows });
}

/**
 * Segments of `segmentMs` (at least one send period) taken whole from a or b, one seeded draw per
 * segment in order. The base delay is kept only when both traces share it.
 */
function splice(a, b, segmentMs, seed, header) {
  if (a.header.direction !== b.header.direction || a.header.rateHz !== b.header.rateHz) {
    throw new Error('splice needs two traces of one direction and rate');
  }
  if (!(segmentMs >= 1000 / a.header.rateHz)) {
    throw new Error('splice segmentMs must be at least one send period');
  }
  if (a.header.baseMs !== b.header.baseMs) delete header.baseMs;
  const duration = Math.min(a.header.durationMs, b.header.durationMs);
  const draw = mulberry32(seed);
  const cursor = [0, 0];
  const rows = [];
  for (let k = 0; k * segmentMs < duration; k += 1) {
    const to = Math.min((k + 1) * segmentMs, duration);
    const which = draw() < 0.5 ? 0 : 1;
    for (const [i, src] of [a.rows, b.rows].entries()) {
      for (; cursor[i] < src.length && src[cursor[i]][0] < to; cursor[i] += 1) {
        if (i === which) rows.push(src[cursor[i]]);
      }
    }
  }
  if (rows.length === 0) throw new Error('splice leaves no rows');
  header.durationMs = duration;
  return rows;
}

/**
 * The delay at trace time `traceMs`, taken modulo the trace's duration: the last row at or before
 * that time, and before the first row the last row's (the hold carries across the wrap).
 */
export function sampleDelay(trace, traceMs) {
  if (!Number.isFinite(traceMs)) throw new Error('sampleDelay needs a finite instant');
  const span = trace.header.durationMs;
  const x = ((traceMs % span) + span) % span;
  const rows = trace.rows;
  let lo = 0;
  let hi = rows.length - 1;
  if (x < rows[0][0]) return rows[hi][1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid][0] <= x) lo = mid;
    else hi = mid - 1;
  }
  return rows[lo][1];
}

/**
 * An in-order delay lane replaying a trace by time: a message sent at `now()` takes the delay at
 * trace time offsetMs + (now() − startMs), and is never delivered before the one sent ahead of it.
 */
export function createLane({
  trace,
  startMs,
  offsetMs = 0,
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  if (!Number.isFinite(startMs) || !Number.isFinite(offsetMs)) {
    throw new Error('createLane needs finite startMs and offsetMs');
  }
  const problems = traceProblems(trace);
  if (problems.length > 0) throw new Error(`not a valid trace:\n  ${problems.join('\n  ')}`);
  const queue = [];
  let last = Number.NEGATIVE_INFINITY;
  let timer = null;
  let closed = false;
  const arm = () => {
    if (closed || timer !== null || queue.length === 0) return;
    timer = setTimer(flush, Math.max(0, queue[0].at - now()));
  };
  // Delivers due messages one at a time, so a deliver that throws leaves the rest queued and
  // the timer re-armed.
  const flush = () => {
    timer = null;
    const t = now();
    try {
      while (!closed && queue.length > 0 && queue[0].at <= t) queue.shift().deliver();
    } finally {
      arm();
    }
  };
  return {
    send(deliver) {
      if (closed) throw new Error('the lane is closed');
      const at = now();
      const deliverAt = Math.max(at + sampleDelay(trace, offsetMs + (at - startMs)), last);
      last = deliverAt;
      queue.push({ at: deliverAt, deliver });
      arm();
      return deliverAt;
    },
    close() {
      closed = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      queue.length = 0;
    },
  };
}

/** Checks every file under `dir` (recursively); a missing directory holds no files. */
export function checkProfilesDir(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (abs, rel) => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    for (const e of entries) {
      const relPath = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(join(abs, e.name), relPath);
      else out.push({ file: relPath, problems: fileProblems(join(abs, e.name), relPath, e) });
    }
  };
  walk(dir, '');
  return out;
}

/**
 * A directory name follows the label rule; a file name is a label-like stem, then dotted tags
 * (a direction, or a transform and seed), then `.json`.
 */
function nameProblems(rel) {
  const parts = rel.split('/');
  const file = parts.pop();
  const [stem, ...tags] = file.split('.');
  const bad = (name) => labelProblems(name).length > 0;
  const out = parts.filter(bad).map((d) => `file name: directory ${quote(d)}`);
  if (bad(stem) || tags.at(-1) !== 'json' || !tags.slice(0, -1).every((t) => TAG_RE.test(t))) {
    out.push(`file name: ${quote(file)} is not <label>[.<direction or transform-seed>…].json`);
  }
  return out;
}

function fileProblems(abs, rel, entry) {
  const out = nameProblems(rel);
  if (!entry.isFile() || !rel.endsWith('.json')) return [...out, 'not a trace: only .json files'];
  const text = readFileSync(abs, 'utf8');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return [...out, 'json: does not parse'];
  }
  const problems = traceProblems(value);
  if (problems.length > 0) return [...out, ...problems];
  if (serializeTrace(value) !== text) out.push('canonical: not in the canonical form');
  return out;
}

// ---- CLI ----

function flags(argv, allowed, repeatable = []) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const k = a.slice(2);
    if (!allowed.includes(k) && !repeatable.includes(k)) throw usage(`unknown flag ${a}`);
    const v = argv[i + 1];
    if (v === undefined) throw usage(`${a} needs a value`);
    i += 1;
    if (repeatable.includes(k)) opts[k] = [...(opts[k] ?? []), v];
    else if (Object.hasOwn(opts, k)) throw usage(`${a} given twice`);
    else opts[k] = v;
  }
  return { positional, opts };
}

function usage(message) {
  const err = new Error(message);
  err.usage = true;
  return err;
}

const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

function need(opts, k) {
  if (opts[k] === undefined) throw usage(`--${k} is required`);
  return opts[k];
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'convert') {
    const { positional, opts } = flags(rest, ['split', 'out-up', 'out-down']);
    if (positional.length !== 1) throw usage('convert takes one round-trip trace');
    const [split, outUp, outDown] = ['split', 'out-up', 'out-down'].map((k) => need(opts, k));
    if (outUp === outDown) throw usage('--out-up and --out-down must differ');
    const { up, down } = convertTrace(readFileSync(positional[0], 'utf8'), split);
    writeFileSync(outUp, up);
    writeFileSync(outDown, down);
    return 0;
  }
  if (command === 'transform') {
    const { positional, opts } = flags(rest, ['transform', 'seed', 'with', 'out'], ['param']);
    if (positional.length !== 1) throw usage('transform takes one source trace');
    const params = {};
    for (const kv of opts.param ?? []) {
      const [k, v, extra] = kv.split('=');
      if (extra !== undefined || !k || !NUMBER_RE.test(v ?? '')) throw usage(`bad --param ${kv}`);
      if (Object.hasOwn(params, k)) throw usage(`--param ${k} given twice`);
      params[k] = Number(v);
    }
    const seed = need(opts, 'seed');
    if (!/^\d+$/.test(seed)) throw usage('--seed must be a non-negative integer');
    const second = opts.with === undefined ? undefined : readFileSync(opts.with, 'utf8');
    const spec = { transform: need(opts, 'transform'), params, seed: Number(seed) };
    writeFileSync(
      need(opts, 'out'),
      transformTrace(readFileSync(positional[0], 'utf8'), spec, second),
    );
    return 0;
  }
  if (command === 'check') {
    const { positional } = flags(rest, []);
    if (positional.length > 1) throw usage('check takes at most one directory');
    const report = checkProfilesDir(positional[0] ?? PROFILES_DIR);
    const bad = report.filter((e) => e.problems.length > 0);
    for (const e of bad) console.error(`${e.file}:\n  ${e.problems.join('\n  ')}`);
    if (bad.length > 0) return 1;
    console.log(`checked ${report.length} files`);
    return 0;
  }
  throw usage('usage: net-profiles.mjs convert|transform|check …');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`net-profiles: ${err.message}`);
    process.exitCode = err.usage ? 2 : 1;
  }
}
