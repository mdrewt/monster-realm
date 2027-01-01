import { BlockList, isIPv4 } from 'node:net';
import { domainToASCII } from 'node:url';
import { PUBLIC_SUFFIX_RULES } from './publicSuffixes.ts';
import { MAX_WORLD_NAME_LENGTH } from './worldTicket.ts';

/** Which rule refused a return address or a database. */
export type BindNameRefusal = 'return' | 'domain' | 'address' | 'db';

export type BindName =
  /** `address` is `<host>:<port>` exactly as `name` carries it. */
  | { readonly kind: 'name'; readonly name: string; readonly address: string }
  | { readonly kind: 'refused'; readonly reason: BindNameRefusal };

/**
 * The special-purpose address blocks: every block of IANA's two registries as fetched on
 * `fetched`, and IPv4 multicast, which the IPv4 registry does not list and no certificate
 * authority certifies either. `docs/account-service.md` says how this snapshot is refreshed.
 */
export const SPECIAL_PURPOSE_BLOCKS = {
  source: [
    'https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry-1.csv',
    'https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry-1.csv',
  ],
  fetched: '2027-01-01',
  ipv4: [
    '0.0.0.0/8',
    '0.0.0.0/32',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.0.0.0/29',
    '192.0.0.8/32',
    '192.0.0.9/32',
    '192.0.0.10/32',
    '192.0.0.170/32',
    '192.0.0.171/32',
    '192.0.2.0/24',
    '192.31.196.0/24',
    '192.52.193.0/24',
    '192.88.99.0/24',
    '192.88.99.2/32',
    '192.168.0.0/16',
    '192.175.48.0/24',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '224.0.0.0/4',
    '240.0.0.0/4',
    '255.255.255.255/32',
  ],
  ipv6: [
    '::1/128',
    '::/128',
    '::ffff:0:0/96',
    '64:ff9b::/96',
    '64:ff9b:1::/48',
    '100::/64',
    '100:0:0:1::/64',
    '2001::/23',
    '2001::/32',
    '2001:1::1/128',
    '2001:1::2/128',
    '2001:1::3/128',
    '2001:2::/48',
    '2001:3::/32',
    '2001:4:112::/48',
    '2001:10::/28',
    '2001:20::/28',
    '2001:30::/28',
    '2001:db8::/32',
    '2002::/16',
    '2620:4f:8000::/48',
    '3fff::/20',
    '5f00::/16',
    'fc00::/7',
    'fe80::/10',
  ],
} as const satisfies {
  readonly source: readonly string[];
  readonly fetched: string;
  readonly ipv4: readonly string[];
  readonly ipv6: readonly string[];
};

const HTTPS = 'https:';
const HTTP = 'http:';
/** The hosts the `local-dev` profile takes over `http:`: the spellings a redirect address has. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_PORT = { [HTTPS]: '443', [HTTP]: '80' } as const;
const DB = /^[A-Za-z0-9_-]+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
/**
 * Top-level names the public suffix list's ICANN section holds suffixes under that no certificate
 * authority certifies for a server: the infrastructure names (`home.arpa` repeats on every
 * network) and Tor's.
 */
const SPECIAL_USE_TOP_LEVELS: ReadonlySet<string> = new Set(['arpa', 'onion']);

// One list per family: a `BlockList` also matches an IPv4 address against an IPv6 block.
const special = { ipv4: blockList(SPECIAL_PURPOSE_BLOCKS.ipv4, 'ipv4'), ipv6: new BlockList() };
for (const block of SPECIAL_PURPOSE_BLOCKS.ipv6) addBlock(special.ipv6, block, 'ipv6');
/** The global unicast space: an IPv6 address outside it is not one a browser reaches a server at. */
const globalUnicast = blockList(['2000::/3'], 'ipv6');

function blockList(blocks: readonly string[], family: 'ipv4' | 'ipv6'): BlockList {
  const list = new BlockList();
  for (const block of blocks) addBlock(list, block, family);
  return list;
}

function addBlock(list: BlockList, block: string, family: 'ipv4' | 'ipv6'): void {
  const slash = block.indexOf('/');
  list.addSubnet(block.slice(0, slash), Number(block.slice(slash + 1)), family);
}

// The list's rules in the spelling a URL's host has, by kind: `*.ck` is held as `ck`, and
// `!www.ck` as `www.ck`.
const suffixes = new Set<string>();
const wildcards = new Set<string>();
const exceptions = new Set<string>();
for (const rule of PUBLIC_SUFFIX_RULES) {
  if (rule.startsWith('!')) exceptions.add(domainToASCII(rule.slice(1)));
  else if (rule.startsWith('*.')) wildcards.add(domainToASCII(rule.slice(2)));
  else suffixes.add(domainToASCII(rule));
}

