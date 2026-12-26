// The server command's words: what its arguments ask for, how it says it is used, and its two
// questions, over an input that is not a terminal and on one.
import { PassThrough, Writable } from 'node:stream';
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

/** The options of `start` for a domain, the member each is read into, and a value as typed. */
const DOMAIN_OPTIONS = [
  { option: 'domain', member: 'domain', value: 'play.example.org' },
  {
    option: 'acme-directory',
    member: 'acmeDirectory',
    value: 'https://ca.example.org/directory?a=b',
  },
  { option: 'challenge-port', member: 'challengePort', value: '8080' },
] as const;

describe('parseCommand, the options of a domain', () => {
  it.each(DOMAIN_OPTIONS)('[lpw-48.1] reads --$option of start in every form and place', ({
    option,
    member,
    value,
  }) => {
    const expected = { kind: 'start', id: ID, options: { [member]: value } };
    expect(parseCommand(['start', ID, `--${option}`, value])).toStrictEqual(expected);
    expect(parseCommand(['start', ID, `--${option}=${value}`])).toStrictEqual(expected);
    expect(parseCommand([`--${option}`, value, 'start', ID])).toStrictEqual(expected);
    expect(parseCommand([`--${option}=${value}`, 'start', ID])).toStrictEqual(expected);
  });

  it('[lpw-48.1] reads all three together, beside another option', () => {
    const typed = DOMAIN_OPTIONS.flatMap(({ option, value }) => [`--${option}`, value]);
    expect(parseCommand(['start', ID, ...typed, '--access=open'])).toStrictEqual({
      kind: 'start',
      id: ID,
      options: {
        domain: 'play.example.org',
        acmeDirectory: 'https://ca.example.org/directory?a=b',
        challengePort: '8080',
        access: 'open',
      },
    });
  });

  const others = COMMANDS.filter(({ kind }) => kind !== 'start');
  it.each(others)('[lpw-48.1] $kind takes none of them', ({ words, command }) => {
    expect(parseCommand(words)).toStrictEqual(command);
    for (const { option, value } of DOMAIN_OPTIONS) {
      expect(parseCommand([...words, `--${option}=${value}`]), option).toBeUndefined();
      expect(parseCommand([`--${option}`, value, ...words]), option).toBeUndefined();
    }
  });

  it.each(DOMAIN_OPTIONS)('[lpw-48.1] asks for nothing with --$option given twice', ({
    option,
    value,
  }) => {
    const once = ['start', ID, `--${option}`, value];
    expect(parseCommand(once)).toBeDefined();
    expect(parseCommand([...once, `--${option}`, value])).toBeUndefined();
    expect(parseCommand([...once, `--${option}=${value}`])).toBeUndefined();
  });

  it.each(DOMAIN_OPTIONS)('[lpw-48.1] asks for nothing with --$option and no value', ({
    option,
    value,
  }) => {
    expect(parseCommand(['start', ID, `--${option}`, value])).toBeDefined();
    expect(parseCommand(['start', ID, `--${option}`])).toBeUndefined();
    expect(parseCommand(['start', ID, `--${option}=`])).toBeUndefined();
    expect(parseCommand(['start', ID, `--${option}`, ''])).toBeUndefined();
  });
});

describe('USAGE, the options of a domain', () => {
  it.each(DOMAIN_OPTIONS)('[lpw-48.1] names --$option', ({ option }) => {
    expect(USAGE).toContain(`--${option} `);
  });

  it('[lpw-48.2] offers no option for an account key, an e-mail or a token', () => {
    const offered = new Set(USAGE.match(/--[a-z][a-z-]*/g));
    // `--key` names the file of a certificate's key and is older than the domain.
    expect([...offered].filter((option) => /key|mail|contact|token|secret/.test(option))).toEqual([
      '--key',
    ]);
  });
});

const PUBLIC_ADDRESS = '8.8.8.8';

