// The server command's words: what its arguments ask for, how it says it is used, and its two
// questions over an input that is not a terminal.
import { PassThrough } from 'node:stream';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { asker, type Command, parseCommand, USAGE } from './serverCli';

const ID = '0123456789abcdef';
const DIR = '/srv/realm';
/** What a host types at the unseen question; made here so no scan takes it for a credential. */
const PHRASE = ['velvet', 'quasar', '0417'].join('-');

// --- the arguments ----------------------------------------------------------------------------

const COMMANDS: readonly {
  readonly kind: Command['kind'];
  readonly words: readonly string[];
  readonly command: Command;
}[] = [
  { kind: 'create', words: ['create', 'My world'], command: { kind: 'create', name: 'My world' } },
  { kind: 'start', words: ['start', ID], command: { kind: 'start', id: ID, options: {} } },
  {
    kind: 'backup',
    words: ['backup', ID, '/mnt/copy'],
    command: { kind: 'backup', id: ID, to: '/mnt/copy' },
  },
  {
    kind: 'restore',
    words: ['restore', ID, '/mnt/copy'],
    command: { kind: 'restore', id: ID, from: '/mnt/copy' },
  },
];

/** The options of `start` that take a value, with one as a host types it. */
const START_OPTIONS = [
  { option: 'address', value: '192.168.1.20' },
  { option: 'name', value: 'play.example.org:8443' },
  { option: 'cert', value: '/etc/ours/a=b.pem' },
  { option: 'key', value: '/etc/ours/key.pem' },
  { option: 'access', value: ' Open ' },
] as const;

