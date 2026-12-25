// What this shell asks of a bundled host as the world's owner: its database created or upgraded
// with the module the build embeds, its content loaded, its access rule set and read back, an
// identity admitted, a joiner's account check relayed. These
// requests go to the host's own address, never through the host gate, and carry the owner token,
// so the host first proves it holds the world's private key and every later request rides the
// connection that proof came on. No request asks for data to be deleted.
//
// docs/DECISIONS.md "The owner token goes only to a host that proved it holds the world's key".
import { createPublicKey, verify } from 'node:crypto';
import * as http from 'node:http';
import type { Socket } from 'node:net';
import type { AccessRule } from '../../launcher/src/bridge';
import { DB_NAME, type Endpoint, HOST_ISSUER, TOKEN_MAX_BYTES } from './hostGate';

export interface HostRequest {
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | string;
}

export interface HostAnswer {
  readonly status: number;
  readonly body: string;
}

/** One connection to a host. `send` rejects, sending nothing, when the request would ride any
 *  connection but the first one this object opened. */
export interface HostConnection {
  send(request: HostRequest): Promise<HostAnswer>;
  close(): void;
}

export type Connect = (host: Endpoint) => HostConnection;

/** The host refused or did not answer; `message` is for the player and never holds a token. */
export class PublishRefusal extends Error {}

const REQUEST_MS = 120_000;
const ANSWER_MAX_BYTES = 1_048_576;

/** Node's `Connect`: one kept-alive socket, 120 s for each request, answers over 1 MiB refused. */
export function nodeConnect(): Connect {
  return (host) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const inFlight = new Set<http.ClientRequest>();
    let first: Socket | undefined;
    let closed = false;
    return {
      send: (request) =>
        new Promise((resolve, reject) => {
          if (closed) {
            reject(new Error('the connection to the host is closed'));
            return;
          }
          const body = request.body === undefined ? undefined : Buffer.from(request.body);
          const asked = http.request(
            {
              host: host.address,
              port: host.port,
              method: request.method,
              path: request.path,
              headers: { ...request.headers, 'Content-Length': body?.length ?? 0 },
              agent,
            },
            (response) => {
              const chunks: Buffer[] = [];
              let size = 0;
              response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > ANSWER_MAX_BYTES) asked.destroy(new Error('the answer is too long'));
                else chunks.push(chunk);
              });
              response.on('error', reject);
              response.on('end', () => {
                resolve({
                  status: response.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString(),
                });
              });
            },
          );
          inFlight.add(asked);
          const late = setTimeout(() => asked.destroy(new Error('no answer in time')), REQUEST_MS);
          asked.on('close', () => {
            clearTimeout(late);
            inFlight.delete(asked);
            reject(new Error('the connection closed with no answer'));
          });
          asked.on('error', reject);
          // Destroyed here, the request is never written: a socket is assigned before its bytes.
          asked.on('socket', (socket) => {
            if (first === undefined) first = socket;
            else if (socket !== first)
              asked.destroy(new Error('the connection to the host was lost'));
          });
          asked.end(body);
        }),
      close: () => {
        closed = true;
        for (const asked of inFlight) asked.destroy(new Error('the connection was closed'));
        agent.destroy();
      },
    };
  };
}

const SEGMENT = '[A-Za-z0-9_-]+';
const TOKEN_SHAPE = new RegExp(`^${SEGMENT}\\.${SEGMENT}\\.${SEGMENT}$`);
/** Anything shaped like a token inside a longer text. */
const TOKEN_RUN = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const IDENTITY = /^[0-9a-f]{64}$/;
/** The token a plan carries: a hash the host prints with its leading zeros dropped, so one world
 *  in sixteen has fewer than 64 digits, and the host takes it back as it printed it. */
const MIGRATION_TOKEN = /^0x[0-9a-f]{1,64}$/;
/** An ES256 signature as a JWT carries it: r and s, 32 bytes each. */
const SIGNATURE_BYTES = 64;

/** Whether `value` is shaped like a token a host mints: three base64url segments, at most
 *  `TOKEN_MAX_BYTES` long. */
