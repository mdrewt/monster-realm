// The world name a browser bind asks a ticket for, held to the one table of return addresses the
// client's own name rule is held to as well (client/src/net/worldTicket.test.ts).

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type BindName,
  type BindNameRefusal,
  deriveBindName,
  SPECIAL_PURPOSE_BLOCKS,
} from './bindName.ts';
import {
  PUBLIC_SUFFIX_FETCHED,
  PUBLIC_SUFFIX_RULES,
  PUBLIC_SUFFIX_SOURCE,
  PUBLIC_SUFFIX_VERSION,
} from './publicSuffixes.ts';

interface VectorRow {
  readonly return: string;
  /** Overrides the table's own `db`. */
  readonly db?: string;
  readonly name: string | null;
  readonly refused?: BindNameRefusal;
  /** The name derived with `loopback: true`, where that differs. */
  readonly loopback?: string;
}

const TABLE = JSON.parse(
  readFileSync(new URL('./bindName.vectors.json', import.meta.url), 'utf8'),
) as { readonly db: string; readonly rows: readonly VectorRow[] };

const DB = 'world-1';
const dbOf = (row: VectorRow): string => row.db ?? TABLE.db;

/** The answer that carries `name`: its address is the name less its scheme and its database. */
const named = (name: string, db: string): BindName => ({
  kind: 'name',
  name,
  address: name.slice(name.indexOf(':') + 1, -(db.length + 1)),
});
const refused = (reason: BindNameRefusal): BindName => ({ kind: 'refused', reason });

/** What the table gives for `row`, with the loopback option or without it. */
function expectedOf(row: VectorRow, loopback: boolean): BindName {
  const name = loopback ? (row.loopback ?? row.name) : row.name;
  if (name !== null) return named(name, dbOf(row));
  if (row.refused === undefined) throw new Error(`no reason in the row of ${row.return}`);
  return refused(row.refused);
}

/** Each row's input beside an answer, so that a difference names the address it is about. */
const answers = (answer: (row: VectorRow) => BindName) =>
  TABLE.rows.map((row) => ({ return: row.return, db: dbOf(row), answer: answer(row) }));

describe('deriveBindName, held to the table of return addresses', () => {
  it('gives what the table gives when called with no options acs-16.2', () => {
    expect(answers((row) => deriveBindName(row.return, dbOf(row)))).toEqual(
      answers((row) => expectedOf(row, false)),
    );
  });

  it('gives what the table gives with the loopback option off acs-16.2', () => {
    expect(answers((row) => deriveBindName(row.return, dbOf(row), { loopback: false }))).toEqual(
      answers((row) => expectedOf(row, false)),
    );
  });

  it('gives what the table gives with the loopback option on acs-16.2', () => {
    expect(answers((row) => deriveBindName(row.return, dbOf(row), { loopback: true }))).toEqual(
      answers((row) => expectedOf(row, true)),
    );
  });

  it('compares this many different rows of each kind acs-16.2', () => {
    const refusals = (reason: BindNameRefusal) =>
      TABLE.rows.filter((row) => row.name === null && row.refused === reason).length;
    expect({
      total: TABLE.rows.length,
      different: new Set(TABLE.rows.map((row) => JSON.stringify([row.return, dbOf(row)]))).size,
      signed: TABLE.rows.filter((row) => row.name !== null).length,
      return: refusals('return'),
      domain: refusals('domain'),
      address: refusals('address'),
      db: refusals('db'),
      loopback: TABLE.rows.filter((row) => row.loopback !== undefined).length,
    }).toEqual({
      total: 192,
      different: 192,
      signed: 50,
      return: 53,
      domain: 36,
      address: 46,
      db: 7,
      loopback: 4,
    });
  });
});