describe('parseCommand', () => {
  // Strict: a member whose option was not given is absent, not undefined.
  it.each(COMMANDS)('[lpw-17.1] reads $kind', ({ words, command }) => {
    expect(parseCommand(words)).toStrictEqual(command);
  });

  it.each(COMMANDS)('[lpw-17.1] reads --dir of $kind in every form and place', ({
    words,
    command,
  }) => {
    const [word, ...rest] = words;
    const expected = { ...command, dir: DIR };
    expect(parseCommand(['--dir', DIR, ...words])).toStrictEqual(expected);
    expect(parseCommand([`--dir=${DIR}`, ...words])).toStrictEqual(expected);
    expect(parseCommand([word, '--dir', DIR, ...rest])).toStrictEqual(expected);
    expect(parseCommand([...words, '--dir', DIR])).toStrictEqual(expected);
    expect(parseCommand([...words, `--dir=${DIR}`])).toStrictEqual(expected);
  });

  it.each(START_OPTIONS)('[lpw-17.1] reads --$option of start in every form and place', ({
    option,
    value,
  }) => {
    const expected = { kind: 'start', id: ID, options: { [option]: value } };
    expect(parseCommand(['start', ID, `--${option}`, value])).toStrictEqual(expected);
    expect(parseCommand(['start', ID, `--${option}=${value}`])).toStrictEqual(expected);
    expect(parseCommand([`--${option}`, value, 'start', ID])).toStrictEqual(expected);
    expect(parseCommand([`--${option}=${value}`, 'start', ID])).toStrictEqual(expected);
  });

  it('[lpw-17.1] reads --new-password before and after the command', () => {
    const expected = { kind: 'start', id: ID, options: { newPassword: true } };
    expect(parseCommand(['start', ID, '--new-password'])).toStrictEqual(expected);
    expect(parseCommand(['--new-password', 'start', ID])).toStrictEqual(expected);
  });

  it('[lpw-17.1] reads every option of start together', () => {
    const typed = START_OPTIONS.flatMap(({ option, value }) => [`--${option}`, value]);
    expect(parseCommand([`--dir=${DIR}`, 'start', ...typed, ID, '--new-password'])).toStrictEqual({
      kind: 'start',
      dir: DIR,
      id: ID,
      options: {
        address: '192.168.1.20',
        name: 'play.example.org:8443',
        cert: '/etc/ours/a=b.pem',
        key: '/etc/ours/key.pem',
        access: ' Open ',
        newPassword: true,
      },
    });
  });

  it.each([
    { label: 'nothing', argv: [] },
    { label: 'an option and no command', argv: ['--dir', DIR] },
    { label: 'an unknown command', argv: ['list'] },
    { label: 'an empty command', argv: ['', ID] },
    { label: 'a word every object knows', argv: ['constructor', ID] },
    { label: 'an unknown option', argv: ['start', ID, '--port', '80'] },
    { label: 'an unknown option with its value', argv: ['start', ID, '--port=80'] },
    { label: 'an option every object knows', argv: ['start', ID, '--__proto__=x'] },
    { label: 'an option of one dash', argv: ['start', ID, '-d', DIR] },
    { label: '--dir twice', argv: ['--dir', DIR, 'create', 'w', '--dir', DIR] },
    { label: '--dir twice in two forms', argv: ['--dir', DIR, 'create', 'w', `--dir=${DIR}`] },
    { label: '--access twice', argv: ['start', ID, '--access=open', '--access=open'] },
    { label: '--new-password twice', argv: ['start', ID, '--new-password', '--new-password'] },
    { label: '--new-password with a value', argv: ['start', ID, '--new-password=yes'] },
    { label: '--dir with no value', argv: ['create', 'w', '--dir'] },
    { label: '--dir= with no value', argv: ['create', 'w', '--dir='] },
    { label: '--dir with an empty value', argv: ['create', 'w', '--dir', ''] },
    { label: '--address with no value', argv: ['start', ID, '--address'] },
    { label: '--address= with no value', argv: ['start', ID, '--address='] },
    { label: 'create with no name', argv: ['create'] },
    { label: 'create with an empty name', argv: ['create', ''] },
    { label: 'create with two names', argv: ['create', 'My', 'world'] },
    { label: 'start with no id', argv: ['start'] },
    { label: 'start with an empty id', argv: ['start', ''] },
    { label: 'start with two ids', argv: ['start', ID, ID] },
    { label: 'backup with no place', argv: ['backup', ID] },
    { label: 'backup with an empty place', argv: ['backup', ID, ''] },
    { label: 'backup with an empty id', argv: ['backup', '', '/a'] },
    { label: 'backup with two places', argv: ['backup', ID, '/a', '/b'] },
    { label: 'restore with no backup', argv: ['restore', ID] },
    { label: 'restore with an empty backup', argv: ['restore', ID, ''] },
    { label: 'restore with two backups', argv: ['restore', ID, '/a', '/b'] },
  ])('[lpw-17.1] asks for nothing with $label', ({ argv }) => {
    expect(parseCommand(argv)).toBeUndefined();
  });

  const others = COMMANDS.filter(({ kind }) => kind !== 'start');
  it.each(others)('[lpw-17.1] $kind takes no option of start', ({ words }) => {
    for (const { option, value } of START_OPTIONS) {
      expect(parseCommand([...words, `--${option}=${value}`]), option).toBeUndefined();
      expect(parseCommand([`--${option}`, value, ...words]), option).toBeUndefined();
    }
    expect(parseCommand([...words, '--new-password'])).toBeUndefined();
  });

  it('[lpw-17.1] never throws, whatever was typed', () => {
    const word = fc.oneof(
      fc.constantFrom('create', 'start', 'backup', 'restore', '--dir', '--name=', '--', '-', '='),
      fc.string(),
      fc.string().map((text) => `--${text}`),
    );
    fc.assert(
      fc.property(fc.array(word, { maxLength: 6 }), (argv) => {
        expect(() => parseCommand(argv)).not.toThrow();
      }),
    );
  });

  it.each([
    { label: '--password and a value', argv: ['start', ID, '--password', 'x'] },
    { label: 'one word with its value', argv: ['start', ID, '--password=x'] },
    { label: '--password alone', argv: ['start', ID, '--password'] },
    { label: 'a shorter spelling', argv: ['start', ID, '--pass', 'x'] },
    { label: 'one more word', argv: ['start', ID, 'x'] },
    { label: 'a word after --new-password', argv: ['start', ID, '--new-password', 'x'] },
  ])('[lpw-17.7] takes no password as $label', ({ argv }) => {
    expect(parseCommand(argv)).toBeUndefined();
  });
});