export function isTokenShaped(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= TOKEN_MAX_BYTES &&
    TOKEN_SHAPE.test(value)
  );
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const own = (value: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(value, key) ? value[key] : undefined;

/** The claims of `token` when it is an ES256 JWT signed by the key in `publicKeyPem` that names
 *  the host's issuer and a 64-hex identity; else `undefined`. */
function verifiedClaims(
  token: unknown,
  publicKeyPem: unknown,
): Record<string, unknown> | undefined {
  if (!isTokenShaped(token) || typeof publicKeyPem !== 'string') return undefined;
  try {
    const [head = '', payload = '', signature = ''] = token.split('.');
    const header = jsonObject(Buffer.from(head, 'base64url').toString());
    if (header === undefined || own(header, 'alg') !== 'ES256') return undefined;
    const signed = Buffer.from(signature, 'base64url');
    if (signed.length !== SIGNATURE_BYTES) return undefined;
    const key = createPublicKey(publicKeyPem);
    const genuine = verify(
      'sha256',
      Buffer.from(`${head}.${payload}`),
      { key, dsaEncoding: 'ieee-p1363' },
      signed,
    );
    if (!genuine) return undefined;
    const claims = jsonObject(Buffer.from(payload, 'base64url').toString());
    if (claims === undefined || own(claims, 'iss') !== HOST_ISSUER) return undefined;
    const identity = own(claims, 'hex_identity');
    return typeof identity === 'string' && IDENTITY.test(identity) ? claims : undefined;
  } catch {
    return undefined;
  }
}

/** The identity (64 lowercase hex) of `token` when it is a JWT whose header is ES256, signed by
 *  the key in `publicKeyPem`, naming the issuer `localhost` and carrying a 64-hex `hex_identity`;
 *  else `undefined`. Never throws. */
export function tokenIdentity(token: string, publicKeyPem: string): string | undefined {
  return verifiedClaims(token, publicKeyPem)?.hex_identity as string | undefined;
}

/** `iat` (seconds) of a token `tokenIdentity` accepts; `undefined` otherwise. */
export function tokenIssuedAt(token: string, publicKeyPem: string): number | undefined {
  const claims = verifiedClaims(token, publicKeyPem);
  const issued = claims === undefined ? undefined : own(claims, 'iat');
  return typeof issued === 'number' && Number.isSafeInteger(issued) ? issued : undefined;
}

export interface OwnerSession {
  /** The identity and token the host minted to prove itself: the owner's at a creation. */
  readonly minted: { readonly identity: string; readonly token: string };
  createDatabase(db: string, token: string, wasm: Uint8Array): Promise<void>;
  upgradeDatabase(db: string, token: string, wasm: Uint8Array): Promise<void>;
  syncContent(db: string, token: string): Promise<void>;
  /** The module's `set_world_access(rule, admit)`: set the world's rule to `rule` and admit each
   *  identity of `admit` (64 lowercase hex). The call always writes the rule, so its caller
   *  names the rule in force. Refuses, sending nothing, any other rule or identity. */
  setAccess(db: string, token: string, rule: AccessRule, admit: readonly string[]): Promise<void>;
  /** The rule the world holds, read from its `world_access` table; a world never told one is
   *  `open`. */
  ruleInForce(db: string, token: string): Promise<'open' | 'password' | 'allowlist'>;
  /** Whether `identity` (64 lowercase hex) holds an admission to the world. */
  holdsAdmission(db: string, token: string, identity: string): Promise<boolean>;
  /** The identities with a connection to the world now, each once. */
  liveIdentities(db: string, token: string): Promise<string[]>;
  /** The module's `check_account_for(identity, ticket)`: whether the account the ticket was
   *  issued to owns the game. A refusal's message is fixed: it holds neither the ticket nor
   *  anything the world answered. */
  checkAccountFor(db: string, token: string, identity: string, ticket: string): Promise<boolean>;
  /** Replace the world's set of names (the module's `set_world_names`) with `names`, each 1 to
   *  256 visible ASCII characters. */
  nameWorld(db: string, token: string, names: readonly string[]): Promise<void>;
  close(): void;
}

/** A ticket the account service issues: 43 base64url characters. */
const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** An identity as a row of an SQL answer holds it. */
const IDENTITY_CELL = /^0x[0-9a-f]{64}$/;

/** The rows of the one result an SQL answer holds, and the type of its first column; `undefined`
 *  for any other text. */
function sqlResult(body: string): { rows: unknown[][]; type: unknown } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) return undefined;
  const result: unknown = parsed[0];
  if (typeof result !== 'object' || result === null) return undefined;
  const rows = own(result as Record<string, unknown>, 'rows');
  if (!Array.isArray(rows) || !rows.every((row) => Array.isArray(row))) return undefined;
  const schema = own(result as Record<string, unknown>, 'schema');
  const elements =
    typeof schema === 'object' && schema !== null
      ? own(schema as Record<string, unknown>, 'elements')
      : undefined;
  const first: unknown = Array.isArray(elements) ? elements[0] : undefined;
  const type =
    typeof first === 'object' && first !== null
      ? own(first as Record<string, unknown>, 'algebraic_type')
      : undefined;
  return { rows: rows as unknown[][], type };
}

