import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Adapter, AdapterPayload } from 'oidc-provider';

/** A live record and the version it was read at; the version is opaque to callers. */
export interface VersionedRecord {
  readonly payload: AdapterPayload;
  readonly version: string;
}

/** The provider's adapter, plus a conditional write over the same records. */
export interface StoreAdapter extends Adapter {
  /** What `find` gives for the record `id`, with the version it is at; undefined when it gives nothing. */
  findVersioned(id: string): Promise<VersionedRecord | undefined>;
  /**
   * Writes `payload` as the record `id`, kept until it is destroyed, only while the record is at
   * `version`; with `version` undefined, only while no live record has the id (an expired one is
   * replaced). Returns whether it wrote; a refused write changes nothing. One statement checks and
   * writes, so of two writes from one version, in this process or another on the same file, at
   * most one lands.
   *
   * The version is the payload as stored, so a consume mark is not part of it, and a write at a
   * version keeps the record's consume mark (a replaced expired record has none). A record changed
   * and then changed back to the same payload is at its old version again: a write over it merges
   * into the content the record holds.
   */
  upsertIf(id: string, payload: AdapterPayload, version: string | undefined): Promise<boolean>;
}

/** The provider's storage: one SQLite database holding every model's records. */
export interface AccountStore {
  /** The provider's `adapter` option: one adapter per model name, all over this database. */
  readonly adapter: (model: string) => StoreAdapter;
  /**
   * Removes the record `id` of `model` and returns its payload when it was live. An expired
   * record is removed and not returned. One statement does both: of two calls for one record,
   * in this process or another on the same file, at most one is given it.
   */
  take(model: string, id: string): AdapterPayload | undefined;
  /** Deletes the expired records and returns how many there were. */
  purgeExpired(): number;
  close(): void;
}