describe('USAGE', () => {
  it.each(['create', 'start', 'backup', 'restore'])('[lpw-17.1] names the command %s', (word) => {
    expect(USAGE).toMatch(new RegExp(`\\b${word}\\b`));
  });

  it.each([
    '--dir',
    '--address',
    '--name',
    '--cert',
    '--key',
    '--access',
    '--new-password',
  ])('[lpw-17.1] names the option %s', (option) => {
    expect(USAGE).toContain(option);
  });

  it('[lpw-17.7] offers no --password and shows nothing that was typed', () => {
    parseCommand(['start', ID, '--password', PHRASE]);
    expect(USAGE).not.toContain('--password');
    for (const typed of [ID, PHRASE]) expect(USAGE).not.toContain(typed);
  });
});

// --- the questions ----------------------------------------------------------------------------

/** Let the streams deliver what they hold. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function questions() {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk: Buffer) => {
    shown += chunk.toString();
  });
  return { input, output, shown: () => shown };
}

describe('asker, over an input that is not a terminal', () => {
  it('[lpw-17.7] keeps lines that arrived before their questions, in order', async () => {
    const { input, output } = questions();
    input.write(`open\n${PHRASE}\n`);
    const ask = asker(input, output);
    await settle();
    expect(await ask.access()).toBe('open');
    await settle();
    expect(await ask.password()).toBe(PHRASE);
    ask.close();
  });

  it('[lpw-17.7] keeps both lines of an input that has ended', async () => {
    const { input, output } = questions();
    input.end(`password\n${PHRASE}\n`);
    const ask = asker(input, output);
    await settle();
    expect(await ask.access()).toBe('password');
    expect(await ask.password()).toBe(PHRASE);
    ask.close();
  });

  it('[lpw-17.7] waits for a line that comes after its question, in pieces', async () => {
    const { input, output } = questions();
    const ask = asker(input, output);
    const rule = ask.access();
    await settle();
    input.write('op');
    await settle();
    input.write('en\n');
    expect(await rule).toBe('open');
    const typed = ask.password();
    await settle();
    input.write(`${PHRASE}\n`);
    expect(await typed).toBe(PHRASE);
    ask.close();
  });

  it('[lpw-17.7] leaves a carriage return out of the answers', async () => {
    const { input, output } = questions();
    input.write(`open\r\n${PHRASE}\r\n`);
    const ask = asker(input, output);
    expect(await ask.access()).toBe('open');
    expect(await ask.password()).toBe(PHRASE);
    ask.close();
  });

  it('[lpw-17.7] has no answers from an input that ended with none', async () => {
    const { input, output } = questions();
    input.end();
    const ask = asker(input, output);
    expect(await ask.access()).toBeUndefined();
    expect(await ask.password()).toBeUndefined();
    ask.close();
  });

  it('[lpw-17.7] has no password from an input that ends after the first answer', async () => {
    const { input, output } = questions();
    input.write('password\n');
    const ask = asker(input, output);
    expect(await ask.access()).toBe('password');
    const typed = ask.password();
    await settle();
    input.end();
    expect(await typed).toBeUndefined();
    ask.close();
  });

  it('[lpw-17.7] writes both questions and neither answer', async () => {
    const { input, output, shown } = questions();
    const ask = asker(input, output);
    const rule = ask.access();
    await settle();
    const first = shown();
    expect(first.trim()).not.toBe('');
    // A word no question would use by itself.
    input.write('zebra-9\n');
    await rule;
    const typed = ask.password();
    await settle();
    expect(shown().length).toBeGreaterThan(first.length);
    input.write(`${PHRASE}\n`);
    await typed;
    await settle();
    for (const answer of ['zebra-9', PHRASE]) expect(shown()).not.toContain(answer);
    ask.close();
  });

  it('[lpw-17.7] may be closed more than once, and shows nothing for it', async () => {
    const { input, output, shown } = questions();
    input.write('open\n');
    const ask = asker(input, output);
    expect(await ask.access()).toBe('open');
    await settle();
    const before = shown();
    ask.close();
    ask.close();
    input.write(`${PHRASE}\n`);
    await settle();
    expect(shown()).toBe(before);
  });
});