/** The name of variant `index` of the sum type `type`, as an SQL answer's schema writes it. */
function variantName(type: unknown, index: unknown): string | undefined {
  if (typeof type !== 'object' || type === null || typeof index !== 'number') return undefined;
  const sum = own(type as Record<string, unknown>, 'Sum');
  const variants =
    typeof sum === 'object' && sum !== null
      ? own(sum as Record<string, unknown>, 'variants')
      : undefined;
  const variant: unknown =
    Array.isArray(variants) && Number.isInteger(index) ? variants[index] : undefined;
  const name =
    typeof variant === 'object' && variant !== null
      ? own(variant as Record<string, unknown>, 'name')
      : undefined;
  const some =
    typeof name === 'object' && name !== null
      ? own(name as Record<string, unknown>, 'some')
      : undefined;
  return typeof some === 'string' ? some : undefined;
}

/** The identity in the first cell of an SQL row, without its `0x`. */
function identityOf(row: readonly unknown[]): string | undefined {
  const cell: unknown = row[0];
  const value: unknown = Array.isArray(cell) ? cell[0] : cell;
  return typeof value === 'string' && IDENTITY_CELL.test(value) ? value.slice(2) : undefined;
}

/** A name a world may be told it has. */
const WORLD_NAME = /^[\x21-\x7e]{1,256}$/;
const NOT_THE_HOST = "another program answers at the host's address";
/** How old, in seconds, the token a host proves itself with may be. */
const PROOF_MAX_AGE_S = 5;
const SHOWN_CHARS = 300;

/** `text` as a refusal may show it: no control character, no token, at most 300 characters. The
 *  order matters: a token broken by a control character, or cut by the limit, would be shown. */
function shown(text: string, tokens: readonly string[]): string {
  let clean = text.replace(/\p{Cc}/gu, '');
  for (const token of tokens) clean = clean.replaceAll(token, '[token]');
  return clean.replace(TOKEN_RUN, '[token]').slice(0, SHOWN_CHARS);
}

/** Open a session with `host`: `POST /v1/identity` with no credential, whose answer must be a
 *  token signed by the key in `publicKeyPem`, minted no more than 5 s before `nowMs()`. Only the
 *  world's own host holds that key, and it mints the token as it answers, so another program
 *  that took the host's address cannot pass and is sent nothing more. Rejects with a
 *  `PublishRefusal` and closes the connection otherwise. */
