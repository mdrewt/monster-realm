// The experiment's docs state the one-build runner, --against and the door walk's counting as
// current (docs/net-experiment.md and the netcode-smoothness skill).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');
const DOC = 'docs/net-experiment.md';
const SKILL = '.claude/skills/netcode-smoothness/SKILL.md';

const absent = (text, path, phrases) => {
  for (const phrase of phrases) {
    assert.ok(!text.includes(phrase), `${path} still says ${JSON.stringify(phrase)}`);
  }
};
const present = (text, path, phrases) => {
  for (const phrase of phrases) {
    assert.ok(text.includes(phrase), `${path} does not say ${JSON.stringify(phrase)}`);
  }
};

test('docs/net-experiment.md no longer describes the three-arm runner [wr261204-y10.3]', () => {
  absent(read(DOC), DOC, [
    'db32b1a7',
    'VITE_MR_REMOTE_WATCHER',
    'three arms',
    'each arm',
    'every arm',
    '(3 arms)',
    'three-arm verdict',
    'armsByStart',
    'trees/',
  ]);
});

test('docs/net-experiment.md states the one-build record, --against and the door walk counting [wr261204-y10.3]', () => {
  const text = read(DOC);
  present(text, DOC, [
    '--against',
    'record.json',
    'arrival_stand_ms',
    'just net-experiment record',
    'the build it runs on',
  ]);
  for (const heading of ['### The bound checks', '### The model figures']) {
    assert.match(text, new RegExp(`^${heading}`, 'm'), heading);
  }
  for (let b = 1; b <= 8; b += 1) {
    assert.match(text, new RegExp(`^\\| B${b} \\|`, 'm'), `a table row for B${b}`);
  }
});

test('the netcode-smoothness skill points at the one-build runner, --against and arrival_stand_ms [wr261204-y10.3]', () => {
  const text = read(SKILL);
  present(text, SKILL, [
    'docs/net-experiment.md',
    '--against',
    'arrival_stand_ms',
    'the build it runs on',
  ]);
  absent(text, SKILL, ['db32b1a7', 'three arms']);
});