/**
 * How many labels of `labels` are its public suffix, or 0 when no rule of the list matches (the
 * list's default rule, under which any unlisted top-level name is a suffix, is not applied). An
 * exception rule prevails over every other; otherwise the rule with the most labels does. The
 * name a wildcard rule stands under is a suffix as well: `*.kawasaki.jp` leaves nobody
 * `kawasaki.jp` to register.
 */
function publicSuffixLabels(labels: readonly string[]): number {
  const from = (index: number): string => labels.slice(index).join('.');
  for (let index = 0; index < labels.length; index += 1) {
    if (exceptions.has(from(index))) return labels.length - index - 1;
  }
  for (let index = 0; index < labels.length; index += 1) {
    const wildcard = index + 1 < labels.length && wildcards.has(from(index + 1));
    const own = from(index);
    if (wildcard || suffixes.has(own) || wildcards.has(own)) return labels.length - index;
  }
  return 0;
}

/** Whether `host` is a domain name a certificate authority certifies a server for. */
function isPublicDomain(host: string): boolean {
  if (host.length > MAX_HOST_LENGTH) return false;
  const labels = host.split('.');
  if (!labels.every((label) => label.length <= MAX_LABEL_LENGTH && LABEL.test(label))) return false;
  if (SPECIAL_USE_TOP_LEVELS.has(labels.at(-1) ?? '')) return false;
  const suffix = publicSuffixLabels(labels);
  return suffix > 0 && labels.length > suffix;
}

/**
 * Whether `host`, a URL's IPv4 address or bracketed IPv6 address, is outside the special-purpose
 * blocks.
 */
function isPublicAddress(host: string): boolean {
  if (!host.startsWith('[')) return !special.ipv4.check(host, 'ipv4');
  const address = host.slice(1, -1);
  return globalUnicast.check(address, 'ipv6') && !special.ipv6.check(address, 'ipv6');
}

/**
 * The name of the world a browser bind asks a ticket for, from the address the browser is sent
 * back to and the database, or which rule refuses them. The first rule that fails answers:
 *
 * 1. `return`: the address is `https:` and is the URL parser's own serialization of its origin,
 *    so it has no user, path, query or fragment, no upper case, no written default port and is
 *    no second spelling of a host. With `loopback`, which the `local-dev` profile alone sets,
 *    `http:` on exactly `localhost`, `127.0.0.1` or `[::1]` is taken too, and rules 2 and 3 do
 *    not apply to it.
 * 2. `address`: an IP address is IPv4 outside the special-purpose blocks, or IPv6 inside
 *    `2000::/3` and outside them (an IPv4-mapped address is outside `2000::/3`).
 * 3. `domain`: a domain has no trailing dot, at most 253 characters, labels of at most 63 letters,
 *    digits and inner hyphens, and at least one label below a suffix of the public suffix list's
 *    ICANN section; it is not under `arpa` or `onion`.
 * 4. `address`: the port is not 0.
 * 5. `db`: the database matches `[A-Za-z0-9_-]+`, and the name is at most 512 characters.
 *
 * The name is `dns:<host>:<port>/<db>` for a domain and `ip:<address>:<port>/<db>` for an
 * address: the host as the URL parser writes it, an IPv6 address in its brackets, the port
 * always written.
 */
export function deriveBindName(
  returnAddress: string,
  db: string,
  options: { readonly loopback?: boolean } = {},
): BindName {
  const refused = (reason: BindNameRefusal): BindName => ({ kind: 'refused', reason });
  if (!URL.canParse(returnAddress)) return refused('return');
  const url = new URL(returnAddress);
  const { protocol, hostname: host } = url;
  if (url.origin !== returnAddress) return refused('return');
  const loopback = options.loopback === true && protocol === HTTP && LOOPBACK_HOSTS.has(host);
  if (protocol !== HTTPS && !loopback) return refused('return');

  const address = host.startsWith('[') || isIPv4(host);
  if (!loopback) {
    if (address && !isPublicAddress(host)) return refused('address');
    if (!address && !isPublicDomain(host)) return refused('domain');
  }
  if (url.port === '0') return refused('address');
  const port = url.port === '' ? DEFAULT_PORT[protocol] : url.port;

  const name = `${address ? 'ip' : 'dns'}:${host}:${port}/${db}`;
  if (!DB.test(db) || name.length > MAX_WORLD_NAME_LENGTH) return refused('db');
  return { kind: 'name', name, address: `${host}:${port}` };
}