export async function openOwnerSession(
  connect: Connect,
  host: Endpoint,
  publicKeyPem: string,
  nowMs: () => number,
): Promise<OwnerSession> {
  const connection = connect(host);
  const refuse = (why: string): PublishRefusal => {
    connection.close();
    return new PublishRefusal(why);
  };
  let answer: HostAnswer;
  try {
    answer = await connection.send({ method: 'POST', path: '/v1/identity' });
  } catch {
    throw refuse('the host did not answer');
  }
  const body = answer.status === 200 ? jsonObject(answer.body) : undefined;
  const token = body === undefined ? undefined : own(body, 'token');
  const identity = body === undefined ? undefined : own(body, 'identity');
  if (!isTokenShaped(token) || typeof identity !== 'string') throw refuse(NOT_THE_HOST);
  const issued = tokenIssuedAt(token, publicKeyPem);
  const now = nowMs() / 1000;
  if (
    issued === undefined ||
    tokenIdentity(token, publicKeyPem) !== identity ||
    issued < now - PROOF_MAX_AGE_S ||
    issued > now + PROOF_MAX_AGE_S
  ) {
    throw refuse(NOT_THE_HOST);
  }

  /** Send `request` as `step`; any answer but 200, and no answer, is a refusal that shows what
   *  the host said without `token` or the one it minted. */
  const ask = async (step: string, token: string, request: HostRequest): Promise<string> => {
    const secrets = [token, minted.token];
    let got: HostAnswer;
    try {
      got = await connection.send(request);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new PublishRefusal(`${step}: the host did not answer (${shown(why, secrets)})`);
    }
    if (got.status !== 200) {
      throw new PublishRefusal(
        `${step}: the host answered ${got.status}: ${shown(got.body, secrets)}`,
      );
    }
    return got.body;
  };

  const checked = (step: string, db: string, token: string): void => {
    if (typeof db !== 'string' || !DB_NAME.test(db)) {
      throw new PublishRefusal(`${step}: the database's name cannot be used`);
    }
    if (!isTokenShaped(token)) throw new PublishRefusal(`${step}: the owner token is not a token`);
  };

  const withModule = (token: string): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/wasm',
  });
  const asOwner = (token: string): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  const unreadable = (step: string): PublishRefusal =>
    new PublishRefusal(`${step}: the host's answer cannot be read`);

  /** The result of `sql`, asked as the owner. */
  const rows = async (
    step: string,
    db: string,
    token: string,
    sql: string,
  ): Promise<{ rows: unknown[][]; type: unknown }> => {
    checked(step, db, token);
    const body = await ask(step, token, {
      method: 'POST',
      path: `/v1/database/${db}/sql`,
      headers: { Authorization: `Bearer ${token}` },
      body: sql,
    });
    const result = sqlResult(body);
    if (result === undefined) throw unreadable(step);
    return result;
  };

  const minted = { identity, token };
  return {
    minted,
    createDatabase: async (db, token, wasm) => {
      const step = 'creating the database';
      checked(step, db, token);
      await ask(step, token, {
        method: 'PUT',
        path: `/v1/database/${db}`,
        headers: withModule(token),
        body: wasm,
      });
    },
    upgradeDatabase: async (db, token, wasm) => {
      const step = 'upgrading the database';
      checked(step, db, token);
      // The host says whether it can move the data to this module by itself, and gives the
      // token that allows a change of schema to disconnect clients. No page is connected yet.
      const plan = jsonObject(
        await ask('planning the upgrade', token, {
          method: 'POST',
          path: `/v1/database/${db}/pre_publish`,
          headers: withModule(token),
          body: wasm,
        }),
      );
      const auto = plan === undefined ? undefined : own(plan, 'AutoMigrate');
      const allowed =
        typeof auto === 'object' && auto !== null
          ? own(auto as Record<string, unknown>, 'token')
          : undefined;
      if (typeof allowed !== 'string' || !MIGRATION_TOKEN.test(allowed)) {
        throw new PublishRefusal(
          'planning the upgrade: the host cannot move this world to the new module by itself',
        );
      }
      await ask(step, token, {
        method: 'PUT',
        path: `/v1/database/${db}?policy=BreakClients&token=${allowed}`,
        headers: withModule(token),
        body: wasm,
      });
    },
    syncContent: async (db, token) => {
      const step = 'loading the content';
      checked(step, db, token);
      await ask(step, token, {
        method: 'POST',
        path: `/v1/database/${db}/call/sync_content`,
        headers: asOwner(token),
        body: '[]',
      });
    },
    setAccess: async (db, token, rule, admit) => {
      const step = 'setting who may join';
      checked(step, db, token);
      if (rule !== 'open' && rule !== 'password') {
        throw new PublishRefusal(`${step}: that is not a rule`);
      }
      if (
        !Array.isArray(admit) ||
        !admit.every((identity) => typeof identity === 'string' && IDENTITY.test(identity))
      ) {
        throw new PublishRefusal(`${step}: that is not an identity`);
      }
      await ask(step, token, {
        method: 'POST',
        path: `/v1/database/${db}/call/set_world_access`,
        headers: asOwner(token),
        body: JSON.stringify([{ [rule]: [] }, admit.map((identity) => [`0x${identity}`])]),
      });
    },
    ruleInForce: async (db, token) => {
      const step = 'reading who may join';
      const result = await rows(step, db, token, 'SELECT rule FROM world_access');
      const [row] = result.rows;
      if (row === undefined && result.rows.length === 0) return 'open';
      const cell: unknown = result.rows.length === 1 ? row?.[0] : undefined;
      const rule = variantName(result.type, Array.isArray(cell) ? cell[0] : undefined);
      if (rule !== 'open' && rule !== 'password' && rule !== 'allowlist') throw unreadable(step);
      return rule;
    },
    holdsAdmission: async (db, token, identity) => {
      const step = 'reading an admission';
      checked(step, db, token);
      if (typeof identity !== 'string' || !IDENTITY.test(identity)) {
        throw new PublishRefusal(`${step}: that is not an identity`);
      }
      const result = await rows(
        step,
        db,
        token,
        `SELECT identity FROM world_admission WHERE identity = 0x${identity}`,
      );
      if (!result.rows.every((row) => identityOf(row) === identity)) throw unreadable(step);
      return result.rows.length > 0;
    },
    liveIdentities: async (db, token) => {
      const step = 'reading who is connected';
      const result = await rows(step, db, token, 'SELECT identity FROM player_session');
      const identities = result.rows.map(identityOf);
      if (identities.some((identity) => identity === undefined)) throw unreadable(step);
      return [...new Set(identities as string[])];
    },
    checkAccountFor: async (db, token, identity, ticket) => {
      const step = 'checking the account';
      checked(step, db, token);
      if (typeof identity !== 'string' || !IDENTITY.test(identity)) {
        throw new PublishRefusal(`${step}: that is not an identity`);
      }
      if (typeof ticket !== 'string' || !TICKET.test(ticket)) {
        throw new PublishRefusal(`${step}: that is not a ticket`);
      }
      // What the world answers may name the account, and an error may hold the request: neither
      // is shown.
      const refused = new PublishRefusal(`${step}: the world refused`);
      let got: HostAnswer;
      try {
        got = await connection.send({
          method: 'POST',
          path: `/v1/database/${db}/call/check_account_for`,
          headers: asOwner(token),
          body: JSON.stringify([[`0x${identity}`], ticket]),
        });
      } catch {
        throw refused;
      }
      let answer: unknown;
      try {
        answer = got.status === 200 ? JSON.parse(got.body) : undefined;
      } catch {
        answer = undefined;
      }
      if (!Array.isArray(answer) || answer.length !== 2 || answer[0] !== 0) throw refused;
      if (typeof answer[1] !== 'boolean') throw refused;
      return answer[1];
    },
    nameWorld: async (db, token, names) => {
      const step = 'naming the world';
      checked(step, db, token);
      if (
        !Array.isArray(names) ||
        !names.every((name) => typeof name === 'string' && WORLD_NAME.test(name))
      ) {
        throw new PublishRefusal(`${step}: that is not a list of names`);
      }
      await ask(step, token, {
        method: 'POST',
        path: `/v1/database/${db}/call/set_world_names`,
        headers: asOwner(token),
        body: JSON.stringify([names]),
      });
    },
    close: () => connection.close(),
  };
}