// One row per record. A row stays until it is destroyed, revoked or purged; `expires_at` and
// `consumed_at` are epoch seconds. The three lookup columns hold the payload's string `grantId`,
// `uid` and `userCode`, or NULL.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS oidc_record (
    model TEXT NOT NULL,
    id TEXT NOT NULL,
    payload TEXT NOT NULL,
    expires_at REAL,
    consumed_at REAL,
    grant_id TEXT,
    uid TEXT,
    user_code TEXT,
    PRIMARY KEY (model, id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS oidc_record_grant ON oidc_record (model, grant_id) WHERE grant_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS oidc_record_uid ON oidc_record (model, uid) WHERE uid IS NOT NULL;
  CREATE INDEX IF NOT EXISTS oidc_record_user_code ON oidc_record (model, user_code) WHERE user_code IS NOT NULL;
  CREATE INDEX IF NOT EXISTS oidc_record_expiry ON oidc_record (expires_at) WHERE expires_at IS NOT NULL;
`;
const LIVE = '(expires_at IS NULL OR expires_at > ?)';

interface Row {
  readonly payload: string;
  readonly consumed_at: number | null;
}

/**
 * Opens (and on first use creates) the store at `path`, a file path or `:memory:`. `now` gives the
 * time in epoch seconds.
 *
 * A consumed record is still found, carrying `consumed`: that mark is how the provider recognises
 * a replayed code or refresh token and revokes its grant. An expired record is not found.
 */
export function openAccountStore(
  path: string,
  now: () => number = () => Math.floor(Date.now() / 1000),
): AccountStore {
  if (path !== ':memory:') {
    // The records are bearer credentials. SQLite would create the file readable by everyone the
    // umask allows, and its journal copies the database file's mode.
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
  } catch (error) {
    db.close();
    throw error;
  }

  const upsert = db.prepare(
    `INSERT INTO oidc_record (model, id, payload, expires_at, grant_id, uid, user_code)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (model, id) DO UPDATE SET
       payload = excluded.payload,
       expires_at = excluded.expires_at,
       grant_id = excluded.grant_id,
       uid = excluded.uid,
       user_code = excluded.user_code`,
  );
  const insertIfAbsent = db.prepare(
    `INSERT INTO oidc_record (model, id, payload, expires_at, grant_id, uid, user_code)
     VALUES (?, ?, ?, NULL, ?, ?, ?)
     ON CONFLICT (model, id) DO UPDATE SET
       payload = excluded.payload,
       expires_at = NULL,
       consumed_at = NULL,
       grant_id = excluded.grant_id,
       uid = excluded.uid,
       user_code = excluded.user_code
     WHERE oidc_record.expires_at IS NOT NULL AND oidc_record.expires_at <= ?`,
  );
  const updateAtVersion = db.prepare(
    `UPDATE oidc_record SET payload = ?, expires_at = NULL, grant_id = ?, uid = ?, user_code = ?
     WHERE model = ? AND id = ? AND payload = ? AND ${LIVE}`,
  );
  const select = 'SELECT payload, consumed_at FROM oidc_record WHERE model = ?';
  const findById = db.prepare(`${select} AND id = ? AND ${LIVE}`);
  const findByUid = db.prepare(`${select} AND uid = ? AND ${LIVE} LIMIT 1`);
  const findByUserCode = db.prepare(`${select} AND user_code = ? AND ${LIVE} LIMIT 1`);
  const consume = db.prepare(
    `UPDATE oidc_record SET consumed_at = ?
     WHERE model = ? AND id = ? AND consumed_at IS NULL AND ${LIVE}`,
  );
  const destroy = db.prepare('DELETE FROM oidc_record WHERE model = ? AND id = ?');
  const take = db.prepare(
    'DELETE FROM oidc_record WHERE model = ? AND id = ? RETURNING payload, expires_at',
  );
  const revoke = db.prepare('DELETE FROM oidc_record WHERE model = ? AND grant_id = ?');
  const purge = db.prepare(
    'DELETE FROM oidc_record WHERE expires_at IS NOT NULL AND expires_at <= ?',
  );

  let open = true;
  return {
    adapter: (model) => ({
      async upsert(id, payload, expiresIn?: number) {
        if (
          expiresIn !== undefined &&
          !(typeof expiresIn === 'number' && Number.isFinite(expiresIn))
        ) {
          throw new TypeError('expiresIn must be a finite number of seconds, or undefined');
        }
        requireObject(payload);
        upsert.run(
          model,
          id,
          JSON.stringify(payload),
          expiresIn === undefined ? null : now() + expiresIn,
          lookup(payload.grantId),
          lookup(payload.uid),
          lookup(payload.userCode),
        );
      },
      async upsertIf(id, payload, version) {
        requireObject(payload);
        const [text, grantId, uid, userCode] = [
          JSON.stringify(payload),
          lookup(payload.grantId),
          lookup(payload.uid),
          lookup(payload.userCode),
        ];
        const written =
          version === undefined
            ? insertIfAbsent.run(model, id, text, grantId, uid, userCode, now())
            : updateAtVersion.run(text, grantId, uid, userCode, model, id, version, now());
        return Number(written.changes) === 1;
      },
      async find(id) {
        return read(findById.get(model, id, now()));
      },
      async findVersioned(id) {
        const row = findById.get(model, id, now()) as Row | undefined;
        const payload = read(row);
        return row === undefined || payload === undefined
          ? undefined
          : { payload, version: row.payload };
      },
      async findByUid(uid) {
        return read(findByUid.get(model, uid, now()));
      },
      async findByUserCode(userCode) {
        return read(findByUserCode.get(model, userCode, now()));
      },
      async consume(id) {
        const at = now();
        consume.run(at, model, id, at);
      },
      async destroy(id) {
        destroy.run(model, id);
      },
      async revokeByGrantId(grantId) {
        revoke.run(model, grantId);
      },
    }),
    take(model, id) {
      const row = take.get(model, id) as
        | { readonly payload: string; readonly expires_at: number | null }
        | undefined;
      if (row === undefined) return undefined;
      if (row.expires_at !== null && row.expires_at <= now()) return undefined;
      return JSON.parse(row.payload) as AdapterPayload;
    },
    purgeExpired() {
      return Number(purge.run(now()).changes);
    },
    close() {
      if (!open) return;
      open = false;
      db.close();
    },
  };
}

function requireObject(payload: unknown): asserts payload is AdapterPayload {
  if (typeof payload !== 'object' || payload === null) {
    throw new TypeError('the payload must be an object');
  }
}

/** A lookup column holds a payload member only when it is a string. */
function lookup(member: unknown): string | null {
  return typeof member === 'string' ? member : null;
}

function read(row: unknown): AdapterPayload | undefined {
  if (row === undefined) return undefined;
  const { payload, consumed_at } = row as Row;
  const stored = JSON.parse(payload) as AdapterPayload;
  return consumed_at === null ? stored : { ...stored, consumed: consumed_at };
}