describe('parseCommand, the public address', () => {
  it.each([
    { label: 'after the id', argv: ['start', ID, '--public-address', PUBLIC_ADDRESS] },
    { label: 'after the id with =', argv: ['start', ID, `--public-address=${PUBLIC_ADDRESS}`] },
    { label: 'before the id', argv: ['start', '--public-address', PUBLIC_ADDRESS, ID] },
    { label: 'before the command', argv: ['--public-address', PUBLIC_ADDRESS, 'start', ID] },
    {
      label: 'before the command with =',
      argv: [`--public-address=${PUBLIC_ADDRESS}`, 'start', ID],
    },
  ])('[lpw-49.1] reads --public-address of start $label', ({ argv }) => {
    expect(parseCommand(argv)).toStrictEqual({
      kind: 'start',
      id: ID,
      options: { publicAddress: PUBLIC_ADDRESS },
    });
  });

  it('[lpw-49.1] reads --public-address beside --address and the options of an authority', () => {
    const typed = [
      '--address=192.168.1.20',
      `--public-address=${PUBLIC_ADDRESS}`,
      '--acme-directory=https://ca.example.org/directory',
      '--challenge-port=8080',
    ];
    expect(parseCommand(['start', ID, ...typed])).toStrictEqual({
      kind: 'start',
      id: ID,
      options: {
        address: '192.168.1.20',
        publicAddress: PUBLIC_ADDRESS,
        acmeDirectory: 'https://ca.example.org/directory',
        challengePort: '8080',
      },
    });
  });

  const others = COMMANDS.filter(({ kind }) => kind !== 'start');
  it.each(others)('[lpw-49.1] $kind takes no --public-address', ({ words, command }) => {
    expect(parseCommand(words)).toStrictEqual(command);
    expect(parseCommand([...words, `--public-address=${PUBLIC_ADDRESS}`])).toBeUndefined();
    expect(parseCommand(['--public-address', PUBLIC_ADDRESS, ...words])).toBeUndefined();
  });

  it('[lpw-49.1] asks for nothing with --public-address given twice', () => {
    const once = ['start', ID, '--public-address', PUBLIC_ADDRESS];
    expect(parseCommand(once)).toBeDefined();
    expect(parseCommand([...once, '--public-address', PUBLIC_ADDRESS])).toBeUndefined();
    expect(parseCommand([...once, `--public-address=${PUBLIC_ADDRESS}`])).toBeUndefined();
  });

  it('[lpw-49.1] asks for nothing with --public-address and no value', () => {
    expect(parseCommand(['start', ID, '--public-address', PUBLIC_ADDRESS])).toBeDefined();
    expect(parseCommand(['start', ID, '--public-address'])).toBeUndefined();
    expect(parseCommand(['start', ID, '--public-address='])).toBeUndefined();
    expect(parseCommand(['start', ID, '--public-address', ''])).toBeUndefined();
  });

  it('[lpw-49.1] USAGE names --public-address and what it takes', () => {
    expect(USAGE).toContain('--public-address <ipv4>');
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

const CTRL_C = String.fromCharCode(0x03);
const CTRL_D = String.fromCharCode(0x04);
const CTRL_A = String.fromCharCode(0x01);
const CTRL_U = String.fromCharCode(0x15);
const CTRL_W = String.fromCharCode(0x17);
const ESC = String.fromCharCode(0x1b);
const DEL = String.fromCharCode(0x7f);
/** One character of four bytes, and of two units of a string. */
const WIDE = String.fromCodePoint(0x1f409);

const RAW_ON = '<raw on>';
const RAW_OFF = '<raw off>';
const INTERRUPTED = '<interrupted>';

/** An asker on a terminal; `events` holds what was done to the terminal, in order. */
function onTerminal() {
  const events: string[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (raw: boolean) => {
      events.push(raw ? RAW_ON : RAW_OFF);
    },
  });
  const output = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      events.push(chunk.toString());
      done();
    },
  });
  const ask = asker(input, output, () => {
    events.push(INTERRUPTED);
  });
  const press = async (keys: string | Buffer): Promise<void> => {
    input.write(typeof keys === 'string' ? Buffer.from(keys) : keys);
    await settle();
  };
  return { ask, events, press };
}