describe('deriveBindName, one rule at a time', () => {
  it('always writes the port acs-16.2', () => {
    expect(deriveBindName('https://friends.example.com', DB)).toEqual({
      kind: 'name',
      name: 'dns:friends.example.com:443/world-1',
      address: 'friends.example.com:443',
    });
  });

  it('keeps the brackets of an IPv6 address acs-16.2', () => {
    expect(deriveBindName('https://[2606:4700:4700::1111]', DB)).toEqual({
      kind: 'name',
      name: 'ip:[2606:4700:4700::1111]:443/world-1',
      address: '[2606:4700:4700::1111]:443',
    });
  });

  it('refuses a domain under no listed suffix acs-16.2', () => {
    expect(deriveBindName('https://server.com', DB).kind).toBe('name');
    expect(deriveBindName('https://server.lan', DB)).toEqual(refused('domain'));
  });

  it('takes one label more than a wildcard rule for a public suffix acs-16.2', () => {
    expect(deriveBindName('https://x.ck', DB)).toEqual(refused('domain'));
    expect(deriveBindName('https://a.x.ck', DB).kind).toBe('name');
  });

  it('signs the name an exception rule takes out of a wildcard rule acs-16.2', () => {
    expect(deriveBindName('https://x.kawasaki.jp', DB)).toEqual(refused('domain'));
    expect(deriveBindName('https://city.kawasaki.jp', DB).kind).toBe('name');
  });

  it('matches a non-ASCII rule in its ASCII form acs-16.2', () => {
    expect(deriveBindName('https://xn--55qx5d.cn', DB)).toEqual(refused('domain'));
    expect(deriveBindName('https://x.xn--55qx5d.cn', DB).kind).toBe('name');
  });

  it('does not apply the suffixes of the private section acs-16.2', () => {
    expect(deriveBindName('https://github.io', DB).kind).toBe('name');
    expect(deriveBindName('https://blogspot.com', DB).kind).toBe('name');
  });

  it.each([
    'x.onion',
    'a.x.onion',
    'x.home.arpa',
    'a.x.home.arpa',
  ])('refuses the special-use name %s acs-16.2', (host) => {
    expect(deriveBindName(`https://${host}`, DB)).toEqual(refused('domain'));
  });

  it('signs a host of 253 characters and refuses one of 254 acs-16.2', () => {
    const hostOf = (length: number): string => {
      const head = `${'a'.repeat(60)}.`.repeat(3);
      const tail = '.example.com';
      return `${head}${'b'.repeat(length - head.length - tail.length)}${tail}`;
    };
    expect(hostOf(253)).toHaveLength(253);
    expect(deriveBindName(`https://${hostOf(253)}`, DB)).toEqual(
      named(`dns:${hostOf(253)}:443/world-1`, DB),
    );
    expect(deriveBindName(`https://${hostOf(254)}`, DB)).toEqual(refused('domain'));
  });

  it('signs a name of 512 characters and refuses one of 513 acs-16.2', () => {
    const before = 'dns:friends.example.com:443/';
    const longest = 'd'.repeat(512 - before.length);
    const answer = deriveBindName('https://friends.example.com', longest);
    expect(answer).toEqual(named(`${before}${longest}`, longest));
    expect(deriveBindName('https://friends.example.com', `${longest}d`)).toEqual(refused('db'));
  });
});