/** What the password question answers when `chunks` are typed at it. */
async function answerTo(...chunks: readonly (string | Buffer)[]): Promise<string | undefined> {
  const { ask, press } = onTerminal();
  const answer = ask.password();
  await settle();
  for (const chunk of chunks) await press(chunk);
  const typed = await answer;
  ask.close();
  return typed;
}

describe('asker, on a terminal', () => {
  it('[lpw-17.7] reads the password raw, and puts the terminal back before the line ends', async () => {
    const { ask, events, press } = onTerminal();
    const answer = ask.password();
    await settle();
    expect(events).toContain(RAW_ON);
    expect(events).not.toContain(RAW_OFF);
    const asked = events.length;
    await press(PHRASE);
    expect(events).toHaveLength(asked);
    await press('\r');
    expect(await answer).toBe(PHRASE);
    await settle();
    expect(events.slice(asked)).toEqual([RAW_OFF, '\n']);
    ask.close();
  });

  it('[lpw-17.7] writes the question and a line break, and no key', async () => {
    const { ask, events, press } = onTerminal();
    const written = (): string =>
      events.filter((event) => event !== RAW_ON && event !== RAW_OFF).join('');
    const answer = ask.password();
    await settle();
    const question = written();
    expect(question.trim()).not.toBe('');
    for (const key of [...PHRASE, 'x', DEL, `${ESC}[A`, '\r']) await press(key);
    expect(await answer).toBe(PHRASE);
    await settle();
    expect(written()).toBe(`${question}\n`);
    expect(written()).not.toContain(PHRASE);
    ask.close();
  });

  it.each([
    { label: 'a carriage return', enter: '\r' },
    { label: 'a line feed', enter: '\n' },
  ])('[lpw-17.7] ends the answer at $label', async ({ enter }) => {
    expect(await answerTo(`abc${enter}`)).toBe('abc');
  });

  it.each([
    { label: 'DEL takes back the last character', keys: `abx${DEL}c\r`, typed: 'abc' },
    { label: 'backspace takes back the last character', keys: 'abx\bc\r', typed: 'abc' },
    { label: 'DEL takes back a wide character whole', keys: `ab${WIDE}${DEL}\r`, typed: 'ab' },
    { label: 'backspace takes back a wide character whole', keys: `ab${WIDE}\b\r`, typed: 'ab' },
    { label: 'DEL with nothing typed takes back nothing', keys: `${DEL}abc\r`, typed: 'abc' },
  ])('[lpw-17.7] $label', async ({ keys, typed }) => {
    expect(await answerTo(keys)).toBe(typed);
  });

  it.each([
    { label: 'Ctrl-U takes back all', keys: `oops oops${CTRL_U}${PHRASE}\r`, typed: PHRASE },
    { label: 'Ctrl-U alone leaves an empty answer', keys: `oops oops${CTRL_U}\r`, typed: '' },
    {
      label: 'Ctrl-W takes back the last word and the spaces after it',
      keys: `one two ${CTRL_W}three\r`,
      typed: 'one three',
    },
    { label: 'Ctrl-W takes back the one word there is', keys: `one${CTRL_W}\r`, typed: '' },
    { label: 'another control key is dropped by itself', keys: `ab${CTRL_A}c\r`, typed: 'abc' },
  ])('[lpw-17.7] $label', async ({ keys, typed }) => {
    expect(await answerTo(keys)).toBe(typed);
  });

  it.each([
    { label: 'Ctrl-U', key: CTRL_U },
    { label: 'Ctrl-W', key: CTRL_W },
  ])('[lpw-17.7] $label writes nothing', async ({ key }) => {
    const { ask, events, press } = onTerminal();
    const answer = ask.password();
    await settle();
    const asked = [...events];
    await press(`one two${key}`);
    expect(events).toEqual(asked);
    await press('\r');
    await answer;
    ask.close();
  });

  it.each([
    { label: 'what was typed', keys: `abc${CTRL_D}`, typed: 'abc' },
    { label: 'nothing when nothing was typed', keys: CTRL_D, typed: undefined },
  ])('[lpw-17.7] Ctrl-D answers $label', async ({ keys, typed }) => {
    expect(await answerTo(keys)).toBe(typed);
  });

  it.each([
    { label: 'Ctrl-C', keys: CTRL_C },
    { label: 'Ctrl-C after typed characters', keys: `ab${CTRL_C}` },
    { label: 'Ctrl-C after an Escape', keys: `${ESC}${CTRL_C}` },
    { label: 'Ctrl-C inside an unfinished sequence', keys: `${ESC}[${CTRL_C}` },
  ])('[lpw-17.7] $label puts the terminal back, then interrupts', async ({ keys }) => {
    const { ask, events, press } = onTerminal();
    const answer = ask.password();
    await settle();
    const asked = events.length;
    await press(keys);
    expect(events.slice(asked, asked + 2)).toEqual([RAW_OFF, INTERRUPTED]);
    expect(events.filter((event) => event === INTERRUPTED)).toHaveLength(1);
    ask.close();
    await answer;
  });

  it.each([
    { label: 'an arrow', sequence: `${ESC}[A` },
    { label: 'an arrow with Ctrl', sequence: `${ESC}[1;5C` },
    { label: 'Delete', sequence: `${ESC}[3~` },
    { label: 'F1', sequence: `${ESC}OP` },
  ])('[lpw-17.7] the sequence of $label adds nothing', async ({ sequence }) => {
    expect(await answerTo(`ab${sequence}c\r`)).toBe('abc');
  });

  it.each([
    'A',
    'B',
    'C',
    'D',
    'E',
  ])("[lpw-17.7] a console's function key ESC [ [ %s adds nothing", async (letter) => {
    expect(await answerTo(`ab${ESC}[[${letter}cd\r`)).toBe('abcd');
  });

  it.each([
    { last: '^', sequence: `${ESC}[5^` },
    { last: '@', sequence: `${ESC}[2@` },
    { last: '_', sequence: `${ESC}[1;5_` },
  ])('[lpw-17.7] a sequence ends at its last byte $last, which is no letter', async ({
    sequence,
  }) => {
    expect(await answerTo(`ab${sequence}cd\r`)).toBe('abcd');
  });

  it.each([
    { label: 'Enter after an Escape', keys: `abc${ESC}\r`, typed: 'abc' },
    { label: 'a character after an Escape', keys: `ab${ESC}c\r`, typed: 'abc' },
    { label: 'Enter inside an unfinished sequence', keys: `ab${ESC}[\r`, typed: 'ab' },
    { label: 'DEL inside an unfinished sequence', keys: `abc${ESC}[${DEL}d\r`, typed: 'abd' },
  ])('[lpw-17.7] $label is its own key', async ({ keys, typed }) => {
    expect(await answerTo(keys)).toBe(typed);
  });

  it.each([1, 2, 3])('[lpw-17.7] reads a character cut after its byte %i', async (cut) => {
    const bytes = Buffer.from(`a${WIDE}b\r`);
    const at = 1 + cut;
    expect(await answerTo(bytes.subarray(0, at), bytes.subarray(at))).toBe(`a${WIDE}b`);
  });

  it('[lpw-17.7] a close during the question puts the terminal back and answers nothing', async () => {
    const { ask, events, press } = onTerminal();
    const answer = ask.password();
    await settle();
    await press('ab');
    expect(events).not.toContain(RAW_OFF);
    ask.close();
    expect(await answer).toBeUndefined();
    expect(events.filter((event) => event === RAW_ON || event === RAW_OFF).at(-1)).toBe(RAW_OFF);
  });

  it('[lpw-17.7] asks who may join with the terminal as it is', async () => {
    const { ask, events, press } = onTerminal();
    const answer = ask.access();
    await settle();
    await press('open\n');
    expect(await answer).toBe('open');
    ask.close();
    expect(events).not.toContain(RAW_ON);
    expect(events).not.toContain(RAW_OFF);
  });
});