describe('deriveBindName, what it refuses', () => {
  it('refuses as `return` an address that is no https origin acs-16.1', () => {
    expect(deriveBindName('https://friends.example.com:8443', DB).kind).toBe('name');
    expect(deriveBindName('http://friends.example.com:8443', DB)).toEqual(refused('return'));
    expect(deriveBindName('https://friends.example.com:8443/', DB)).toEqual(refused('return'));
  });

  it('refuses as `domain` a name that is not a public one acs-16.1', () => {
    expect(deriveBindName('https://friends.example.com:8443', DB).kind).toBe('name');
    expect(deriveBindName('https://friends.example.lan:8443', DB)).toEqual(refused('domain'));
  });

  it('refuses as `address` an address that is not globally reachable acs-16.1', () => {
    expect(deriveBindName('https://8.8.8.8:8443', DB).kind).toBe('name');
    expect(deriveBindName('https://10.8.8.8:8443', DB)).toEqual(refused('address'));
  });

  it('refuses as `address` the port 0 acs-16.1', () => {
    expect(deriveBindName('https://8.8.8.8:1', DB).kind).toBe('name');
    expect(deriveBindName('https://8.8.8.8:0', DB)).toEqual(refused('address'));
  });

  it('refuses as `db` a database name of other characters acs-16.1', () => {
    expect(deriveBindName('https://friends.example.com:8443', 'world_1').kind).toBe('name');
    expect(deriveBindName('https://friends.example.com:8443', 'world.1')).toEqual(refused('db'));
  });

  it('answers the first rule that fails acs-16.1', () => {
    expect(deriveBindName('http://server.lan:0', 'world.1')).toEqual(refused('return'));
    expect(deriveBindName('https://server.lan:0', 'world.1')).toEqual(refused('domain'));
    expect(deriveBindName('https://friends.example.com:0', 'world.1')).toEqual(refused('address'));
  });

  it.each([
    ['http://localhost:3000', 'dns:localhost:3000/world-1'],
    ['http://127.0.0.1:3000', 'ip:127.0.0.1:3000/world-1'],
    ['http://[::1]:3000', 'ip:[::1]:3000/world-1'],
  ])('takes %s with the loopback option alone acs-16.1', (address, name) => {
    expect(deriveBindName(address, DB, { loopback: true })).toEqual(named(name, DB));
    expect(deriveBindName(address, DB, { loopback: false })).toEqual(refused('return'));
    expect(deriveBindName(address, DB, {})).toEqual(refused('return'));
    expect(deriveBindName(address, DB)).toEqual(refused('return'));
  });

  it('holds a loopback address to the port and database rules acs-16.1', () => {
    const on = { loopback: true };
    expect(deriveBindName('http://localhost:0', DB, on)).toEqual(refused('address'));
    expect(deriveBindName('http://localhost:3000', 'world.1', on)).toEqual(refused('db'));
  });
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;

describe('the public suffix snapshot', () => {
  it('names its source, its version and the day it was fetched acs-16.2', () => {
    expect(PUBLIC_SUFFIX_SOURCE).toBe('https://publicsuffix.org/list/public_suffix_list.dat');
    expect(PUBLIC_SUFFIX_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_UTC$/);
    expect(PUBLIC_SUFFIX_FETCHED).toMatch(DATE);
  });

  it('holds rules alone, each one once acs-16.2', () => {
    const notRules = PUBLIC_SUFFIX_RULES.filter(
      (rule) => !/^\S+$/.test(rule) || rule.startsWith('//'),
    );
    expect(notRules).toEqual([]);
    expect(new Set(PUBLIC_SUFFIX_RULES).size).toBe(PUBLIC_SUFFIX_RULES.length);
  });

  it('holds the whole ICANN section and nothing of the private one acs-16.2', () => {
    expect(PUBLIC_SUFFIX_RULES.length).toBeGreaterThanOrEqual(6000);
    expect(PUBLIC_SUFFIX_RULES).toEqual(
      expect.arrayContaining(['com', 'co.uk', '*.ck', '!www.ck', '公司.cn']),
    );
    expect(PUBLIC_SUFFIX_RULES).not.toContain('github.io');
    expect(PUBLIC_SUFFIX_RULES).not.toContain('blogspot.com');
  });
});

/** The IPv4 blocks the desktop's certificate command refuses (desktop/electron/src/acme.ts). */
const IPV4_BLOCKS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

const IPV6_BLOCKS = [
  '::1/128',
  '::/128',
  '::ffff:0:0/96',
  '64:ff9b::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '2620:4f:8000::/48',
  '3fff::/20',
  '5f00::/16',
  'fc00::/7',
  'fe80::/10',
];

/** The first address of an IPv4 block and the one after its last, as numbers. */
function rangeOf(block: string): { readonly from: number; readonly to: number } {
  const [address = '', prefix = ''] = block.split('/');
  const from = address.split('.').reduce((sum, byte) => sum * 256 + Number(byte), 0);
  return { from, to: from + 2 ** (32 - Number(prefix)) };
}

describe('the special-purpose address blocks', () => {
  it('name both IANA registries and the day they were fetched acs-16.2', () => {
    for (const registry of [
      'https://www.iana.org/assignments/iana-ipv4-special-registry/',
      'https://www.iana.org/assignments/iana-ipv6-special-registry/',
    ]) {
      expect(SPECIAL_PURPOSE_BLOCKS.source).toContainEqual(
        expect.stringMatching(new RegExp(`^${registry.replaceAll('.', '\\.')}`)),
      );
    }
    expect(SPECIAL_PURPOSE_BLOCKS.fetched).toMatch(DATE);
  });

  it('hold every IPv4 block the certificate command refuses acs-16.2', () => {
    expect(SPECIAL_PURPOSE_BLOCKS.ipv4).toEqual(expect.arrayContaining(IPV4_BLOCKS));
  });

  it('hold no IPv4 address the certificate command takes acs-16.2', () => {
    const known = IPV4_BLOCKS.map(rangeOf);
    const beyond = SPECIAL_PURPOSE_BLOCKS.ipv4.filter((block) => {
      const { from, to } = rangeOf(block);
      return !known.some((range) => from >= range.from && to <= range.to);
    });
    expect(beyond).toEqual([]);
  });

  it('hold every IPv6 block of the registry acs-16.2', () => {
    expect(SPECIAL_PURPOSE_BLOCKS.ipv6).toEqual(expect.arrayContaining(IPV6_BLOCKS));
  });
});
