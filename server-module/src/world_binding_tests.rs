//! World binding, executed against the in-memory host: the attestation verifier, the nonce,
//! bind and unbind reducers, the name and allowlist setters, what a binding means for ownership
//! and for an `Allowlist` world, and the deletion step.
//!
//! Attestations are made here exactly as the account service makes them: a compact JWT whose
//! signature is Ed25519 over `<header segment>.<payload segment>`, signed with the `local-dev`
//! key derived from its public label. One attestation the account service itself produced (the
//! golden one) proves the two sides agree.
//!
//! The host models no rollback, so every refusal here is asserted to leave every registered
//! table exactly as seeded, with no write call at all.

use super::{
    attestation_expired, bind_nonce_expired, bind_world_account, bind_world_account_for,
    binds_nothing, drop_world_binding, erase_world_binding, is_visible_ascii, on_allowlist,
    request_bind_nonce, request_bind_nonce_for, set_world_allowlist, set_world_names,
    verify_attestation, VerifiedAttestation, ACCOUNT_SUBJECT_MAX_BYTES, ATTESTATION_MAX_BYTES,
    BIND_NONCE_BYTES, BIND_NONCE_SWEEP_MAX, BIND_NONCE_TTL_MS, MAX_ALLOWLIST_ACCOUNTS,
    MAX_WORLD_NAMES, REJECT_ALLOWLIST_ACCOUNT, REJECT_ATTESTATION_EXPIRED,
    REJECT_ATTESTATION_MALFORMED, REJECT_ATTESTATION_OTHER_NONCE, REJECT_ATTESTATION_OTHER_WORLD,
    REJECT_ATTESTATION_SIGNATURE, REJECT_ATTESTATION_TOO_LONG, REJECT_ATTESTATION_UNKNOWN_KEY,
    REJECT_DUPLICATE_ENTRY, REJECT_NO_BIND_NONCE, REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS,
    REJECT_TOO_MANY_WORLD_NAMES, REJECT_WORLD_NAME, WORLD_NAME_MAX_BYTES,
};
use crate::account_checks::{HostCheckSchedule, RecheckSchedule, WorldAccount};
use crate::accounts::{
    build_profile, AttestationKey, BuildFeatures, BuildProfile, DEV_ATTESTATION_KEYS,
    DEV_LOGIN_ISSUERS, PRODUCTION_ATTESTATION_KEYS,
};
use crate::native_host_tests::{fixture, Fixture, Handle};
use crate::schema::{
    Account, AccountStatus, Config, PlayerSession, WorldAccess, WorldAccessRule, WorldAdmission,
    WorldAllowlist, WorldBindNonce, WorldBinding, WorldName,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ed25519_dalek::{Signer as _, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};
use spacetimedb::sats::bsatn;
use spacetimedb::{ConnectionId, Identity, ReducerContext, Serialize, Timestamp};

// =====================================================================================
// Shared vocabulary: identities, times, names.
// =====================================================================================

/// Never `[0; 32]` (the dummy sender) and never the module identity `[0xDB; 32]`.
fn id(b: u8) -> Identity {
    Identity::from_byte_array([b; 32])
}

/// The world owner every world below names in `config`.
fn owner() -> Identity {
    id(0xA1)
}

fn alice() -> Identity {
    id(0x11)
}

fn bob() -> Identity {
    id(0x22)
}

fn conn_of(who: Identity) -> u128 {
    0xB1D0_0000 + u128::from(who.to_byte_array()[0])
}

fn at(ms: i64) -> Timestamp {
    Timestamp::from_micros_since_unix_epoch(ms * 1000)
}

/// The clock every attestation below is issued at, in milliseconds.
const T0: i64 = 1_800_000_000_000;
/// The `exp` of a default attestation: issued at `T0`, good for 300 seconds.
const EXP_S: i64 = T0 / 1000 + 300;
/// The time a default bind is presented: inside the attestation's window.
const BIND_AT: i64 = T0 + 1_000;
/// The `expires_at_ms` of a seeded nonce row: after the attestation's own expiry, so a
/// boundary test on `exp` is never decided by the nonce.
const NONCE_EXPIRES: i64 = T0 + 400_000;

const WORLD: &str = "spki:TEST-fingerprint_00/realm-one";
const SUB: &str = "dev:11111111-2222-4333-8444-555555555555";
const OTHER_SUB: &str = "dev:99999999-8888-4777-8666-555555555555";
const THIRD_SUB: &str = "dev:33333333-3333-4333-8333-333333333333";
const NONCE_A: &str = "00112233445566778899aabbccddeeff";
const NONCE_B: &str = "ffeeddccbbaa99887766554433221100";
const NONCE_C: &str = "0123456789abcdef0123456789abcdef";
const BASE_GAME: &str = r#"["base-game"]"#;
/// A `kid` no build holds: a binding made under it counts for nothing.
const RETIRED_KID: &str = "kid-the-build-does-not-hold";

/// The account service's label for its `local-dev` attestation signer
/// (`account-service/src/keys.ts`): the 32 seed bytes are its SHA-256.
const DEV_LABEL: &str = "monster-realm local-dev attestation key 1";

// The golden attestation: made by the account service's own `POST /attest` route (`local-dev`
// profile, clock fixed at 1 800 000 000 s). Three constants, joined at run time.
const GOLDEN_HEADER_SEGMENT: &str =
    "eyJhbGciOiJFZDI1NTE5Iiwia2lkIjoiWndkYkRWYXdqMW0wT3QtaU52T1VNeWtjMV9oZ3IxZEQ1d1JNcGgzcmdXRSJ9";
const GOLDEN_PAYLOAD_SEGMENT: &str = "eyJpc3MiOiJodHRwOi8vbG9jYWxob3N0OjQ0NTUvYXR0ZXN0Iiwic3ViIjoiZGV2OjZmMWMyYTNiLTBkNGUtNGY1YS04YjZjLTdkOGU5ZjBhMWIyYyIsImF1ZCI6InNwa2k6R09MREVOLWZpbmdlcnByaW50XzAxMjM0NTY3ODlhYmNkZWYvZ29sZGVuLXJlYWxtIiwibm9uY2UiOiIwMDAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYzBkMGUwZiIsIm1yX2VudCI6WyJiYXNlLWdhbWUiXSwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDAzMDAsImp0aSI6IjdmNWUzMDcwLTFhNjUtNDc0NS04ZDJkLTM2MmRkMGY0YjA1ZCJ9";
const GOLDEN_SIGNATURE_SEGMENT: &str =
    "IZBrOypA29W-ER2jKbcanTSTjlhMJ3zslC-TcPymsFShHewySggRoTe2iVlz8fq3nuyd4EGespAmiEKxYKOICg";
const GOLDEN_SUB: &str = "dev:6f1c2a3b-0d4e-4f5a-8b6c-7d8e9f0a1b2c";
const GOLDEN_AUD: &str = "spki:GOLDEN-fingerprint_0123456789abcdef/golden-realm";
const GOLDEN_NONCE: &str = "000102030405060708090a0b0c0d0e0f";
const GOLDEN_EXP_S: i64 = 1_800_000_300;

fn golden() -> String {
    [
        GOLDEN_HEADER_SEGMENT,
        GOLDEN_PAYLOAD_SEGMENT,
        GOLDEN_SIGNATURE_SEGMENT,
    ]
    .join(".")
}

fn sorted<T: Ord>(mut v: Vec<T>) -> Vec<T> {
    v.sort();
    v
}

fn strings(xs: &[&str]) -> Vec<String> {
    xs.iter().map(|s| (*s).to_string()).collect()
}

fn is_lower_hex_nonce(s: &str) -> bool {
    s.len() == 2 * BIND_NONCE_BYTES && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// =====================================================================================
// The signer and the attestation builder.
// =====================================================================================

/// The `local-dev` signer, derived from its label as the account service derives it.
fn dev_signer() -> SigningKey {
    let digest = Sha256::digest(DEV_LABEL.as_bytes());
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&digest[..]);
    SigningKey::from_bytes(&seed)
}

/// A signer no build lists.
fn other_signer(n: u8) -> SigningKey {
    SigningKey::from_bytes(&[n; 32])
}

fn dev_kid() -> &'static str {
    DEV_ATTESTATION_KEYS[0].kid
}

fn listed_key(kid: &'static str, signer: &SigningKey) -> AttestationKey {
    AttestationKey {
        kid,
        public_key: signer.verifying_key().to_bytes(),
    }
}

fn leak(keys: Vec<AttestationKey>) -> &'static [AttestationKey] {
    Box::leak(keys.into_boxed_slice())
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The unpadded base64url length of `n` bytes.
fn b64_len(n: usize) -> usize {
    (n * 4).div_ceil(3)
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).expect("a string always serialises")
}

fn header_json(kid: &str) -> String {
    format!(r#"{{"alg":"Ed25519","kid":{}}}"#, json_str(kid))
}

/// A compact attestation over raw header and payload JSON (any bytes at all, so malformed
/// shapes can be made), signed by `signer` over `<header segment>.<payload segment>`.
fn signed(signer: &SigningKey, header: &str, payload: &str) -> String {
    let input = format!("{}.{}", b64(header.as_bytes()), b64(payload.as_bytes()));
    let signature = signer.sign(input.as_bytes()).to_bytes();
    format!("{input}.{}", b64(&signature))
}

/// The three segments of a compact attestation.
fn segments(att: &str) -> [String; 3] {
    let parts: Vec<&str> = att.split('.').collect();
    assert_eq!(parts.len(), 3, "fixture: an attestation of three segments");
    [
        parts[0].to_string(),
        parts[1].to_string(),
        parts[2].to_string(),
    ]
}

/// The claims of an attestation, written in the account service's member order.
#[derive(Clone)]
struct Claims {
    sub: String,
    aud: String,
    nonce: String,
    exp: i64,
    /// The raw JSON of `mr_ent`, or no member at all.
    mr_ent: Option<String>,
    /// Raw JSON members appended after the last one, each starting with a comma.
    extra: String,
}

impl Claims {
    /// For [`SUB`], naming [`WORLD`], carrying `nonce`, expiring at [`EXP_S`], entitled.
    fn new(nonce: &str) -> Self {
        Claims {
            sub: SUB.to_string(),
            aud: WORLD.to_string(),
            nonce: nonce.to_string(),
            exp: EXP_S,
            mr_ent: Some(BASE_GAME.to_string()),
            extra: String::new(),
        }
    }

    fn with_sub(mut self, sub: &str) -> Self {
        self.sub = sub.to_string();
        self
    }

    fn with_aud(mut self, aud: &str) -> Self {
        self.aud = aud.to_string();
        self
    }

    fn with_ent(mut self, raw: Option<&str>) -> Self {
        self.mr_ent = raw.map(str::to_string);
        self
    }

    fn with_extra(mut self, raw: &str) -> Self {
        self.extra = raw.to_string();
        self
    }

    fn json(&self) -> String {
        let ent = self
            .mr_ent
            .as_deref()
            .map(|e| format!(r#","mr_ent":{e}"#))
            .unwrap_or_default();
        format!(
            r#"{{"iss":"http://localhost:4455/attest","sub":{},"aud":{},"nonce":{}{ent},"iat":{},"exp":{},"jti":"5b1c0de0-0000-4000-8000-000000000001"{}}}"#,
            json_str(&self.sub),
            json_str(&self.aud),
            json_str(&self.nonce),
            self.exp - 300,
            self.exp,
            self.extra,
        )
    }
}

/// `claims` signed by the `local-dev` key under its own `kid`.
fn dev_attestation(claims: &Claims) -> String {
    signed(&dev_signer(), &header_json(dev_kid()), &claims.json())
}

/// What `verify_attestation` answers for `claims` signed by the `local-dev` key.
fn expected(claims: &Claims, entitled: bool) -> VerifiedAttestation {
    VerifiedAttestation {
        key_id: dev_kid().to_string(),
        subject: claims.sub.clone(),
        audience: claims.aud.clone(),
        nonce: claims.nonce.clone(),
        expires_at_s: claims.exp,
        entitled,
    }
}

fn verify_dev(att: &str) -> Result<VerifiedAttestation, &'static str> {
    verify_attestation(DEV_ATTESTATION_KEYS, att)
}

/// A `local-dev` attestation exactly `target` bytes long: a long `pad` claim (and, when the
/// payload alone cannot reach the length, a short header member) fills it. Lengths are
/// computed before signing; the signature is always 64 bytes.
fn attestation_of_length(target: usize) -> (String, Claims) {
    let signature_len = b64_len(64);
    for header_pad in 0..3usize {
        let header = if header_pad == 0 {
            header_json(dev_kid())
        } else {
            format!(
                r#"{{"alg":"Ed25519","kid":{},"hp":"{}"}}"#,
                json_str(dev_kid()),
                "h".repeat(header_pad)
            )
        };
        let header_len = b64_len(header.len());
        for payload_pad in 0..target {
            let claims = Claims::new(NONCE_A)
                .with_extra(&format!(r#","pad":"{}""#, "p".repeat(payload_pad)));
            let total = header_len + 1 + b64_len(claims.json().len()) + 1 + signature_len;
            if total == target {
                let att = signed(&dev_signer(), &header, &claims.json());
                assert_eq!(att.len(), target, "fixture: the computed length holds");
                return (att, claims);
            }
            if total > target {
                break;
            }
        }
    }
    panic!("fixture: no attestation of exactly {target} bytes")
}

// =====================================================================================
// The world: every table the binding paths read or write.
// =====================================================================================

struct W<'a> {
    config: Handle<'a, Config, u32>,
    access: Handle<'a, WorldAccess, u32>,
    admission: Handle<'a, WorldAdmission>,
    account: Handle<'a, Account>,
    session: Handle<'a, PlayerSession>,
    binding: Handle<'a, WorldBinding>,
    nonce: Handle<'a, WorldBindNonce>,
    names: Handle<'a, WorldName, String>,
    allow: Handle<'a, WorldAllowlist, String>,
    accounts: Handle<'a, WorldAccount>,
    rechecks: Handle<'a, RecheckSchedule>,
}

/// A handle as the account service answers one: `<kid>.<base64url>`.
const HANDLE: &str = "k1.AbCdEf0123456789-_";
/// Another account's handle.
const OTHER_HANDLE: &str = "k1.ZyXwVu9876543210_-";
/// The world owner's handle.
const OWNER_HANDLE: &str = "k1.OwNeR0123456789abcd";

/// `who`'s checked account under `handle`.
fn account_row(who: Identity, handle: &str, entitled: bool, checked_at_ms: i64) -> WorldAccount {
    WorldAccount {
        handle: handle.to_string(),
        identity: who,
        entitled,
        checked_at_ms,
        is_host: false,
    }
}

/// `who`'s armed re-check numbered `n`.
fn recheck_row(who: Identity, n: u64) -> RecheckSchedule {
    RecheckSchedule {
        scheduled_id: n,
        scheduled_at: spacetimedb::ScheduleAt::Time(at(T0 + 1)),
        identity: who,
    }
}

/// Registers what the binding, nonce, setter and connect paths touch. `config`,
/// `world_access`, `world_admission` and `account` are read-only here: a write to one aborts
/// the test. The nonce table is registered on its `expires_at_ms` index too, so the sweep's
/// range read finds rows; the name and allowlist tables are scannable so a setter can replace
/// the whole set; the tick table of the host's own check is scannable and read-only, so a
/// setter that changes the names can look for an armed row and a write to it aborts the test.
fn world(fx: &Fixture) -> W<'_> {
    let _ = fx
        .table_keyed::<PlayerSession, ConnectionId>("player_session", "connection_id", |r| {
            r.connection_id
        })
        .unique();
    let _ = fx
        .table_keyed::<HostCheckSchedule, u64>("host_check_schedule", "scheduled_id", |r| {
            r.scheduled_id
        })
        .unique()
        .scannable();
    let _ = fx.table_keyed::<WorldBindNonce, i64>("world_bind_nonce", "expires_at_ms", |r| {
        r.expires_at_ms
    });
    W {
        config: fx
            .table_keyed::<Config, u32>("config", "id", |r| r.id)
            .unique(),
        access: fx
            .table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id)
            .unique(),
        admission: fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique(),
        account: fx
            .table::<Account>("account", "identity", |r| r.identity)
            .unique(),
        session: fx
            .table::<PlayerSession>("player_session", "identity", |r| r.identity)
            .writable()
            .scannable(),
        binding: fx
            .table::<WorldBinding>("world_binding", "identity", |r| r.identity)
            .unique()
            .writable(),
        nonce: fx
            .table::<WorldBindNonce>("world_bind_nonce", "identity", |r| r.identity)
            .unique()
            .writable(),
        names: fx
            .table_keyed::<WorldName, String>("world_name", "name", |r| r.name.clone())
            .unique()
            .writable()
            .scannable(),
        allow: fx
            .table_keyed::<WorldAllowlist, String>("world_allowlist", "account_subject", |r| {
                r.account_subject.clone()
            })
            .unique()
            .writable()
            .scannable(),
        accounts: {
            let _ = fx
                .table_keyed::<WorldAccount, String>("world_account", "handle", |r| {
                    r.handle.clone()
                })
                .unique();
            fx.table::<WorldAccount>("world_account", "identity", |r| r.identity)
                .unique()
                .writable()
                .scannable()
        },
        rechecks: {
            let _ = fx
                .table_keyed::<RecheckSchedule, u64>("recheck_schedule", "scheduled_id", |r| {
                    r.scheduled_id
                })
                .unique();
            fx.table::<RecheckSchedule>("recheck_schedule", "identity", |r| r.identity)
                .unique()
                .writable()
        },
    }
}

/// A world owned by [`owner`].
fn owned_world(fx: &Fixture) -> W<'_> {
    let w = world(fx);
    w.config.seed(&Config {
        id: 0,
        content_version: 0,
        owner_identity: owner(),
    });
    w
}

/// An `Open` world named [`WORLD`] where [`alice`] holds [`NONCE_A`], and a bystander,
/// [`bob`], holds a nonce of its own and a binding: a default attestation from `alice` binds
/// here, and nothing of `bob`'s may change.
fn valid_world(fx: &Fixture) -> W<'_> {
    let w = owned_world(fx);
    seed_names(&w, &[WORLD]);
    w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
    w.nonce.seed(&nonce_row(bob(), NONCE_B, NONCE_EXPIRES));
    w.binding
        .seed(&binding_row(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid()));
    w
}

fn seed_names(w: &W<'_>, names: &[&str]) {
    for name in names {
        w.names.seed(&WorldName {
            name: (*name).to_string(),
        });
    }
}

fn seed_allowed(w: &W<'_>, accounts: &[&str]) {
    for account in accounts {
        w.allow.seed(&WorldAllowlist {
            account_subject: (*account).to_string(),
        });
    }
}

fn nonce_row(who: Identity, nonce: &str, expires_at_ms: i64) -> WorldBindNonce {
    WorldBindNonce {
        identity: who,
        nonce: nonce.to_string(),
        expires_at_ms,
    }
}

fn binding_row(
    who: Identity,
    subject: &str,
    bound_at_ms: i64,
    entitled: bool,
    kid: &str,
) -> WorldBinding {
    WorldBinding {
        identity: who,
        account_subject: subject.to_string(),
        bound_at_ms,
        entitled,
        key_id: kid.to_string(),
    }
}

fn admission_row(who: Identity) -> WorldAdmission {
    WorldAdmission {
        identity: who,
        admitted_at_ms: T0 - 60_000,
    }
}

/// An account mid-deletion: the deletion gate refuses its identity.
fn deleting_account(who: Identity) -> Account {
    Account {
        identity: who,
        auth_issuer: DEV_LOGIN_ISSUERS[0].to_string(),
        created_at_ms: 10,
        last_login_at_ms: 20,
        status: AccountStatus::PendingDeletion,
        deletion_requested_at_ms: Some(30),
        claimed_from: None,
        claimed_at_ms: None,
        terminal_at_ms: None,
    }
}

fn rule_row(rule: WorldAccessRule) -> WorldAccess {
    WorldAccess { id: 0, rule }
}

// =====================================================================================
// Observations.
// =====================================================================================

type BindingView = ([u8; 32], String, i64, bool, String);
type NonceView = ([u8; 32], String, i64);
type Footprint = Vec<(&'static str, Vec<Vec<u8>>, u32)>;

fn bview(who: Identity, subject: &str, bound_at_ms: i64, entitled: bool, kid: &str) -> BindingView {
    (
        who.to_byte_array(),
        subject.to_string(),
        bound_at_ms,
        entitled,
        kid.to_string(),
    )
}

fn nview(who: Identity, nonce: &str, expires_at_ms: i64) -> NonceView {
    (who.to_byte_array(), nonce.to_string(), expires_at_ms)
}

/// The binding rows, sorted.
fn bindings(w: &W<'_>) -> Vec<BindingView> {
    sorted(
        w.binding
            .rows()
            .into_iter()
            .map(|r| {
                (
                    r.identity.to_byte_array(),
                    r.account_subject,
                    r.bound_at_ms,
                    r.entitled,
                    r.key_id,
                )
            })
            .collect(),
    )
}

/// The nonce rows, sorted.
fn nonces(w: &W<'_>) -> Vec<NonceView> {
    sorted(
        w.nonce
            .rows()
            .into_iter()
            .map(|r| (r.identity.to_byte_array(), r.nonce, r.expires_at_ms))
            .collect(),
    )
}

/// `who`'s nonce, if it holds one.
fn nonce_of(w: &W<'_>, who: Identity) -> Option<(String, i64)> {
    w.nonce
        .rows()
        .into_iter()
        .find(|r| r.identity == who)
        .map(|r| (r.nonce, r.expires_at_ms))
}

fn names(w: &W<'_>) -> Vec<String> {
    sorted(w.names.rows().into_iter().map(|r| r.name).collect())
}

fn allowed(w: &W<'_>) -> Vec<String> {
    sorted(
        w.allow
            .rows()
            .into_iter()
            .map(|r| r.account_subject)
            .collect(),
    )
}

fn sessions_of(w: &W<'_>, who: Identity) -> Vec<u128> {
    sorted(
        w.session
            .rows()
            .into_iter()
            .filter(|r| r.identity == who)
            .map(|r| r.connection_id.to_u128())
            .collect(),
    )
}

fn enc<T: Serialize>(row: &T) -> Vec<u8> {
    bsatn::to_vec(row).expect("a row always BSATN-encodes")
}

fn encs<T: Serialize>(rows: &[T]) -> Vec<Vec<u8>> {
    sorted(rows.iter().map(enc).collect())
}

/// Every stored row of every registered table, with each table's write count.
fn footprint(fx: &Fixture, w: &W<'_>) -> Footprint {
    vec![
        ("config", encs(&w.config.rows()), fx.writes_to("config")),
        (
            "world_access",
            encs(&w.access.rows()),
            fx.writes_to("world_access"),
        ),
        (
            "world_admission",
            encs(&w.admission.rows()),
            fx.writes_to("world_admission"),
        ),
        ("account", encs(&w.account.rows()), fx.writes_to("account")),
        (
            "player_session",
            encs(&w.session.rows()),
            fx.writes_to("player_session"),
        ),
        (
            "world_binding",
            encs(&w.binding.rows()),
            fx.writes_to("world_binding"),
        ),
        (
            "world_bind_nonce",
            encs(&w.nonce.rows()),
            fx.writes_to("world_bind_nonce"),
        ),
        (
            "world_name",
            encs(&w.names.rows()),
            fx.writes_to("world_name"),
        ),
        (
            "world_allowlist",
            encs(&w.allow.rows()),
            fx.writes_to("world_allowlist"),
        ),
        (
            "world_account",
            encs(&w.accounts.rows()),
            fx.writes_to("world_account"),
        ),
        (
            "recheck_schedule",
            encs(&w.rechecks.rows()),
            fx.writes_to("recheck_schedule"),
        ),
    ]
}

/// `act` answers exactly `want`, and every registered table holds what it held before, with
/// no write call made.
fn assert_refused(
    fx: &Fixture,
    w: &W<'_>,
    want: &str,
    label: &str,
    act: impl FnOnce() -> Result<(), String>,
) {
    fx.reset_writes();
    let before = footprint(fx, w);
    assert_eq!(act(), Err(want.to_string()), "{label}");
    assert_eq!(
        footprint(fx, w),
        before,
        "{label}: every table as seeded, and no write call"
    );
}

// =====================================================================================
// Calls, each over an anonymous client connection of the caller.
// =====================================================================================

fn call<T>(fx: &Fixture, who: Identity, ms: i64, f: impl FnOnce(&ReducerContext) -> T) -> T {
    fx.run_as_conn_at(who, conn_of(who), None, at(ms), f)
}

fn bind(fx: &Fixture, who: Identity, ms: i64, att: &str) -> Result<(), String> {
    call(fx, who, ms, |ctx| bind_world_account(ctx, att.to_string()))
}

fn bind_for(
    fx: &Fixture,
    caller: Identity,
    who: Identity,
    ms: i64,
    att: &str,
) -> Result<(), String> {
    call(fx, caller, ms, |ctx| {
        bind_world_account_for(ctx, who, att.to_string())
    })
}

fn ask(fx: &Fixture, who: Identity, ms: i64) -> Result<(), String> {
    call(fx, who, ms, request_bind_nonce)
}

fn ask_for(fx: &Fixture, caller: Identity, who: Identity, ms: i64) -> Result<(), String> {
    call(fx, caller, ms, |ctx| request_bind_nonce_for(ctx, who))
}

fn set_names(fx: &Fixture, caller: Identity, list: Vec<String>) -> Result<(), String> {
    call(fx, caller, T0, |ctx| set_world_names(ctx, list))
}

fn set_allow(fx: &Fixture, caller: Identity, list: Vec<String>) -> Result<(), String> {
    call(fx, caller, T0, |ctx| set_world_allowlist(ctx, list))
}

fn passes(fx: &Fixture, who: Identity, ms: i64) -> Result<(), String> {
    call(fx, who, ms, |ctx| {
        crate::access::require_rule_admits(ctx, "probe")
    })
}

/// `who` erases its own binding (`unbind_world_account`).
fn unbind(fx: &Fixture, who: Identity, ms: i64) -> Result<(), String> {
    call(fx, who, ms, super::unbind_world_account)
}

/// `caller` drops the binding of `who` (`drop_world_binding`).
fn drop_binding_of(fx: &Fixture, caller: Identity, who: Identity, ms: i64) -> Result<(), String> {
    call(fx, caller, ms, |ctx| drop_world_binding(ctx, who))
}

// =====================================================================================
// The real `join_game` world, for the build modules (registered here: the movement suite's
// join helpers are private to it).
// =====================================================================================

#[allow(dead_code)]
mod join_fixture {
    use super::{at, conn_of, encs};
    use crate::movement::MovementTickSchedule;
    use crate::native_host_tests::{Fixture, Handle};
    use crate::schema::{
        Battle, Character, Inventory, LastPosition, Monster, MonsterPub, MoveIntent, Player,
        PlayerDialogueStateRow, PlayerHandle, PlayerWallet, SpeciesRow, TradeOffer,
    };
    use game_core::Affinity;
    use spacetimedb::Identity;

    pub(super) struct JoinWorld<'a> {
        pub(super) players: Handle<'a, Player>,
        chars: Handle<'a, Character, u64>,
        intents: Handle<'a, MoveIntent, u64>,
        monsters: Handle<'a, Monster, u64>,
        pubs: Handle<'a, MonsterPub, u64>,
        ticks: Handle<'a, MovementTickSchedule, u64>,
        saved: Handle<'a, LastPosition>,
        inventory: Handle<'a, Inventory>,
        wallet: Handle<'a, PlayerWallet>,
        dialogue: Handle<'a, PlayerDialogueStateRow>,
        handle: Handle<'a, PlayerHandle>,
        species: Handle<'a, SpeciesRow, u32>,
    }

    fn species1() -> SpeciesRow {
        SpeciesRow {
            id: 1,
            name: "s1".to_string(),
            base_hp: 30,
            base_attack: 31,
            base_defense: 32,
            base_speed: 33,
            base_sp_attack: 34,
            base_sp_defense: 35,
            affinity: Affinity::Fire,
            learnable_skill_ids: vec![1],
            ability: None,
            tier: 0,
        }
    }

    /// Every table a first join reads or writes: the caller's presence (`player`,
    /// `character`, `move_intent`), the zone tick, both battle-role indexes, the trade
    /// indexes, the starter monster (`monster`, `monster_pub`, auto-inc keys), the saved
    /// position, the starter kit (`inventory`, `player_wallet`, `player_dialogue_state`) and
    /// the handle the join mints.
    pub(super) fn join_world(fx: &Fixture) -> JoinWorld<'_> {
        let _ = fx.table_keyed::<Player, u64>("player", "entity_id", |r| r.entity_id);
        let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
        let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
        let _ = fx.table::<Battle>("battle", "player_identity", |r| r.player_identity);
        let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
        let _ = fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator);
        let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
        let _ = fx.table_composite::<Monster, Identity, u8>(
            "monster",
            ["owner_identity", "party_slot"],
            |r| (r.owner_identity, r.party_slot),
        );
        let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
        species.seed(&species1());
        let inventory = fx
            .table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity)
            .writable()
            .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id);
        let _ = fx
            .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .unique();
        let handle = fx
            .table::<PlayerHandle>("player_handle", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique()
            .auto_inc(
                |r| u64::from(r.discriminator),
                |r, v| {
                    r.discriminator = u32::try_from(v).expect("a test sequence value fits a u32")
                },
            );
        let _ = fx
            .table_keyed::<PlayerHandle, u32>("player_handle", "discriminator", |r| r.discriminator)
            .unique();
        JoinWorld {
            players: fx
                .table::<Player>("player", "identity", |r| r.identity)
                .writable()
                .unique(),
            chars: fx
                .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
                .writable()
                .unique()
                .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id),
            intents: fx
                .table_keyed::<MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id)
                .writable()
                .unique(),
            monsters: fx
                .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
                .writable()
                .unique()
                .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id),
            pubs: fx
                .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
                .writable()
                .unique(),
            ticks: fx
                .table_keyed::<MovementTickSchedule, u64>("movement_tick_schedule", "id", |r| r.id)
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.id, |r, v| r.id = v),
            saved: fx
                .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
                .writable()
                .unique(),
            inventory,
            wallet: fx
                .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
                .writable()
                .unique(),
            dialogue: fx
                .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
                    r.owner_identity
                })
                .writable()
                .unique(),
            handle,
            species,
        }
    }

    /// Every row of every join table, with each table's write count.
    pub(super) fn join_footprint(fx: &Fixture, jw: &JoinWorld<'_>) -> super::Footprint {
        vec![
            ("player", encs(&jw.players.rows()), fx.writes_to("player")),
            (
                "character",
                encs(&jw.chars.rows()),
                fx.writes_to("character"),
            ),
            (
                "move_intent",
                encs(&jw.intents.rows()),
                fx.writes_to("move_intent"),
            ),
            (
                "monster",
                encs(&jw.monsters.rows()),
                fx.writes_to("monster"),
            ),
            (
                "monster_pub",
                encs(&jw.pubs.rows()),
                fx.writes_to("monster_pub"),
            ),
            (
                "movement_tick_schedule",
                encs(&jw.ticks.rows()),
                fx.writes_to("movement_tick_schedule"),
            ),
            (
                "last_position",
                encs(&jw.saved.rows()),
                fx.writes_to("last_position"),
            ),
            (
                "inventory",
                encs(&jw.inventory.rows()),
                fx.writes_to("inventory"),
            ),
            (
                "player_wallet",
                encs(&jw.wallet.rows()),
                fx.writes_to("player_wallet"),
            ),
            (
                "player_dialogue_state",
                encs(&jw.dialogue.rows()),
                fx.writes_to("player_dialogue_state"),
            ),
            (
                "player_handle",
                encs(&jw.handle.rows()),
                fx.writes_to("player_handle"),
            ),
            (
                "species_row",
                encs(&jw.species.rows()),
                fx.writes_to("species_row"),
            ),
        ]
    }

    /// The names of `who`'s `player` rows.
    pub(super) fn joined(jw: &JoinWorld<'_>, who: Identity) -> Vec<String> {
        jw.players
            .rows()
            .into_iter()
            .filter(|p| p.identity == who)
            .map(|p| p.name)
            .collect()
    }

    /// The real `join_game` as `who`, over a client connection carrying `jwt` (`None`: no
    /// token at all).
    pub(super) fn join(
        fx: &Fixture,
        who: Identity,
        jwt: Option<&str>,
        ms: i64,
    ) -> Result<(), String> {
        fx.run_as_conn_at(who, conn_of(who), jwt, at(ms), |ctx| {
            crate::movement::join_game(ctx, "Ada".to_string())
        })
    }
}

// =====================================================================================
// A verified attestation binds the identity and spends its nonce.
// =====================================================================================

mod bind_accepts {
    use super::*;

    /// The sender's binding is the attestation's account, the call's time, its entitlement
    /// and the signing key's `kid`; its nonce row goes; the bystander's nonce and binding and
    /// the world's names stay.
    ///
    /// kills: the binding keyed on anything but the sender; `bound_at_ms` not the call's time;
    /// `key_id` not the header's `kid`; the nonce kept; another identity's rows touched.
    #[test]
    fn a_verified_attestation_binds_the_sender_by_value_and_spends_its_nonce_lpw15_1() {
        let fx = fixture();
        let w = valid_world(&fx);
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_eq!(bind(&fx, alice(), BIND_AT, &att), Ok(()));
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, BIND_AT, true, dev_kid()),
                bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid()),
            ]),
            "the sender is bound by value; the bystander's binding is untouched"
        );
        assert_eq!(
            nonces(&w),
            vec![nview(bob(), NONCE_B, NONCE_EXPIRES)],
            "the sender's nonce is spent; the bystander's stays"
        );
        assert_eq!(names(&w), strings(&[WORLD]), "the names are untouched");
        assert!(w.admission.rows().is_empty(), "binding admits nobody");
    }

    /// `entitled` is whether one `mr_ent` element equals `base-game`, byte for byte.
    ///
    /// kills: `entitled` always true; a substring or prefix match; a case-folded match; only
    /// the first element read; a missing `mr_ent` read as entitled.
    #[test]
    fn entitled_is_true_only_when_an_mr_ent_element_is_the_base_game_lpw15_1() {
        let cases: [(Option<&str>, bool); 8] = [
            (None, false),
            (Some("[]"), false),
            (Some(r#"["dlc-x"]"#), false),
            (Some(r#"["xbase-gamex"]"#), false),
            (Some(r#"["base-game-2"]"#), false),
            (Some(r#"["BASE-GAME"]"#), false),
            (Some(r#"["other","base-game"]"#), true),
            (Some(BASE_GAME), true),
        ];
        for (raw, want) in cases {
            let label = raw.unwrap_or("no mr_ent");
            let claims = Claims::new(NONCE_A).with_ent(raw);
            let att = dev_attestation(&claims);
            assert_eq!(
                verify_dev(&att),
                Ok(expected(&claims, want)),
                "{label}: the verifier's answer"
            );
            let fx = fixture();
            let w = valid_world(&fx);
            assert_eq!(bind(&fx, alice(), BIND_AT, &att), Ok(()), "{label}: binds");
            assert!(
                bindings(&w).contains(&bview(alice(), SUB, BIND_AT, want, dev_kid())),
                "{label}: bound with entitled == {want}, got {:?}",
                bindings(&w)
            );
        }
    }

    /// The owner relays `who`'s attestation: `who` is bound and its nonce spent; the owner
    /// gains no binding and keeps its own nonce.
    ///
    /// kills: the relayed form binding the sender; the sender's nonce spent instead of `who`'s.
    #[test]
    fn the_owner_relays_an_attestation_and_binds_who_not_itself_lpw15_1() {
        let fx = fixture();
        let w = valid_world(&fx);
        w.nonce.seed(&nonce_row(owner(), NONCE_C, NONCE_EXPIRES));
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_eq!(bind_for(&fx, owner(), alice(), BIND_AT, &att), Ok(()));
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, BIND_AT, true, dev_kid()),
                bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid()),
            ])
        );
        assert_eq!(
            nonces(&w),
            sorted(vec![
                nview(bob(), NONCE_B, NONCE_EXPIRES),
                nview(owner(), NONCE_C, NONCE_EXPIRES),
            ]),
            "who's nonce is spent; the owner's stays"
        );
    }

    /// A later bind with a fresh nonce replaces the identity's one row: the same account with
    /// another entitlement, then another account.
    ///
    /// kills: the first binding kept; a second row for one identity; the entitlement or the
    /// time not refreshed.
    #[test]
    fn a_later_bind_with_a_fresh_nonce_replaces_the_identitys_binding_lpw15_1() {
        let fx = fixture();
        let w = valid_world(&fx);
        let bob_row = bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid());
        assert_eq!(
            bind(
                &fx,
                alice(),
                BIND_AT,
                &dev_attestation(&Claims::new(NONCE_A))
            ),
            Ok(())
        );
        w.nonce.seed(&nonce_row(alice(), NONCE_C, NONCE_EXPIRES));
        let unentitled = Claims::new(NONCE_C).with_ent(None);
        assert_eq!(
            bind(&fx, alice(), BIND_AT + 10, &dev_attestation(&unentitled)),
            Ok(())
        );
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, BIND_AT + 10, false, dev_kid()),
                bob_row.clone()
            ]),
            "the same account, its entitlement replaced"
        );
        w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
        let another = Claims::new(NONCE_A).with_sub(THIRD_SUB);
        assert_eq!(
            bind(&fx, alice(), BIND_AT + 20, &dev_attestation(&another)),
            Ok(())
        );
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), THIRD_SUB, BIND_AT + 20, true, dev_kid()),
                bob_row
            ]),
            "another account replaces the binding"
        );
        assert_eq!(nonce_of(&w, alice()), None);
    }

    /// The attestation the account service produced binds on a world that holds its `aud`
    /// for the identity holding its nonce, inside its window.
    ///
    /// kills: a verifier or signing input that disagrees with the account service (segment
    /// order, the signed bytes, the base64 flavour, the claim names).
    #[test]
    fn the_account_services_golden_attestation_binds_lpw15_1() {
        let clock = GOLDEN_EXP_S * 1000 - 295_000;
        let want = VerifiedAttestation {
            key_id: dev_kid().to_string(),
            subject: GOLDEN_SUB.to_string(),
            audience: GOLDEN_AUD.to_string(),
            nonce: GOLDEN_NONCE.to_string(),
            expires_at_s: GOLDEN_EXP_S,
            entitled: true,
        };
        assert_eq!(verify_dev(&golden()), Ok(want));
        let fx = fixture();
        let w = owned_world(&fx);
        seed_names(&w, &[GOLDEN_AUD]);
        w.nonce.seed(&nonce_row(
            alice(),
            GOLDEN_NONCE,
            GOLDEN_EXP_S * 1000 + 60_000,
        ));
        assert_eq!(bind(&fx, alice(), clock, &golden()), Ok(()));
        assert_eq!(
            bindings(&w),
            vec![bview(alice(), GOLDEN_SUB, clock, true, dev_kid())]
        );
        assert!(nonces(&w).is_empty(), "the golden nonce is spent");
    }

    /// `request_bind_nonce` leaves the sender exactly one row: 32 lowercase hex characters
    /// expiring `BIND_NONCE_TTL_MS` after the call. Asking again replaces it; another
    /// identity's row is its own.
    ///
    /// kills: a second row per identity; an expiry not the call's time plus the TTL; a nonce
    /// that is not 32 lowercase hex; a row keyed on anything but the sender; a request that
    /// rewrites another identity's row.
    #[test]
    fn requesting_a_nonce_leaves_the_sender_one_fresh_hex_row_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        assert_eq!(ask(&fx, alice(), T0), Ok(()));
        let rows = nonces(&w);
        assert_eq!(rows.len(), 1, "one row: {rows:?}");
        assert_eq!(rows[0].0, alice().to_byte_array(), "the sender's row");
        assert!(
            is_lower_hex_nonce(&rows[0].1),
            "32 lowercase hex: {}",
            rows[0].1
        );
        assert_eq!(rows[0].2, T0 + BIND_NONCE_TTL_MS);

        let later = T0 + 7_000;
        assert_eq!(ask(&fx, alice(), later), Ok(()));
        let rows = nonces(&w);
        assert_eq!(rows.len(), 1, "asking again leaves one row: {rows:?}");
        assert_eq!(rows[0].0, alice().to_byte_array());
        assert!(
            is_lower_hex_nonce(&rows[0].1),
            "32 lowercase hex: {}",
            rows[0].1
        );
        assert_eq!(
            rows[0].2,
            later + BIND_NONCE_TTL_MS,
            "the row is replaced: it expires a TTL after the second call"
        );
        let alices = rows[0].clone();

        assert_eq!(ask(&fx, bob(), later + 1), Ok(()));
        let rows = nonces(&w);
        assert_eq!(rows.len(), 2, "two identities, two rows: {rows:?}");
        assert!(
            rows.contains(&alices),
            "alice's row is untouched by bob's request"
        );
        let bobs = rows
            .iter()
            .find(|r| r.0 == bob().to_byte_array())
            .expect("bob holds a row");
        assert!(is_lower_hex_nonce(&bobs.1));
        assert_eq!(bobs.2, later + 1 + BIND_NONCE_TTL_MS);
    }

    /// The owner asks for `who`'s nonce: `who` holds the row, the owner none.
    ///
    /// kills: the relayed form keyed on the sender.
    #[test]
    fn the_owner_requests_a_nonce_for_who_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        assert_eq!(ask_for(&fx, owner(), alice(), T0), Ok(()));
        let rows = nonces(&w);
        assert_eq!(rows.len(), 1, "one row: {rows:?}");
        assert_eq!(
            rows[0].0,
            alice().to_byte_array(),
            "who's row, not the owner's"
        );
        assert!(is_lower_hex_nonce(&rows[0].1));
        assert_eq!(rows[0].2, T0 + BIND_NONCE_TTL_MS);
    }

    /// The 16 bytes a nonce's 32 lowercase hex characters spell.
    fn nonce_bytes(nonce: &str) -> [u8; BIND_NONCE_BYTES] {
        assert!(is_lower_hex_nonce(nonce), "32 lowercase hex: {nonce}");
        let mut out = [0u8; BIND_NONCE_BYTES];
        for (i, byte) in out.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&nonce[2 * i..2 * i + 2], 16).expect("hex");
        }
        out
    }

    /// `who`'s nonce XORed with the first 16 bytes of `who`: the random bytes it was made of.
    fn unmasked(w: &W<'_>, who: Identity) -> [u8; BIND_NONCE_BYTES] {
        let (nonce, _) = nonce_of(w, who).expect("the identity holds a nonce");
        let mut out = nonce_bytes(&nonce);
        for (byte, mask) in out.iter_mut().zip(who.to_byte_array()) {
            *byte ^= mask;
        }
        out
    }

    /// Two identities asking at the same instant hold different nonces, through
    /// `request_bind_nonce` and through the owner's `request_bind_nonce_for` alike.
    ///
    /// kills: a nonce of the call's random bytes alone (the same for every identity at one
    /// instant); the identity mixed into one form and not the other.
    #[test]
    fn two_identities_asking_at_one_instant_hold_different_nonces_lpw15_1() {
        {
            let fx = fixture();
            let w = owned_world(&fx);
            assert_eq!(ask(&fx, alice(), T0), Ok(()));
            assert_eq!(ask(&fx, bob(), T0), Ok(()));
            let a = nonce_of(&w, alice()).expect("alice holds a nonce");
            let b = nonce_of(&w, bob()).expect("bob holds a nonce");
            assert_ne!(a.0, b.0, "request_bind_nonce at one instant");
        }
        {
            let fx = fixture();
            let w = owned_world(&fx);
            assert_eq!(ask_for(&fx, owner(), alice(), T0), Ok(()));
            assert_eq!(ask_for(&fx, owner(), bob(), T0), Ok(()));
            let a = nonce_of(&w, alice()).expect("alice holds a nonce");
            let b = nonce_of(&w, bob()).expect("bob holds a nonce");
            assert_ne!(a.0, b.0, "request_bind_nonce_for at one instant");
        }
    }

    /// One identity asking at two instants holds a different nonce the second time, and
    /// three identities asking at three instants hold three distinct nonces.
    ///
    /// kills: a constant nonce (or a constant mixed with the identity); a nonce that is not
    /// replaced when asked again.
    #[test]
    fn nonces_asked_at_different_instants_differ_lpw15_1() {
        {
            let fx = fixture();
            let w = owned_world(&fx);
            assert_eq!(ask(&fx, alice(), T0), Ok(()));
            let first = nonce_of(&w, alice()).expect("alice holds a nonce").0;
            assert_eq!(ask(&fx, alice(), T0 + 7_000), Ok(()));
            let second = nonce_of(&w, alice()).expect("alice holds a nonce").0;
            assert_ne!(first, second, "the same identity at two instants");
        }
        {
            let fx = fixture();
            let w = owned_world(&fx);
            let carol = id(0x33);
            assert_eq!(ask(&fx, alice(), T0), Ok(()));
            assert_eq!(ask(&fx, bob(), T0 + 1), Ok(()));
            assert_eq!(ask(&fx, carol, T0 + 2), Ok(()));
            let mut held: Vec<String> = [alice(), bob(), carol]
                .into_iter()
                .map(|who| nonce_of(&w, who).expect("each holds a nonce").0)
                .collect();
            held.sort();
            held.dedup();
            assert_eq!(
                held.len(),
                3,
                "three identities at three instants: {held:?}"
            );
        }
    }

    /// A nonce is the call instant's 16 random bytes XORed with the first 16 bytes of the
    /// identity it is for: every call at one instant, by either form, unmasks to the same 16
    /// bytes, whatever they are.
    ///
    /// kills: the identity mixed in some other way (hashed, appended, the last 16 bytes); a
    /// relayed form that mixes in the sender rather than `who`.
    #[test]
    fn a_nonce_is_the_instants_random_bytes_xored_with_the_identitys_first_16_bytes_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        let carol = id(0x33);
        let dave = id(0x44);
        assert_eq!(ask(&fx, alice(), T0), Ok(()));
        assert_eq!(ask(&fx, bob(), T0), Ok(()));
        assert_eq!(ask_for(&fx, owner(), carol, T0), Ok(()));
        assert_eq!(ask_for(&fx, owner(), dave, T0), Ok(()));
        let random = unmasked(&w, alice());
        assert_eq!(unmasked(&w, bob()), random, "bob, asking itself");
        assert_eq!(unmasked(&w, carol), random, "carol, asked for by the owner");
        assert_eq!(unmasked(&w, dave), random, "dave, asked for by the owner");
    }

    /// The header's `alg`, and every member but `kid`, is never read: `none`, `ES256`, no
    /// `alg` and an extra member all verify under a correct Ed25519 signature.
    ///
    /// kills: a verifier that trusts or checks the header's `alg`; one that refuses unknown
    /// header members.
    #[test]
    fn the_headers_alg_is_never_read_lpw15_1() {
        let claims = Claims::new(NONCE_A);
        let kid = json_str(dev_kid());
        for header in [
            format!(r#"{{"alg":"none","kid":{kid}}}"#),
            format!(r#"{{"alg":"ES256","kid":{kid}}}"#),
            format!(r#"{{"kid":{kid}}}"#),
            format!(r#"{{"typ":"JWT","kid":{kid},"alg":"HS256"}}"#),
        ] {
            let att = signed(&dev_signer(), &header, &claims.json());
            assert_eq!(verify_dev(&att), Ok(expected(&claims, true)), "{header}");
        }
    }

    /// With two keys listed, a token verifies under either `kid` and reports that `kid`.
    ///
    /// kills: only the first key tried; `key_id` taken from the first listed key.
    #[test]
    fn a_list_of_two_keys_verifies_under_either_kid_and_reports_it_lpw15_1() {
        let second = other_signer(7);
        let claims = Claims::new(NONCE_A);
        let by_second = signed(&second, &header_json("second-kid"), &claims.json());
        let by_dev = dev_attestation(&claims);
        for keys in [
            leak(vec![
                DEV_ATTESTATION_KEYS[0],
                listed_key("second-kid", &second),
            ]),
            leak(vec![
                listed_key("second-kid", &second),
                DEV_ATTESTATION_KEYS[0],
            ]),
        ] {
            assert_eq!(
                verify_attestation(keys, &by_second),
                Ok(VerifiedAttestation {
                    key_id: "second-kid".to_string(),
                    ..expected(&claims, true)
                })
            );
            assert_eq!(
                verify_attestation(keys, &by_dev),
                Ok(expected(&claims, true))
            );
        }
    }

    /// One millisecond before `exp * 1000` the bind is accepted.
    ///
    /// kills: `>` replaced by `>=` the wrong way round (expiry a millisecond early); seconds
    /// compared with milliseconds.
    #[test]
    fn one_millisecond_before_exp_the_bind_is_accepted_lpw15_1() {
        let fx = fixture();
        let w = valid_world(&fx);
        let clock = EXP_S * 1000 - 1;
        assert_eq!(
            bind(&fx, alice(), clock, &dev_attestation(&Claims::new(NONCE_A))),
            Ok(())
        );
        assert!(bindings(&w).contains(&bview(alice(), SUB, clock, true, dev_kid())));
    }

    /// An attestation exactly `ATTESTATION_MAX_BYTES` long verifies.
    ///
    /// kills: the length bound off by one (`>=`).
    #[test]
    fn an_attestation_of_exactly_the_maximum_length_verifies_lpw15_1() {
        let (att, claims) = attestation_of_length(ATTESTATION_MAX_BYTES);
        assert_eq!(verify_dev(&att), Ok(expected(&claims, true)));
    }

    /// `set_world_names` replaces the set by value and an empty list clears it; an `aud`
    /// equal to any one of several names binds.
    ///
    /// kills: names appended rather than replaced; only the first name matched; an empty list
    /// ignored.
    #[test]
    fn the_owner_replaces_the_world_names_and_any_one_of_them_binds_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_names(&w, &["spki:stale/one"]);
        let first = "spki:first-fingerprint/realm";
        let third = "spki:third-fingerprint/realm";
        assert_eq!(
            set_names(&fx, owner(), strings(&[first, WORLD, third])),
            Ok(())
        );
        assert_eq!(names(&w), sorted(strings(&[first, WORLD, third])));

        w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
        w.nonce.seed(&nonce_row(bob(), NONCE_B, NONCE_EXPIRES));
        let to_third = dev_attestation(&Claims::new(NONCE_A).with_aud(third));
        let to_first = dev_attestation(&Claims::new(NONCE_B).with_aud(first).with_sub(OTHER_SUB));
        assert_eq!(bind(&fx, alice(), BIND_AT, &to_third), Ok(()));
        assert_eq!(bind(&fx, bob(), BIND_AT, &to_first), Ok(()));
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, BIND_AT, true, dev_kid()),
                bview(bob(), OTHER_SUB, BIND_AT, true, dev_kid()),
            ])
        );

        assert_eq!(set_names(&fx, owner(), strings(&[third])), Ok(()));
        assert_eq!(names(&w), strings(&[third]), "the set is replaced");
        assert_eq!(set_names(&fx, owner(), Vec::new()), Ok(()));
        assert!(names(&w).is_empty(), "an empty list clears the set");
    }

    /// `set_world_allowlist` replaces the set by value and an empty list clears it.
    ///
    /// kills: accounts appended rather than replaced; an empty list ignored.
    #[test]
    fn the_owner_replaces_and_clears_the_allowlist_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_allowed(&w, &["dev:stale"]);
        assert_eq!(set_allow(&fx, owner(), strings(&[SUB, OTHER_SUB])), Ok(()));
        assert_eq!(allowed(&w), sorted(strings(&[SUB, OTHER_SUB])));
        assert_eq!(set_allow(&fx, owner(), strings(&[THIRD_SUB])), Ok(()));
        assert_eq!(allowed(&w), strings(&[THIRD_SUB]), "the set is replaced");
        assert_eq!(set_allow(&fx, owner(), Vec::new()), Ok(()));
        assert!(allowed(&w).is_empty(), "an empty list clears the set");
    }

    /// The whole flow through the real calls: request a nonce, read it, sign an attestation
    /// for it, bind; the binding is present and the nonce gone.
    ///
    /// kills: a nonce the bind does not accept (stored in one form, compared in another).
    #[test]
    fn the_real_flow_requests_signs_and_binds_lpw15_1() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_names(&w, &[WORLD]);
        assert_eq!(ask(&fx, alice(), T0), Ok(()));
        let (nonce, _) = nonce_of(&w, alice()).expect("alice holds a nonce");
        let att = dev_attestation(&Claims::new(&nonce));
        assert_eq!(bind(&fx, alice(), T0 + 2_000, &att), Ok(()));
        assert_eq!(
            bindings(&w),
            vec![bview(alice(), SUB, T0 + 2_000, true, dev_kid())]
        );
        assert!(nonces(&w).is_empty(), "the nonce is spent");
    }
}

// =====================================================================================
// An attestation that fails a check, or a spent or expired nonce, is refused with no write.
// =====================================================================================

mod bind_refuses {
    use super::*;

    type Fields = Vec<(&'static str, String)>;

    /// The members of a default payload, as raw JSON values.
    fn base_fields() -> Fields {
        vec![
            ("iss", json_str("http://localhost:4455/attest")),
            ("sub", json_str(SUB)),
            ("aud", json_str(WORLD)),
            ("nonce", json_str(NONCE_A)),
            ("mr_ent", BASE_GAME.to_string()),
            ("iat", (EXP_S - 300).to_string()),
            ("exp", EXP_S.to_string()),
        ]
    }

    fn object(fields: &[(&'static str, String)]) -> String {
        let members: Vec<String> = fields
            .iter()
            .map(|(k, v)| format!("{}:{v}", json_str(k)))
            .collect();
        format!("{{{}}}", members.join(","))
    }

    fn replaced(name: &str, raw: &str) -> Fields {
        base_fields()
            .into_iter()
            .map(|(k, v)| {
                if k == name {
                    (k, raw.to_string())
                } else {
                    (k, v)
                }
            })
            .collect()
    }

    fn without(name: &str) -> Fields {
        base_fields()
            .into_iter()
            .filter(|(k, _)| *k != name)
            .collect()
    }

    fn twice(name: &'static str) -> Fields {
        let mut fields = base_fields();
        let value = fields
            .iter()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.clone())
            .expect("fixture: a base member");
        fields.push((name, value));
        fields
    }

    fn dev_signed_payload(payload: &str) -> String {
        signed(&dev_signer(), &header_json(dev_kid()), payload)
    }

    fn default_attestation() -> String {
        dev_attestation(&Claims::new(NONCE_A))
    }

    /// The fixture every verifier refusal changes one thing of: it verifies.
    fn assert_base_verifies() {
        assert_eq!(
            verify_dev(&default_attestation()),
            Ok(expected(&Claims::new(NONCE_A), true)),
            "fixture: the unchanged attestation verifies"
        );
    }

    /// A well-formed, correctly signed attestation whose three segments each end in a partial
    /// base64 quantum (so `=` padding applies) and each hold a `-` or `_` (so the standard
    /// alphabet spells it differently). A `~` at every offset of a filler puts a 62 or 63
    /// sextet into the text segments.
    fn alphabet_fixture() -> (String, Claims) {
        for j in 0..3usize {
            let header = format!(
                r#"{{"alg":"Ed25519","kid":{},"h":"~~~{}"}}"#,
                json_str(dev_kid()),
                "h".repeat(j)
            );
            for k in 0..64usize {
                let claims =
                    Claims::new(NONCE_A).with_extra(&format!(r#","f":"~~~{}""#, "f".repeat(k)));
                let att = signed(&dev_signer(), &header, &claims.json());
                if segments(&att)
                    .iter()
                    .all(|s| s.len() % 4 != 0 && s.contains(['-', '_']))
                {
                    return (att, claims);
                }
            }
        }
        panic!("fixture: no attestation with every segment padded and url-safe")
    }

    fn with_char_at_middle(segment: &str, c: char) -> String {
        let mid = segment.len() / 2;
        format!("{}{c}{}", &segment[..mid], &segment[mid..])
    }

    // --- the verifier ----------------------------------------------------------------

    /// One byte over `ATTESTATION_MAX_BYTES` is refused for its length alone, before anything
    /// is decoded: a well-formed signed one, and one that is not even three segments.
    ///
    /// kills: no length bound; the bound off by one; the length checked after decoding.
    #[test]
    fn one_byte_over_the_maximum_is_too_long_before_anything_is_decoded_lpw15_2() {
        let (att, _) = attestation_of_length(ATTESTATION_MAX_BYTES + 1);
        assert_eq!(verify_dev(&att), Err(REJECT_ATTESTATION_TOO_LONG));
        let junk = "!".repeat(ATTESTATION_MAX_BYTES + 1);
        assert_eq!(verify_dev(&junk), Err(REJECT_ATTESTATION_TOO_LONG));
    }

    /// Not exactly three non-empty `.`-separated segments is malformed.
    ///
    /// kills: a split that takes the first three segments; an empty segment decoded as empty
    /// bytes and carried on.
    #[test]
    fn not_exactly_three_segments_is_malformed_lpw15_2() {
        assert_base_verifies();
        let [h, p, s] = segments(&default_attestation());
        for (label, att) in [
            ("two segments", format!("{h}.{p}")),
            ("four segments", format!("{h}.{p}.{s}.{s}")),
            ("a trailing dot", format!("{h}.{p}.{s}.")),
            ("an empty header segment", format!(".{p}.{s}")),
            ("an empty payload segment", format!("{h}..{s}")),
            ("an empty signature segment", format!("{h}.{p}.")),
            ("nothing at all", String::new()),
        ] {
            assert_eq!(
                verify_dev(&att),
                Err(REJECT_ATTESTATION_MALFORMED),
                "{label}"
            );
        }
    }

    /// Each segment in turn spelled any way but strict unpadded base64url is malformed:
    /// `=` padding, the standard alphabet's `+` and `/`, a space, a newline.
    ///
    /// kills: a lenient decoder (padding allowed, either alphabet, whitespace skipped).
    #[test]
    fn a_segment_that_is_not_strict_unpadded_base64url_is_malformed_lpw15_2() {
        let (att, claims) = alphabet_fixture();
        assert_eq!(
            verify_dev(&att),
            Ok(expected(&claims, true)),
            "fixture: the canonical spelling verifies"
        );
        let segs = segments(&att);
        for (i, seg) in segs.iter().enumerate() {
            let pad = "=".repeat((4 - seg.len() % 4) % 4);
            let standard = seg.replace('-', "+").replace('_', "/");
            assert_ne!(&standard, seg, "fixture: segment {i} spells differently");
            for (label, variant) in [
                ("padded", format!("{seg}{pad}")),
                ("standard alphabet", standard),
                ("a space inside", with_char_at_middle(seg, ' ')),
                ("a newline inside", with_char_at_middle(seg, '\n')),
                ("a trailing newline", format!("{seg}\n")),
            ] {
                let mut parts = segs.clone();
                parts[i] = variant;
                assert_eq!(
                    verify_dev(&parts.join(".")),
                    Err(REJECT_ATTESTATION_MALFORMED),
                    "segment {i}: {label}"
                );
            }
        }
    }

    /// A signature segment whose last character carries non-zero unused bits is malformed,
    /// though a lenient decoder reads the same 64 bytes from it.
    ///
    /// kills: decoding with trailing bits allowed.
    #[test]
    fn a_signature_with_non_canonical_trailing_bits_is_malformed_lpw15_2() {
        const ALPHABET: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        assert_base_verifies();
        let [h, p, s] = segments(&default_attestation());
        assert_eq!(s.len(), 86, "fixture: 64 bytes are 86 characters");
        let last = *s.as_bytes().last().expect("a signature segment");
        let index = ALPHABET
            .iter()
            .position(|&c| c == last)
            .expect("a base64url character");
        assert_eq!(index % 16, 0, "fixture: the canonical last character");
        let tweaked = format!("{}{}", &s[..85], char::from(ALPHABET[index + 1]));
        let lenient = base64::engine::GeneralPurpose::new(
            &base64::alphabet::URL_SAFE,
            base64::engine::general_purpose::NO_PAD.with_decode_allow_trailing_bits(true),
        );
        assert_eq!(
            lenient
                .decode(tweaked.as_bytes())
                .expect("a lenient decoder reads it"),
            lenient
                .decode(s.as_bytes())
                .expect("a lenient decoder reads it"),
            "fixture: the same 64 bytes under a lenient decoder"
        );
        assert_eq!(
            verify_dev(&format!("{h}.{p}.{tweaked}")),
            Err(REJECT_ATTESTATION_MALFORMED)
        );
    }

    /// A header that is not a JSON object holding one string `kid` is malformed, signed
    /// correctly so nothing else can refuse it.
    ///
    /// kills: a header read positionally (a JSON array of one string taken as an object); a
    /// repeated `kid` resolved to one of its values; a non-string `kid` coerced.
    #[test]
    fn a_header_without_exactly_one_string_kid_is_malformed_lpw15_2() {
        let kid = json_str(dev_kid());
        let payload = Claims::new(NONCE_A).json();
        for (label, header) in [
            ("not JSON", "not json".to_string()),
            ("a JSON array", format!("[{kid}]")),
            ("a JSON string", kid.clone()),
            ("no kid", r#"{"alg":"Ed25519"}"#.to_string()),
            ("kid null", r#"{"alg":"Ed25519","kid":null}"#.to_string()),
            ("kid a number", r#"{"alg":"Ed25519","kid":5}"#.to_string()),
            (
                "kid twice",
                format!(r#"{{"alg":"Ed25519","kid":{kid},"kid":{kid}}}"#),
            ),
        ] {
            let att = signed(&dev_signer(), &header, &payload);
            assert_eq!(
                verify_dev(&att),
                Err(REJECT_ATTESTATION_MALFORMED),
                "{label}"
            );
        }
    }

    /// A `kid` no listed key has, and an empty key list, is an unknown key.
    ///
    /// kills: a fallback to the first listed key; an empty list read as "trust anything".
    #[test]
    fn a_kid_no_listed_key_has_is_an_unknown_key_lpw15_2() {
        let claims = Claims::new(NONCE_A);
        let unknown = signed(
            &dev_signer(),
            &header_json("kid-nobody-has"),
            &claims.json(),
        );
        assert_eq!(verify_dev(&unknown), Err(REJECT_ATTESTATION_UNKNOWN_KEY));
        assert_base_verifies();
        assert_eq!(
            verify_attestation(&[], &default_attestation()),
            Err(REJECT_ATTESTATION_UNKNOWN_KEY)
        );
    }

    /// A signature of 63 or 65 bytes is malformed.
    ///
    /// kills: a signature length check dropped (a truncated or padded signature handed on).
    #[test]
    fn a_signature_that_is_not_64_bytes_is_malformed_lpw15_2() {
        assert_base_verifies();
        let [h, p, _] = segments(&default_attestation());
        let input = format!("{h}.{p}");
        let signature = dev_signer().sign(input.as_bytes()).to_bytes();
        let short = b64(&signature[..63]);
        let mut long_bytes = signature.to_vec();
        long_bytes.push(0);
        let long = b64(&long_bytes);
        assert_eq!(
            verify_dev(&format!("{input}.{short}")),
            Err(REJECT_ATTESTATION_MALFORMED),
            "63 bytes"
        );
        assert_eq!(
            verify_dev(&format!("{input}.{long}")),
            Err(REJECT_ATTESTATION_MALFORMED),
            "65 bytes"
        );
    }

    /// A signature that does not verify under the listed key for the header's `kid`.
    ///
    /// kills: no signature check; the check over the payload segment alone; a check under
    /// any listed key rather than the `kid`'s.
    #[test]
    fn a_signature_that_does_not_verify_is_refused_lpw15_2() {
        assert_base_verifies();
        let claims = Claims::new(NONCE_A);
        let base = default_attestation();

        let swapped = leak(vec![listed_key(dev_kid(), &other_signer(9))]);
        assert_eq!(
            verify_attestation(swapped, &base),
            Err(REJECT_ATTESTATION_SIGNATURE),
            "the right kid mapped to another public key"
        );

        let [h, _, s] = segments(&base);
        let changed = Claims::new("00112233445566778899aabbccddeefe");
        assert_eq!(changed.json().len(), claims.json().len());
        let p2 = b64(changed.json().as_bytes());
        assert_eq!(
            verify_dev(&format!("{h}.{p2}.{s}")),
            Err(REJECT_ATTESTATION_SIGNATURE),
            "one payload byte changed under the original signature"
        );

        let foreign = signed(&other_signer(9), &header_json(dev_kid()), &claims.json());
        assert_eq!(
            verify_dev(&foreign),
            Err(REJECT_ATTESTATION_SIGNATURE),
            "another key's signature under the dev kid"
        );

        let [h, p, _] = segments(&base);
        let payload_only = b64(&dev_signer().sign(p.as_bytes()).to_bytes());
        assert_eq!(
            verify_dev(&format!("{h}.{p}.{payload_only}")),
            Err(REJECT_ATTESTATION_SIGNATURE),
            "a signature over the payload segment alone"
        );
    }

    /// A listed key whose bytes are not a curve point is a signature failure, not a panic.
    /// The bytes are found by asking `VerifyingKey::from_bytes` itself, the decoder the
    /// verifier uses, so the fixture is refused by the same code.
    ///
    /// kills: an `expect` on the key decode (a panic); a bad key read as "skip the check".
    #[test]
    fn a_listed_key_that_is_not_a_curve_point_is_a_signature_failure_lpw15_2() {
        let not_a_point = (2u8..=255)
            .map(|n| {
                let mut bytes = [0u8; 32];
                bytes[0] = n;
                bytes
            })
            .find(|bytes| VerifyingKey::from_bytes(bytes).is_err())
            .expect("fixture: some small y has no point on the curve");
        let keys = leak(vec![AttestationKey {
            kid: dev_kid(),
            public_key: not_a_point,
        }]);
        assert_eq!(
            verify_attestation(keys, &default_attestation()),
            Err(REJECT_ATTESTATION_SIGNATURE)
        );
    }

    /// The payload is parsed only after the signature verifies: a payload that is not JSON
    /// under a signature that does not verify is a signature failure, and the same payload
    /// correctly signed by the dev key is malformed.
    ///
    /// kills: the payload parsed before the signature is checked (unauthenticated bytes read
    /// as claims).
    #[test]
    fn a_payload_that_is_not_json_is_read_only_after_the_signature_verifies_lpw15_2() {
        let not_json = "{not json at all";
        let header = header_json(dev_kid());
        let input = format!("{}.{}", b64(header.as_bytes()), b64(not_json.as_bytes()));
        let foreign = other_signer(9).sign(input.as_bytes()).to_bytes();
        for (label, signature) in [
            ("another key's signature", foreign),
            ("64 bytes of 0x5a", [0x5a; 64]),
        ] {
            assert_eq!(
                verify_dev(&format!("{input}.{}", b64(&signature))),
                Err(REJECT_ATTESTATION_SIGNATURE),
                "{label} over a payload that is not JSON"
            );
        }
        assert_eq!(
            verify_dev(&signed(&dev_signer(), &header, not_json)),
            Err(REJECT_ATTESTATION_MALFORMED),
            "the same payload signed by the dev key"
        );
    }

    /// The listed key here is the Ed25519 identity point (`[1, 0, ..., 0]`, a small-order
    /// key) and the signature is `R` = the identity point's encoding followed by `S` = 32
    /// zero bytes: a non-strict check accepts that signature for every message under this
    /// key, and the strict check refuses it whatever the payload.
    ///
    /// kills: `verify` in place of `verify_strict` (a small-order key accepted).
    #[test]
    fn a_small_order_key_and_its_trivial_signature_are_a_signature_failure_lpw15_2() {
        let mut identity_point = [0u8; 32];
        identity_point[0] = 1;
        let kid = "small-order-kid";
        let keys = leak(vec![AttestationKey {
            kid,
            public_key: identity_point,
        }]);
        let mut signature = [0u8; 64];
        signature[..32].copy_from_slice(&identity_point);
        let header = b64(header_json(kid).as_bytes());
        for payload in [
            Claims::new(NONCE_A).json(),
            "{}".to_string(),
            "{not json at all".to_string(),
        ] {
            let att = format!("{header}.{}.{}", b64(payload.as_bytes()), b64(&signature));
            assert_eq!(
                verify_attestation(keys, &att),
                Err(REJECT_ATTESTATION_SIGNATURE),
                "{payload}"
            );
        }
    }

    /// The bounds the account service and the spec agree on, by value.
    ///
    /// kills: a bound changed on one side only.
    #[test]
    fn the_attestation_nonce_name_and_allowlist_bounds_hold_their_agreed_values_lpw15_2() {
        assert_eq!(std::hint::black_box(ATTESTATION_MAX_BYTES), 4096);
        assert_eq!(std::hint::black_box(BIND_NONCE_TTL_MS), 300_000);
        assert_eq!(std::hint::black_box(BIND_NONCE_BYTES), 16);
        assert_eq!(std::hint::black_box(BIND_NONCE_SWEEP_MAX), 32);
        assert_eq!(std::hint::black_box(WORLD_NAME_MAX_BYTES), 512);
        assert_eq!(std::hint::black_box(MAX_WORLD_NAMES), 16);
        assert_eq!(std::hint::black_box(ACCOUNT_SUBJECT_MAX_BYTES), 255);
        assert_eq!(std::hint::black_box(MAX_ALLOWLIST_ACCOUNTS), 256);
    }

    /// Correctly signed payloads that are not the claims' shape are malformed: not an
    /// object, a required member missing, a member of the wrong type, a member repeated.
    ///
    /// kills: a payload read positionally (an array taken as the claims); a missing member
    /// defaulted; a float or string `exp` coerced; `aud` taken from an array; non-string
    /// `mr_ent` elements skipped; a repeated member resolved to one of its values.
    #[test]
    fn a_signed_payload_of_the_wrong_shape_is_malformed_lpw15_2() {
        assert_eq!(
            verify_dev(&dev_signed_payload(&object(&base_fields()))),
            Ok(expected(&Claims::new(NONCE_A), true)),
            "fixture: the base members verify"
        );
        let positional = format!(
            "[{},{},{},{EXP_S}]",
            json_str(SUB),
            json_str(WORLD),
            json_str(NONCE_A)
        );
        let mut cases: Vec<(String, String)> = vec![
            ("a JSON array".to_string(), positional),
            ("a JSON string".to_string(), json_str(SUB)),
            ("a number".to_string(), "5".to_string()),
            ("null".to_string(), "null".to_string()),
        ];
        for name in ["sub", "aud", "nonce", "exp"] {
            cases.push((format!("no {name}"), object(&without(name))));
        }
        for (label, name, raw) in [
            ("exp a string", "exp", format!("\"{EXP_S}\"")),
            ("exp a float", "exp", "1.5e9".to_string()),
            ("exp a whole float", "exp", format!("{EXP_S}.0")),
            ("aud an array", "aud", format!("[{}]", json_str(WORLD))),
            ("nonce a number", "nonce", "12345".to_string()),
            ("mr_ent a string", "mr_ent", json_str("base-game")),
            ("mr_ent holding a number", "mr_ent", "[1]".to_string()),
            (
                "mr_ent holding the claim and a number",
                "mr_ent",
                r#"["base-game",1]"#.to_string(),
            ),
            ("sub a number", "sub", "7".to_string()),
        ] {
            cases.push((label.to_string(), object(&replaced(name, &raw))));
        }
        for name in ["sub", "aud", "nonce", "exp", "mr_ent"] {
            cases.push((format!("{name} twice"), object(&twice(name))));
        }
        for (label, payload) in cases {
            assert_eq!(
                verify_dev(&dev_signed_payload(&payload)),
                Err(REJECT_ATTESTATION_MALFORMED),
                "{label}: {payload}"
            );
        }
    }

    /// A `sub` that is not 1 to 255 visible ASCII bytes is malformed; one of exactly 255
    /// visible ASCII bytes, every printable character among them, verifies.
    ///
    /// kills: no subject bound; the bound off by one; a space, a tab or a non-ASCII character
    /// admitted; JSON escapes in `sub` left undecoded.
    #[test]
    fn a_sub_that_is_not_1_to_255_visible_ascii_bytes_is_malformed_lpw15_2() {
        let e_acute = char::from_u32(0xE9).expect("U+00E9 is a char");
        for (label, sub) in [
            ("empty", String::new()),
            ("256 bytes", "a".repeat(ACCOUNT_SUBJECT_MAX_BYTES + 1)),
            ("a space", "dev:a b".to_string()),
            ("a tab", "dev:a\tb".to_string()),
            ("a non-ASCII character", format!("dev:{e_acute}")),
        ] {
            let att = dev_attestation(&Claims::new(NONCE_A).with_sub(&sub));
            assert_eq!(
                verify_dev(&att),
                Err(REJECT_ATTESTATION_MALFORMED),
                "{label}"
            );
        }
        let visible: String = (0..ACCOUNT_SUBJECT_MAX_BYTES)
            .map(|i| char::from(0x21 + u8::try_from(i % 94).expect("fits")))
            .collect();
        assert_eq!(visible.len(), ACCOUNT_SUBJECT_MAX_BYTES);
        let claims = Claims::new(NONCE_A).with_sub(&visible);
        assert_eq!(
            verify_dev(&dev_attestation(&claims)),
            Ok(expected(&claims, true)),
            "255 visible ASCII bytes verify"
        );
    }

    // --- the bind ----------------------------------------------------------------------

    /// At exactly `exp * 1000` ms, and after, the attestation has expired.
    ///
    /// kills: expiry compared with `>`; seconds compared with milliseconds; no expiry check.
    #[test]
    fn an_attestation_at_or_after_exp_is_expired_with_no_write_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        let att = dev_attestation(&Claims::new(NONCE_A));
        for clock in [EXP_S * 1000, EXP_S * 1000 + 1] {
            assert_refused(&fx, &w, REJECT_ATTESTATION_EXPIRED, "at exp", || {
                bind(&fx, alice(), clock, &att)
            });
        }
    }

    /// An `aud` that is not one of the world's names, byte for byte, names another world:
    /// another name, a world with no names, and the near misses.
    ///
    /// kills: no audience check; a prefix, suffix or case-insensitive match; a world with no
    /// names read as "any name".
    #[test]
    fn an_aud_not_among_the_worlds_names_is_another_world_with_no_write_lpw15_2() {
        {
            let fx = fixture();
            let w = valid_world(&fx);
            let prefix = &WORLD[..WORLD.len() - 1];
            let slashed = format!("{WORLD}/");
            let recased = WORLD.replacen("realm", "Realm", 1);
            assert_ne!(recased, WORLD, "fixture: one letter recased");
            for (label, aud) in [
                ("another world", "spki:OTHER-fingerprint/realm"),
                ("a prefix of the name", prefix),
                ("the name and a slash", slashed.as_str()),
                ("one letter recased", recased.as_str()),
            ] {
                let att = dev_attestation(&Claims::new(NONCE_A).with_aud(aud));
                assert_refused(&fx, &w, REJECT_ATTESTATION_OTHER_WORLD, label, || {
                    bind(&fx, alice(), BIND_AT, &att)
                });
            }
        }
        {
            let fx = fixture();
            let w = owned_world(&fx);
            w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
            let att = dev_attestation(&Claims::new(NONCE_A));
            assert_refused(
                &fx,
                &w,
                REJECT_ATTESTATION_OTHER_WORLD,
                "a world with no names",
                || bind(&fx, alice(), BIND_AT, &att),
            );
        }
    }

    /// No nonce row for the identity, or one whose expiry is the call's time, is no
    /// outstanding nonce.
    ///
    /// kills: no nonce check; nonce expiry compared with `>`; the nonce looked up by value
    /// rather than by identity.
    #[test]
    fn no_outstanding_nonce_is_refused_with_no_write_lpw15_2() {
        let att = dev_attestation(&Claims::new(NONCE_A));
        {
            let fx = fixture();
            let w = owned_world(&fx);
            seed_names(&w, &[WORLD]);
            w.nonce.seed(&nonce_row(bob(), NONCE_A, NONCE_EXPIRES));
            assert_refused(
                &fx,
                &w,
                REJECT_NO_BIND_NONCE,
                "no nonce row for the caller (another identity holds that value)",
                || bind(&fx, alice(), BIND_AT, &att),
            );
        }
        {
            let fx = fixture();
            let w = owned_world(&fx);
            seed_names(&w, &[WORLD]);
            w.nonce.seed(&nonce_row(alice(), NONCE_A, BIND_AT));
            assert_refused(
                &fx,
                &w,
                REJECT_NO_BIND_NONCE,
                "a nonce expiring at the call's time",
                || bind(&fx, alice(), BIND_AT, &att),
            );
        }
    }

    /// The claim carries a nonce that is not the caller's: an unknown one, or another
    /// identity's outstanding nonce while the caller holds its own.
    ///
    /// kills: no nonce comparison; a nonce accepted when any identity holds it.
    #[test]
    fn a_claim_with_another_nonce_is_refused_with_no_write_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        for (label, nonce) in [
            ("an unknown nonce", NONCE_C),
            ("bob's outstanding nonce", NONCE_B),
        ] {
            let att = dev_attestation(&Claims::new(nonce));
            assert_refused(&fx, &w, REJECT_ATTESTATION_OTHER_NONCE, label, || {
                bind(&fx, alice(), BIND_AT, &att)
            });
        }
    }

    /// The same attestation presented again after it bound finds no nonce, and the binding
    /// keeps its first time.
    ///
    /// kills: the nonce not spent (a replay rebinds).
    #[test]
    fn an_attestation_presented_twice_is_refused_the_second_time_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_eq!(bind(&fx, alice(), BIND_AT, &att), Ok(()));
        assert!(bindings(&w).contains(&bview(alice(), SUB, BIND_AT, true, dev_kid())));
        assert_refused(&fx, &w, REJECT_NO_BIND_NONCE, "the replay", || {
            bind(&fx, alice(), BIND_AT + 50, &att)
        });
    }

    /// A nonce replaced by a second request: the attestation for the first carries another
    /// nonce.
    ///
    /// kills: a request that keeps the first nonce valid beside the second.
    #[test]
    fn an_attestation_for_a_replaced_nonce_carries_another_nonce_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        assert_eq!(ask(&fx, alice(), BIND_AT), Ok(()));
        let (fresh, _) = nonce_of(&w, alice()).expect("alice holds a nonce");
        assert_ne!(fresh, NONCE_A, "fixture: the request drew another nonce");
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            REJECT_ATTESTATION_OTHER_NONCE,
            "the first nonce",
            || bind(&fx, alice(), BIND_AT + 10, &att),
        );
    }

    // --- the guards -----------------------------------------------------------------

    /// On a `Password` world an identity the rule does not admit can neither bind nor ask
    /// for a nonce; the sweep of an expired row does not run for it. Once admitted, the same
    /// call binds.
    ///
    /// kills: the admission guard dropped or placed after the sweep or a write.
    #[test]
    fn an_unadmitted_identity_cannot_bind_or_ask_for_a_nonce_lpw15_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        w.access.seed(&rule_row(WorldAccessRule::Password));
        seed_names(&w, &[WORLD]);
        w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
        w.nonce.seed(&nonce_row(bob(), NONCE_B, T0 - 1));
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            crate::access::REJECT_NOT_ADMITTED,
            "bind_world_account",
            || bind(&fx, alice(), BIND_AT, &att),
        );
        assert_refused(
            &fx,
            &w,
            crate::access::REJECT_NOT_ADMITTED,
            "request_bind_nonce",
            || ask(&fx, alice(), BIND_AT),
        );
        w.admission.seed(&admission_row(alice()));
        assert_eq!(
            bind(&fx, alice(), BIND_AT, &att),
            Ok(()),
            "control: admitted, the same call binds"
        );
    }

    /// A caller whose account is pending deletion can neither bind nor ask for a nonce.
    ///
    /// kills: the deletion gate dropped from either reducer.
    #[test]
    fn a_caller_pending_deletion_cannot_bind_or_ask_for_a_nonce_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        w.account.seed(&deleting_account(alice()));
        w.nonce.seed(&nonce_row(id(0x55), NONCE_C, T0 - 1));
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            crate::guards::REJECT_DELETION_GATED,
            "bind_world_account",
            || bind(&fx, alice(), BIND_AT, &att),
        );
        assert_refused(
            &fx,
            &w,
            crate::guards::REJECT_DELETION_GATED,
            "request_bind_nonce",
            || ask(&fx, alice(), BIND_AT),
        );
    }

    /// Only the owner calls the relayed forms and the two setters; an admitted non-owner is
    /// refused each.
    ///
    /// kills: the owner guard dropped from any of the four.
    #[test]
    fn a_non_owner_cannot_relay_or_set_the_names_or_the_allowlist_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        seed_allowed(&w, &[SUB]);
        let att = dev_attestation(&Claims::new(NONCE_A));
        let not_owner = crate::access::REJECT_NOT_WORLD_OWNER;
        assert_refused(&fx, &w, not_owner, "bind_world_account_for", || {
            bind_for(&fx, alice(), alice(), BIND_AT, &att)
        });
        assert_refused(&fx, &w, not_owner, "request_bind_nonce_for", || {
            ask_for(&fx, alice(), alice(), BIND_AT)
        });
        assert_refused(&fx, &w, not_owner, "set_world_names", || {
            set_names(&fx, alice(), strings(&["spki:mine/taken"]))
        });
        assert_refused(&fx, &w, not_owner, "set_world_allowlist", || {
            set_allow(&fx, alice(), strings(&[OTHER_SUB]))
        });
    }

    /// The owner's relayed forms refuse a `who` whose account is pending deletion.
    ///
    /// kills: the relayed forms gating the sender instead of `who`, or not at all.
    #[test]
    fn the_relayed_forms_refuse_a_who_pending_deletion_lpw15_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        w.account.seed(&deleting_account(alice()));
        w.nonce.seed(&nonce_row(id(0x55), NONCE_C, T0 - 1));
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            crate::guards::REJECT_DELETION_GATED,
            "bind_world_account_for",
            || bind_for(&fx, owner(), alice(), BIND_AT, &att),
        );
        assert_refused(
            &fx,
            &w,
            crate::guards::REJECT_DELETION_GATED,
            "request_bind_nonce_for",
            || ask_for(&fx, owner(), alice(), BIND_AT),
        );
    }

    // --- the setters ----------------------------------------------------------------

    /// `set_world_names` refuses more than 16 names, an entry that is not 1 to 512 visible
    /// ASCII bytes, and a repeated entry, leaving the stored set; 16 names of 512 bytes are
    /// accepted.
    ///
    /// kills: no count bound or one off by one; an entry check that reads only the first
    /// entry; a byte bound off by one; a space, control or non-ASCII character admitted; a
    /// repeat collapsed silently.
    #[test]
    fn set_world_names_refuses_a_bad_list_and_keeps_the_stored_set_lpw15_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_names(&w, &[WORLD]);
        let too_many: Vec<String> = (0..=MAX_WORLD_NAMES).map(|i| format!("name-{i}")).collect();
        assert_refused(&fx, &w, REJECT_TOO_MANY_WORLD_NAMES, "17 names", || {
            set_names(&fx, owner(), too_many)
        });
        let e_acute = char::from_u32(0xE9).expect("U+00E9 is a char");
        for (label, bad) in [
            ("empty", String::new()),
            ("513 bytes", "n".repeat(WORLD_NAME_MAX_BYTES + 1)),
            ("a space", "spki:a b".to_string()),
            (
                "a control character",
                format!("spki:a{}b", char::from(0x01u8)),
            ),
            (
                "a delete character",
                format!("spki:a{}b", char::from(0x7Fu8)),
            ),
            ("a non-ASCII character", format!("spki:{e_acute}")),
        ] {
            assert_refused(&fx, &w, REJECT_WORLD_NAME, label, || {
                set_names(&fx, owner(), vec!["spki:fine/realm".to_string(), bad])
            });
        }
        assert_refused(&fx, &w, REJECT_DUPLICATE_ENTRY, "a repeated entry", || {
            set_names(&fx, owner(), strings(&["spki:a", "spki:b", "spki:a"]))
        });
        assert_eq!(names(&w), strings(&[WORLD]), "the stored set is untouched");

        let full: Vec<String> = (0..MAX_WORLD_NAMES)
            .map(|i| format!("{i:03}{}", "n".repeat(WORLD_NAME_MAX_BYTES - 3)))
            .collect();
        assert_eq!(set_names(&fx, owner(), full.clone()), Ok(()));
        assert_eq!(names(&w), sorted(full), "16 names of 512 bytes are stored");
    }

    /// `set_world_allowlist` refuses more than 256 accounts, an entry that is not 1 to 255
    /// visible ASCII bytes, and a repeated entry, leaving the stored set; 256 accounts of 255
    /// bytes are accepted.
    ///
    /// kills: no count bound or one off by one; a byte bound off by one; a space admitted; a
    /// repeat collapsed silently.
    #[test]
    fn set_world_allowlist_refuses_a_bad_list_and_keeps_the_stored_set_lpw15_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_allowed(&w, &[SUB]);
        let too_many: Vec<String> = (0..=MAX_ALLOWLIST_ACCOUNTS)
            .map(|i| format!("dev:{i}"))
            .collect();
        assert_refused(
            &fx,
            &w,
            REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS,
            "257 accounts",
            || set_allow(&fx, owner(), too_many),
        );
        for (label, bad) in [
            ("empty", String::new()),
            (
                "1025 bytes",
                "a".repeat(crate::account_checks::HANDLE_MAX_BYTES + 1),
            ),
            ("a space", "dev:a b".to_string()),
        ] {
            assert_refused(&fx, &w, REJECT_ALLOWLIST_ACCOUNT, label, || {
                set_allow(&fx, owner(), vec![OTHER_SUB.to_string(), bad])
            });
        }
        assert_refused(&fx, &w, REJECT_DUPLICATE_ENTRY, "a repeated entry", || {
            set_allow(&fx, owner(), strings(&[OTHER_SUB, THIRD_SUB, OTHER_SUB]))
        });
        assert_eq!(allowed(&w), strings(&[SUB]), "the stored set is untouched");

        let full: Vec<String> = (0..MAX_ALLOWLIST_ACCOUNTS)
            .map(|i| {
                format!(
                    "{i:03}{}",
                    "a".repeat(crate::account_checks::HANDLE_MAX_BYTES - 3)
                )
            })
            .collect();
        assert_eq!(set_allow(&fx, owner(), full.clone()), Ok(()));
        assert_eq!(
            allowed(&w),
            sorted(full),
            "256 handles of 1024 bytes are stored"
        );
    }

    // --- the sweep ------------------------------------------------------------------

    /// One request deletes at most `BIND_NONCE_SWEEP_MAX` expired rows of other identities,
    /// keeps every unexpired row, and leaves the caller's new row.
    ///
    /// kills: an unbounded sweep; no sweep; a sweep that deletes unexpired rows; a sweep
    /// that rewrites the rows it keeps.
    #[test]
    fn one_request_sweeps_at_most_the_bound_of_expired_nonces_lpw15_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        let left_over = 8;
        let expired_count = BIND_NONCE_SWEEP_MAX + left_over;
        let mut expired: Vec<NonceView> = Vec::new();
        for n in 1..=expired_count {
            let who = id(u8::try_from(n).expect("fits"));
            let row = nonce_row(
                who,
                &format!("{n:032x}"),
                T0 - 1_000 * i64::try_from(n).expect("fits"),
            );
            expired.push(nview(who, &row.nonce, row.expires_at_ms));
            w.nonce.seed(&row);
        }
        let mut unexpired: Vec<NonceView> = Vec::new();
        for n in 0..3u8 {
            let who = id(0x70 + n);
            let row = nonce_row(who, &format!("{:032x}", 0x700 + u32::from(n)), T0 + 100_000);
            unexpired.push(nview(who, &row.nonce, row.expires_at_ms));
            w.nonce.seed(&row);
        }
        let caller = id(0x60);
        assert_eq!(ask(&fx, caller, T0), Ok(()));
        let rows = nonces(&w);
        let kept_expired: Vec<&NonceView> = rows.iter().filter(|r| expired.contains(r)).collect();
        assert_eq!(
            kept_expired.len(),
            left_over,
            "exactly the expired rows beyond the bound remain"
        );
        for row in &unexpired {
            assert!(rows.contains(row), "an unexpired row stays: {row:?}");
        }
        let mine: Vec<&NonceView> = rows
            .iter()
            .filter(|r| r.0 == caller.to_byte_array())
            .collect();
        assert_eq!(mine.len(), 1, "the caller's one row");
        assert_eq!(mine[0].2, T0 + BIND_NONCE_TTL_MS);
        assert_eq!(
            rows.len(),
            left_over + unexpired.len() + 1,
            "no other row: {rows:?}"
        );
    }

    /// A nonce row whose expiry is the call's time is expired, so the sweep takes it.
    ///
    /// kills: the sweep's range excluding its upper end.
    #[test]
    fn the_sweep_takes_a_nonce_expiring_at_the_call_time_lpw15_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        w.nonce.seed(&nonce_row(bob(), NONCE_B, T0));
        assert_eq!(ask(&fx, alice(), T0), Ok(()));
        assert_eq!(nonce_of(&w, bob()), None, "bob's row expired at T0: swept");
        assert!(nonce_of(&w, alice()).is_some());
    }

    // --- the pure helpers -------------------------------------------------------------

    /// Expired at and after `exp * 1000` ms, not one millisecond before; `i64::MAX` seconds
    /// saturates instead of overflowing.
    ///
    /// kills: `>` for `>=`; seconds not scaled; a wrapping multiply (it reads as expired).
    #[test]
    fn attestation_expired_is_at_or_after_exp_in_milliseconds_lpw15_2() {
        let exp = EXP_S;
        assert!(!attestation_expired(exp, exp * 1000 - 1));
        assert!(attestation_expired(exp, exp * 1000));
        assert!(attestation_expired(exp, exp * 1000 + 1));
        assert!(
            !attestation_expired(exp, exp),
            "seconds compared as milliseconds"
        );
        assert!(!attestation_expired(i64::MAX, 0));
        assert!(!attestation_expired(i64::MAX, i64::MAX - 1));
        assert!(attestation_expired(i64::MAX, i64::MAX));
    }

    /// A nonce is expired at and after its `expires_at_ms`, not one millisecond before.
    ///
    /// kills: `>` for `>=`; the arguments swapped.
    #[test]
    fn bind_nonce_expired_is_at_or_after_its_expiry_lpw15_2() {
        let e = NONCE_EXPIRES;
        assert!(!bind_nonce_expired(e, e - 1));
        assert!(bind_nonce_expired(e, e));
        assert!(bind_nonce_expired(e, e + 1));
    }

    /// 1 to `max` bytes, each 0x21..=0x7E.
    ///
    /// kills: empty admitted; the bound off by one; a fixed bound in place of the argument; a
    /// space, DEL or non-ASCII byte admitted; `!` or `~` refused.
    #[test]
    fn is_visible_ascii_is_1_to_max_bytes_of_0x21_to_0x7e_lpw15_2() {
        let e_acute = char::from_u32(0xE9).expect("U+00E9 is a char");
        assert!(!is_visible_ascii("", 5), "empty");
        assert!(is_visible_ascii("abcde", 5), "max");
        assert!(!is_visible_ascii("abcdef", 5), "max + 1");
        assert!(!is_visible_ascii(" ", 5), "0x20");
        assert!(
            !is_visible_ascii(&char::from(0x7Fu8).to_string(), 5),
            "0x7F"
        );
        assert!(is_visible_ascii("!", 5), "0x21");
        assert!(is_visible_ascii("~", 5), "0x7E");
        assert!(is_visible_ascii("!~", 5));
        assert!(!is_visible_ascii(&e_acute.to_string(), 5), "non-ASCII");
        assert!(
            !is_visible_ascii(&format!("ab{e_acute}"), 5),
            "non-ASCII inside"
        );
        assert!(!is_visible_ascii("a b", 5), "a space inside");
        assert!(
            is_visible_ascii(&"a".repeat(WORLD_NAME_MAX_BYTES), WORLD_NAME_MAX_BYTES),
            "the bound is the argument"
        );
        assert!(!is_visible_ascii(
            &"a".repeat(WORLD_NAME_MAX_BYTES + 1),
            WORLD_NAME_MAX_BYTES
        ));
    }
}

// =====================================================================================
// What a build binds, and what a binding means for ownership, on every build.
// =====================================================================================

mod binding_build {
    use super::*;

    fn features(bits: u8) -> BuildFeatures {
        BuildFeatures {
            official: bits & 1 != 0,
            world: bits & 2 != 0,
            dev_issuers: bits & 4 != 0,
            open_join: bits & 8 != 0,
            dev_reducers: bits & 16 != 0,
            load_test_zones: bits & 32 != 0,
        }
    }

    fn profile_with(keys: &'static [AttestationKey], enforces: bool) -> BuildProfile {
        BuildProfile {
            name: "probe",
            enforces_ownership: enforces,
            login_issuers: &[],
            dev_reducers: false,
            attestation_keys: keys,
            world_check_url: None,
        }
    }

    /// Over all 64 feature sets a profile binds nothing exactly when it holds no key; by
    /// name, `official`, `default` and `conflict` hold none, `test` and `dev-enforcing` the
    /// dev keys, `world` the production keys; no profile holds a key of both lists.
    ///
    /// kills: the build guard keyed on the profile's name; a dev key in a release profile; a
    /// dev profile with no key.
    #[test]
    fn a_build_binds_nothing_exactly_when_it_holds_no_attestation_key_lpw15_3() {
        let dev = std::hint::black_box(DEV_ATTESTATION_KEYS);
        assert!(!dev.is_empty(), "fixture: the dev list holds a key");
        for bits in 0..64u8 {
            let profile = build_profile(features(bits));
            let label = format!("{bits:06b} ({})", profile.name);
            assert_eq!(
                binds_nothing(&profile),
                profile.attestation_keys.is_empty(),
                "{label}"
            );
            let want: &[AttestationKey] = match profile.name {
                "official" | "default" | "conflict" => &[],
                "test" | "dev-enforcing" => DEV_ATTESTATION_KEYS,
                "world" => PRODUCTION_ATTESTATION_KEYS,
                other => panic!("{label}: an unknown profile {other}"),
            };
            assert_eq!(profile.attestation_keys, want, "{label}");
            let holds_dev = profile
                .attestation_keys
                .iter()
                .any(|k| DEV_ATTESTATION_KEYS.contains(k));
            let holds_production = profile
                .attestation_keys
                .iter()
                .any(|k| PRODUCTION_ATTESTATION_KEYS.contains(k));
            let holds_both = holds_dev && holds_production;
            assert!(!holds_both, "{label}: a key of both lists");
        }
        assert!(binds_nothing(&profile_with(&[], true)));
        assert!(!binds_nothing(&profile_with(DEV_ATTESTATION_KEYS, true)));
    }

    /// The binding build guard: a profile that binds nothing is refused with
    /// `REJECT_BUILD_BINDS_NOTHING` and no table changes; a profile holding the dev keys passes.
    ///
    /// kills: the build guard that lets a build binding nothing through.
    #[test]
    fn require_binding_build_refuses_a_build_that_binds_nothing_rb158() {
        use super::super::{require_binding_build, REJECT_BUILD_BINDS_NOTHING};
        let fx = fixture();
        let w = valid_world(&fx);
        let none = profile_with(&[], true);
        let dev = profile_with(DEV_ATTESTATION_KEYS, true);
        assert!(
            binds_nothing(&none),
            "fixture: the keyless profile binds nothing"
        );
        assert!(!binds_nothing(&dev), "fixture: the dev profile binds");
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "a build binding nothing",
            || {
                call(&fx, alice(), BIND_AT, |ctx| {
                    require_binding_build(ctx, &none, "bind_world_account")
                })
            },
        );
        assert_eq!(
            call(&fx, alice(), BIND_AT, |ctx| {
                require_binding_build(ctx, &dev, "bind_world_account")
            }),
            Ok(()),
            "a build holding the dev keys"
        );
    }

    /// Over the six profiles, `official`, `conflict` and `default` keep no account, and
    /// `world`, `test` and `dev-enforcing` do. `world` is the case that matters: it names an
    /// account service, so an unbind and a drop run there whatever keys it holds.
    ///
    /// kills: `keeps_no_account` decided from the attestation keys alone; decided from the
    /// account service alone; keyed on the profile's name.
    #[test]
    fn a_build_keeps_no_account_only_with_no_key_and_no_account_service_lpw23_10() {
        let cases: [(u8, &str, bool); 6] = [
            (1, "official", true),
            (3, "conflict", true),
            (0, "default", true),
            (2, "world", false),
            (8, "test", false),
            (4, "dev-enforcing", false),
        ];
        for (bits, name, want) in cases {
            let profile = build_profile(features(bits));
            assert_eq!(profile.name, name, "fixture: {bits:06b} builds `{name}`");
            assert_eq!(
                super::super::keeps_no_account(&profile),
                want,
                "`{name}`: keeps no account"
            );
        }
        let service_only = BuildProfile {
            world_check_url: Some("https://example.invalid/world/check"),
            ..profile_with(&[], true)
        };
        assert!(
            !super::super::keeps_no_account(&service_only),
            "a profile with no key that names an account service keeps an account"
        );
        assert!(
            super::super::keeps_no_account(&profile_with(&[], true)),
            "a profile with no key and no account service keeps none"
        );
    }

    /// `entitled` for a caller with no login token on the enforcing dev build: an entitled
    /// attestation binding under the build's own key entitles nobody, and the identity's
    /// entitled `world_account` row does. The binding stays where it was.
    ///
    /// kills: `entitled` still reading `world_binding`; `entitled` blind to `world_account`.
    #[test]
    fn an_entitled_attestation_binding_entitles_nobody_on_an_enforcing_build_lpw23_7() {
        let fx = fixture();
        let w = world(&fx);
        let accounts = fx
            .table::<crate::account_checks::WorldAccount>("world_account", "identity", |r| {
                r.identity
            })
            .unique();
        let enforcing = build_profile(features(4));
        assert_eq!(
            enforcing.name, "dev-enforcing",
            "fixture: the enforcing dev build"
        );
        assert!(
            enforcing.world_check_url.is_some(),
            "fixture: it names a service"
        );
        let entitled_under = |who: Identity| {
            call(&fx, who, T0, |ctx| {
                crate::accounts::entitled(ctx, &enforcing)
            })
        };
        let bound = binding_row(alice(), SUB, T0, true, dev_kid());
        w.binding.seed(&bound);
        assert!(
            !entitled_under(alice()),
            "an entitled binding under the dev key entitles nobody"
        );
        accounts.seed(&crate::account_checks::WorldAccount {
            handle: "k1.AbCdEf0123456789-_".to_string(),
            identity: bob(),
            entitled: true,
            checked_at_ms: T0 - 1_000,
            is_host: false,
        });
        assert!(
            entitled_under(bob()),
            "an entitled world_account row entitles"
        );
        assert!(
            !entitled_under(alice()),
            "the neighbour's row entitles only its own identity"
        );
        assert_eq!(
            w.binding.rows().iter().map(enc).collect::<Vec<_>>(),
            vec![enc(&bound)],
            "the binding is unchanged"
        );
    }

    /// The dev list is the published `local-dev` list followed by the `hosted-dev` list, the
    /// production list is the published `production` list, and every published key is an
    /// Ed25519 OKP key.
    ///
    /// kills: a key list drifting from what the account service publishes.
    #[test]
    fn the_key_lists_are_the_published_attestation_keys_lpw15_3() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../account-service/attestation-public-keys.json"
        );
        let text = std::fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("the generated key file {path} reads: {e}"));
        let doc: serde_json::Value =
            serde_json::from_str(&text).expect("the generated key file is JSON");
        let published = |list: &str| -> Vec<(String, [u8; 32])> {
            doc[list]
                .as_array()
                .unwrap_or_else(|| panic!("`{list}` is an array"))
                .iter()
                .map(|jwk| {
                    assert_eq!(jwk["kty"], "OKP", "{list}: {jwk}");
                    assert_eq!(jwk["crv"], "Ed25519", "{list}: {jwk}");
                    let kid = jwk["kid"].as_str().expect("a string kid").to_string();
                    let x = URL_SAFE_NO_PAD
                        .decode(jwk["x"].as_str().expect("a string x"))
                        .expect("x is base64url");
                    let x: [u8; 32] = x.try_into().expect("x is 32 bytes");
                    (kid, x)
                })
                .collect()
        };
        let ours = |keys: &[AttestationKey]| -> Vec<(String, [u8; 32])> {
            keys.iter()
                .map(|k| (k.kid.to_string(), k.public_key))
                .collect()
        };
        let mut dev = published("local-dev");
        dev.extend(published("hosted-dev"));
        assert_eq!(ours(DEV_ATTESTATION_KEYS), dev);
        assert_eq!(ours(PRODUCTION_ATTESTATION_KEYS), published("production"));
    }

    /// The signer derived from the `local-dev` label is the first dev key, and it reproduces
    /// the golden attestation's signature byte for byte.
    ///
    /// kills: a test signer that is not the account service's (every acceptance test here
    /// would then prove nothing about interop).
    #[test]
    fn the_dev_signer_is_the_first_dev_key_and_reproduces_the_golden_signature_lpw15_3() {
        assert_eq!(
            dev_signer().verifying_key().to_bytes(),
            DEV_ATTESTATION_KEYS[0].public_key
        );
        let input = format!("{GOLDEN_HEADER_SEGMENT}.{GOLDEN_PAYLOAD_SEGMENT}");
        assert_eq!(
            b64(&dev_signer().sign(input.as_bytes()).to_bytes()),
            GOLDEN_SIGNATURE_SEGMENT
        );
    }
}

// =====================================================================================
// The real official build binds nothing.
// =====================================================================================

#[cfg(all(feature = "official", not(feature = "world")))]
mod official_build {
    use super::super::REJECT_BUILD_BINDS_NOTHING;
    use super::join_fixture::{join, join_footprint, join_world, joined};
    use super::*;

    /// An outstanding nonce, a world name and a dev-signed attestation for them (the
    /// construction the default build accepts), plus an expired nonce of another identity
    /// a sweep would take.
    fn bindable_world(fx: &Fixture) -> W<'_> {
        let w = valid_world(fx);
        w.nonce.seed(&nonce_row(id(0x55), NONCE_C, T0 - 1));
        w
    }

    #[test]
    fn the_official_build_refuses_the_bind_with_no_write_lpw15_3() {
        let fx = fixture();
        let w = bindable_world(&fx);
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "bind_world_account",
            || bind(&fx, alice(), BIND_AT, &att),
        );
        assert_eq!(
            nonce_of(&w, alice()),
            Some((NONCE_A.to_string(), NONCE_EXPIRES)),
            "the nonce row stays"
        );
    }

    #[test]
    fn the_official_build_refuses_a_nonce_request_with_no_write_lpw15_3() {
        let fx = fixture();
        let w = bindable_world(&fx);
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "request_bind_nonce",
            || ask(&fx, alice(), BIND_AT),
        );
    }

    #[test]
    fn the_official_build_refuses_the_owners_relayed_forms_lpw15_3() {
        let fx = fixture();
        let w = bindable_world(&fx);
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "bind_world_account_for",
            || bind_for(&fx, owner(), alice(), BIND_AT, &att),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "request_bind_nonce_for",
            || ask_for(&fx, owner(), alice(), BIND_AT),
        );
    }

    /// Every table [`world`] registers: none of them is read by a call the build refuses.
    const REGISTERED: [&str; 9] = [
        "config",
        "world_access",
        "world_admission",
        "account",
        "player_session",
        "world_binding",
        "world_bind_nonce",
        "world_name",
        "world_allowlist",
    ];

    /// `act` answers `REJECT_BUILD_BINDS_NOTHING`, reads no row of any registered table and
    /// leaves every one of them as seeded, with no write call.
    fn assert_refused_unread(
        fx: &Fixture,
        w: &W<'_>,
        label: &str,
        act: impl FnOnce() -> Result<(), String>,
    ) {
        fx.reset_writes();
        let before = footprint(fx, w);
        fx.reset_reads();
        let answer = act();
        let reads: Vec<(&str, u32)> = REGISTERED
            .iter()
            .map(|table| (*table, fx.rows_read(table)))
            .collect();
        assert_eq!(
            answer,
            Err(REJECT_BUILD_BINDS_NOTHING.to_string()),
            "{label}"
        );
        assert_eq!(
            reads,
            REGISTERED
                .iter()
                .map(|table| (*table, 0u32))
                .collect::<Vec<(&str, u32)>>(),
            "{label}: no row read"
        );
        assert_eq!(
            footprint(fx, w),
            before,
            "{label}: every table as seeded, and no write call"
        );
    }

    /// On a `Password` world, an identity the rule does not admit asking for a nonce or
    /// binding, and a non-owner calling either relayed form, are each refused by the build
    /// before the admission or owner check reads anything.
    ///
    /// kills: the build guard placed after `require_admitted`, `require_world_owner` or the
    /// deletion gate in any of the four reducers.
    #[test]
    fn the_build_refusal_comes_before_every_other_check_lpw15_3() {
        let fx = fixture();
        let w = bindable_world(&fx);
        w.access.seed(&rule_row(WorldAccessRule::Password));
        w.account.seed(&deleting_account(bob()));
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_refused_unread(&fx, &w, "request_bind_nonce, unadmitted", || {
            ask(&fx, alice(), BIND_AT)
        });
        assert_refused_unread(&fx, &w, "bind_world_account, unadmitted", || {
            bind(&fx, alice(), BIND_AT, &att)
        });
        assert_refused_unread(&fx, &w, "request_bind_nonce_for, not the owner", || {
            ask_for(&fx, alice(), bob(), BIND_AT)
        });
        assert_refused_unread(&fx, &w, "bind_world_account_for, not the owner", || {
            bind_for(&fx, alice(), bob(), BIND_AT, &att)
        });
        assert!(
            w.admission.rows().is_empty(),
            "fixture: alice is not admitted"
        );
    }

    /// A caller with an entitled binding row under the dev key cannot join: the official
    /// build reads no binding.
    #[test]
    fn an_entitled_binding_does_not_let_a_caller_join_on_the_official_build_lpw15_3() {
        let fx = fixture();
        let w = owned_world(&fx);
        let jw = join_world(&fx);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 5_000, true, dev_kid()));
        fx.reset_writes();
        let before = (footprint(&fx, &w), join_footprint(&fx, &jw));
        assert_eq!(
            join(&fx, alice(), None, BIND_AT),
            Err(crate::accounts::ERR_OWNERSHIP_REQUIRED.to_string())
        );
        assert!(joined(&jw, alice()).is_empty(), "no player row");
        assert_eq!((footprint(&fx, &w), join_footprint(&fx, &jw)), before);
    }

    /// A bound caller's unbind is refused with no write: its binding, its nonce and its
    /// admission row all stay.
    ///
    /// kills: the inert reducer (`Ok`); an unbind that erases on a build that binds nothing.
    #[test]
    fn the_official_build_refuses_the_unbind_with_no_write_lpw22_4() {
        let fx = fixture();
        let w = bindable_world(&fx);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 5_000, true, dev_kid()));
        w.admission.seed(&admission_row(alice()));
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "unbind_world_account",
            || unbind(&fx, alice(), BIND_AT),
        );
        assert!(
            bindings(&w).contains(&bview(alice(), SUB, T0 - 5_000, true, dev_kid())),
            "the binding stays"
        );
        assert_eq!(
            nonce_of(&w, alice()),
            Some((NONCE_A.to_string(), NONCE_EXPIRES)),
            "the nonce row stays"
        );
        assert_eq!(w.admission.rows().len(), 1, "the admission row stays");
    }

    /// The build's refusal is the unbind's first step and reads nothing: on an `Allowlist`
    /// world, for a bound caller pending deletion that holds an admission row, and for a
    /// caller with no binding at all.
    ///
    /// kills: the build guard placed after the binding lookup (a caller with no binding
    /// answered `Ok`, a bound one read), after the deletion gate, or after the no-readmit
    /// rule.
    #[test]
    fn the_official_build_refuses_the_unbind_before_any_other_step_lpw22_4() {
        let fx = fixture();
        let w = bindable_world(&fx);
        w.access.seed(&rule_row(WorldAccessRule::Allowlist));
        seed_allowed(&w, &[SUB]);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 5_000, true, dev_kid()));
        w.admission.seed(&admission_row(alice()));
        w.account.seed(&deleting_account(alice()));
        assert_refused_unread(&fx, &w, "a bound caller pending deletion", || {
            unbind(&fx, alice(), BIND_AT)
        });
        assert_refused_unread(&fx, &w, "a caller with no binding", || {
            unbind(&fx, id(0x44), BIND_AT)
        });
    }

    /// The owner's drop of a bound identity holding a nonce and an admission row is refused
    /// with no write: the binding, the nonce and the admission row all stay.
    ///
    /// kills: the inert reducer (`Ok`); a drop that erases on a build that binds nothing.
    #[test]
    fn the_official_build_refuses_the_owners_drop_with_no_write_wr261127a_6_official() {
        let fx = fixture();
        let w = bindable_world(&fx);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 5_000, true, dev_kid()));
        w.admission.seed(&admission_row(alice()));
        assert_refused(
            &fx,
            &w,
            REJECT_BUILD_BINDS_NOTHING,
            "drop_world_binding",
            || drop_binding_of(&fx, owner(), alice(), BIND_AT),
        );
        assert!(
            bindings(&w).contains(&bview(alice(), SUB, T0 - 5_000, true, dev_kid())),
            "the binding stays"
        );
        assert_eq!(
            nonce_of(&w, alice()),
            Some((NONCE_A.to_string(), NONCE_EXPIRES)),
            "the nonce row stays"
        );
        assert_eq!(w.admission.rows().len(), 1, "the admission row stays");
    }

    /// The build's refusal is the drop's first step and reads nothing: for a caller that is
    /// not the owner, for the owner naming an identity pending deletion, and for the owner
    /// naming an identity with no binding.
    ///
    /// kills: the build guard placed after the owner check, after the deletion gate or after
    /// the binding lookup.
    #[test]
    fn the_build_refusal_comes_before_every_other_drop_check_wr261127a_6_official() {
        let fx = fixture();
        let w = bindable_world(&fx);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 5_000, true, dev_kid()));
        w.account.seed(&deleting_account(alice()));
        assert_refused_unread(&fx, &w, "a caller that is not the owner", || {
            drop_binding_of(&fx, id(0x44), bob(), BIND_AT)
        });
        assert_refused_unread(&fx, &w, "a target pending deletion", || {
            drop_binding_of(&fx, owner(), alice(), BIND_AT)
        });
        assert_refused_unread(&fx, &w, "a target with no binding", || {
            drop_binding_of(&fx, owner(), id(0x44), BIND_AT)
        });
    }
}

// =====================================================================================
// A hostile host relays an attestation the player fetched for the host's own world.
// =====================================================================================

mod relay_rig {
    use super::*;

    /// The hostile host's own world.
    const H_NAME: &str = "spki:HOSTILE-fingerprint/rig-world";
    /// The world the hostile host connects to.
    const V_NAME: &str = "spki:VICTIM-fingerprint/realm";
    const H_NONCE: &str = "5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e";

    /// The hostile host's identity on the world it connects to.
    fn h() -> Identity {
        id(0x33)
    }

    /// A world named `names` where `h` holds an outstanding nonce.
    fn relay_world<'a>(fx: &'a Fixture, names: &[&str]) -> W<'a> {
        let w = owned_world(fx);
        seed_names(&w, names);
        w.nonce.seed(&nonce_row(h(), H_NONCE, NONCE_EXPIRES));
        w
    }

    /// The attestation the player's client fetched for the hostile host's world: its name,
    /// the nonce `h` holds on the victim world, the dev key, unexpired, entitled.
    fn relayed() -> String {
        dev_attestation(&Claims::new(H_NONCE).with_aud(H_NAME))
    }

    #[test]
    fn a_relayed_attestation_for_the_hosts_own_world_is_refused_lpw15_4() {
        let fx = fixture();
        let w = relay_world(&fx, &[V_NAME]);
        let att = relayed();
        assert_refused(
            &fx,
            &w,
            REJECT_ATTESTATION_OTHER_WORLD,
            "presented by h",
            || bind(&fx, h(), BIND_AT, &att),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_ATTESTATION_OTHER_WORLD,
            "relayed by the victim world's owner",
            || bind_for(&fx, owner(), h(), BIND_AT, &att),
        );
        assert!(bindings(&w).is_empty(), "no binding");
        assert_eq!(
            nonce_of(&w, h()),
            Some((H_NONCE.to_string(), NONCE_EXPIRES)),
            "the nonce row stays"
        );
    }

    /// Control: the identical attestation binds on a world that holds the host's name.
    #[test]
    fn the_same_attestation_binds_on_a_world_holding_the_hosts_name_lpw15_4() {
        let fx = fixture();
        let w = relay_world(&fx, &[H_NAME]);
        assert_eq!(bind(&fx, h(), BIND_AT, &relayed()), Ok(()));
        assert_eq!(
            bindings(&w),
            vec![bview(h(), SUB, BIND_AT, true, dev_kid())]
        );
    }
}

// =====================================================================================
// Under `Allowlist`, the relayed bind is the way in.
// =====================================================================================

mod allowlist {
    use super::*;
    use crate::access::REJECT_NOT_ADMITTED;

    /// The joiner.
    fn who() -> Identity {
        id(0x66)
    }

    /// An `Allowlist` world named [`WORLD`] listing `accounts`.
    fn allowlist_world<'a>(fx: &'a Fixture, accounts: &[&str]) -> W<'a> {
        let w = owned_world(fx);
        w.access.seed(&rule_row(WorldAccessRule::Allowlist));
        seed_names(&w, &[WORLD]);
        seed_allowed(&w, accounts);
        w
    }

    /// The owner asks for `who`'s nonce, reads it, and relays `who`'s attestation for
    /// `subject`.
    fn owner_binds(fx: &Fixture, w: &W<'_>, subject: &str) {
        assert_eq!(
            ask_for(fx, owner(), who(), T0),
            Ok(()),
            "the relayed nonce request"
        );
        let (nonce, _) = nonce_of(w, who()).expect("who holds a nonce");
        let att = dev_attestation(&Claims::new(&nonce).with_sub(subject));
        assert_eq!(
            bind_for(fx, owner(), who(), T0 + 1_000, &att),
            Ok(()),
            "the relayed bind"
        );
        assert_eq!(
            bindings(w),
            vec![bview(who(), subject, T0 + 1_000, true, dev_kid())]
        );
    }

    /// The bind of an account not on the list succeeds, and the identity is still refused.
    ///
    /// kills: any binding read as admission.
    #[test]
    fn a_bound_account_not_on_the_list_is_still_refused_lpw15_5() {
        let fx = fixture();
        let w = allowlist_world(&fx, &[OTHER_SUB]);
        owner_binds(&fx, &w, SUB);
        assert_eq!(
            call(&fx, who(), T0 + 2_000, crate::on_connect),
            Err(REJECT_NOT_ADMITTED.to_string())
        );
        assert!(sessions_of(&w, who()).is_empty());
        assert_eq!(
            passes(&fx, who(), T0 + 2_000),
            Err(REJECT_NOT_ADMITTED.to_string())
        );
    }

    /// An identity holding an account row is governed by the list alone: an admission row
    /// does not let in one whose handle is not listed. An attestation binding under the dev
    /// key to a subject the list lacks counts for nothing, so the admission row decides.
    ///
    /// kills: an admission row overriding delisting; a binding read for admission.
    #[test]
    fn a_binding_never_governs_admission_and_an_account_row_answers_to_the_list_lpw23_7() {
        {
            let fx = fixture();
            let w = allowlist_world(&fx, &[OTHER_SUB]);
            w.admission.seed(&admission_row(who()));
            w.accounts
                .seed(&account_row(who(), HANDLE, true, T0 - 5_000));
            assert_eq!(
                passes(&fx, who(), T0),
                Err(REJECT_NOT_ADMITTED.to_string()),
                "an unlisted handle: refused despite the admission row"
            );
        }
        {
            let fx = fixture();
            let w = allowlist_world(&fx, &[SUB]);
            w.admission.seed(&admission_row(who()));
            w.binding
                .seed(&binding_row(who(), OTHER_SUB, T0 - 5_000, true, dev_kid()));
            assert_eq!(
                passes(&fx, who(), T0),
                Ok(()),
                "a binding to an unlisted subject: the admission row admits"
            );
        }
    }

    /// `on_allowlist` is exact membership.
    ///
    /// kills: a prefix or case-insensitive match; a constant answer.
    #[test]
    fn on_allowlist_is_exact_membership_lpw15_5() {
        let fx = fixture();
        let _w = allowlist_world(&fx, &[SUB]);
        let ctx = fx.ctx();
        assert!(on_allowlist(&ctx, SUB));
        assert!(!on_allowlist(&ctx, OTHER_SUB));
        assert!(!on_allowlist(&ctx, &SUB[..SUB.len() - 1]));
        assert!(!on_allowlist(&ctx, &SUB.to_uppercase()));
    }
}

// =====================================================================================
// The dev-enforcing build: only a trusted, entitled binding joins.
// =====================================================================================

#[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
mod acs6_enforcing_bound {
    use super::join_fixture::{join, join_footprint, join_world, joined, JoinWorld};
    use super::*;
    use crate::accounts::ERR_OWNERSHIP_REQUIRED;

    fn host_minted() -> String {
        r#"{"iss":"localhost","sub":"host-sub","aud":["spacetimedb"],"iat":1}"#.to_string()
    }

    const RULES: [WorldAccessRule; 3] = [
        WorldAccessRule::Open,
        WorldAccessRule::Password,
        WorldAccessRule::Allowlist,
    ];

    /// A world under `rule` where [`alice`] holds `binding` and `account` and is admitted: by
    /// its handle on the list when it holds an account row under `Allowlist`, by an admission
    /// row otherwise (an attestation binding governs no admission).
    fn admitted_world<'a>(
        fx: &'a Fixture,
        rule: WorldAccessRule,
        binding: Option<&WorldBinding>,
        account: Option<&crate::account_checks::WorldAccount>,
    ) -> (W<'a>, JoinWorld<'a>) {
        let w = owned_world(fx);
        let jw = join_world(fx);
        if rule != WorldAccessRule::Open {
            w.access.seed(&rule_row(rule));
        }
        if let Some(row) = binding {
            w.binding.seed(row);
        }
        if let Some(row) = account {
            w.accounts.seed(row);
        }
        match (rule, account) {
            (WorldAccessRule::Open, _) => {}
            (WorldAccessRule::Allowlist, Some(row)) => seed_allowed(&w, &[row.handle.as_str()]),
            _ => w.admission.seed(&admission_row(alice())),
        }
        assert_eq!(
            passes(fx, alice(), BIND_AT),
            Ok(()),
            "fixture: {rule:?} admits the caller"
        );
        (w, jw)
    }

    /// Under every rule and over both token shapes, `join_game` answers the ownership error
    /// and no table changes.
    fn assert_join_refused(
        binding: Option<WorldBinding>,
        account: Option<crate::account_checks::WorldAccount>,
        label: &str,
    ) {
        for rule in RULES {
            for jwt in [None, Some(host_minted())] {
                let fx = fixture();
                let (w, jw) = admitted_world(&fx, rule, binding.as_ref(), account.as_ref());
                fx.reset_writes();
                let before = (footprint(&fx, &w), join_footprint(&fx, &jw));
                assert_eq!(
                    join(&fx, alice(), jwt.as_deref(), BIND_AT),
                    Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                    "{label}, {rule:?}, token {}",
                    jwt.is_some()
                );
                assert_eq!(
                    (footprint(&fx, &w), join_footprint(&fx, &jw)),
                    before,
                    "{label}, {rule:?}: nothing written"
                );
            }
        }
    }

    #[test]
    fn a_connection_with_no_binding_is_refused_under_every_rule_lpw15_7() {
        assert_join_refused(None, None, "no binding");
    }

    #[test]
    fn a_binding_without_the_entitlement_is_refused_under_every_rule_lpw15_7() {
        assert_join_refused(
            Some(binding_row(alice(), SUB, T0, false, dev_kid())),
            None,
            "an unentitled binding",
        );
    }

    #[test]
    fn an_entitled_binding_under_a_key_the_build_lacks_is_refused_under_every_rule_lpw15_7() {
        assert_join_refused(
            Some(binding_row(alice(), SUB, T0, true, RETIRED_KID)),
            None,
            "a binding under a retired key",
        );
    }

    /// kills: `entitled` still reading an attestation binding.
    #[test]
    fn an_entitled_binding_under_the_dev_key_is_refused_under_every_rule_lpw23_7() {
        assert_join_refused(
            Some(binding_row(alice(), SUB, T0, true, dev_kid())),
            None,
            "an entitled binding under the dev key",
        );
    }

    /// kills: the row's `entitled` ignored.
    #[test]
    fn a_world_account_row_that_says_not_entitled_is_refused_under_every_rule_lpw23_7() {
        assert_join_refused(
            None,
            Some(account_row(alice(), HANDLE, false, T0)),
            "a row that says not entitled",
        );
    }

    /// A `world_account` row that says entitled, checked at the epoch, lets `join_game` go
    /// ahead under every rule, with or without the host-minted token.
    ///
    /// kills: `entitled` blind to `world_account`; a freshness bound on the stored row.
    #[test]
    fn an_entitled_world_account_row_however_old_joins_under_every_rule_lpw23_7() {
        let row = account_row(alice(), HANDLE, true, 0);
        for rule in RULES {
            for jwt in [None, Some(host_minted())] {
                let fx = fixture();
                let (_w, jw) = admitted_world(&fx, rule, None, Some(&row));
                assert_eq!(
                    join(&fx, alice(), jwt.as_deref(), BIND_AT),
                    Ok(()),
                    "{rule:?}, token {}",
                    jwt.is_some()
                );
                assert_eq!(joined(&jw, alice()), vec!["Ada".to_string()], "{rule:?}");
            }
        }
    }
}

// =====================================================================================
// The dev-enforcing build: an identity that unbinds loses its checked account and is refused
// the join.
// =====================================================================================

#[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
mod acs6_enforcing_unbind {
    use super::join_fixture::{join, join_footprint, join_world, joined};
    use super::*;
    use crate::accounts::ERR_OWNERSHIP_REQUIRED;

    /// `caller` holds an entitled `world_account` row under `handle` and no admission row, and
    /// is admitted by `rule` (as everyone under `Open`, as the owner otherwise; under
    /// `Allowlist` its handle is listed too). In one world it joins; in another it unbinds and
    /// has not joined, and `join_game` then answers the ownership refusal and writes nothing.
    fn assert_refused_once_unbound(rule: WorldAccessRule, caller: Identity, handle: &str) {
        fn seed_into(w: &W<'_>, rule: WorldAccessRule, caller: Identity, handle: &str) {
            w.access.seed(&rule_row(rule));
            w.accounts
                .seed(&account_row(caller, handle, true, T0 - 5_000));
            if rule == WorldAccessRule::Allowlist {
                seed_allowed(w, &[handle]);
            }
        }
        {
            let fx = fixture();
            let w = owned_world(&fx);
            let jw = join_world(&fx);
            seed_into(&w, rule, caller, handle);
            assert_eq!(
                join(&fx, caller, None, T0 + 1),
                Ok(()),
                "{rule:?}: the control, still checked, joins"
            );
            assert_eq!(joined(&jw, caller), vec!["Ada".to_string()], "{rule:?}");
        }
        let fx = fixture();
        let w = owned_world(&fx);
        let jw = join_world(&fx);
        seed_into(&w, rule, caller, handle);
        assert_eq!(
            passes(&fx, caller, T0),
            Ok(()),
            "fixture: {rule:?} admits the caller"
        );
        assert_eq!(unbind(&fx, caller, T0), Ok(()), "{rule:?}: the unbind");
        assert!(
            w.accounts.rows().is_empty(),
            "{rule:?}: the caller's row is gone"
        );

        fx.reset_writes();
        let before = (footprint(&fx, &w), join_footprint(&fx, &jw));
        assert_eq!(
            join(&fx, caller, None, T0 + 1),
            Err(ERR_OWNERSHIP_REQUIRED.to_string()),
            "{rule:?}: unbound, the join is refused"
        );
        assert_eq!(
            (footprint(&fx, &w), join_footprint(&fx, &jw)),
            before,
            "{rule:?}: the refused join writes nothing"
        );
        assert!(joined(&jw, caller).is_empty(), "{rule:?}: no player row");
    }

    /// kills: an unbind that leaves the `world_account` row (the join goes ahead).
    #[test]
    fn under_open_an_unbound_caller_is_refused_the_join_lpw22_6() {
        assert_refused_once_unbound(WorldAccessRule::Open, alice(), HANDLE);
    }

    /// Under `Password` and `Allowlist` the caller the ownership refusal reaches after an
    /// unbind is the owner, always admitted: any other identity loses its admission row with
    /// its account row and is refused admission first.
    ///
    /// kills: an unbind that leaves the `world_account` row.
    #[test]
    fn under_password_the_unbound_owner_is_refused_the_join_lpw22_6() {
        assert_refused_once_unbound(WorldAccessRule::Password, owner(), OWNER_HANDLE);
    }

    /// kills: an unbind that leaves the `world_account` row.
    #[test]
    fn under_allowlist_the_unbound_owner_is_refused_the_join_lpw22_6() {
        assert_refused_once_unbound(WorldAccessRule::Allowlist, owner(), OWNER_HANDLE);
    }
}

// =====================================================================================
// The dev-enforcing build: the caller's own nonce and bind reducers refuse a caller that is
// not entitled, and run for one that is.
// =====================================================================================

#[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
mod acs6_enforcing_gate {
    use super::*;
    use crate::accounts::ERR_OWNERSHIP_REQUIRED;

    const RULES: [WorldAccessRule; 3] = [
        WorldAccessRule::Open,
        WorldAccessRule::Password,
        WorldAccessRule::Allowlist,
    ];

    /// What [`alice`] holds in `world_account` when she is not entitled: no row, or a row
    /// that says `entitled: false`.
    const UNENTITLED: [Option<bool>; 2] = [None, Some(false)];

    fn what(rule: WorldAccessRule, row: Option<bool>) -> String {
        match row {
            None => format!("{rule:?}, no row"),
            Some(entitled) => format!("{rule:?}, a row that says entitled: {entitled}"),
        }
    }

    /// [`valid_world`] under `rule`, where [`alice`] holds a `world_account` row under
    /// [`HANDLE`] that says `row` (none for `None`) and the rule admits her: under `Allowlist`
    /// by her listed handle when she holds a row, by an admission row otherwise. The bystander
    /// [`bob`] holds a row that says entitled. Over a connection with no token, [`alice`] is
    /// entitled exactly when her row says so.
    fn gated_world(fx: &Fixture, rule: WorldAccessRule, row: Option<bool>) -> W<'_> {
        let w = valid_world(fx);
        if rule != WorldAccessRule::Open {
            w.access.seed(&rule_row(rule));
        }
        if let Some(entitled) = row {
            w.accounts
                .seed(&account_row(alice(), HANDLE, entitled, T0 - 5_000));
        }
        match (rule, row) {
            (WorldAccessRule::Open, _) => {}
            (WorldAccessRule::Allowlist, Some(_)) => seed_allowed(&w, &[HANDLE]),
            _ => w.admission.seed(&admission_row(alice())),
        }
        w.accounts
            .seed(&account_row(bob(), OTHER_HANDLE, true, T0 - 5_000));
        let label = what(rule, row);
        assert_eq!(
            passes(fx, alice(), BIND_AT),
            Ok(()),
            "fixture: {label}: the rule admits the caller"
        );
        assert_eq!(
            call(fx, alice(), BIND_AT, |ctx| {
                crate::accounts::entitled(ctx, &crate::accounts::BUILD_PROFILE)
            }),
            row == Some(true),
            "fixture: {label}: the caller is entitled exactly when its row says so"
        );
        w
    }

    /// A caller the rule admits and that is not entitled asks for a nonce: the ownership
    /// error, and its nonce, every other row and every write count as seeded.
    ///
    /// kills: `request_bind_nonce` with no ownership check; the check made after the nonce is
    /// written; the check reading the bystander's row.
    #[test]
    fn a_nonce_request_by_a_caller_that_is_not_entitled_is_refused_under_every_rule_lpw36_1() {
        for rule in RULES {
            for row in UNENTITLED {
                let fx = fixture();
                let w = gated_world(&fx, rule, row);
                assert_refused(&fx, &w, ERR_OWNERSHIP_REQUIRED, &what(rule, row), || {
                    ask(&fx, alice(), BIND_AT)
                });
            }
        }
    }

    /// A caller the rule admits and that is not entitled presents an attestation, for its own
    /// nonce or for another: the ownership error, no binding written and its nonce kept.
    ///
    /// kills: `bind_world_account` with no ownership check; the check made after the bind; the
    /// binding path's own refusal answered first.
    #[test]
    fn a_bind_by_a_caller_that_is_not_entitled_is_refused_under_every_rule_lpw36_1() {
        let attestations = [
            ("its own nonce", dev_attestation(&Claims::new(NONCE_A))),
            ("another nonce", dev_attestation(&Claims::new(NONCE_B))),
        ];
        for rule in RULES {
            for row in UNENTITLED {
                for (which, att) in &attestations {
                    let fx = fixture();
                    let w = gated_world(&fx, rule, row);
                    let label = format!("{}, {which}", what(rule, row));
                    assert_refused(&fx, &w, ERR_OWNERSHIP_REQUIRED, &label, || {
                        bind(&fx, alice(), BIND_AT, att)
                    });
                }
            }
        }
    }

    /// The same caller with a row that says entitled gets a fresh nonce; the bystander's stays.
    ///
    /// kills: a gate that refuses every caller; a gate blind to the `world_account` row.
    #[test]
    fn a_caller_whose_row_says_entitled_gets_a_nonce_under_every_rule_lpw36_1() {
        for rule in RULES {
            let fx = fixture();
            let w = gated_world(&fx, rule, Some(true));
            assert_eq!(ask(&fx, alice(), BIND_AT), Ok(()), "{rule:?}");
            let (nonce, expires) = nonce_of(&w, alice()).expect("alice holds a nonce");
            assert!(
                is_lower_hex_nonce(&nonce),
                "{rule:?}: 32 lowercase hex: {nonce}"
            );
            assert_eq!(
                expires,
                BIND_AT + BIND_NONCE_TTL_MS,
                "{rule:?}: the nonce is the call's"
            );
            assert_eq!(
                nonce_of(&w, bob()),
                Some((NONCE_B.to_string(), NONCE_EXPIRES)),
                "{rule:?}: the bystander's nonce"
            );
        }
    }

    /// The same caller with a row that says entitled binds and spends its nonce.
    ///
    /// kills: a gate that refuses every caller; a gate blind to the `world_account` row.
    #[test]
    fn a_caller_whose_row_says_entitled_binds_under_every_rule_lpw36_1() {
        for rule in RULES {
            let fx = fixture();
            let w = gated_world(&fx, rule, Some(true));
            let att = dev_attestation(&Claims::new(NONCE_A));
            assert_eq!(bind(&fx, alice(), BIND_AT, &att), Ok(()), "{rule:?}");
            assert_eq!(
                bindings(&w),
                sorted(vec![
                    bview(alice(), SUB, BIND_AT, true, dev_kid()),
                    bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid()),
                ]),
                "{rule:?}: the caller is bound"
            );
            assert_eq!(nonce_of(&w, alice()), None, "{rule:?}: its nonce is spent");
        }
    }

    /// The same caller with a row that says entitled, presenting an attestation for another
    /// nonce, gets the binding path's own refusal and nothing is written.
    ///
    /// kills: the ownership error answered to an entitled caller.
    #[test]
    fn a_caller_whose_row_says_entitled_gets_the_binds_own_refusal_lpw36_1() {
        for rule in RULES {
            let fx = fixture();
            let w = gated_world(&fx, rule, Some(true));
            let att = dev_attestation(&Claims::new(NONCE_B));
            assert_refused(
                &fx,
                &w,
                REJECT_ATTESTATION_OTHER_NONCE,
                &format!("{rule:?}"),
                || bind(&fx, alice(), BIND_AT, &att),
            );
        }
    }
}

// =====================================================================================
// The dev-enforcing build: the unbind and the owner's reducers run for a caller that is not
// entitled.
// =====================================================================================

#[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
mod acs6_enforcing_exempt {
    use super::*;
    use crate::account_checks::{set_host_identity, HOST_CHECK_INTERVAL_MS};
    use spacetimedb::{ScheduleAt, TimeDuration};

    /// `who`'s `world_account` row under `handle`, checked at `T0 - 5_000`.
    fn account(who: Identity, handle: &str, entitled: bool, is_host: bool) -> WorldAccount {
        WorldAccount {
            is_host,
            ..account_row(who, handle, entitled, T0 - 5_000)
        }
    }

    /// The owner's row, which says its account does not own the game.
    fn owner_row() -> WorldAccount {
        account(owner(), OWNER_HANDLE, false, false)
    }

    /// Over a connection with no token, `who` is not entitled on this build.
    fn assert_not_entitled(fx: &Fixture, who: Identity, label: &str) {
        assert!(
            !call(fx, who, T0, |ctx| {
                crate::accounts::entitled(ctx, &crate::accounts::BUILD_PROFILE)
            }),
            "fixture: {label} is not entitled on this build"
        );
    }

    /// `fp` without the entries of the tables in `changed`.
    fn but(fp: &Footprint, changed: &[&str]) -> Footprint {
        fp.iter()
            .filter(|(table, _, _)| !changed.contains(table))
            .cloned()
            .collect()
    }

    /// `act` answers `Ok`, and every registered table outside `changed` holds what it held
    /// before, with no write call.
    fn assert_runs(
        fx: &Fixture,
        w: &W<'_>,
        changed: &[&str],
        label: &str,
        act: impl FnOnce() -> Result<(), String>,
    ) {
        fx.reset_writes();
        let before = footprint(fx, w);
        assert_eq!(act(), Ok(()), "{label}");
        assert_eq!(
            but(&footprint(fx, w), changed),
            but(&before, changed),
            "{label}: every other table as it was, with no write call"
        );
    }

    /// [`valid_world`] with `world_admission` writable, where [`alice`] holds a row that says
    /// not entitled, an armed re-check and an admission row, and the bystander [`bob`] holds
    /// the same three with a row that says entitled.
    fn checked_world(fx: &Fixture) -> W<'_> {
        let w = valid_world(fx);
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        w.accounts.seed(&account(alice(), HANDLE, false, false));
        w.accounts.seed(&account(bob(), OTHER_HANDLE, true, false));
        w.rechecks.seed(&recheck_row(alice(), 1));
        w.rechecks.seed(&recheck_row(bob(), 2));
        w.admission.seed(&admission_row(alice()));
        w.admission.seed(&admission_row(bob()));
        w
    }

    /// A caller that is not entitled unbinds: its row, its re-check, its admission row and
    /// its nonce go, and the bystander's rows stay.
    ///
    /// kills: an ownership check at the head of `unbind_world_account`.
    #[test]
    fn a_caller_that_is_not_entitled_unbinds_and_its_row_goes_lpw36_2() {
        let fx = fixture();
        let w = checked_world(&fx);
        assert_not_entitled(&fx, alice(), "the caller");
        assert_runs(
            &fx,
            &w,
            &[
                "world_account",
                "recheck_schedule",
                "world_admission",
                "world_bind_nonce",
            ],
            "the unbind",
            || unbind(&fx, alice(), BIND_AT),
        );
        assert_eq!(
            encs(&w.accounts.rows()),
            encs(&[account(bob(), OTHER_HANDLE, true, false)]),
            "the caller's row goes; the bystander's stays"
        );
        assert_eq!(
            encs(&w.rechecks.rows()),
            encs(&[recheck_row(bob(), 2)]),
            "the caller's re-check goes"
        );
        assert_eq!(
            encs(&w.admission.rows()),
            encs(&[admission_row(bob())]),
            "the caller's admission row goes"
        );
        assert_eq!(
            nonces(&w),
            vec![nview(bob(), NONCE_B, NONCE_EXPIRES)],
            "the caller's nonce goes"
        );
    }

    /// The owner, not entitled, replaces the world's names: the set is stored and nothing
    /// else is written.
    ///
    /// kills: an ownership check inside the owner check of `set_world_names`.
    #[test]
    fn the_owner_that_is_not_entitled_sets_the_world_names_lpw36_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_names(&w, &[WORLD]);
        w.accounts.seed(&owner_row());
        assert_not_entitled(&fx, owner(), "the owner");
        let other = "spki:other-fingerprint/realm";
        assert_runs(&fx, &w, &["world_name"], "set_world_names", || {
            set_names(&fx, owner(), strings(&[WORLD, other]))
        });
        assert_eq!(names(&w), sorted(strings(&[WORLD, other])), "the names");
        assert_eq!(
            fx.writes_to("host_check_schedule"),
            0,
            "no check is armed, so none is reset"
        );
    }

    /// The owner, not entitled, replaces the host's list: the set is stored and nothing else
    /// is written.
    ///
    /// kills: an ownership check inside the owner check of `set_world_allowlist`.
    #[test]
    fn the_owner_that_is_not_entitled_sets_the_allowlist_lpw36_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        seed_allowed(&w, &["dev:stale"]);
        w.accounts.seed(&owner_row());
        assert_not_entitled(&fx, owner(), "the owner");
        assert_runs(&fx, &w, &["world_allowlist"], "set_world_allowlist", || {
            set_allow(&fx, owner(), strings(&[SUB, OTHER_SUB]))
        });
        assert_eq!(allowed(&w), sorted(strings(&[SUB, OTHER_SUB])), "the list");
    }

    /// The owner, not entitled, drops [`alice`]: her row, re-check, admission row and nonce
    /// go; the owner's row and the bystander's rows stay.
    ///
    /// kills: an ownership check inside the owner check of `drop_world_binding`.
    #[test]
    fn the_owner_that_is_not_entitled_drops_a_binding_lpw36_2() {
        let fx = fixture();
        let w = checked_world(&fx);
        w.accounts.seed(&owner_row());
        assert_not_entitled(&fx, owner(), "the owner");
        assert_runs(
            &fx,
            &w,
            &[
                "world_account",
                "recheck_schedule",
                "world_admission",
                "world_bind_nonce",
            ],
            "drop_world_binding",
            || drop_binding_of(&fx, owner(), alice(), BIND_AT),
        );
        assert_eq!(
            encs(&w.accounts.rows()),
            encs(&[owner_row(), account(bob(), OTHER_HANDLE, true, false)]),
            "alice's row goes"
        );
        assert_eq!(
            encs(&w.rechecks.rows()),
            encs(&[recheck_row(bob(), 2)]),
            "alice's re-check goes"
        );
        assert_eq!(
            encs(&w.admission.rows()),
            encs(&[admission_row(bob())]),
            "alice's admission row goes"
        );
        assert_eq!(
            nonces(&w),
            vec![nview(bob(), NONCE_B, NONCE_EXPIRES)],
            "alice's nonce goes"
        );
    }

    /// The owner, not entitled, asks for [`alice`]'s nonce: she holds one fresh row.
    ///
    /// kills: an ownership check inside the owner check of `request_bind_nonce_for`.
    #[test]
    fn the_owner_that_is_not_entitled_requests_a_nonce_for_who_lpw36_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        w.accounts.seed(&owner_row());
        assert_not_entitled(&fx, owner(), "the owner");
        assert_runs(
            &fx,
            &w,
            &["world_bind_nonce"],
            "request_bind_nonce_for",
            || ask_for(&fx, owner(), alice(), T0),
        );
        let rows = nonces(&w);
        assert_eq!(rows.len(), 1, "one row: {rows:?}");
        assert_eq!(rows[0].0, alice().to_byte_array(), "alice's row");
        assert!(
            is_lower_hex_nonce(&rows[0].1),
            "32 lowercase hex: {}",
            rows[0].1
        );
        assert_eq!(rows[0].2, T0 + BIND_NONCE_TTL_MS, "the call's nonce");
    }

    /// The owner, not entitled, relays [`alice`]'s attestation: she is bound and her nonce
    /// spent; the bystander's binding and nonce stay.
    ///
    /// kills: an ownership check inside the owner check of `bind_world_account_for`.
    #[test]
    fn the_owner_that_is_not_entitled_relays_a_bind_lpw36_2() {
        let fx = fixture();
        let w = valid_world(&fx);
        w.accounts.seed(&owner_row());
        assert_not_entitled(&fx, owner(), "the owner");
        let att = dev_attestation(&Claims::new(NONCE_A));
        assert_runs(
            &fx,
            &w,
            &["world_binding", "world_bind_nonce"],
            "bind_world_account_for",
            || bind_for(&fx, owner(), alice(), BIND_AT, &att),
        );
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, BIND_AT, true, dev_kid()),
                bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid()),
            ]),
            "alice is bound"
        );
        assert_eq!(
            nonces(&w),
            vec![nview(bob(), NONCE_B, NONCE_EXPIRES)],
            "alice's nonce is spent"
        );
    }

    /// The owner, not entitled, names itself the host: its row is marked, the bystander's
    /// mark is cleared, and one hourly check with no success yet is armed.
    ///
    /// kills: an ownership check inside the owner check of `set_host_identity`.
    #[test]
    fn the_owner_that_is_not_entitled_names_the_host_identity_lpw36_2() {
        let fx = fixture();
        let w = owned_world(&fx);
        let ticks = fx
            .table_keyed::<HostCheckSchedule, u64>("host_check_schedule", "scheduled_id", |r| {
                r.scheduled_id
            })
            .unique()
            .writable()
            .scannable()
            .auto_inc(|r| r.scheduled_id, |r, v| r.scheduled_id = v);
        w.accounts.seed(&owner_row());
        w.accounts.seed(&account(bob(), OTHER_HANDLE, true, true));
        assert_not_entitled(&fx, owner(), "the owner");
        assert_runs(&fx, &w, &["world_account"], "set_host_identity", || {
            call(&fx, owner(), T0, |ctx| set_host_identity(ctx, owner()))
        });
        assert_eq!(
            fx.writes_to("world_account"),
            2,
            "the owner's row and the bystander's"
        );
        assert_eq!(
            encs(&w.accounts.rows()),
            encs(&[
                account(owner(), OWNER_HANDLE, false, true),
                account(bob(), OTHER_HANDLE, true, false),
            ]),
            "the owner's row is marked; the bystander's mark is cleared"
        );
        let armed = ticks.rows();
        assert_eq!(armed.len(), 1, "one check armed");
        assert_eq!(armed[0].last_success_ms, None, "no success yet");
        assert_eq!(
            armed[0].scheduled_at,
            ScheduleAt::Interval(TimeDuration::from_micros(HOST_CHECK_INTERVAL_MS * 1000)),
            "armed hourly"
        );
    }
}

// =====================================================================================
// A build that does not enforce ownership needs no binding.
// =====================================================================================

#[cfg(feature = "open_join")]
mod open_join_unbound {
    use super::join_fixture::{join, join_world, joined};
    use super::*;

    #[test]
    fn an_unbound_connection_joins_an_open_world_on_a_build_that_does_not_enforce() {
        let fx = fixture();
        let w = owned_world(&fx);
        let jw = join_world(&fx);
        assert_eq!(join(&fx, alice(), None, T0), Ok(()));
        assert_eq!(joined(&jw, alice()), vec!["Ada".to_string()]);
        assert!(bindings(&w).is_empty(), "joining binds nothing");
    }
}

// =====================================================================================
// The deletion step.
// =====================================================================================

mod lifecycle {
    use super::*;

    /// `erase_world_binding` deletes the identity's binding and nonce, and nobody else's.
    ///
    /// kills: either table left; another identity's rows deleted.
    #[test]
    fn erasing_deletes_the_identitys_binding_and_nonce_only() {
        let fx = fixture();
        let w = valid_world(&fx);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 1_000, true, dev_kid()));
        erase_world_binding(&fx.ctx(), alice());
        assert_eq!(
            bindings(&w),
            vec![bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid())]
        );
        assert_eq!(nonces(&w), vec![nview(bob(), NONCE_B, NONCE_EXPIRES)]);
    }
}

// =====================================================================================
// The owner-scoped read paths.
// =====================================================================================

mod views {
    use super::*;
    use crate::native_host_tests::{VIEW_MY_BIND_NONCE, VIEW_MY_WORLD_BINDING};

    /// `my_world_binding` and `my_bind_nonce` each answer the sender's own row and nothing
    /// else: a caller holding no row reads nothing.
    ///
    /// kills: a view answering nothing; a view answering another identity's row or every row.
    #[test]
    fn owner_scoped_binding_and_nonce_views_return_only_the_callers_row() {
        let fx = fixture();
        let w = world(&fx);
        let carol = id(0x33);
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 1_000, true, dev_kid()));
        w.binding.seed(&binding_row(
            bob(),
            OTHER_SUB,
            T0 - 5_000,
            false,
            RETIRED_KID,
        ));
        w.nonce.seed(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES));
        w.nonce.seed(&nonce_row(bob(), NONCE_B, NONCE_EXPIRES + 7));

        let binding_seen = |who: Identity| -> Vec<BindingView> {
            fx.call_view::<WorldBinding>(VIEW_MY_WORLD_BINDING, who)
                .into_iter()
                .map(|r| {
                    bview(
                        r.identity,
                        &r.account_subject,
                        r.bound_at_ms,
                        r.entitled,
                        &r.key_id,
                    )
                })
                .collect()
        };
        let nonce_seen = |who: Identity| -> Vec<NonceView> {
            fx.call_view::<WorldBindNonce>(VIEW_MY_BIND_NONCE, who)
                .into_iter()
                .map(|r| nview(r.identity, &r.nonce, r.expires_at_ms))
                .collect()
        };

        let alice_binding = binding_seen(alice());
        assert_eq!(
            alice_binding,
            vec![bview(alice(), SUB, T0 - 1_000, true, dev_kid())]
        );
        assert_eq!(
            binding_seen(bob()),
            vec![bview(bob(), OTHER_SUB, T0 - 5_000, false, RETIRED_KID)]
        );
        assert_eq!(binding_seen(carol), Vec::<BindingView>::new());

        let alice_nonce = nonce_seen(alice());
        assert_eq!(alice_nonce, vec![nview(alice(), NONCE_A, NONCE_EXPIRES)]);
        assert_eq!(
            nonce_seen(bob()),
            vec![nview(bob(), NONCE_B, NONCE_EXPIRES + 7)]
        );
        assert_eq!(nonce_seen(carol), Vec::<NonceView>::new());

        for (_, subject, _, _, kid) in &alice_binding {
            assert_ne!(
                subject, OTHER_SUB,
                "alice must never read bob's account subject"
            );
            assert_ne!(kid, RETIRED_KID, "alice must never read bob's key id");
        }
        for (_, nonce, _) in &alice_nonce {
            assert_ne!(nonce, NONCE_B, "alice must never read bob's nonce");
        }
    }
}

// =====================================================================================
// The two parts of a seed: the accounts the build counts, and what the list lacks of them.
// =====================================================================================

mod seed_parts {
    use super::super::allowlist_additions;
    use super::*;
    use proptest::prelude::*;
    use std::collections::BTreeSet;

    /// Account `n` of a generated pool; zero-padded, so byte order is numeric order.
    fn acct(n: usize) -> String {
        format!("dev:pool-{n:04}")
    }

    fn accts(range: impl Iterator<Item = usize>) -> Vec<String> {
        range.map(acct).collect()
    }

    /// `allowlist_additions` by example: the accounts of `wanted` that `listed` lacks, each
    /// once, ascending by byte, whatever order either list is in.
    ///
    /// kills: the additions answered unsorted or in `wanted`'s order; a repeat kept; an
    /// account already listed answered again; `listed` assumed sorted.
    #[test]
    fn allowlist_additions_answers_what_the_list_lacks_once_in_byte_order_lpw21_2() {
        let cases: [(&[&str], &[&str], &[&str]); 5] = [
            (&[], &["dev:b", "dev:a", "dev:b"], &["dev:a", "dev:b"]),
            (
                &["dev:a"],
                &["dev:c", "dev:a", "dev:B"],
                &["dev:B", "dev:c"],
            ),
            (
                &["dev:z", "dev:a"],
                &["dev:a", "dev:m", "dev:z"],
                &["dev:m"],
            ),
            (&["dev:a", "dev:b"], &["dev:b", "dev:a"], &[]),
            (&["dev:a"], &[], &[]),
        ];
        for (listed, wanted, want) in cases {
            assert_eq!(
                allowlist_additions(&strings(listed), &strings(wanted)),
                Ok(strings(want)),
                "listed {listed:?}, wanted {wanted:?}"
            );
        }
    }

    /// `allowlist_additions` at the bound: refused exactly when the list and the additions
    /// number more than 256, counting an account once however often `wanted` names it and
    /// not at all when it is already listed.
    ///
    /// kills: a bound off by one either way; the bound counted on `wanted`'s length; the
    /// bound counted on the additions alone; a full list refusing accounts it already holds.
    #[test]
    fn allowlist_additions_is_refused_exactly_past_256_lpw21_2() {
        let too_many: Result<Vec<String>, &str> = Err(REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS);
        let kept: Vec<String> = accts((0..200).rev());
        let mut wanted = accts(200..256);
        wanted.extend(accts(0..10));
        wanted.extend(accts(200..206));
        assert_eq!(
            allowlist_additions(&kept, &wanted),
            Ok(accts(200..256)),
            "200 kept and 56 new"
        );
        assert_eq!(
            allowlist_additions(&kept, &accts(200..257)),
            too_many,
            "200 kept and 57 new"
        );
        let full = accts((0..MAX_ALLOWLIST_ACCOUNTS).rev());
        assert_eq!(
            allowlist_additions(&full, &accts(0..MAX_ALLOWLIST_ACCOUNTS)),
            Ok(Vec::new()),
            "a full list and accounts it holds"
        );
        assert_eq!(
            allowlist_additions(&full, &[acct(MAX_ALLOWLIST_ACCOUNTS)]),
            too_many,
            "a full list and one new account"
        );
        let mut twice = accts(0..MAX_ALLOWLIST_ACCOUNTS);
        twice.extend(accts((0..MAX_ALLOWLIST_ACCOUNTS).rev()));
        assert_eq!(
            allowlist_additions(&[], &twice),
            Ok(accts(0..MAX_ALLOWLIST_ACCOUNTS)),
            "256 accounts named twice each"
        );
        assert_eq!(
            allowlist_additions(&[], &accts(0..=MAX_ALLOWLIST_ACCOUNTS)),
            too_many,
            "257 accounts"
        );
    }

    /// `allowlist_additions` compares accounts byte for byte: spellings that differ only by
    /// case, and an account that is a strict prefix of another, are different accounts,
    /// answered when the other spelling is listed and counted apart toward the bound.
    ///
    /// kills: a case-insensitive comparison; a prefix or substring match in either
    /// direction; a listed spelling that hides the wanted one from the bound.
    #[test]
    fn allowlist_additions_compares_accounts_byte_for_byte_lpw21_2() {
        let cases: [(&[&str], &[&str], &[&str]); 5] = [
            (&["dev:ALICE"], &["dev:alice"], &["dev:alice"]),
            (
                &["dev:alice"],
                &["dev:Alice", "dev:ALICE"],
                &["dev:ALICE", "dev:Alice"],
            ),
            (&["dev:alice1"], &["dev:alice"], &["dev:alice"]),
            (&["dev:alice"], &["dev:alice1"], &["dev:alice1"]),
            (
                &["dev:ALICE", "dev:alice1"],
                &["dev:alice", "dev:ALICE"],
                &["dev:alice"],
            ),
        ];
        for (listed, wanted, want) in cases {
            assert_eq!(
                allowlist_additions(&strings(listed), &strings(wanted)),
                Ok(strings(want)),
                "listed {listed:?}, wanted {wanted:?}"
            );
        }
        let too_many: Result<Vec<String>, &str> = Err(REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS);
        let mut listed = accts(0..254);
        listed.push("dev:ALICE".to_string());
        assert_eq!(
            allowlist_additions(&listed, &strings(&["dev:alice"])),
            Ok(strings(&["dev:alice"])),
            "255 listed, one of them the other case"
        );
        assert_eq!(
            allowlist_additions(&listed, &strings(&["dev:alice", "dev:alice1"])),
            too_many,
            "255 listed and two new spellings"
        );
        listed.push("dev:alice1".to_string());
        assert_eq!(
            allowlist_additions(&listed, &strings(&["dev:alice"])),
            too_many,
            "a full list holding the other spellings"
        );
    }

    proptest! {
        /// For any listed set (in any order) and any wanted list over one pool of accounts:
        /// the answer is the distinct accounts of `wanted` that `listed` lacks, ascending,
        /// or the too-many refusal exactly when the list and those additions number more
        /// than 256.
        ///
        /// kills: any answer other than that difference, at any size up to and past the
        /// bound.
        #[test]
        fn allowlist_additions_is_the_sorted_distinct_difference_under_the_bound_lpw21_2(
            listed in prop::collection::btree_set(0usize..400, 0..=MAX_ALLOWLIST_ACCOUNTS),
            wanted in prop::collection::vec(0usize..400, 0..300),
        ) {
            let listed: Vec<String> = listed.iter().rev().map(|&n| acct(n)).collect();
            let wanted: Vec<String> = wanted.iter().map(|&n| acct(n)).collect();
            let additions: Vec<String> = wanted
                .iter()
                .filter(|account| !listed.contains(account))
                .cloned()
                .collect::<BTreeSet<String>>()
                .into_iter()
                .collect();
            let want = if listed.len() + additions.len() > MAX_ALLOWLIST_ACCOUNTS {
                Err(REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS)
            } else {
                Ok(additions)
            };
            prop_assert_eq!(allowlist_additions(&listed, &wanted), want);
        }
    }
}

// =====================================================================================
// Under `Allowlist` the owner's checked handle stays on the list: the owner's own list keeps
// it. A bind writes no list row.
// =====================================================================================

mod owner_account {
    use super::*;
    use crate::access::REJECT_NOT_ADMITTED;

    const HOST_SUB: &str = "dev:aaaaaaaa-0000-4000-8000-00000000a1a1";
    const KEPT_SUB: &str = "dev:kept-0000-4000-8000-000000000000";

    /// A world owned by [`owner`] and named [`WORLD`], under `rule` (`None`: no rule row),
    /// listing `listed`.
    fn world_under<'a>(fx: &'a Fixture, rule: Option<WorldAccessRule>, listed: &[&str]) -> W<'a> {
        let w = owned_world(fx);
        if let Some(rule) = rule {
            w.access.seed(&rule_row(rule));
        }
        seed_names(&w, &[WORLD]);
        seed_allowed(&w, listed);
        w
    }

    /// The owner's checked account under `handle`.
    fn bind_owner_row(w: &W<'_>, handle: &str) {
        w.accounts
            .seed(&account_row(owner(), handle, true, T0 - 9_000));
    }

    /// `n` accounts that are not the owner's.
    fn others(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("dev:other-{i:03}")).collect()
    }

    /// The owner asks for its own nonce at `ms` and binds itself to `subject` at `ms + 1`:
    /// through `request_bind_nonce` and `bind_world_account`, or `relayed` through the `_for`
    /// forms naming itself.
    fn owner_binds(
        fx: &Fixture,
        w: &W<'_>,
        relayed: bool,
        subject: &str,
        ms: i64,
    ) -> Result<(), String> {
        let asked = if relayed {
            ask_for(fx, owner(), owner(), ms)
        } else {
            ask(fx, owner(), ms)
        };
        assert_eq!(asked, Ok(()), "the owner's nonce request");
        let (nonce, _) = nonce_of(w, owner()).expect("the owner holds a nonce");
        let att = dev_attestation(&Claims::new(&nonce).with_sub(subject));
        if relayed {
            bind_for(fx, owner(), owner(), ms + 1, &att)
        } else {
            bind(fx, owner(), ms + 1, &att)
        }
    }

    // --- the owner's list ------------------------------------------------------------

    /// Under `Allowlist`, with the owner's account row under `HOST_SUB`, the owner's
    /// `set_world_allowlist` stores the named set and `HOST_SUB`: a list that omits it, an
    /// empty list, and a list that names it (stored once).
    ///
    /// kills: the owner's handle dropped by the owner's own list; the handle stored twice
    /// when named; the kept handle read from another identity's row.
    #[test]
    fn under_allowlist_the_owners_list_keeps_the_owners_account_lpw21_3() {
        let fx = fixture();
        let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[KEPT_SUB]);
        bind_owner_row(&w, HOST_SUB);
        w.accounts
            .seed(&account_row(alice(), THIRD_SUB, true, T0 - 9_000));
        assert_eq!(set_allow(&fx, owner(), strings(&[SUB, OTHER_SUB])), Ok(()));
        assert_eq!(allowed(&w), sorted(strings(&[HOST_SUB, OTHER_SUB, SUB])));
        assert_eq!(set_allow(&fx, owner(), Vec::new()), Ok(()));
        assert_eq!(allowed(&w), strings(&[HOST_SUB]), "an empty list");
        assert_eq!(set_allow(&fx, owner(), strings(&[SUB, HOST_SUB])), Ok(()));
        assert_eq!(
            allowed(&w),
            sorted(strings(&[HOST_SUB, SUB])),
            "named: stored once"
        );
    }

    /// Under `Allowlist` with an owner account row, 256 other handles are refused with the
    /// too-many error and no write, the stored set intact; 255 others are stored with the
    /// owner's as the 256th, and so are 255 others and the owner's named.
    ///
    /// kills: the list grown past 256 by the kept handle; the list trimmed to fit; the bound
    /// checked on the named list alone; the owner's handle counted twice when named.
    #[test]
    fn under_allowlist_256_others_are_refused_and_255_take_the_owners_as_the_256th_lpw21_3() {
        let fx = fixture();
        let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[KEPT_SUB]);
        bind_owner_row(&w, HOST_SUB);
        assert_refused(
            &fx,
            &w,
            REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS,
            "256 others",
            || set_allow(&fx, owner(), others(256)),
        );
        assert_eq!(
            allowed(&w),
            strings(&[KEPT_SUB]),
            "the stored set is intact"
        );
        let mut want = others(255);
        want.push(HOST_SUB.to_string());
        let want = sorted(want);
        assert_eq!(set_allow(&fx, owner(), others(255)), Ok(()));
        assert_eq!(allowed(&w), want, "255 others and the owner's");
        let mut named = others(255);
        named.push(HOST_SUB.to_string());
        assert_eq!(set_allow(&fx, owner(), named), Ok(()));
        assert_eq!(allowed(&w), want, "255 others and the owner's, named");
    }

    /// Outside `Allowlist` (no rule row, `Open`, `Password`), and under `Allowlist` with an
    /// owner holding no account row (an attestation binding included), the set is stored
    /// exactly as named: a list without the owner's handle, an empty list, 256 others. Under
    /// `Allowlist` with an owner account row it is not (the control).
    ///
    /// kills: the owner's handle kept under every rule; the owner's binding read as its
    /// account.
    #[test]
    fn outside_allowlist_or_without_an_owner_account_the_set_is_stored_as_named_lpw21_3() {
        {
            let fx = fixture();
            let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[]);
            bind_owner_row(&w, HOST_SUB);
            assert_eq!(set_allow(&fx, owner(), strings(&[SUB])), Ok(()));
            assert_eq!(
                allowed(&w),
                sorted(strings(&[HOST_SUB, SUB])),
                "control: an owner account row under Allowlist"
            );
        }
        let cases: [(&str, Option<WorldAccessRule>, bool); 4] = [
            ("no rule row", None, true),
            ("Open", Some(WorldAccessRule::Open), true),
            ("Password", Some(WorldAccessRule::Password), true),
            (
                "Allowlist, the owner holding only a binding",
                Some(WorldAccessRule::Allowlist),
                false,
            ),
        ];
        for (label, rule, checked) in cases {
            let fx = fixture();
            let w = world_under(&fx, rule, &[KEPT_SUB]);
            if checked {
                bind_owner_row(&w, HOST_SUB);
            } else {
                w.binding
                    .seed(&binding_row(owner(), HOST_SUB, T0 - 9_000, true, dev_kid()));
            }
            assert_eq!(
                set_allow(&fx, owner(), strings(&[SUB, OTHER_SUB])),
                Ok(()),
                "{label}"
            );
            assert_eq!(
                allowed(&w),
                sorted(strings(&[SUB, OTHER_SUB])),
                "{label}: as named"
            );
            assert_eq!(set_allow(&fx, owner(), Vec::new()), Ok(()), "{label}");
            assert!(allowed(&w).is_empty(), "{label}: an empty list clears it");
            assert_eq!(set_allow(&fx, owner(), others(256)), Ok(()), "{label}");
            assert_eq!(allowed(&w), sorted(others(256)), "{label}: 256 others");
        }
    }

    /// The handle kept is the owner's alone: under `Allowlist` the owner's list that omits
    /// another identity's handle takes it off, and that identity is refused.
    ///
    /// kills: every checked identity's handle kept.
    #[test]
    fn the_owners_list_that_omits_another_bound_identitys_account_removes_it_lpw21_3() {
        let fx = fixture();
        let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[SUB, HOST_SUB]);
        bind_owner_row(&w, HOST_SUB);
        w.accounts
            .seed(&account_row(alice(), SUB, true, T0 - 9_000));
        assert_eq!(passes(&fx, alice(), T0), Ok(()), "control: alice is listed");
        assert_eq!(set_allow(&fx, owner(), Vec::new()), Ok(()));
        assert_eq!(allowed(&w), strings(&[HOST_SUB]));
        assert_eq!(
            passes(&fx, alice(), T0 + 1),
            Err(REJECT_NOT_ADMITTED.to_string())
        );
    }

    // --- the owner's bind ------------------------------------------------------------

    /// The owner's bind under every rule (no rule row, `Open`, `Password`, `Allowlist`),
    /// self-serve and relayed, stores its binding and leaves the list untouched, with no
    /// write: the list holds handles, and a binding names none.
    ///
    /// kills: a bind that lists the attested subject.
    #[test]
    fn the_owners_bind_never_writes_the_list_lpw23_7() {
        for rule in [
            None,
            Some(WorldAccessRule::Open),
            Some(WorldAccessRule::Password),
            Some(WorldAccessRule::Allowlist),
        ] {
            for relayed in [false, true] {
                let fx = fixture();
                let label = format!("{rule:?}, relayed {relayed}");
                let w = world_under(&fx, rule, &[KEPT_SUB]);
                fx.reset_writes();
                assert_eq!(
                    owner_binds(&fx, &w, relayed, HOST_SUB, T0),
                    Ok(()),
                    "{label}"
                );
                assert_eq!(
                    bindings(&w),
                    vec![bview(owner(), HOST_SUB, T0 + 1, true, dev_kid())],
                    "{label}"
                );
                assert_eq!(fx.writes_to("world_allowlist"), 0, "{label}");
                assert_eq!(allowed(&w), strings(&[KEPT_SUB]), "{label}");
            }
        }
    }

    /// A joiner's bind under `Allowlist`, self-serve (an unbound identity holding an
    /// admission row) and relayed by the owner, leaves the list untouched.
    ///
    /// kills: a bind under `Allowlist` listing its subject (a joiner letting itself in); the
    /// relayed form keyed on the caller instead of `who`.
    #[test]
    fn a_joiners_bind_under_allowlist_leaves_the_list_untouched_lpw21_3() {
        let fx = fixture();
        let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[KEPT_SUB]);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(ask(&fx, alice(), T0), Ok(()));
        let (nonce, _) = nonce_of(&w, alice()).expect("alice holds a nonce");
        let att = dev_attestation(&Claims::new(&nonce).with_sub(SUB));
        fx.reset_writes();
        assert_eq!(bind(&fx, alice(), T0 + 1, &att), Ok(()), "self-serve");
        assert_eq!(fx.writes_to("world_allowlist"), 0, "self-serve");
        assert_eq!(allowed(&w), strings(&[KEPT_SUB]), "self-serve");
        assert_eq!(ask_for(&fx, owner(), bob(), T0 + 2), Ok(()));
        let (nonce, _) = nonce_of(&w, bob()).expect("bob holds a nonce");
        let att = dev_attestation(&Claims::new(&nonce).with_sub(OTHER_SUB));
        fx.reset_writes();
        assert_eq!(
            bind_for(&fx, owner(), bob(), T0 + 3, &att),
            Ok(()),
            "relayed"
        );
        assert_eq!(fx.writes_to("world_allowlist"), 0, "relayed");
        assert_eq!(allowed(&w), strings(&[KEPT_SUB]), "relayed");
        assert_eq!(
            bindings(&w),
            sorted(vec![
                bview(alice(), SUB, T0 + 1, true, dev_kid()),
                bview(bob(), OTHER_SUB, T0 + 3, true, dev_kid()),
            ])
        );
    }

    // --- accounts are byte strings ---------------------------------------------------

    /// The owner's handle, in lower case.
    const LOWER_SUB: &str = "dev:alice-host-0001";
    /// [`LOWER_SUB`] in upper case: another account.
    const UPPER_SUB: &str = "dev:ALICE-HOST-0001";
    /// [`LOWER_SUB`] and one more character: another account.
    const LONGER_SUB: &str = "dev:alice-host-00012";

    /// Under `Allowlist`, with the owner's handle `LOWER_SUB`, the owner's list naming only
    /// its upper-case spelling, or only an account it is a strict prefix of, stores the named
    /// account and the owner's; 255 others and the upper-case spelling are refused as 257
    /// accounts, with no write.
    ///
    /// kills: the owner's account taken as listed when another case of it, or a longer
    /// account it begins, is named.
    #[test]
    fn the_owners_list_keeps_its_account_beside_another_spelling_of_it_lpw21_3() {
        let fx = fixture();
        let w = world_under(&fx, Some(WorldAccessRule::Allowlist), &[]);
        bind_owner_row(&w, LOWER_SUB);
        assert_eq!(set_allow(&fx, owner(), strings(&[UPPER_SUB])), Ok(()));
        assert_eq!(
            allowed(&w),
            sorted(strings(&[LOWER_SUB, UPPER_SUB])),
            "the upper-case spelling named"
        );
        assert_eq!(set_allow(&fx, owner(), strings(&[LONGER_SUB])), Ok(()));
        assert_eq!(
            allowed(&w),
            sorted(strings(&[LONGER_SUB, LOWER_SUB])),
            "a longer account named"
        );
        let mut named = others(255);
        named.push(UPPER_SUB.to_string());
        assert_refused(
            &fx,
            &w,
            REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS,
            "255 others and the upper-case spelling",
            || set_allow(&fx, owner(), named),
        );
    }
}

// =====================================================================================
// The owner edits the list a switch to `Allowlist` made: a removed account's identities are
// refused everywhere at their next call, and a returned one's are let in.
// =====================================================================================

mod list_edits {
    use super::join_fixture::{join, join_footprint, join_world, joined};
    use super::*;
    use crate::access::REJECT_NOT_ADMITTED;
    use crate::schema::WorldAdmissionAttempt;

    const HOST_SUB: &str = "dev:aaaaaaaa-0000-4000-8000-00000000a1a1";
    const X1_CONN: u128 = 0x0C1C;

    /// Checked in under [`SUB`], connected at the switch.
    fn x1() -> Identity {
        id(0xC1)
    }

    /// Checked in under [`THIRD_SUB`], never connected.
    fn x2() -> Identity {
        id(0xC2)
    }

    /// Checked in under [`OTHER_SUB`].
    fn y() -> Identity {
        id(0xC3)
    }

    /// [`owned_world`] named [`WORLD`], with what `set_world_access` touches registered too:
    /// `world_access` and `world_admission` writable, `world_binding` scannable, and
    /// `world_admission_attempt` read by `identity` (not writable: no identity here holds a
    /// wrong-password record). [`world`] registers `world_account` scannable for the seed.
    fn switchable_world(fx: &Fixture) -> W<'_> {
        let w = owned_world(fx);
        let _ = fx
            .table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id)
            .unique()
            .writable();
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        let _ = fx
            .table::<WorldBinding>("world_binding", "identity", |r| r.identity)
            .unique()
            .writable()
            .scannable();
        let _ = fx
            .table::<WorldAdmissionAttempt>("world_admission_attempt", "identity", |r| r.identity)
            .unique();
        seed_names(&w, &[WORLD]);
        w
    }

    /// The owner switches the world to `Allowlist` at `ms`.
    fn switch(fx: &Fixture, ms: i64) -> Result<(), String> {
        call(fx, owner(), ms, |ctx| {
            crate::access::set_world_access(ctx, WorldAccessRule::Allowlist, Vec::new())
        })
    }

    /// An `Open` world where [`x1`] (connected) holds an account row under [`SUB`], [`x2`]
    /// under [`THIRD_SUB`], [`y`] under [`OTHER_SUB`] and the owner under `HOST_SUB`. The owner
    /// switches it to `Allowlist`, which lists the four handles and gives [`x1`] an admission
    /// row, and then sets the list to [`OTHER_SUB`] alone, which keeps the owner's handle.
    fn delisted_world(fx: &Fixture) -> W<'_> {
        let w = switchable_world(fx);
        for (who, handle) in [
            (x1(), SUB),
            (x2(), THIRD_SUB),
            (y(), OTHER_SUB),
            (owner(), HOST_SUB),
        ] {
            w.accounts.seed(&account_row(who, handle, true, T0 - 5_000));
        }
        w.session.seed(&PlayerSession {
            connection_id: ConnectionId::from_u128(X1_CONN),
            identity: x1(),
        });
        assert_eq!(switch(fx, T0), Ok(()), "the switch");
        assert_eq!(
            allowed(&w),
            sorted(strings(&[HOST_SUB, OTHER_SUB, SUB, THIRD_SUB])),
            "the switch lists every checked handle"
        );
        let admitted: Vec<([u8; 32], i64)> = w
            .admission
            .rows()
            .into_iter()
            .map(|r| (r.identity.to_byte_array(), r.admitted_at_ms))
            .collect();
        assert_eq!(
            admitted,
            vec![(x1().to_byte_array(), T0)],
            "the carry-over admits the connected identity"
        );
        assert_eq!(set_allow(fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(
            allowed(&w),
            sorted(strings(&[HOST_SUB, OTHER_SUB])),
            "SUB and THIRD_SUB are off the list; the owner's handle is kept"
        );
        w
    }

    /// [`footprint`] without the list.
    fn footprint_but_list(fx: &Fixture, w: &W<'_>) -> Footprint {
        footprint(fx, w)
            .into_iter()
            .filter(|(table, _, _)| *table != "world_allowlist")
            .collect()
    }

    /// After the owner takes `SUB` and `THIRD_SUB` off the list the switch made, both
    /// identities checked in under them, the connected one holding the admission row the
    /// carry-over gave it and the other holding none, are refused with `REJECT_NOT_ADMITTED` by the admission check, at
    /// connect, by `request_bind_nonce` and by the real `join_game`, each with no write; the
    /// identity bound to an account still listed passes and joins.
    ///
    /// kills: the list read once at the switch and remembered; the carry-over's admission
    /// row overriding the list; a refusal that writes.
    #[test]
    fn taking_an_account_off_the_seeded_list_refuses_every_identity_bound_to_it_lpw21_4() {
        let fx = fixture();
        let jw = join_world(&fx);
        let w = delisted_world(&fx);
        for who in [x1(), x2()] {
            let label = format!("bound to the delisted account, {}", who.to_hex());
            assert_refused(
                &fx,
                &w,
                REJECT_NOT_ADMITTED,
                &format!("{label}: the admission check"),
                || passes(&fx, who, T0 + 10),
            );
            assert_refused(
                &fx,
                &w,
                REJECT_NOT_ADMITTED,
                &format!("{label}: connect"),
                || call(&fx, who, T0 + 10, crate::on_connect),
            );
            assert_refused(
                &fx,
                &w,
                REJECT_NOT_ADMITTED,
                &format!("{label}: request_bind_nonce"),
                || ask(&fx, who, T0 + 10),
            );
            fx.reset_writes();
            let before = (footprint(&fx, &w), join_footprint(&fx, &jw));
            assert_eq!(
                join(&fx, who, None, T0 + 10),
                Err(REJECT_NOT_ADMITTED.to_string()),
                "{label}: join_game"
            );
            assert_eq!(
                (footprint(&fx, &w), join_footprint(&fx, &jw)),
                before,
                "{label}: join_game writes nothing"
            );
            assert!(joined(&jw, who).is_empty(), "{label}");
        }
        assert_eq!(
            passes(&fx, y(), T0 + 10),
            Ok(()),
            "bound to an account still listed"
        );
        assert_eq!(join(&fx, y(), None, T0 + 11), Ok(()));
        assert_eq!(joined(&jw, y()), vec!["Ada".to_string()]);
    }

    /// When the owner puts `SUB` and `THIRD_SUB` back, the owner's call writes nothing but
    /// the list, and each identity checked in under them passes at its next call: the
    /// admission check, a nonce request, the connection, and the real `join_game`.
    ///
    /// kills: a delisted identity held out after its handle returns (a refusal recorded);
    /// the owner's list call writing an admission or an account row.
    #[test]
    fn putting_the_account_back_admits_its_identities_at_their_next_call_lpw21_4() {
        let fx = fixture();
        let jw = join_world(&fx);
        let w = delisted_world(&fx);
        fx.reset_writes();
        let before = footprint_but_list(&fx, &w);
        assert_eq!(
            set_allow(&fx, owner(), strings(&[OTHER_SUB, SUB, THIRD_SUB])),
            Ok(())
        );
        assert_eq!(
            allowed(&w),
            sorted(strings(&[HOST_SUB, OTHER_SUB, SUB, THIRD_SUB]))
        );
        assert_eq!(
            footprint_but_list(&fx, &w),
            before,
            "the owner's call writes nothing but the list"
        );
        for who in [x1(), x2()] {
            assert_eq!(passes(&fx, who, T0 + 20), Ok(()), "{}", who.to_hex());
        }
        assert_eq!(ask(&fx, x1(), T0 + 21), Ok(()), "a nonce request");
        assert!(nonce_of(&w, x1()).is_some(), "the nonce is issued");
        assert_eq!(call(&fx, x2(), T0 + 21, crate::on_connect), Ok(()));
        assert_eq!(join(&fx, x2(), None, T0 + 22), Ok(()));
        assert_eq!(joined(&jw, x2()), vec!["Ada".to_string()]);
    }
}

// =====================================================================================
// A player erases their own binding whatever the rule says of them. A binding the build counts
// takes the caller's admission row with it under every rule, so an unbind lets nobody in.
// =====================================================================================

mod unbind {
    use super::join_fixture::{join, join_footprint, join_world, joined};
    use super::*;
    use crate::access::REJECT_NOT_ADMITTED;
    use crate::native_host_tests::VIEW_MY_WORLD_BINDING;
    use crate::schema::WorldAdmissionAttempt;

    const RULES: [WorldAccessRule; 3] = [
        WorldAccessRule::Open,
        WorldAccessRule::Password,
        WorldAccessRule::Allowlist,
    ];

    /// What an unbind writes for a caller holding a binding and a nonce.
    const BINDING_AND_NONCE: [&str; 2] = ["world_binding", "world_bind_nonce"];
    /// What an unbind writes for a caller holding an account row, a binding and a nonce.
    const ACCOUNT_BINDING_AND_NONCE: [&str; 3] =
        ["world_account", "world_binding", "world_bind_nonce"];
    /// The same when the caller also holds an admission row, which goes with the account row.
    const ACCOUNT_BINDING_NONCE_AND_ADMISSION: [&str; 4] = [
        "world_account",
        "world_binding",
        "world_bind_nonce",
        "world_admission",
    ];

    /// An identity holding nothing: no binding, no nonce, no admission row.
    fn carol() -> Identity {
        id(0x33)
    }

    /// An identity whose one row is a wrong-password record.
    fn stranger() -> Identity {
        id(0x44)
    }

    /// [`alice`]'s entitled binding to [`SUB`] under `kid`.
    fn alice_bound(kid: &str) -> WorldBinding {
        binding_row(alice(), SUB, T0 - 1_000, true, kid)
    }

    /// [`alice`]'s checked account under [`SUB`], beside her dev-key binding to it.
    fn alice_checked(w: &W<'_>) {
        w.binding.seed(&alice_bound(dev_kid()));
        w.accounts
            .seed(&account_row(alice(), SUB, true, T0 - 1_000));
    }

    /// The bystander's binding, as [`valid_world`] seeds it.
    fn bob_binding() -> BindingView {
        bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid())
    }

    /// The bystander's nonce, as [`valid_world`] seeds it.
    fn bob_nonce() -> NonceView {
        nview(bob(), NONCE_B, NONCE_EXPIRES)
    }

    fn attempt_row(who: Identity) -> WorldAdmissionAttempt {
        WorldAdmissionAttempt {
            identity: who,
            wrong_at_ms: vec![T0 - 3_000, T0 - 2_000],
            last_wrong_at_ms: T0 - 2_000,
        }
    }

    /// [`valid_world`] with `rule` stored: named [`WORLD`], [`alice`] holding [`NONCE_A`] and no
    /// binding, the bystander [`bob`] holding a nonce and a dev-key binding to [`OTHER_SUB`].
    /// `world_admission` is writable here (the no-readmit rule deletes a row of it), and the
    /// wrong-password records are registered on their key, read-only.
    fn unbind_world(
        fx: &Fixture,
        rule: WorldAccessRule,
    ) -> (W<'_>, Handle<'_, WorldAdmissionAttempt>) {
        let w = valid_world(fx);
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        let attempts = fx
            .table::<WorldAdmissionAttempt>("world_admission_attempt", "identity", |r| r.identity)
            .unique();
        w.access.seed(&rule_row(rule));
        (w, attempts)
    }

    /// [`unbind_world`] with what the owner's `set_world_access` writes or scans registered
    /// too: `world_access` writable, and `world_binding` scannable (a switch to `Allowlist`
    /// reads every binding for its seed).
    fn switchable_unbind_world(
        fx: &Fixture,
        rule: WorldAccessRule,
    ) -> (W<'_>, Handle<'_, WorldAdmissionAttempt>) {
        let (w, attempts) = unbind_world(fx, rule);
        let _ = fx
            .table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id)
            .unique()
            .writable();
        let _ = fx
            .table::<WorldBinding>("world_binding", "identity", |r| r.identity)
            .unique()
            .writable()
            .scannable();
        (w, attempts)
    }

    /// The owner sets the rule to `rule` at `ms`, with the admit list `admit`.
    fn set_rule(
        fx: &Fixture,
        rule: WorldAccessRule,
        admit: Vec<Identity>,
        ms: i64,
    ) -> Result<(), String> {
        call(fx, owner(), ms, |ctx| {
            crate::access::set_world_access(ctx, rule, admit)
        })
    }

    /// [`footprint`] and the wrong-password records, with their write count.
    fn everything(
        fx: &Fixture,
        w: &W<'_>,
        attempts: &Handle<'_, WorldAdmissionAttempt>,
    ) -> Footprint {
        let mut all = footprint(fx, w);
        all.push((
            "world_admission_attempt",
            encs(&attempts.rows()),
            fx.writes_to("world_admission_attempt"),
        ));
        all
    }

    /// `fp` without the entries of the tables in `changed`.
    fn but(fp: &Footprint, changed: &[&str]) -> Footprint {
        fp.iter()
            .filter(|(table, _, _)| !changed.contains(table))
            .cloned()
            .collect()
    }

    /// `who` unbinds and is answered `Ok`; every table outside `changed` then holds what it
    /// held before, with no write call.
    fn assert_unbinds(
        fx: &Fixture,
        w: &W<'_>,
        attempts: &Handle<'_, WorldAdmissionAttempt>,
        who: Identity,
        changed: &[&str],
        label: &str,
    ) {
        fx.reset_writes();
        let before = everything(fx, w, attempts);
        assert_eq!(unbind(fx, who, BIND_AT), Ok(()), "{label}: the unbind");
        assert_eq!(
            but(&everything(fx, w, attempts), changed),
            but(&before, changed),
            "{label}: every other table as it was, with no write call"
        );
    }

    /// The identities holding an admission row, sorted.
    fn admitted(w: &W<'_>) -> Vec<[u8; 32]> {
        sorted(
            w.admission
                .rows()
                .into_iter()
                .map(|r| r.identity.to_byte_array())
                .collect(),
        )
    }

    fn refused() -> Result<(), String> {
        Err(REJECT_NOT_ADMITTED.to_string())
    }

    // --- The caller's binding and nonce go, and nothing else -----------------------------

    /// Under `Open`, a caller holding no admission row unbinds: its binding and nonce go. The
    /// list the rule keeps while it is off, the bystander's binding, nonce and admission row,
    /// and every other table stay, with no write call (none on `world_admission` either).
    ///
    /// kills: the inert reducer (binding and nonce kept); another identity's rows deleted; the
    /// list written; a write to `world_admission` for a caller that holds no row of it.
    #[test]
    fn under_open_a_bound_caller_unbinds_and_nothing_else_is_written_lpw22_1() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Open);
        w.binding.seed(&alice_bound(dev_kid()));
        w.admission.seed(&admission_row(bob()));
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        assert_unbinds(&fx, &w, &attempts, alice(), &BINDING_AND_NONCE, "Open");
        assert_eq!(
            bindings(&w),
            vec![bob_binding()],
            "only the bystander is bound"
        );
        assert_eq!(
            nonces(&w),
            vec![bob_nonce()],
            "only the bystander holds a nonce"
        );
    }

    /// Under `Password`, the world's owner, admitted as the owner and holding no admission row,
    /// unbinds: its binding and nonce go, and every other table stays (alice's admission row
    /// and a stranger's wrong-password record among them), with no write call.
    ///
    /// kills: the inert reducer; another identity's admission row withdrawn; the
    /// wrong-password records written; a write to `world_admission` for a caller that holds no
    /// row of it.
    #[test]
    fn under_password_the_bound_owner_unbinds_and_nothing_else_is_written_lpw22_1() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Password);
        w.binding.seed(&binding_row(
            owner(),
            THIRD_SUB,
            T0 - 2_000,
            true,
            dev_kid(),
        ));
        w.nonce.seed(&nonce_row(owner(), NONCE_C, NONCE_EXPIRES));
        w.admission.seed(&admission_row(alice()));
        attempts.seed(&attempt_row(stranger()));
        assert_eq!(
            passes(&fx, owner(), T0),
            Ok(()),
            "fixture: the owner is admitted"
        );
        assert_unbinds(&fx, &w, &attempts, owner(), &BINDING_AND_NONCE, "the owner");
        assert_eq!(
            bindings(&w),
            vec![bob_binding()],
            "the owner's binding is gone"
        );
        assert_eq!(
            nonces(&w),
            sorted(vec![nview(alice(), NONCE_A, NONCE_EXPIRES), bob_nonce()]),
            "the owner's nonce is gone; the others stay"
        );
    }

    /// Under `Allowlist`, a caller let in by its listed handle, holding no admission row,
    /// unbinds: its account row, binding and nonce go and nothing else is written, not even a
    /// delete call on `world_admission`, which holds no row of the caller. The list and a
    /// bystander's admission row stay.
    ///
    /// kills: the inert reducer; the handle taken off the list; another identity's admission
    /// row withdrawn; a write to `world_admission` for a caller that holds no row of it.
    #[test]
    fn under_allowlist_a_listed_caller_unbinds_and_nothing_else_is_written_lpw22_1() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(carol()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: the listed handle admits alice"
        );
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_AND_NONCE,
            "Allowlist",
        );
        assert!(w.accounts.rows().is_empty(), "alice's account row is gone");
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert_eq!(
            allowed(&w),
            sorted(strings(&[SUB, OTHER_SUB])),
            "the account stays listed"
        );
    }

    /// A binding under a key the build does not hold is erased too, under `Open` and under
    /// `Password`, where a row admits the caller; the row stays.
    ///
    /// kills: an unbind that erases only a binding the build counts (`trusted_binding`).
    #[test]
    fn a_binding_under_a_key_the_build_does_not_hold_is_erased_too_lpw22_1() {
        for rule in [WorldAccessRule::Open, WorldAccessRule::Password] {
            let fx = fixture();
            let (w, attempts) = unbind_world(&fx, rule);
            w.binding.seed(&alice_bound(RETIRED_KID));
            w.admission.seed(&admission_row(alice()));
            let label = format!("{rule:?}, a binding under a retired key");
            assert_unbinds(&fx, &w, &attempts, alice(), &BINDING_AND_NONCE, &label);
            assert_eq!(bindings(&w), vec![bob_binding()], "{label}");
            assert_eq!(nonces(&w), vec![bob_nonce()], "{label}");
        }
    }

    /// A bound caller holding no nonce: only `world_binding` is written. The nonce table, and
    /// the bystander's nonce in it, are not written at all.
    ///
    /// kills: the inert reducer; a nonce delete issued for a caller that holds none.
    #[test]
    fn a_bound_caller_with_no_nonce_writes_only_the_binding_table_lpw22_1() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Open);
        assert_eq!(w.nonce.remove(alice()), 1, "fixture: alice holds no nonce");
        w.binding.seed(&alice_bound(dev_kid()));
        assert_unbinds(&fx, &w, &attempts, alice(), &["world_binding"], "no nonce");
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
    }

    /// The caller's nonce goes with its binding whether or not it has expired; another
    /// identity's expired nonce stays.
    ///
    /// kills: an unbind that deletes only an outstanding (unexpired) nonce; an unbind that
    /// sweeps other identities' expired nonces.
    #[test]
    fn an_expired_nonce_goes_with_the_binding_and_nobody_elses_does_lpw22_1() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Open);
        assert_eq!(
            w.nonce.remove(alice()),
            1,
            "fixture: alice's live nonce removed"
        );
        w.nonce.seed(&nonce_row(alice(), NONCE_A, T0 - 1));
        w.nonce.seed(&nonce_row(id(0x55), NONCE_C, T0 - 1));
        w.binding.seed(&alice_bound(dev_kid()));
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &BINDING_AND_NONCE,
            "an expired nonce",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(
            nonces(&w),
            sorted(vec![bob_nonce(), nview(id(0x55), NONCE_C, T0 - 1)]),
            "alice's expired nonce is gone; the other expired nonce stays"
        );
    }

    /// A bound caller whose account is pending deletion is refused by the deletion gate with
    /// no write: its binding and nonce stay.
    ///
    /// kills: the inert reducer (`Ok`); an unbind with no deletion gate before its first write.
    #[test]
    fn a_bound_caller_pending_deletion_is_refused_by_the_deletion_gate() {
        let fx = fixture();
        let (w, _attempts) = unbind_world(&fx, WorldAccessRule::Open);
        w.binding.seed(&alice_bound(dev_kid()));
        w.account.seed(&deleting_account(alice()));
        assert_refused(
            &fx,
            &w,
            crate::guards::REJECT_DELETION_GATED,
            "a bound caller pending deletion",
            || unbind(&fx, alice(), BIND_AT),
        );
        assert!(
            bindings(&w).contains(&bview(alice(), SUB, T0 - 1_000, true, dev_kid())),
            "the binding stays"
        );
        assert_eq!(
            nonce_of(&w, alice()),
            Some((NONCE_A.to_string(), NONCE_EXPIRES)),
            "the nonce stays"
        );
    }

    // --- No binding: success with no write -----------------------------------------------

    /// A caller with no binding is answered `Ok` and nothing is written, under every rule
    /// (under `Password` and `Allowlist` the rule refuses both callers here), whether it holds
    /// a nonce ([`alice`], whose nonce stays) or nothing at all (carol).
    ///
    /// kills (a control against the inert reducer): the nonce of a caller with no binding
    /// deleted; a delete call on a table that holds no row of the caller; a caller with no
    /// binding refused.
    #[test]
    fn a_caller_with_no_binding_succeeds_with_no_write_lpw22_2() {
        for rule in RULES {
            for who in [alice(), carol()] {
                let fx = fixture();
                let (w, attempts) = unbind_world(&fx, rule);
                let label = format!("{rule:?}, {}", who.to_hex());
                fx.reset_writes();
                let before = everything(&fx, &w, &attempts);
                assert_eq!(unbind(&fx, who, BIND_AT), Ok(()), "{label}");
                assert_eq!(
                    everything(&fx, &w, &attempts),
                    before,
                    "{label}: every table as it was, with no write call"
                );
            }
        }
    }

    /// A caller with no binding whose account is pending deletion is answered `Ok` with no
    /// write: there is nothing to erase, and its nonce stays.
    ///
    /// kills (a control against the inert reducer): the deletion gate placed before the
    /// binding lookup.
    #[test]
    fn a_caller_with_no_binding_pending_deletion_succeeds_with_no_write_lpw22_2() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Open);
        w.account.seed(&deleting_account(alice()));
        fx.reset_writes();
        let before = everything(&fx, &w, &attempts);
        assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()));
        assert_eq!(
            everything(&fx, &w, &attempts),
            before,
            "every table as it was, with no write call"
        );
    }

    // --- A caller the rule refuses still unbinds -----------------------------------------

    /// Under `Password`, a bound caller with no admission row and a wrong-password record is
    /// refused by the rule, and unbinds: its binding and nonce go; its wrong-password record
    /// and every other table stay, with no write call.
    ///
    /// kills: the inert reducer; an admission check in the unbind; the wrong-password record
    /// erased.
    #[test]
    fn under_password_a_caller_the_rule_refuses_still_unbinds_lpw22_3() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Password);
        w.binding.seed(&alice_bound(dev_kid()));
        attempts.seed(&attempt_row(alice()));
        assert_eq!(
            passes(&fx, alice(), T0),
            refused(),
            "fixture: the rule refuses alice"
        );
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &BINDING_AND_NONCE,
            "unadmitted",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
    }

    /// Under `Allowlist`, the owner takes the caller's account off the list; the rule refuses
    /// the caller, which holds no admission row, and it unbinds: its binding and nonce go and
    /// nothing else is written.
    ///
    /// kills: the inert reducer; an admission check in the unbind.
    #[test]
    fn under_allowlist_a_delisted_caller_with_no_admission_row_still_unbinds_lpw22_3() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        w.binding.seed(&alice_bound(dev_kid()));
        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(
            passes(&fx, alice(), T0),
            refused(),
            "fixture: delisted, the rule refuses alice"
        );
        assert_unbinds(&fx, &w, &attempts, alice(), &BINDING_AND_NONCE, "delisted");
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert_eq!(
            allowed(&w),
            strings(&[OTHER_SUB]),
            "the list as the owner set it"
        );
    }

    /// The same for a delisted caller holding an account row and an admission row: refused by
    /// the rule, it unbinds, and its account row, binding, nonce and admission row go.
    ///
    /// kills: the inert reducer; an admission check in the unbind; the admission row kept.
    #[test]
    fn under_allowlist_a_delisted_caller_holding_an_admission_row_still_unbinds_lpw22_3() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(
            passes(&fx, alice(), T0),
            refused(),
            "fixture: delisted, the rule refuses alice despite the row"
        );
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "delisted, holding a row",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert!(w.accounts.rows().is_empty(), "the account row is gone");
        assert!(
            admitted(&w).is_empty(),
            "the admission row goes with the account row"
        );
    }

    // --- The owner-scoped view ------------------------------------------------------------

    /// Two bound identities each read only their own binding through `my_world_binding`, and
    /// a third reads none; once [`alice`] unbinds she reads none, and [`bob`] still reads his
    /// own.
    ///
    /// kills: the inert reducer (alice still reads her row); an unbind that erases the
    /// bystander's binding.
    #[test]
    fn each_identity_reads_only_its_own_binding_and_none_once_it_unbinds_lpw22_5() {
        let fx = fixture();
        let w = owned_world(&fx);
        w.binding.seed(&alice_bound(dev_kid()));
        w.binding.seed(&binding_row(
            bob(),
            OTHER_SUB,
            T0 - 5_000,
            false,
            RETIRED_KID,
        ));
        let seen = |who: Identity| -> Vec<BindingView> {
            fx.call_view::<WorldBinding>(VIEW_MY_WORLD_BINDING, who)
                .into_iter()
                .map(|r| {
                    bview(
                        r.identity,
                        &r.account_subject,
                        r.bound_at_ms,
                        r.entitled,
                        &r.key_id,
                    )
                })
                .collect()
        };
        let alice_row = bview(alice(), SUB, T0 - 1_000, true, dev_kid());
        let bob_row = bview(bob(), OTHER_SUB, T0 - 5_000, false, RETIRED_KID);
        assert_eq!(seen(alice()), vec![alice_row], "alice reads her own");
        assert_eq!(seen(bob()), vec![bob_row.clone()], "bob reads his own");
        assert_eq!(seen(carol()), Vec::<BindingView>::new(), "carol reads none");

        assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()));
        assert_eq!(
            seen(alice()),
            Vec::<BindingView>::new(),
            "unbound, alice reads none"
        );
        assert_eq!(seen(bob()), vec![bob_row], "bob still reads his own");
        assert_eq!(seen(carol()), Vec::<BindingView>::new(), "carol reads none");
    }

    // --- The no-readmit rule ---------------------------------------------------------------

    /// Under `Allowlist`, [`alice`] holds an account row under a listed handle (and a dev-key
    /// binding) and an admission row; the owner takes the handle off the list, and she
    /// unbinds. Her account row, binding, nonce and admission row go, while carol's admission
    /// row, a stranger's wrong-password record and every other table stay, with no write
    /// call. She is then refused with no write by the admission check, at connect, by
    /// `request_bind_nonce` and by the real `join_game`.
    ///
    /// kills: an unbind that keeps the admission row (it would let the unbound identity back
    /// in); the inert reducer; the wrong-password records written with the admission.
    #[test]
    fn a_delisted_caller_that_unbinds_is_not_let_back_in_by_its_admission_readmit_lpw22_6() {
        let fx = fixture();
        let jw = join_world(&fx);
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        w.admission.seed(&admission_row(carol()));
        attempts.seed(&attempt_row(stranger()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: listed, admitted"
        );
        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(passes(&fx, alice(), T0), refused(), "fixture: delisted");

        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "delisted",
        );
        assert_eq!(bindings(&w), vec![bob_binding()], "alice's binding is gone");
        assert_eq!(nonces(&w), vec![bob_nonce()], "alice's nonce is gone");
        assert_eq!(
            admitted(&w),
            vec![carol().to_byte_array()],
            "alice's admission row is gone; carol's stays"
        );

        let later = BIND_AT + 10;
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound: the admission check",
            || passes(&fx, alice(), later),
        );
        assert_refused(&fx, &w, REJECT_NOT_ADMITTED, "unbound: connect", || {
            call(&fx, alice(), later, crate::on_connect)
        });
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound: request_bind_nonce",
            || ask(&fx, alice(), later),
        );
        fx.reset_writes();
        let before = (everything(&fx, &w, &attempts), join_footprint(&fx, &jw));
        assert_eq!(
            join(&fx, alice(), None, later),
            refused(),
            "unbound: join_game"
        );
        assert_eq!(
            (everything(&fx, &w, &attempts), join_footprint(&fx, &jw)),
            before,
            "the refused join writes nothing"
        );
        assert!(joined(&jw, alice()).is_empty(), "no player row");
    }

    /// Under `Allowlist`, [`alice`] unbinds while her handle is still listed: her admission
    /// row goes with her account row, so she is refused at once, and still after the owner
    /// takes the handle off the list. The handle itself stays listed until then.
    ///
    /// kills: an unbind that keeps the admission row (the identity would escape the list for
    /// good); the inert reducer.
    #[test]
    fn unbinding_while_listed_is_refused_at_once_and_after_delisting_readmit_lpw22_6() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: listed, admitted"
        );

        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "listed",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert!(
            admitted(&w).is_empty(),
            "the admission row goes with the account row"
        );
        assert_eq!(
            allowed(&w),
            sorted(strings(&[SUB, OTHER_SUB])),
            "the account stays listed"
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound while listed: the admission check",
            || passes(&fx, alice(), BIND_AT + 1),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound while listed: connect",
            || call(&fx, alice(), BIND_AT + 1, crate::on_connect),
        );

        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after delisting: the admission check",
            || passes(&fx, alice(), BIND_AT + 2),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after delisting: connect",
            || call(&fx, alice(), BIND_AT + 2, crate::on_connect),
        );
    }

    /// Under `Password`, a caller the host admitted by a row, holding an account row, unbinds:
    /// its account row, binding, nonce and admission row go, and a stranger's wrong-password
    /// record and every other table stay, with no write call. It is then refused with no write,
    /// at the admission check, at connect and by `request_bind_nonce`, until the owner admits
    /// it again through `set_world_access`'s admit list.
    ///
    /// kills: an unbind that keeps the admission row under `Password` (the identity would keep
    /// its way in without its account); an unbind that withdraws it only under `Allowlist`;
    /// the inert reducer; the wrong-password records written.
    #[test]
    fn under_password_an_unbound_caller_stays_out_until_the_owner_admits_it_readmit_lpw22_6() {
        let fx = fixture();
        let (w, attempts) = switchable_unbind_world(&fx, WorldAccessRule::Password);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        attempts.seed(&attempt_row(stranger()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: the row admits alice"
        );

        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "Password",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert!(
            admitted(&w).is_empty(),
            "the admission row goes with the account row"
        );

        let later = BIND_AT + 10;
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound: the admission check",
            || passes(&fx, alice(), later),
        );
        assert_refused(&fx, &w, REJECT_NOT_ADMITTED, "unbound: connect", || {
            call(&fx, alice(), later, crate::on_connect)
        });
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "unbound: request_bind_nonce",
            || ask(&fx, alice(), later),
        );

        assert_eq!(
            set_rule(&fx, WorldAccessRule::Password, vec![alice()], later + 1),
            Ok(()),
            "the owner admits alice again"
        );
        assert_eq!(
            passes(&fx, alice(), later + 2),
            Ok(()),
            "admitted again by the owner's admit list"
        );
    }

    /// Under `Open`, a caller holding a stale admission row and an account row unbinds: the
    /// admission row goes with the account row, binding and nonce, a bystander's row stays,
    /// and the caller is still admitted, as everyone is under `Open`.
    ///
    /// kills: an unbind that withdraws the admission row only under `Allowlist` or `Password`;
    /// another identity's row withdrawn; the inert reducer.
    #[test]
    fn under_open_an_account_row_takes_a_stale_admission_row_with_it_readmit_lpw22_6() {
        let fx = fixture();
        let (w, attempts) = unbind_world(&fx, WorldAccessRule::Open);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        w.admission.seed(&admission_row(bob()));
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "Open, a stale row",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert_eq!(
            admitted(&w),
            vec![bob().to_byte_array()],
            "alice's row goes; bob's stays"
        );
        assert_eq!(
            passes(&fx, alice(), BIND_AT + 1),
            Ok(()),
            "Open admits everyone"
        );
    }

    /// Control: a caller whose binding is under a key the build does not hold, admitted by its
    /// row (under `Open` by the rule itself), unbinds under every rule and keeps the row: it
    /// stays admitted.
    ///
    /// kills: the admission row withdrawn for a binding the build does not count; the inert
    /// reducer (the binding stays).
    #[test]
    fn an_uncounted_binding_leaves_the_admission_row_under_every_rule_readmit_lpw22_6() {
        for rule in RULES {
            let fx = fixture();
            let (w, attempts) = unbind_world(&fx, rule);
            seed_allowed(&w, &[OTHER_SUB]);
            w.binding.seed(&alice_bound(RETIRED_KID));
            w.admission.seed(&admission_row(alice()));
            let label = format!("{rule:?}, an uncounted binding");
            assert_eq!(
                passes(&fx, alice(), T0),
                Ok(()),
                "fixture: {label}, alice is admitted"
            );
            assert_unbinds(&fx, &w, &attempts, alice(), &BINDING_AND_NONCE, &label);
            assert_eq!(bindings(&w), vec![bob_binding()], "{label}");
            assert_eq!(
                admitted(&w),
                vec![alice().to_byte_array()],
                "{label}: the row stays"
            );
            assert_eq!(
                passes(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "{label}: still admitted"
            );
        }
    }

    /// A `Password` interlude opens no way past the list. Under `Allowlist`, [`alice`] holds an
    /// account row under a listed handle and an admission row; the owner switches to
    /// `Password`, she unbinds (her row goes with the account row), and the owner takes the
    /// handle off the list and switches back to `Allowlist`. She is refused with no write: by
    /// the admission check, at connect, by `request_bind_nonce` and by the real `join_game`.
    ///
    /// kills: an unbind that withdraws the admission row only while the rule is `Allowlist`
    /// (the row would let her in after the switch back); an unbind that keeps the row; the
    /// inert reducer.
    #[test]
    fn a_password_interlude_does_not_let_an_unbound_identity_past_the_list_readmit_lpw22_6() {
        let fx = fixture();
        let jw = join_world(&fx);
        let (w, attempts) = switchable_unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: listed, admitted"
        );

        assert_eq!(
            set_rule(&fx, WorldAccessRule::Password, Vec::new(), T0),
            Ok(()),
            "the owner switches to Password"
        );
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "under Password, her row admits her"
        );
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "under Password",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert!(admitted(&w).is_empty(), "her row goes with the account row");

        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(
            set_rule(&fx, WorldAccessRule::Allowlist, Vec::new(), BIND_AT + 1),
            Ok(()),
            "the owner switches back to Allowlist"
        );
        assert!(admitted(&w).is_empty(), "the switch back admits nobody");
        assert_eq!(allowed(&w), strings(&[OTHER_SUB]), "SUB is off the list");

        let later = BIND_AT + 10;
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: the admission check",
            || passes(&fx, alice(), later),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: connect",
            || call(&fx, alice(), later, crate::on_connect),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: request_bind_nonce",
            || ask(&fx, alice(), later),
        );
        fx.reset_writes();
        let before = (everything(&fx, &w, &attempts), join_footprint(&fx, &jw));
        assert_eq!(
            join(&fx, alice(), None, later),
            refused(),
            "after the interlude: join_game"
        );
        assert_eq!(
            (everything(&fx, &w, &attempts), join_footprint(&fx, &jw)),
            before,
            "the refused join writes nothing"
        );
        assert!(joined(&jw, alice()).is_empty(), "no player row");
    }

    /// An `Open` interlude opens no way past the list either. Under `Allowlist`, [`alice`]
    /// holds an account row under a listed handle and an admission row; the owner switches to
    /// `Open`, she unbinds (her row goes with the account row), and the owner takes the handle
    /// off the list and switches back to `Allowlist`. She holds no live session at the switch
    /// back, so its carry-over admits nobody, and she is refused with no write: by the
    /// admission check, at connect, by `request_bind_nonce` and by the real `join_game`.
    ///
    /// kills: an unbind that withdraws the admission row only under `Password` and `Allowlist`
    /// (the row kept under `Open` would let her in after the switch back); an unbind that keeps
    /// the row; the inert reducer.
    #[test]
    fn an_open_interlude_does_not_let_an_unbound_identity_past_the_list_readmit_lpw22_6() {
        let fx = fixture();
        let jw = join_world(&fx);
        let (w, attempts) = switchable_unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: listed, admitted"
        );

        assert_eq!(
            set_rule(&fx, WorldAccessRule::Open, Vec::new(), T0),
            Ok(()),
            "the owner switches to Open"
        );
        assert_unbinds(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "under Open",
        );
        assert_eq!(bindings(&w), vec![bob_binding()]);
        assert_eq!(nonces(&w), vec![bob_nonce()]);
        assert!(admitted(&w).is_empty(), "her row goes with the account row");

        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert!(
            sessions_of(&w, alice()).is_empty(),
            "fixture: alice holds no live session at the switch back"
        );
        assert_eq!(
            set_rule(&fx, WorldAccessRule::Allowlist, Vec::new(), BIND_AT + 1),
            Ok(()),
            "the owner switches back to Allowlist"
        );
        assert!(admitted(&w).is_empty(), "the switch back admits nobody");
        assert_eq!(allowed(&w), strings(&[OTHER_SUB]), "SUB is off the list");

        let later = BIND_AT + 10;
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: the admission check",
            || passes(&fx, alice(), later),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: connect",
            || call(&fx, alice(), later, crate::on_connect),
        );
        assert_refused(
            &fx,
            &w,
            REJECT_NOT_ADMITTED,
            "after the interlude: request_bind_nonce",
            || ask(&fx, alice(), later),
        );
        fx.reset_writes();
        let before = (everything(&fx, &w, &attempts), join_footprint(&fx, &jw));
        assert_eq!(
            join(&fx, alice(), None, later),
            refused(),
            "after the interlude: join_game"
        );
        assert_eq!(
            (everything(&fx, &w, &attempts), join_footprint(&fx, &jw)),
            before,
            "the refused join writes nothing"
        );
        assert!(joined(&jw, alice()).is_empty(), "no player row");
    }

    /// Under `Allowlist`, once [`alice`], delisted and holding an admission row, unbinds, she
    /// is refused until she holds an account row again: a relayed bind alone does not let her
    /// in; the account row a fresh check under a listed handle stores does, at the admission
    /// check and at connect.
    ///
    /// kills: an unbind that keeps the admission row (she would be let in before a fresh
    /// check); the inert reducer; a refusal recorded at the unbind that outlives a fresh check;
    /// a bind read as admission.
    #[test]
    fn a_fresh_account_row_under_a_listed_handle_admits_the_identity_again_readmit_lpw22_6() {
        let fx = fixture();
        let (w, _attempts) = unbind_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        alice_checked(&w);
        w.admission.seed(&admission_row(alice()));
        assert_eq!(set_allow(&fx, owner(), strings(&[OTHER_SUB])), Ok(()));
        assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
        assert!(admitted(&w).is_empty(), "the admission row is gone");
        assert_eq!(
            passes(&fx, alice(), BIND_AT + 1),
            refused(),
            "unbound: refused"
        );

        assert_eq!(ask_for(&fx, owner(), alice(), T0 + 2_000), Ok(()));
        let (nonce, _) = nonce_of(&w, alice()).expect("alice holds a fresh nonce");
        let att = dev_attestation(&Claims::new(&nonce).with_sub(OTHER_SUB));
        assert_eq!(
            bind_for(&fx, owner(), alice(), T0 + 3_000, &att),
            Ok(()),
            "the relayed bind"
        );
        assert_eq!(
            passes(&fx, alice(), T0 + 3_500),
            refused(),
            "a binding to a listed subject does not admit"
        );
        w.accounts
            .seed(&account_row(alice(), OTHER_HANDLE, true, T0 + 3_600));
        seed_allowed(&w, &[OTHER_HANDLE]);
        assert_eq!(
            passes(&fx, alice(), T0 + 4_000),
            Ok(()),
            "a listed handle: admitted"
        );
        assert_eq!(call(&fx, alice(), T0 + 4_000, crate::on_connect), Ok(()));
        assert_eq!(sessions_of(&w, alice()), vec![conn_of(alice())]);
    }
}

// =====================================================================================
// The world's owner drops the binding of an identity it names. A binding the build counts
// takes that identity's admission row with it, and an identity other than the owner's that holds
// only an admission row and a nonce loses both; nothing of the owner's, and nothing of anyone
// else's, changes.
// =====================================================================================

mod drop_binding {
    use super::super::REJECT_NO_BINDING;
    use super::*;
    use crate::access::{REJECT_NOT_ADMITTED, REJECT_NOT_WORLD_OWNER};
    use crate::guards::REJECT_DELETION_GATED;
    use crate::schema::WorldAdmissionAttempt;

    /// What the drop writes when the named identity holds an account row, a binding, a nonce
    /// and an admission row.
    const ACCOUNT_BINDING_NONCE_AND_ADMISSION: [&str; 4] = [
        "world_account",
        "world_binding",
        "world_bind_nonce",
        "world_admission",
    ];
    /// What the drop writes for a named identity holding a binding and a nonce, and no
    /// admission row the drop withdraws.
    const BINDING_AND_NONCE: [&str; 2] = ["world_binding", "world_bind_nonce"];

    /// An identity holding nothing: no binding, no nonce, no admission row.
    fn carol() -> Identity {
        id(0x33)
    }

    /// An identity with a binding of its own whose account is pending deletion.
    fn dave() -> Identity {
        id(0x66)
    }

    fn attempt_row(who: Identity) -> WorldAdmissionAttempt {
        WorldAdmissionAttempt {
            identity: who,
            wrong_at_ms: vec![T0 - 3_000, T0 - 2_000],
            last_wrong_at_ms: T0 - 2_000,
        }
    }

    /// [`alice`]'s entitled binding to [`SUB`] under `kid`.
    fn alice_bound(kid: &str) -> WorldBinding {
        binding_row(alice(), SUB, T0 - 1_000, true, kid)
    }

    fn bob_binding() -> BindingView {
        bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid())
    }

    fn bob_nonce() -> NonceView {
        nview(bob(), NONCE_B, NONCE_EXPIRES)
    }

    fn owner_binding() -> BindingView {
        bview(owner(), THIRD_SUB, T0 - 2_000, true, dev_kid())
    }

    fn owner_nonce() -> NonceView {
        nview(owner(), NONCE_C, NONCE_EXPIRES)
    }

    /// [`valid_world`] with `rule` stored: [`alice`] holds [`NONCE_A`] and no binding; the
    /// bystander [`bob`] holds a nonce, a dev-key binding to [`OTHER_SUB`] and an admission
    /// row; the owner holds a dev-key binding to [`THIRD_SUB`], a nonce and an admission row
    /// of its own. `world_admission` is writable (the drop withdraws a row of it), and the
    /// wrong-password records are registered on their key, read-only.
    fn drop_world(
        fx: &Fixture,
        rule: WorldAccessRule,
    ) -> (W<'_>, Handle<'_, WorldAdmissionAttempt>) {
        let w = valid_world(fx);
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        let attempts = fx
            .table::<WorldAdmissionAttempt>("world_admission_attempt", "identity", |r| r.identity)
            .unique();
        w.access.seed(&rule_row(rule));
        w.binding.seed(&binding_row(
            owner(),
            THIRD_SUB,
            T0 - 2_000,
            true,
            dev_kid(),
        ));
        w.nonce.seed(&nonce_row(owner(), NONCE_C, NONCE_EXPIRES));
        w.admission.seed(&admission_row(owner()));
        w.admission.seed(&admission_row(bob()));
        (w, attempts)
    }

    /// [`footprint`] and the wrong-password records, with their write count.
    fn everything(
        fx: &Fixture,
        w: &W<'_>,
        attempts: &Handle<'_, WorldAdmissionAttempt>,
    ) -> Footprint {
        let mut all = footprint(fx, w);
        all.push((
            "world_admission_attempt",
            encs(&attempts.rows()),
            fx.writes_to("world_admission_attempt"),
        ));
        all
    }

    /// `fp` without the entries of the tables in `changed`.
    fn but(fp: &Footprint, changed: &[&str]) -> Footprint {
        fp.iter()
            .filter(|(table, _, _)| !changed.contains(table))
            .cloned()
            .collect()
    }

    /// The owner drops `who`'s binding and is answered `Ok`; every table outside `changed`
    /// then holds what it held before, with no write call.
    fn assert_drops(
        fx: &Fixture,
        w: &W<'_>,
        attempts: &Handle<'_, WorldAdmissionAttempt>,
        who: Identity,
        changed: &[&str],
        label: &str,
    ) {
        fx.reset_writes();
        let before = everything(fx, w, attempts);
        assert_eq!(
            drop_binding_of(fx, owner(), who, BIND_AT),
            Ok(()),
            "{label}: the drop"
        );
        assert_eq!(
            but(&everything(fx, w, attempts), changed),
            but(&before, changed),
            "{label}: every other table as it was, with no write call"
        );
    }

    /// `caller`'s drop of `who` answers exactly `want`, and every registered table holds what
    /// it held before, with no write call.
    fn assert_drop_refused(
        fx: &Fixture,
        w: &W<'_>,
        attempts: &Handle<'_, WorldAdmissionAttempt>,
        (caller, who): (Identity, Identity),
        want: &str,
        label: &str,
    ) {
        fx.reset_writes();
        let before = everything(fx, w, attempts);
        assert_eq!(
            drop_binding_of(fx, caller, who, BIND_AT),
            Err(want.to_string()),
            "{label}"
        );
        assert_eq!(
            everything(fx, w, attempts),
            before,
            "{label}: every table as seeded, and no write call"
        );
    }

    /// The identities holding an admission row, sorted.
    fn admitted(w: &W<'_>) -> Vec<[u8; 32]> {
        sorted(
            w.admission
                .rows()
                .into_iter()
                .map(|r| r.identity.to_byte_array())
                .collect(),
        )
    }

    // --- The named identity's rows go, and nothing else ---------------------------------

    /// Under `Allowlist`, [`alice`], admitted by her listed handle and holding a dev-key
    /// binding, an admission row and a wrong-password record, is dropped by the owner: her
    /// account row, binding, nonce and admission row go and she is refused. The owner's own
    /// binding, nonce and admission row, the bystander's, the list (her handle still on it)
    /// and her wrong-password record all stay, with no write call outside the four tables.
    ///
    /// kills: the inert reducer; the caller's (owner's) rows erased in place of the named
    /// identity's; the admission never withdrawn with the account row; the list, the
    /// wrong-password records or a bystander's rows written.
    #[test]
    fn the_owner_drops_an_account_row_with_its_binding_nonce_and_admission_wr261127a_5() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB, THIRD_SUB]);
        w.binding.seed(&alice_bound(dev_kid()));
        w.accounts
            .seed(&account_row(alice(), SUB, true, T0 - 1_000));
        w.admission.seed(&admission_row(alice()));
        attempts.seed(&attempt_row(alice()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: the listed handle admits alice"
        );
        assert_drops(
            &fx,
            &w,
            &attempts,
            alice(),
            &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
            "an account row",
        );
        assert!(w.accounts.rows().is_empty(), "alice's account row is gone");
        assert_eq!(
            bindings(&w),
            sorted(vec![bob_binding(), owner_binding()]),
            "alice's binding is gone; the owner's and the bystander's stay"
        );
        assert_eq!(
            nonces(&w),
            sorted(vec![bob_nonce(), owner_nonce()]),
            "alice's nonce is gone; the owner's and the bystander's stay"
        );
        assert_eq!(
            admitted(&w),
            sorted(vec![bob().to_byte_array(), owner().to_byte_array()]),
            "alice's admission row is gone; the owner's and the bystander's stay"
        );
        assert_eq!(
            passes(&fx, alice(), BIND_AT + 1),
            Err(REJECT_NOT_ADMITTED.to_string()),
            "dropped and holding no admission row, alice is refused"
        );
    }

    /// Under `Open` and under `Password`, [`alice`] holds an account row, a dev-key binding, a
    /// nonce and an admission row, and the bystander holds an admission row. The owner's drop
    /// takes her account row, binding, nonce and admission row; the owner's and the
    /// bystander's rows stay, with no write call outside the four tables.
    ///
    /// kills: the admission withdrawn only when the rule in force is `Allowlist`.
    #[test]
    fn under_open_and_password_an_account_rows_admission_goes_with_the_drop_wr261127a_5() {
        for (rule, label) in [
            (WorldAccessRule::Open, "under Open"),
            (WorldAccessRule::Password, "under Password"),
        ] {
            let fx = fixture();
            let (w, attempts) = drop_world(&fx, rule);
            w.binding.seed(&alice_bound(dev_kid()));
            w.accounts
                .seed(&account_row(alice(), SUB, true, T0 - 1_000));
            w.admission.seed(&admission_row(alice()));
            assert!(
                admitted(&w).contains(&alice().to_byte_array()),
                "{label}: fixture: alice holds an admission row"
            );
            assert_drops(
                &fx,
                &w,
                &attempts,
                alice(),
                &ACCOUNT_BINDING_NONCE_AND_ADMISSION,
                label,
            );
            assert_eq!(
                bindings(&w),
                sorted(vec![bob_binding(), owner_binding()]),
                "{label}: alice's binding is gone; the owner's and the bystander's stay"
            );
            assert_eq!(
                nonces(&w),
                sorted(vec![bob_nonce(), owner_nonce()]),
                "{label}: alice's nonce is gone; the owner's and the bystander's stay"
            );
            assert_eq!(
                admitted(&w),
                sorted(vec![bob().to_byte_array(), owner().to_byte_array()]),
                "{label}: alice's admission row is gone; the owner's and the bystander's stay"
            );
        }
    }

    /// Under `Password`, a binding under a key the build does not hold is dropped too, with
    /// its nonce; the identity's admission row stays, with no write call on
    /// `world_admission`, and still admits it.
    ///
    /// kills: a drop that erases only a binding the build counts; the admission withdrawn
    /// for a binding the build does not count.
    #[test]
    fn the_owner_drops_an_uncounted_binding_and_its_admission_stays_wr261127a_5() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Password);
        w.binding.seed(&alice_bound(RETIRED_KID));
        w.admission.seed(&admission_row(alice()));
        assert_drops(
            &fx,
            &w,
            &attempts,
            alice(),
            &BINDING_AND_NONCE,
            "an uncounted binding",
        );
        assert_eq!(bindings(&w), sorted(vec![bob_binding(), owner_binding()]));
        assert_eq!(nonces(&w), sorted(vec![bob_nonce(), owner_nonce()]));
        assert_eq!(
            passes(&fx, alice(), BIND_AT + 1),
            Ok(()),
            "the admission row still admits alice"
        );
    }

    /// The named identity's nonce goes with its binding whether or not it has expired, and
    /// another identity's expired nonce stays. It holds no admission row, so
    /// `world_admission` is not written.
    ///
    /// kills: a drop that deletes only an outstanding (unexpired) nonce, or none; a sweep of
    /// other identities' expired nonces; an admission delete issued for an identity that
    /// holds no admission row.
    #[test]
    fn an_expired_nonce_goes_with_the_dropped_binding_wr261127a_5() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        assert_eq!(
            w.nonce.remove(alice()),
            1,
            "fixture: alice's live nonce removed"
        );
        w.nonce.seed(&nonce_row(alice(), NONCE_A, T0 - 1));
        w.nonce.seed(&nonce_row(id(0x55), NONCE_C, T0 - 1));
        w.binding.seed(&alice_bound(dev_kid()));
        assert_drops(
            &fx,
            &w,
            &attempts,
            alice(),
            &BINDING_AND_NONCE,
            "an expired nonce",
        );
        assert_eq!(bindings(&w), sorted(vec![bob_binding(), owner_binding()]));
        assert_eq!(
            nonces(&w),
            sorted(vec![
                bob_nonce(),
                owner_nonce(),
                nview(id(0x55), NONCE_C, T0 - 1)
            ]),
            "alice's expired nonce is gone; the other expired nonce stays"
        );
    }

    /// A bound identity holding no nonce and no admission row: only `world_binding` is
    /// written.
    ///
    /// kills: a nonce delete issued for an identity that holds none; an admission delete
    /// issued for an identity that holds none.
    #[test]
    fn a_bound_identity_with_no_nonce_writes_only_the_binding_table_wr261127a_5() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        assert_eq!(w.nonce.remove(alice()), 1, "fixture: alice holds no nonce");
        w.binding.seed(&alice_bound(dev_kid()));
        assert_drops(&fx, &w, &attempts, alice(), &["world_binding"], "no nonce");
        assert_eq!(bindings(&w), sorted(vec![bob_binding(), owner_binding()]));
        assert_eq!(nonces(&w), sorted(vec![bob_nonce(), owner_nonce()]));
    }

    // --- Refusals ---------------------------------------------------------------------

    /// Under `Allowlist`, every caller but the owner is refused with the owner refusal and no
    /// write: an admitted, bound caller naming a bound bystander, naming itself, naming an
    /// identity with no binding and naming an identity pending deletion; a bound bystander
    /// naming it; and an unbound caller the rule refuses.
    ///
    /// kills: the inert reducer; no owner check; the binding lookup or the deletion gate
    /// placed before the owner check.
    #[test]
    fn anyone_but_the_owner_is_refused_with_no_write_wr261127a_6() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Allowlist);
        seed_allowed(&w, &[SUB, OTHER_SUB]);
        w.binding.seed(&alice_bound(dev_kid()));
        w.admission.seed(&admission_row(alice()));
        w.binding
            .seed(&binding_row(dave(), THIRD_SUB, T0 - 3_000, true, dev_kid()));
        w.account.seed(&deleting_account(dave()));
        assert_eq!(
            passes(&fx, alice(), T0),
            Ok(()),
            "fixture: alice is admitted"
        );
        for (pair, label) in [
            ((alice(), bob()), "alice naming bob"),
            ((alice(), alice()), "alice naming herself"),
            (
                (alice(), carol()),
                "alice naming an identity with no binding",
            ),
            (
                (alice(), dave()),
                "alice naming an identity pending deletion",
            ),
            ((bob(), alice()), "bob naming alice"),
            ((carol(), alice()), "an unbound, unadmitted caller"),
        ] {
            assert_drop_refused(&fx, &w, &attempts, pair, REJECT_NOT_WORLD_OWNER, label);
        }
    }

    /// The owner naming an identity that holds nothing ([`carol`]: no binding, no account row,
    /// no admission row) is refused with the no-binding refusal and no write.
    ///
    /// kills: the inert reducer; `Ok` for an identity holding none of the three.
    #[test]
    fn the_owner_naming_an_identity_with_no_binding_is_refused_wr261127a_6() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Password);
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), carol()),
            REJECT_NO_BINDING,
            "an identity holding nothing",
        );
    }

    /// Under `Open`, `Password` and `Allowlist`, [`alice`] holds an admission row and
    /// [`NONCE_A`], and neither a binding nor an account row. The owner's drop answers `Ok`
    /// and takes her admission row and her nonce; the owner's and the bystander's admission
    /// rows and nonces stay, with no write call outside the two tables.
    ///
    /// kills: the no-binding refusal kept for an admitted identity; the admission row or the
    /// nonce left behind; the owner's or the bystander's rows erased; a binding, account or
    /// wrong-password write; the withdrawal gated on one rule.
    #[test]
    fn the_owner_drops_an_admission_row_held_without_a_binding_rb164() {
        for (rule, label) in [
            (WorldAccessRule::Open, "under Open"),
            (WorldAccessRule::Password, "under Password"),
            (WorldAccessRule::Allowlist, "under Allowlist"),
        ] {
            let fx = fixture();
            let (w, attempts) = drop_world(&fx, rule);
            w.admission.seed(&admission_row(alice()));
            assert_eq!(
                nonce_of(&w, alice()),
                Some((NONCE_A.to_string(), NONCE_EXPIRES)),
                "{label}: fixture: alice holds her nonce"
            );
            assert_drops(
                &fx,
                &w,
                &attempts,
                alice(),
                &["world_admission", "world_bind_nonce"],
                label,
            );
            assert_eq!(
                admitted(&w),
                sorted(vec![bob().to_byte_array(), owner().to_byte_array()]),
                "{label}: alice's admission row is gone; the owner's and the bystander's stay"
            );
            assert_eq!(
                nonce_of(&w, alice()),
                None,
                "{label}: alice's nonce is gone"
            );
            assert_eq!(
                nonces(&w),
                sorted(vec![bob_nonce(), owner_nonce()]),
                "{label}: the owner's and the bystander's nonces stay"
            );
            assert_eq!(
                bindings(&w),
                sorted(vec![bob_binding(), owner_binding()]),
                "{label}: the owner's and the bystander's bindings stay"
            );
        }
    }

    /// [`alice`] holds an admission row and no nonce, binding or account row: the owner's drop
    /// answers `Ok` and writes only `world_admission`.
    ///
    /// kills: a nonce delete issued for an identity that holds none.
    #[test]
    fn an_admission_row_with_no_nonce_writes_only_the_admission_table_rb164() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        assert_eq!(w.nonce.remove(alice()), 1, "fixture: alice's nonce removed");
        w.admission.seed(&admission_row(alice()));
        assert_drops(
            &fx,
            &w,
            &attempts,
            alice(),
            &["world_admission"],
            "an admission row with no nonce",
        );
        assert_eq!(
            admitted(&w),
            sorted(vec![bob().to_byte_array(), owner().to_byte_array()]),
            "alice's admission row is gone; the owner's and the bystander's stay"
        );
        assert_eq!(nonces(&w), sorted(vec![bob_nonce(), owner_nonce()]));
    }

    /// The owner naming itself while holding an admission row and a nonce but no binding and
    /// no account row is refused with the no-binding refusal and no write: its admission row
    /// and nonce stay.
    ///
    /// kills: the owner's own admission row withdrawn by its own drop (no owner exemption).
    #[test]
    fn the_owner_naming_itself_with_only_an_admission_row_is_refused_rb164() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Password);
        assert_eq!(
            w.binding.remove(owner()),
            1,
            "fixture: the owner's binding removed"
        );
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), owner()),
            REJECT_NO_BINDING,
            "the owner naming itself",
        );
        assert!(
            admitted(&w).contains(&owner().to_byte_array()),
            "the owner's admission row stays"
        );
        assert_eq!(
            nonce_of(&w, owner()),
            Some((NONCE_C.to_string(), NONCE_EXPIRES)),
            "the owner's nonce stays"
        );
    }

    /// After the owner drops [`alice`]'s admission row (she held no binding and no account
    /// row), a second drop of her finds none of the three and is refused with the no-binding
    /// refusal and no write.
    ///
    /// kills: `Ok` for an identity holding nothing once its admission row is gone.
    #[test]
    fn a_second_drop_of_a_dropped_admission_is_refused_rb164() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        w.admission.seed(&admission_row(alice()));
        assert_drops(
            &fx,
            &w,
            &attempts,
            alice(),
            &["world_admission", "world_bind_nonce"],
            "the first drop",
        );
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), alice()),
            REJECT_NO_BINDING,
            "the second drop",
        );
    }

    /// The owner naming a bound identity whose account is pending deletion is refused by the
    /// deletion gate with no write: its binding, nonce and admission row stay.
    ///
    /// kills: the inert reducer; no deletion gate on the named identity.
    #[test]
    fn the_owner_naming_a_bound_identity_pending_deletion_is_refused_wr261127a_6() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        w.binding.seed(&alice_bound(dev_kid()));
        w.admission.seed(&admission_row(alice()));
        w.account.seed(&deleting_account(alice()));
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), alice()),
            REJECT_DELETION_GATED,
            "a bound identity pending deletion",
        );
        assert!(
            bindings(&w).contains(&bview(alice(), SUB, T0 - 1_000, true, dev_kid())),
            "the binding stays"
        );
    }

    /// The owner naming an identity with no binding whose account is pending deletion gets
    /// the deletion gate's refusal, not the no-binding one: the gate comes before the
    /// binding is read.
    ///
    /// kills: the binding lookup placed before the deletion gate.
    #[test]
    fn the_deletion_gate_comes_before_the_binding_lookup_wr261127a_6() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Open);
        w.account.seed(&deleting_account(alice()));
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), alice()),
            REJECT_DELETION_GATED,
            "an unbound identity pending deletion",
        );
    }

    /// The owner naming an identity with an admission row and a nonce but no binding, whose
    /// account is pending deletion, gets the deletion gate's refusal and no write: her
    /// admission row and nonce stay.
    ///
    /// kills: the admission withdrawal placed before the deletion gate.
    #[test]
    fn the_deletion_gate_comes_before_the_admission_withdrawal_rb164() {
        let fx = fixture();
        let (w, attempts) = drop_world(&fx, WorldAccessRule::Password);
        w.admission.seed(&admission_row(alice()));
        w.account.seed(&deleting_account(alice()));
        assert_drop_refused(
            &fx,
            &w,
            &attempts,
            (owner(), alice()),
            REJECT_DELETION_GATED,
            "an admitted, unbound identity pending deletion",
        );
        assert!(
            admitted(&w).contains(&alice().to_byte_array()),
            "alice's admission row stays"
        );
        assert_eq!(
            nonce_of(&w, alice()),
            Some((NONCE_A.to_string(), NONCE_EXPIRES)),
            "alice's nonce stays"
        );
    }
}

// =====================================================================================
// The checked account: the unbind, the owner's drop, the host's list and admission under
// `Allowlist` read and erase `world_account` rows, keyed by handle.
// =====================================================================================

mod checked_accounts {
    use super::*;
    use crate::access::REJECT_NOT_ADMITTED;

    type AccountView = (String, [u8; 32], bool, i64, bool);

    fn accounts(w: &W<'_>) -> Vec<AccountView> {
        sorted(
            w.accounts
                .rows()
                .into_iter()
                .map(|r| {
                    (
                        r.handle,
                        r.identity.to_byte_array(),
                        r.entitled,
                        r.checked_at_ms,
                        r.is_host,
                    )
                })
                .collect(),
        )
    }

    fn rechecks_of(w: &W<'_>) -> Vec<[u8; 32]> {
        sorted(
            w.rechecks
                .rows()
                .into_iter()
                .map(|r| r.identity.to_byte_array())
                .collect(),
        )
    }

    fn admitted(w: &W<'_>) -> Vec<[u8; 32]> {
        sorted(
            w.admission
                .rows()
                .into_iter()
                .map(|r| r.identity.to_byte_array())
                .collect(),
        )
    }

    fn view(row: &WorldAccount) -> AccountView {
        (
            row.handle.clone(),
            row.identity.to_byte_array(),
            row.entitled,
            row.checked_at_ms,
            row.is_host,
        )
    }

    /// [`valid_world`] under `rule`, `world_admission` writable. [`alice`] holds an account
    /// row under [`HANDLE`], an armed re-check and an admission row; the bystander [`bob`]
    /// (whose dev-key binding [`valid_world`] seeds) holds the same three under
    /// [`OTHER_HANDLE`].
    fn checked_world(fx: &Fixture, rule: WorldAccessRule) -> W<'_> {
        let w = valid_world(fx);
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        w.access.seed(&rule_row(rule));
        w.accounts
            .seed(&account_row(alice(), HANDLE, true, T0 - 9_000));
        w.accounts
            .seed(&account_row(bob(), OTHER_HANDLE, true, T0 - 8_000));
        w.rechecks.seed(&recheck_row(alice(), 1));
        w.rechecks.seed(&recheck_row(bob(), 2));
        w.admission.seed(&admission_row(alice()));
        w.admission.seed(&admission_row(bob()));
        w
    }

    /// Under every rule, the caller's unbind erases its account row, its armed re-check and
    /// its admission row (it holds no binding), and the bystander's three rows stay.
    ///
    /// kills: an unbind that answers `Ok` with no write for a caller holding no binding; the
    /// re-check left armed; the admission row kept beside an erased account row; the
    /// bystander's rows erased.
    #[test]
    fn an_unbind_erases_the_callers_account_row_recheck_and_admission_and_no_others_lpw23_10() {
        for rule in [
            WorldAccessRule::Open,
            WorldAccessRule::Password,
            WorldAccessRule::Allowlist,
        ] {
            let fx = fixture();
            let w = checked_world(&fx, rule);
            if rule == WorldAccessRule::Allowlist {
                seed_allowed(&w, &[HANDLE, OTHER_HANDLE]);
            }
            let bob_row = view(&account_row(bob(), OTHER_HANDLE, true, T0 - 8_000));
            assert_eq!(unbind(&fx, alice(), T0), Ok(()), "{rule:?}: the unbind");
            assert_eq!(accounts(&w), vec![bob_row], "{rule:?}: alice's row goes");
            assert_eq!(
                rechecks_of(&w),
                vec![bob().to_byte_array()],
                "{rule:?}: alice's re-check goes"
            );
            assert_eq!(
                admitted(&w),
                vec![bob().to_byte_array()],
                "{rule:?}: alice's admission goes with her account row"
            );
            assert_eq!(
                bindings(&w),
                vec![bob_binding_view()],
                "{rule:?}: bob's binding stays"
            );
        }
    }

    /// A caller whose only link is an attestation binding unbinds: the binding and nonce go,
    /// and its admission row stays (a binding governs no admission).
    ///
    /// kills: the admission row withdrawn because an attestation binding went.
    #[test]
    fn erasing_an_attestation_binding_alone_withdraws_no_admission_lpw23_10() {
        let fx = fixture();
        let w = checked_world(&fx, WorldAccessRule::Password);
        assert_eq!(
            w.accounts.remove(alice()),
            1,
            "fixture: alice holds no account row"
        );
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 1_000, true, dev_kid()));
        assert_eq!(unbind(&fx, alice(), T0), Ok(()), "the unbind");
        assert_eq!(
            bindings(&w),
            vec![bob_binding_view()],
            "alice's binding goes"
        );
        assert_eq!(
            admitted(&w),
            vec![alice().to_byte_array(), bob().to_byte_array()],
            "alice's admission row stays"
        );
    }

    /// The owner drops [`alice`], who holds an account row and no binding: her account row,
    /// re-check and admission row go; bob's stay.
    ///
    /// kills: a drop refused with `REJECT_NO_BINDING` for an identity holding an account
    /// row; the wrong identity's rows erased.
    #[test]
    fn the_owners_drop_erases_the_named_identitys_account_row_and_no_others_lpw23_10() {
        let fx = fixture();
        let w = checked_world(&fx, WorldAccessRule::Password);
        let bob_row = view(&account_row(bob(), OTHER_HANDLE, true, T0 - 8_000));
        assert_eq!(
            drop_binding_of(&fx, owner(), alice(), T0),
            Ok(()),
            "the drop"
        );
        assert_eq!(accounts(&w), vec![bob_row], "alice's row goes");
        assert_eq!(
            rechecks_of(&w),
            vec![bob().to_byte_array()],
            "her re-check goes"
        );
        assert_eq!(
            admitted(&w),
            vec![bob().to_byte_array()],
            "her admission goes"
        );
    }

    /// Under `Allowlist`: an identity whose account row's handle is listed is admitted with
    /// no admission row; one whose handle is not listed is refused despite an admission row;
    /// an identity with no account row is admitted by an admission row; an identity bound
    /// by attestation to a listed subject, with no account row and no admission row, is
    /// refused.
    ///
    /// kills: `is_admitted` still reading the binding; the handle not compared with the
    /// list; an admission row letting a listed-account holder past the list.
    #[test]
    fn under_allowlist_an_account_row_is_admitted_by_its_listed_handle_alone_lpw23_7() {
        let fx = fixture();
        let w = checked_world(&fx, WorldAccessRule::Allowlist);
        let carol = id(0x33);
        let dave = id(0x44);
        assert_eq!(
            w.admission.remove(alice()),
            1,
            "fixture: alice has no admission row"
        );
        seed_allowed(&w, &[HANDLE, SUB]);
        w.admission.seed(&admission_row(carol));
        w.binding
            .seed(&binding_row(dave, SUB, T0 - 1_000, true, dev_kid()));
        assert_eq!(passes(&fx, alice(), T0), Ok(()), "a listed handle");
        assert_eq!(
            passes(&fx, bob(), T0),
            Err(REJECT_NOT_ADMITTED.to_string()),
            "an unlisted handle, an admission row held"
        );
        assert_eq!(
            passes(&fx, carol, T0),
            Ok(()),
            "no account row, an admission row"
        );
        assert_eq!(
            passes(&fx, dave, T0),
            Err(REJECT_NOT_ADMITTED.to_string()),
            "a binding to a listed subject"
        );
        assert_eq!(passes(&fx, owner(), T0), Ok(()), "the owner");
    }

    /// The owner, holding an account row, sets the list under `Allowlist`: entries are
    /// handles up to `HANDLE_MAX_BYTES` (1024) visible ASCII bytes, so a 1024-byte handle is
    /// stored and a 1025-byte one refuses the whole call with no write, and the owner's own
    /// handle is kept whether or not the call names it.
    ///
    /// kills: the 255-byte subject bound kept; the owner's handle dropped from its own list;
    /// the owner's handle read from a binding.
    #[test]
    fn under_allowlist_the_owners_list_takes_handles_and_keeps_the_owners_lpw23_7() {
        let fx = fixture();
        let w = checked_world(&fx, WorldAccessRule::Allowlist);
        w.accounts
            .seed(&account_row(owner(), OWNER_HANDLE, true, T0 - 7_000));
        let long_ok = format!("k1.{}", "a".repeat(1024 - 3));
        assert_eq!(long_ok.len(), 1024, "fixture: a 1024-byte handle");
        let long_bad = format!("{long_ok}b");
        fx.reset_writes();
        let before = footprint(&fx, &w);
        assert_eq!(
            set_allow(&fx, owner(), vec![HANDLE.to_string(), long_bad]),
            Err(REJECT_ALLOWLIST_ACCOUNT.to_string()),
            "a 1025-byte entry"
        );
        assert_eq!(
            footprint(&fx, &w),
            before,
            "the refused call writes nothing"
        );
        assert_eq!(
            set_allow(&fx, owner(), vec![HANDLE.to_string(), long_ok.clone()]),
            Ok(())
        );
        assert_eq!(
            allowed(&w),
            sorted(vec![HANDLE.to_string(), long_ok, OWNER_HANDLE.to_string()]),
            "the named handles and the owner's own"
        );
    }

    /// The owner's handle under `Allowlist` takes one of the 256 places: 256 other handles
    /// are refused, 255 are stored with it.
    ///
    /// kills: the owner's handle not counted toward the bound.
    #[test]
    fn under_allowlist_the_owners_handle_counts_toward_the_256_lpw23_7() {
        let fx = fixture();
        let w = checked_world(&fx, WorldAccessRule::Allowlist);
        w.accounts
            .seed(&account_row(owner(), OWNER_HANDLE, true, T0 - 7_000));
        let others =
            |n: usize| -> Vec<String> { (0..n).map(|i| format!("k1.other{i:04}")).collect() };
        assert_eq!(
            set_allow(&fx, owner(), others(256)),
            Err(REJECT_TOO_MANY_ALLOWLIST_ACCOUNTS.to_string()),
            "256 others and the owner's"
        );
        assert_eq!(set_allow(&fx, owner(), others(255)), Ok(()));
        let mut want = others(255);
        want.push(OWNER_HANDLE.to_string());
        assert_eq!(allowed(&w), sorted(want), "255 others and the owner's");
    }

    /// [`bob`]'s binding as [`valid_world`] seeds it.
    fn bob_binding_view() -> BindingView {
        bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid())
    }
}

// =====================================================================================
// A change of the world's names makes the host's own check due at its next tick.
// =====================================================================================

mod names_reset_the_host_check {
    use super::*;
    use spacetimedb::{ScheduleAt, TimeDuration};

    const NAME_A: &str = "spki:alpha-fingerprint/realm";
    const NAME_B: &str = "dns:realm.example.org/realm";
    const NAME_C: &str = "spki:gamma-fingerprint/realm";
    /// The seeded rows' ids: far above the 1, 2, ... the host's sequence hands out.
    const SEEDED_ID: u64 = 900;
    const SECOND_ID: u64 = 901;
    /// When the seeded row's check last succeeded: two hours before the call.
    const STAMP: i64 = T0 - 7_200_000;

    type ScheduleView = (u64, ScheduleAt, Option<i64>);

    /// The armed interval: one hour.
    fn hourly() -> ScheduleAt {
        ScheduleAt::Interval(TimeDuration::from_micros(3_600_000_000))
    }

    fn tick_row(scheduled_id: u64, last_success_ms: Option<i64>) -> HostCheckSchedule {
        HostCheckSchedule {
            scheduled_id,
            scheduled_at: hourly(),
            last_success_ms,
        }
    }

    /// `host_check_schedule` registered as the reset uses it: scanned, deleted by
    /// `scheduled_id`, inserted with the id drawn from a sequence. No row is armed.
    fn schedule_table(fx: &Fixture) -> Handle<'_, HostCheckSchedule, u64> {
        fx.table_keyed::<HostCheckSchedule, u64>("host_check_schedule", "scheduled_id", |r| {
            r.scheduled_id
        })
        .unique()
        .writable()
        .scannable()
        .auto_inc(|r| r.scheduled_id, |r, v| r.scheduled_id = v)
    }

    /// [`owned_world`] named [`NAME_A`] and [`NAME_B`], with [`schedule_table`] registered.
    fn named_world(fx: &Fixture) -> (W<'_>, Handle<'_, HostCheckSchedule, u64>) {
        let w = owned_world(fx);
        let ticks = schedule_table(fx);
        seed_names(&w, &[NAME_A, NAME_B]);
        (w, ticks)
    }

    /// [`named_world`] with one row armed whose check succeeded at [`STAMP`].
    fn stamped_world(fx: &Fixture) -> (W<'_>, Handle<'_, HostCheckSchedule, u64>) {
        let (w, ticks) = named_world(fx);
        ticks.seed(&tick_row(SEEDED_ID, Some(STAMP)));
        (w, ticks)
    }

    fn ticks_of(ticks: &Handle<'_, HostCheckSchedule, u64>) -> Vec<ScheduleView> {
        let mut rows: Vec<ScheduleView> = ticks
            .rows()
            .into_iter()
            .map(|r| (r.scheduled_id, r.scheduled_at, r.last_success_ms))
            .collect();
        rows.sort_by_key(|r| r.0);
        rows
    }

    /// The table holds exactly one row, never stamped, armed hourly, under an id no seeded row
    /// carried.
    fn assert_reset(ticks: &Handle<'_, HostCheckSchedule, u64>, seeded: &[u64], label: &str) {
        let rows = ticks_of(ticks);
        assert_eq!(rows.len(), 1, "{label}: one row in total, got {rows:?}");
        let (scheduled_id, scheduled_at, last_success_ms) =
            rows.into_iter().next().expect("one row");
        assert_eq!(last_success_ms, None, "{label}: the stamp is cleared");
        assert_eq!(scheduled_at, hourly(), "{label}: armed hourly");
        assert!(
            !seeded.contains(&scheduled_id),
            "{label}: a fresh row, not a seeded one updated (id {scheduled_id})"
        );
    }

    fn assert_kept(fx: &Fixture, ticks: &Handle<'_, HostCheckSchedule, u64>, want: ScheduleView) {
        assert_eq!(
            ticks_of(ticks),
            vec![want],
            "the armed row is kept as seeded"
        );
        assert_eq!(
            fx.writes_to("host_check_schedule"),
            0,
            "no write to host_check_schedule"
        );
    }

    /// A different set clears the stamp: the stamped row goes and one unstamped hourly row
    /// is armed in its place; the names are stored.
    ///
    /// kills: `set_world_names` never telling the check; the stamp updated in place; a second
    /// row inserted beside the stamped one; the reset armed with another interval.
    #[test]
    fn a_changed_set_replaces_the_stamped_row_with_an_unstamped_one_lpw43_2() {
        let fx = fixture();
        let (w, ticks) = stamped_world(&fx);
        assert_eq!(set_names(&fx, owner(), strings(&[NAME_A, NAME_C])), Ok(()));
        assert_reset(&ticks, &[SEEDED_ID], "a name replaced");
        assert_eq!(names(&w), sorted(strings(&[NAME_A, NAME_C])));
    }

    /// Each kind of difference between the stored set and the stored-to-be set counts: a name
    /// added, removed, replaced, and the list emptied.
    ///
    /// kills: sets compared by length alone; a subset or superset taken for the same set; an
    /// empty list skipped.
    #[test]
    fn every_kind_of_difference_resets_the_check_lpw43_2() {
        for (label, list) in [
            ("a name added", vec![NAME_A, NAME_B, NAME_C]),
            ("a name removed", vec![NAME_B]),
            ("a name replaced", vec![NAME_C, NAME_B]),
            ("the list emptied", vec![]),
        ] {
            let fx = fixture();
            let (w, ticks) = stamped_world(&fx);
            assert_eq!(set_names(&fx, owner(), strings(&list)), Ok(()), "{label}");
            assert_reset(&ticks, &[SEEDED_ID], label);
            assert_eq!(
                names(&w),
                sorted(strings(&list)),
                "{label}: the names stored"
            );
        }
    }

    /// The same names in another order, the same order, or none over none are no change: the
    /// stamped row is kept unwritten. The same fixture given a different set is then reset.
    ///
    /// kills: the stored list compared in order; every call taken for a change; an empty set
    /// over an empty set taken for a change.
    #[test]
    fn the_same_set_keeps_the_stamp_lpw43_2() {
        for (label, stored, list) in [
            ("another order", vec![NAME_A, NAME_B], vec![NAME_B, NAME_A]),
            ("the same order", vec![NAME_A, NAME_B], vec![NAME_A, NAME_B]),
            ("none over none", vec![], vec![]),
        ] {
            let fx = fixture();
            let w = owned_world(&fx);
            let ticks = schedule_table(&fx);
            seed_names(&w, &stored);
            ticks.seed(&tick_row(SEEDED_ID, Some(STAMP)));
            fx.reset_writes();
            assert_eq!(set_names(&fx, owner(), strings(&list)), Ok(()), "{label}");
            assert_kept(&fx, &ticks, (SEEDED_ID, hourly(), Some(STAMP)));
            assert_eq!(
                names(&w),
                sorted(strings(&list)),
                "{label}: the names stored"
            );

            assert_eq!(set_names(&fx, owner(), strings(&[NAME_C])), Ok(()));
            assert_reset(&ticks, &[SEEDED_ID], &format!("{label}, then a change"));
        }
    }

    /// With no row armed a change writes nothing to `host_check_schedule` and the names are
    /// stored; a row armed afterwards is reset by the next change.
    ///
    /// kills: the reset arming a row where the host never armed one.
    #[test]
    fn a_change_with_no_row_armed_arms_nothing_lpw43_2() {
        let fx = fixture();
        let (w, ticks) = named_world(&fx);
        fx.reset_writes();
        assert_eq!(set_names(&fx, owner(), strings(&[NAME_C])), Ok(()));
        assert!(ticks_of(&ticks).is_empty(), "no row armed");
        assert_eq!(fx.writes_to("host_check_schedule"), 0, "no write");
        assert_eq!(names(&w), strings(&[NAME_C]), "the names stored");

        ticks.seed(&tick_row(SEEDED_ID, Some(STAMP)));
        assert_eq!(set_names(&fx, owner(), strings(&[NAME_A])), Ok(()));
        assert_reset(&ticks, &[SEEDED_ID], "a row armed, then a change");
    }

    /// One unstamped row armed: a change keeps it unwritten, under its own id.
    ///
    /// kills: the reset made whatever the row holds (a fresh id, a write per change).
    #[test]
    fn a_change_over_one_unstamped_row_keeps_it_lpw43_2() {
        let fx = fixture();
        let (w, ticks) = named_world(&fx);
        ticks.seed(&tick_row(SEEDED_ID, None));
        fx.reset_writes();
        assert_eq!(set_names(&fx, owner(), strings(&[NAME_C])), Ok(()));
        assert_kept(&fx, &ticks, (SEEDED_ID, hourly(), None));
        assert_eq!(names(&w), strings(&[NAME_C]), "the names stored");
    }

    /// Two rows armed and a change: one unstamped row remains, whatever the two held.
    ///
    /// kills: only the first row deleted; any unstamped row taken for "nothing to do"; the
    /// reset keyed on the stamp of one row.
    #[test]
    fn a_change_over_two_rows_leaves_one_unstamped_row_lpw43_2() {
        for (label, first, second) in [
            ("one stamped, one not", Some(STAMP), None),
            ("both unstamped", None, None),
            ("both stamped", Some(STAMP), Some(STAMP + 1)),
        ] {
            let fx = fixture();
            let (_w, ticks) = named_world(&fx);
            ticks.seed(&tick_row(SEEDED_ID, first));
            ticks.seed(&tick_row(SECOND_ID, second));
            assert_eq!(
                set_names(&fx, owner(), strings(&[NAME_C])),
                Ok(()),
                "{label}"
            );
            assert_reset(&ticks, &[SEEDED_ID, SECOND_ID], label);
        }
    }

    /// Every registered table, `host_check_schedule` included, with each one's write count.
    fn everything(
        fx: &Fixture,
        w: &W<'_>,
        ticks: &Handle<'_, HostCheckSchedule, u64>,
    ) -> Footprint {
        let mut all = footprint(fx, w);
        all.push((
            "host_check_schedule",
            encs(&ticks.rows()),
            fx.writes_to("host_check_schedule"),
        ));
        all
    }

    /// A refused call (a caller that is not the owner; a list with a repeated entry) leaves
    /// every table, the stamped row included, as seeded and unwritten; the owner's valid call
    /// on the same fixture then resets it.
    ///
    /// kills: the reset made before the owner check or before the list is validated.
    #[test]
    fn a_refused_call_leaves_the_stamp_lpw43_2() {
        let fx = fixture();
        let (w, ticks) = stamped_world(&fx);
        for (label, caller, list, want) in [
            (
                "a caller that is not the owner",
                alice(),
                vec![NAME_C],
                crate::access::REJECT_NOT_WORLD_OWNER,
            ),
            (
                "a repeated entry",
                owner(),
                vec![NAME_C, NAME_A, NAME_C],
                REJECT_DUPLICATE_ENTRY,
            ),
        ] {
            fx.reset_writes();
            let before = everything(&fx, &w, &ticks);
            assert_eq!(
                set_names(&fx, caller, strings(&list)),
                Err(want.to_string()),
                "{label}"
            );
            assert_eq!(
                everything(&fx, &w, &ticks),
                before,
                "{label}: every table as seeded, and no write call"
            );
        }

        assert_eq!(set_names(&fx, owner(), strings(&[NAME_C])), Ok(()));
        assert_reset(&ticks, &[SEEDED_ID], "the owner's valid call");
    }
}

// =====================================================================================
// An identity that owns a character: its own unbind erases it from the world with the
// account-deletion sweep, and the owner's drop keeps its checked account and withdraws what
// admits the identity.
// =====================================================================================

mod character_owner {
    use super::*;
    use crate::guards::REJECT_DELETION_GATED;
    use crate::native_host_tests::{Caller, HttpAnswer, HttpQueue};
    use crate::schema::{
        EvolutionRevealRow, HealCooldown, Inventory, LastPosition, Monster, PendingEvolutionNotice,
        Player, PlayerDialogueStateRow, PlayerFormation, PlayerHandle, PlayerQuestRow,
        PlayerWallet, Profile,
    };

    const RULES: [WorldAccessRule; 3] = [
        WorldAccessRule::Open,
        WorldAccessRule::Password,
        WorldAccessRule::Allowlist,
    ];

    /// [`alice`]'s account under the account service's newer key.
    const NEWER_HANDLE: &str = "k2.AbCdEf0123456789-_";

    /// The tables the owner's drop of a character owner changes when that identity holds a
    /// binding, a nonce, an admission row and a listed handle.
    const DROP_CHANGES: [&str; 4] = [
        "world_binding",
        "world_bind_nonce",
        "world_admission",
        "world_allowlist",
    ];
    /// The tables the owner's drop of its own identity changes when that identity owns a
    /// character and holds a binding, a nonce and an admission row.
    const BINDING_NONCE_AND_ADMISSION: [&str; 3] =
        ["world_binding", "world_bind_nonce", "world_admission"];
    /// The tables the owner's drop changes for a character owner holding a binding and a nonce
    /// and no account row.
    const BINDING_AND_NONCE: [&str; 2] = ["world_binding", "world_bind_nonce"];
    /// The tables either call changes for an identity holding an account row, a re-check, an
    /// admission row, a binding and a nonce, and no character.
    const ERASES: [&str; 5] = [
        "world_account",
        "recheck_schedule",
        "world_admission",
        "world_binding",
        "world_bind_nonce",
    ];

    /// One row that makes its owner own a character: a `player` row, or one row of each
    /// table `account_has_game_data` reads.
    #[derive(Clone, Copy, Debug)]
    enum Source {
        Player,
        Monster,
        EvolutionNotice,
        Inventory,
        Wallet,
        Profile,
        Quest,
        Dialogue,
        HealCooldown,
        Formation,
        SavedPosition,
        PlayerHandle,
    }

    /// The two shapes of a character: a `player` row alone, or one row `account_has_game_data`
    /// counts (a saved position) alone with no `player` row.
    const SHAPES: [Source; 2] = [Source::Player, Source::SavedPosition];

    /// Every source of game data, each a character on its own with no `player` row.
    const GAME_DATA: [Source; 11] = [
        Source::Monster,
        Source::EvolutionNotice,
        Source::Inventory,
        Source::Wallet,
        Source::Profile,
        Source::Quest,
        Source::Dialogue,
        Source::HealCooldown,
        Source::Formation,
        Source::SavedPosition,
        Source::PlayerHandle,
    ];

    /// The two calls that erase an account: the identity's own unbind, and the owner's drop.
    #[derive(Clone, Copy, Debug)]
    enum Reducer {
        Unbind,
        Drop,
    }

    const REDUCERS: [Reducer; 2] = [Reducer::Unbind, Reducer::Drop];

    /// Every table `accounts::owns_character` reads, registered read-only on the index it
    /// reads: a write to one aborts the test.
    struct Chars<'a> {
        players: Handle<'a, Player>,
        monsters: Handle<'a, Monster>,
        notices: Handle<'a, PendingEvolutionNotice>,
        stacks: Handle<'a, Inventory>,
        wallets: Handle<'a, PlayerWallet>,
        profiles: Handle<'a, Profile>,
        quests: Handle<'a, PlayerQuestRow>,
        dialogues: Handle<'a, PlayerDialogueStateRow>,
        heals: Handle<'a, HealCooldown>,
        formations: Handle<'a, PlayerFormation>,
        saved: Handle<'a, LastPosition>,
        handles: Handle<'a, PlayerHandle>,
    }

    impl<'a> Chars<'a> {
        fn register(fx: &'a Fixture) -> Self {
            Chars {
                players: fx
                    .table::<Player>("player", "identity", |r| r.identity)
                    .unique(),
                monsters: fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity),
                notices: fx
                    .table::<PendingEvolutionNotice>(
                        "pending_evolution_notice",
                        "owner_identity",
                        |r| r.owner_identity,
                    )
                    .unique(),
                stacks: fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity),
                wallets: fx
                    .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
                    .unique(),
                profiles: fx
                    .table::<Profile>("profile", "identity", |r| r.identity)
                    .unique(),
                quests: fx.table::<PlayerQuestRow>("player_quest", "owner_identity", |r| {
                    r.owner_identity
                }),
                dialogues: fx
                    .table::<PlayerDialogueStateRow>(
                        "player_dialogue_state",
                        "owner_identity",
                        |r| r.owner_identity,
                    )
                    .unique(),
                heals: fx
                    .table::<HealCooldown>("heal_cooldown", "owner_identity", |r| r.owner_identity)
                    .unique(),
                formations: fx
                    .table::<PlayerFormation>("player_formation", "owner_identity", |r| {
                        r.owner_identity
                    })
                    .unique(),
                saved: fx
                    .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
                    .unique(),
                handles: fx
                    .table::<PlayerHandle>("player_handle", "owner_identity", |r| r.owner_identity)
                    .unique(),
            }
        }

        /// Each character table's rows.
        fn tables(&self) -> Vec<(&'static str, Vec<Vec<u8>>)> {
            vec![
                ("player", encs(&self.players.rows())),
                ("monster", encs(&self.monsters.rows())),
                ("pending_evolution_notice", encs(&self.notices.rows())),
                ("inventory", encs(&self.stacks.rows())),
                ("player_wallet", encs(&self.wallets.rows())),
                ("profile", encs(&self.profiles.rows())),
                ("player_quest", encs(&self.quests.rows())),
                ("player_dialogue_state", encs(&self.dialogues.rows())),
                ("heal_cooldown", encs(&self.heals.rows())),
                ("player_formation", encs(&self.formations.rows())),
                ("last_position", encs(&self.saved.rows())),
                ("player_handle", encs(&self.handles.rows())),
            ]
        }

        /// How many rows the character tables hold in all.
        fn row_count(&self) -> usize {
            self.tables().iter().map(|(_, rows)| rows.len()).sum()
        }
    }

    fn alice_row() -> WorldAccount {
        account_row(alice(), HANDLE, true, T0 - 9_000)
    }

    fn bob_row() -> WorldAccount {
        account_row(bob(), OTHER_HANDLE, true, T0 - 8_000)
    }

    fn owner_row() -> WorldAccount {
        account_row(owner(), OWNER_HANDLE, true, T0 - 7_000)
    }

    fn alice_binding() -> BindingView {
        bview(alice(), SUB, T0 - 1_000, true, dev_kid())
    }

    fn bob_binding() -> BindingView {
        bview(bob(), OTHER_SUB, T0 - 5_000, true, dev_kid())
    }

    fn alice_nonce() -> NonceView {
        nview(alice(), NONCE_A, NONCE_EXPIRES)
    }

    fn bob_nonce() -> NonceView {
        nview(bob(), NONCE_B, NONCE_EXPIRES)
    }

    /// The identities holding an admission row, sorted.
    fn admitted(w: &W<'_>) -> Vec<[u8; 32]> {
        sorted(
            w.admission
                .rows()
                .into_iter()
                .map(|r| r.identity.to_byte_array())
                .collect(),
        )
    }

    /// The binding, the nonce and the listed handle [`character_world`] gives `who`, which is
    /// [`alice`] or [`bob`].
    fn seeded(who: Identity) -> (BindingView, NonceView, &'static str) {
        if who == alice() {
            (alice_binding(), alice_nonce(), HANDLE)
        } else {
            (bob_binding(), bob_nonce(), OTHER_HANDLE)
        }
    }

    /// [`valid_world`] under `rule`, `world_admission` writable, the character tables
    /// registered. [`alice`] holds an entitled account row under [`HANDLE`] checked at a past
    /// instant, an armed re-check, an admission row, a binding to [`SUB`] and [`NONCE_A`];
    /// [`bob`] holds the same under [`OTHER_HANDLE`] (its binding and nonce are
    /// [`valid_world`]'s). Both handles are listed under every rule. Nobody owns a character.
    fn character_world(fx: &Fixture, rule: WorldAccessRule) -> (W<'_>, Chars<'_>) {
        let w = valid_world(fx);
        let _ = fx
            .table::<WorldAdmission>("world_admission", "identity", |r| r.identity)
            .unique()
            .writable();
        let chars = Chars::register(fx);
        w.access.seed(&rule_row(rule));
        w.accounts.seed(&alice_row());
        w.accounts.seed(&bob_row());
        w.rechecks.seed(&recheck_row(alice(), 1));
        w.rechecks.seed(&recheck_row(bob(), 2));
        w.admission.seed(&admission_row(alice()));
        w.admission.seed(&admission_row(bob()));
        w.binding
            .seed(&binding_row(alice(), SUB, T0 - 1_000, true, dev_kid()));
        seed_allowed(&w, &[HANDLE, OTHER_HANDLE]);
        assert_eq!(
            admitted(&w),
            sorted(vec![alice().to_byte_array(), bob().to_byte_array()]),
            "fixture: alice and bob hold an admission row"
        );
        assert_eq!(
            encs(&w.rechecks.rows()),
            encs(&[recheck_row(alice(), 1), recheck_row(bob(), 2)]),
            "fixture: alice's and bob's re-checks are armed"
        );
        assert_eq!(
            allowed(&w),
            sorted(strings(&[HANDLE, OTHER_HANDLE])),
            "fixture: both handles are listed"
        );
        (w, chars)
    }

    /// A monster `who` owns.
    fn monster_row(monster_id: u64, who: Identity) -> Monster {
        Monster {
            monster_id,
            owner_identity: who,
            species_id: 1,
            nickname: format!("mon-{monster_id}"),
            level: 12,
            xp: 900,
            iv_hp: 11,
            iv_attack: 12,
            iv_defense: 13,
            iv_speed: 14,
            iv_sp_attack: 15,
            iv_sp_defense: 16,
            nature_kind: game_core::NatureKind::Hardy,
            ev_hp: 1,
            ev_attack: 2,
            ev_defense: 3,
            ev_speed: 4,
            ev_sp_attack: 5,
            ev_sp_defense: 6,
            stat_hp: 40,
            stat_attack: 41,
            stat_defense: 42,
            stat_speed: 43,
            stat_sp_attack: 44,
            stat_sp_defense: 45,
            current_hp: 39,
            party_slot: 0,
            last_care_at_ms: 7,
            essence_fire: 1,
            essence_water: 0,
            essence_plant: 0,
            essence_electric: 0,
            essence_earth: 0,
            essence_wind: 0,
            essence_light: 0,
            essence_dark: 0,
            trust_favorable_count: 3,
            trust_unfavorable_count: 1,
            trust_favorable_battle_day_epoch: 0,
            quality_time_ticks_total: 5,
            quality_time_accum_ms: 0,
            quality_time_window_ms: 0,
            quality_time_window_start_ms: 0,
            last_essence_train_at_ms: 0,
        }
    }

    /// `who` owns a character through one row of `source`.
    fn give_character(fx: &Fixture, chars: &Chars<'_>, who: Identity, source: Source) {
        let n = u64::from(who.to_byte_array()[0]);
        match source {
            Source::Player => chars.players.seed(&Player {
                identity: who,
                entity_id: n,
                name: "Ada".to_string(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            }),
            Source::Monster => chars.monsters.seed(&monster_row(n, who)),
            Source::EvolutionNotice => chars.notices.seed(&PendingEvolutionNotice {
                owner_identity: who,
                entries: vec![EvolutionRevealRow {
                    monster_id: n,
                    from_species: 1,
                    to_species: 2,
                    evolved_at_ms: T0 - 3,
                }],
            }),
            Source::Inventory => chars.stacks.seed(&Inventory {
                inv_id: n,
                owner_identity: who,
                item_id: 4,
                count: 3,
            }),
            Source::Wallet => chars.wallets.seed(&PlayerWallet {
                owner_identity: who,
                balance: 1_234,
            }),
            Source::Profile => chars.profiles.seed(&Profile {
                identity: who,
                name: "Wanderer".to_string(),
                rating: 1_640,
                wins: 12,
                losses: 5,
            }),
            Source::Quest => chars.quests.seed(&PlayerQuestRow {
                pq_id: n,
                owner_identity: who,
                quest_id: "q_forest".to_string(),
                step_index: 2,
            }),
            Source::Dialogue => chars.dialogues.seed(&PlayerDialogueStateRow {
                owner_identity: who,
                flags: vec!["met_elder".to_string()],
                done_quests: Vec::new(),
            }),
            Source::HealCooldown => chars.heals.seed(&HealCooldown {
                owner_identity: who,
                last_heal_at_ms: T0 - 5_000,
            }),
            Source::Formation => chars.formations.seed(&PlayerFormation {
                owner_identity: who,
                monster_ids: vec![n],
            }),
            Source::SavedPosition => chars.saved.seed(&LastPosition {
                owner_identity: who,
                zone_id: 1,
                tile_x: 7,
                tile_y: 9,
                facing: game_core::Direction::West,
                ready_at_ms: 0,
                tile_slot_start_ms: 0,
            }),
            Source::PlayerHandle => chars.handles.seed(&PlayerHandle {
                owner_identity: who,
                discriminator: 9_100_051,
            }),
        }
        assert!(owns(fx, who), "fixture: {source:?} is a character");
    }

    /// `crate::accounts::owns_character` for `who`.
    fn owns(fx: &Fixture, who: Identity) -> bool {
        call(fx, who, T0, |ctx| crate::accounts::owns_character(ctx, who))
    }

    /// `crate::access::is_admitted` for `who`, under the rule in force.
    fn admits(fx: &Fixture, who: Identity) -> bool {
        call(fx, who, BIND_AT, |ctx| crate::access::is_admitted(ctx, who))
    }

    /// The owner holds `row` (its handle [`OWNER_HANDLE`]), an armed re-check, a binding to
    /// [`THIRD_SUB`], [`NONCE_C`], an admission row and a listed handle, and owns a character of
    /// `shape`; each is read back.
    fn seed_owner(fx: &Fixture, w: &W<'_>, chars: &Chars<'_>, row: &WorldAccount, shape: Source) {
        w.accounts.seed(row);
        w.rechecks.seed(&recheck_row(owner(), 3));
        w.binding.seed(&binding_row(
            owner(),
            THIRD_SUB,
            T0 - 2_000,
            true,
            dev_kid(),
        ));
        w.nonce.seed(&nonce_row(owner(), NONCE_C, NONCE_EXPIRES));
        w.admission.seed(&admission_row(owner()));
        seed_allowed(w, &[OWNER_HANDLE]);
        give_character(fx, chars, owner(), shape);
        assert_eq!(
            w.accounts
                .rows()
                .iter()
                .filter(|r| r.identity == owner())
                .map(enc)
                .collect::<Vec<_>>(),
            vec![enc(row)],
            "fixture: the owner's account row as seeded"
        );
        assert!(
            admitted(w).contains(&owner().to_byte_array()),
            "fixture: the owner holds an admission row"
        );
        assert!(
            allowed(w).contains(&OWNER_HANDLE.to_string()),
            "fixture: the owner's handle is listed"
        );
    }

    /// `reducer` erases `who`'s account: `who` unbinds itself, or the owner drops it.
    fn erase(fx: &Fixture, reducer: Reducer, who: Identity, ms: i64) -> Result<(), String> {
        match reducer {
            Reducer::Unbind => unbind(fx, who, ms),
            Reducer::Drop => drop_binding_of(fx, owner(), who, ms),
        }
    }

    /// [`footprint`] and the character tables, with their write counts.
    fn everything(fx: &Fixture, w: &W<'_>, chars: &Chars<'_>) -> Footprint {
        let mut all = footprint(fx, w);
        for (table, rows) in chars.tables() {
            all.push((table, rows, fx.writes_to(table)));
        }
        all
    }

    /// `fp` without the entries of the tables in `changed`.
    fn but(fp: &Footprint, changed: &[&str]) -> Footprint {
        fp.iter()
            .filter(|(table, _, _)| !changed.contains(table))
            .cloned()
            .collect()
    }

    /// `act` answers `Ok`; every table outside `changed` then holds what it held before, with
    /// no write call.
    fn assert_only(
        fx: &Fixture,
        w: &W<'_>,
        chars: &Chars<'_>,
        changed: &[&str],
        label: &str,
        act: impl FnOnce() -> Result<(), String>,
    ) {
        fx.reset_writes();
        let before = everything(fx, w, chars);
        assert_eq!(act(), Ok(()), "{label}");
        assert_eq!(
            but(&everything(fx, w, chars), changed),
            but(&before, changed),
            "{label}: every other table as it was, with no write call"
        );
    }

    /// `act` answers exactly `want`, and every registered table, the character tables
    /// included, holds what it held before, with no write call.
    fn assert_refused_with(
        fx: &Fixture,
        w: &W<'_>,
        chars: &Chars<'_>,
        want: &str,
        label: &str,
        act: impl FnOnce() -> Result<(), String>,
    ) {
        fx.reset_writes();
        let before = everything(fx, w, chars);
        assert_eq!(act(), Err(want.to_string()), "{label}");
        assert_eq!(
            everything(fx, w, chars),
            before,
            "{label}: every table as seeded, and no write call"
        );
    }

    /// The owner's drop of `who`, a character owner (not the world's owner) holding an account
    /// row, an admission row and a listed handle: `Ok`, nothing written outside
    /// [`DROP_CHANGES`], so its account row and re-check stay byte for byte, and of the rows in
    /// those tables only its handle on the list, its admission row, and its binding and nonce
    /// when held, go.
    fn assert_kept(fx: &Fixture, w: &W<'_>, chars: &Chars<'_>, who: Identity, label: &str) {
        let id = who.to_byte_array();
        let handle = w
            .accounts
            .rows()
            .into_iter()
            .find(|r| r.identity == who)
            .map(|r| r.handle)
            .expect("fixture: the dropped identity holds an account row");
        assert!(
            allowed(w).contains(&handle),
            "{label}: fixture: its handle is listed"
        );
        assert!(
            admitted(w).contains(&id),
            "{label}: fixture: it holds an admission row"
        );
        let listed: Vec<String> = allowed(w).into_iter().filter(|h| *h != handle).collect();
        let holders: Vec<[u8; 32]> = admitted(w).into_iter().filter(|a| *a != id).collect();
        let bound: Vec<BindingView> = bindings(w).into_iter().filter(|b| b.0 != id).collect();
        let issued: Vec<NonceView> = nonces(w).into_iter().filter(|n| n.0 != id).collect();
        assert_only(fx, w, chars, &DROP_CHANGES, label, || {
            drop_binding_of(fx, owner(), who, BIND_AT)
        });
        assert_eq!(
            allowed(w),
            listed,
            "{label}: its handle leaves the list; every other entry stays"
        );
        assert_eq!(
            admitted(w),
            holders,
            "{label}: its admission row goes; every other stays"
        );
        assert_eq!(
            bindings(w),
            bound,
            "{label}: its binding goes; every other stays"
        );
        assert_eq!(
            nonces(w),
            issued,
            "{label}: its nonce goes; every other stays"
        );
    }

    // --- The unbind's answers ahead of the sweep ---------------------------------------------

    /// A character owner holding neither an account row nor a binding (only a nonce and an
    /// admission row) unbinds: `Ok`, with no write call on any table.
    ///
    /// kills: the sweep run on `owns_character` alone, ahead of the answer for a caller that
    /// holds nothing.
    #[test]
    fn a_character_owner_with_no_account_row_and_no_binding_unbinds_with_no_write_wr261211c_e1() {
        for shape in SHAPES {
            let label = format!("{shape:?}");
            let fx = fixture();
            let (w, chars) = character_world(&fx, WorldAccessRule::Open);
            assert_eq!(
                w.accounts.remove(alice()),
                1,
                "fixture: alice holds no account row"
            );
            assert_eq!(
                w.rechecks.remove(alice()),
                1,
                "fixture: alice holds no re-check"
            );
            assert_eq!(
                w.binding.remove(alice()),
                1,
                "fixture: alice holds no binding"
            );
            give_character(&fx, &chars, alice(), shape);
            assert_only(&fx, &w, &chars, &[], &label, || {
                unbind(&fx, alice(), BIND_AT)
            });
        }
    }

    /// A character owner whose account is pending deletion gets the deletion gate's reason
    /// from either call, with no write call on any table.
    ///
    /// kills: the sweep run before the deletion gate; the drop passing the deletion gate for a
    /// character owner.
    #[test]
    fn a_character_owner_pending_deletion_gets_the_deletion_gates_refusal_wr261211c_e1() {
        for reducer in REDUCERS {
            for shape in SHAPES {
                let label = format!("{reducer:?}, {shape:?}");
                let fx = fixture();
                let (w, chars) = character_world(&fx, WorldAccessRule::Open);
                w.account.seed(&deleting_account(alice()));
                give_character(&fx, &chars, alice(), shape);
                assert_refused_with(&fx, &w, &chars, REJECT_DELETION_GATED, &label, || {
                    erase(&fx, reducer, alice(), BIND_AT)
                });
            }
        }
    }

    // --- The owner's drop keeps the row and withdraws what admits the identity --------------

    /// Under every rule, the owner drops an identity holding an account row that owns a
    /// character (either shape), whichever its handle: its account row and re-check stay
    /// byte for byte; its binding, nonce and admission row go; its handle leaves the list
    /// while the other identity's stays; nothing else is written.
    ///
    /// kills: the row erased (no change at all); the row kept for one shape only; the row kept
    /// or the handle delisted for one handle only; the row kept but changed, or its re-check
    /// disarmed; the admission row kept; the handle left listed, or delisted under `Allowlist`
    /// only; the other identity's handle delisted; the binding or the nonce kept.
    #[test]
    fn the_owners_drop_of_a_character_owner_keeps_its_row_and_delists_its_handle_wr261211c_e1() {
        for rule in RULES {
            for shape in SHAPES {
                for (who, other) in [(alice(), bob()), (bob(), alice())] {
                    let label = format!("{rule:?}, {shape:?}, {who:?}");
                    let fx = fixture();
                    let (w, chars) = character_world(&fx, rule);
                    give_character(&fx, &chars, who, shape);
                    let (binding, nonce, handle) = seeded(other);
                    assert_only(&fx, &w, &chars, &DROP_CHANGES, &label, || {
                        drop_binding_of(&fx, owner(), who, BIND_AT)
                    });
                    assert_eq!(
                        bindings(&w),
                        vec![binding],
                        "{label}: the dropped identity's binding goes; the other's stays"
                    );
                    assert_eq!(
                        nonces(&w),
                        vec![nonce],
                        "{label}: the dropped identity's nonce goes; the other's stays"
                    );
                    assert_eq!(
                        admitted(&w),
                        vec![other.to_byte_array()],
                        "{label}: the dropped identity's admission row goes; the other's stays"
                    );
                    assert_eq!(
                        allowed(&w),
                        strings(&[handle]),
                        "{label}: the dropped identity's handle leaves the list; the other's stays"
                    );
                }
            }
        }
    }

    /// For each source of game data alone (one row of that kind, no `player` row, no other
    /// character row), `accounts::owns_character` holds for the identity, and the owner's drop
    /// keeps its account row and re-check byte for byte.
    ///
    /// kills: "owns a character" narrowed to some of the sources `account_has_game_data`
    /// counts.
    #[test]
    fn each_source_of_game_data_alone_keeps_the_account_row_wr261211c_e1() {
        for source in GAME_DATA {
            let label = format!("{source:?}");
            let fx = fixture();
            let (w, chars) = character_world(&fx, WorldAccessRule::Password);
            give_character(&fx, &chars, alice(), source);
            assert!(
                chars.players.rows().is_empty(),
                "{label}: fixture: no player row"
            );
            assert_eq!(chars.row_count(), 1, "{label}: fixture: one character row");
            assert_kept(&fx, &w, &chars, alice(), &label);
        }
    }

    /// A character owner (not the world's owner) with its handle listed and an admission row,
    /// whatever its row holds: each of the four (entitled, is_host) pairs, checked at `0`, at
    /// a past instant, at the call's own instant or after it, with or without a binding and a
    /// nonce, with or without an armed re-check. The owner's drop keeps its row and re-check
    /// byte for byte (`recheck_schedule` sees no write when none is armed), takes its handle
    /// off the list and withdraws its admission row.
    ///
    /// kills: the drop keeping only a row that is entitled or host; the drop delisting the
    /// handle, or withdrawing the admission row, only for an entitled row or only for a row
    /// that is not host-marked; the row kept only when `checked_at_ms` is non-zero, or only
    /// when it is before the call; `is_host` or `entitled` rewritten on the kept row; the row
    /// kept only when a re-check is armed, or a re-check armed for it.
    #[test]
    fn a_character_owners_row_stays_byte_for_byte_whatever_it_holds_wr261211c_e1() {
        for (entitled, is_host) in [(true, false), (false, true), (false, false), (true, true)] {
            for checked_at_ms in [0, T0 - 9_000, BIND_AT, BIND_AT + 60_000] {
                for bound in [true, false] {
                    for armed in [true, false] {
                        let label = format!(
                            "entitled {entitled}, host {is_host}, checked at {checked_at_ms}, \
                             binding and nonce {bound}, re-check {armed}"
                        );
                        let fx = fixture();
                        let (w, chars) = character_world(&fx, WorldAccessRule::Open);
                        assert_eq!(
                            w.accounts.remove(alice()),
                            1,
                            "{label}: fixture: alice's default row goes"
                        );
                        let row = WorldAccount {
                            entitled,
                            is_host,
                            checked_at_ms,
                            ..alice_row()
                        };
                        w.accounts.seed(&row);
                        assert_eq!(
                            encs(&w.accounts.rows()),
                            encs(&[row, bob_row()]),
                            "{label}: fixture: alice's row as seeded"
                        );
                        if !bound {
                            assert_eq!(
                                w.binding.remove(alice()),
                                1,
                                "{label}: fixture: alice holds no binding"
                            );
                            assert_eq!(
                                w.nonce.remove(alice()),
                                1,
                                "{label}: fixture: alice holds no nonce"
                            );
                        }
                        if !armed {
                            assert_eq!(
                                w.rechecks.remove(alice()),
                                1,
                                "{label}: fixture: alice holds no re-check"
                            );
                        }
                        give_character(&fx, &chars, alice(), Source::Player);
                        assert_kept(&fx, &w, &chars, alice(), &label);
                    }
                }
            }
        }
    }

    /// A second drop of a character owner whose row the first drop kept answers `Ok` and
    /// makes no write call on any registered table.
    ///
    /// kills: a no-op write (an unchanged update, a delete of an absent row) on the second
    /// drop.
    #[test]
    fn a_second_drop_of_a_kept_row_writes_nothing_wr261211c_e1() {
        for rule in RULES {
            for shape in SHAPES {
                let label = format!("{rule:?}, {shape:?}");
                let fx = fixture();
                let (w, chars) = character_world(&fx, rule);
                give_character(&fx, &chars, alice(), shape);
                assert_eq!(
                    drop_binding_of(&fx, owner(), alice(), BIND_AT),
                    Ok(()),
                    "{label}: the first drop"
                );
                assert_only(&fx, &w, &chars, &[], &label, || {
                    drop_binding_of(&fx, owner(), alice(), BIND_AT + 1)
                });
            }
        }
    }

    // --- No character: the account is erased (control) --------------------------------------

    /// Control: the same world with no character for the identity erased, under every rule,
    /// by either call, whether the other identity owns no character or owns one: the
    /// identity's account row and re-check go, its admission row is withdrawn, its binding and
    /// nonce go, and the list is not written.
    ///
    /// kills: the row kept for every identity, character or not; the decision made on whether
    /// any identity owns a character.
    #[test]
    fn control_an_account_with_no_character_is_erased_by_either_call_wr261211c_e1() {
        for rule in RULES {
            for reducer in REDUCERS {
                for bystander in [None, Some(Source::Player), Some(Source::SavedPosition)] {
                    let label = format!("{rule:?}, {reducer:?}, bob's character: {bystander:?}");
                    let fx = fixture();
                    let (w, chars) = character_world(&fx, rule);
                    if let Some(source) = bystander {
                        give_character(&fx, &chars, bob(), source);
                    }
                    assert!(
                        !owns(&fx, alice()),
                        "{label}: fixture: alice owns no character"
                    );
                    assert_only(&fx, &w, &chars, &ERASES, &label, || {
                        erase(&fx, reducer, alice(), BIND_AT)
                    });
                    assert_eq!(
                        encs(&w.accounts.rows()),
                        encs(&[bob_row()]),
                        "{label}: alice's account row goes"
                    );
                    assert_eq!(
                        encs(&w.rechecks.rows()),
                        encs(&[recheck_row(bob(), 2)]),
                        "{label}: alice's re-check goes"
                    );
                    assert_eq!(
                        admitted(&w),
                        vec![bob().to_byte_array()],
                        "{label}: alice's admission row goes with the account row"
                    );
                    assert_eq!(
                        bindings(&w),
                        vec![bob_binding()],
                        "{label}: alice's binding goes"
                    );
                    assert_eq!(nonces(&w), vec![bob_nonce()], "{label}: alice's nonce goes");
                }
            }
        }
    }

    // --- The drop reads the named identity, never the caller --------------------------------

    /// Control: the owner holds an account row and owns a character, the named identity owns
    /// none. The named identity's row and re-check go; the owner's stay byte for byte.
    ///
    /// kills: the decision made on the caller (the named identity's row kept because the
    /// owner owns a character).
    #[test]
    fn the_drop_erases_the_named_identity_when_only_the_owner_owns_a_character_wr261211c_e1() {
        for shape in SHAPES {
            let label = format!("{shape:?}");
            let fx = fixture();
            let (w, chars) = character_world(&fx, WorldAccessRule::Password);
            w.accounts.seed(&owner_row());
            w.rechecks.seed(&recheck_row(owner(), 3));
            give_character(&fx, &chars, owner(), shape);
            assert!(!owns(&fx, alice()), "fixture: alice owns no character");
            assert_only(&fx, &w, &chars, &ERASES, &label, || {
                drop_binding_of(&fx, owner(), alice(), BIND_AT)
            });
            assert_eq!(
                encs(&w.accounts.rows()),
                encs(&[bob_row(), owner_row()]),
                "{label}: alice's row goes; the owner's stays byte for byte"
            );
            assert_eq!(
                encs(&w.rechecks.rows()),
                encs(&[recheck_row(bob(), 2), recheck_row(owner(), 3)]),
                "{label}: alice's re-check goes; the owner's stays"
            );
        }
    }

    /// The owner holds an account row with a listed handle and owns no character; the named
    /// identity owns one. The named identity's handle leaves the list while the owner's and
    /// the other identity's stay, and every account row and re-check stays byte for byte.
    ///
    /// kills: the caller's handle delisted with, or in place of, the named one's.
    #[test]
    fn the_drop_keeps_the_named_identity_that_owns_a_character_wr261211c_e1() {
        for shape in SHAPES {
            let label = format!("{shape:?}");
            let fx = fixture();
            let (w, chars) = character_world(&fx, WorldAccessRule::Password);
            w.accounts.seed(&owner_row());
            w.rechecks.seed(&recheck_row(owner(), 3));
            seed_allowed(&w, &[OWNER_HANDLE]);
            give_character(&fx, &chars, alice(), shape);
            assert!(!owns(&fx, owner()), "fixture: the owner owns no character");
            assert_only(&fx, &w, &chars, &DROP_CHANGES, &label, || {
                drop_binding_of(&fx, owner(), alice(), BIND_AT)
            });
            assert_eq!(
                allowed(&w),
                sorted(strings(&[OTHER_HANDLE, OWNER_HANDLE])),
                "{label}: alice's handle leaves the list; the owner's and bob's stay"
            );
        }
    }

    // --- The owner's own identity keeps its listed handle -----------------------------------

    /// Under every rule, the owner drops its own identity, which holds an account row with a
    /// listed handle, an armed re-check, a binding, a nonce and an admission row, and owns a
    /// character: its row, re-check and listed handle stay, with no write call on
    /// `world_account`, `recheck_schedule` or `world_allowlist`; its binding, nonce and
    /// admission row go.
    ///
    /// kills: the owner's own handle delisted by its drop, under any rule (the exception made
    /// under `Allowlist` only); the owner's admission row kept (the exception widened past the
    /// list); the owner's row erased.
    #[test]
    fn the_owner_dropping_its_own_character_owner_keeps_its_listed_handle_wr261211c_e1() {
        for rule in RULES {
            for shape in SHAPES {
                let label = format!("{rule:?}, {shape:?}");
                let fx = fixture();
                let (w, chars) = character_world(&fx, rule);
                seed_owner(&fx, &w, &chars, &owner_row(), shape);
                assert_only(
                    &fx,
                    &w,
                    &chars,
                    &BINDING_NONCE_AND_ADMISSION,
                    &label,
                    || drop_binding_of(&fx, owner(), owner(), BIND_AT),
                );
                assert_eq!(
                    bindings(&w),
                    sorted(vec![alice_binding(), bob_binding()]),
                    "{label}: the owner's binding goes"
                );
                assert_eq!(
                    nonces(&w),
                    sorted(vec![alice_nonce(), bob_nonce()]),
                    "{label}: the owner's nonce goes"
                );
                assert_eq!(
                    admitted(&w),
                    sorted(vec![alice().to_byte_array(), bob().to_byte_array()]),
                    "{label}: the owner's admission row goes"
                );
            }
        }
    }

    // --- What the drop leaves the identity -------------------------------------------------

    /// Under every rule, the owner drops a character owner, either another identity or its
    /// own, each admitted before the drop: afterwards the rule admits the other identity only
    /// under `Open`, and admits the owner's own identity under every rule.
    ///
    /// kills: the drop leaving the identity admitted under `Password` or `Allowlist` (its
    /// admission row kept, its handle left listed); the owner's own identity shut out by
    /// its drop.
    #[test]
    fn after_the_drop_a_character_owner_is_admitted_only_under_open_or_as_the_owner_wr261211c_e1() {
        for rule in RULES {
            for shape in SHAPES {
                for who in [alice(), owner()] {
                    let label = format!("{rule:?}, {shape:?}, {who:?}");
                    let fx = fixture();
                    let (w, chars) = character_world(&fx, rule);
                    if who == owner() {
                        seed_owner(&fx, &w, &chars, &owner_row(), shape);
                    } else {
                        give_character(&fx, &chars, who, shape);
                    }
                    assert!(
                        admits(&fx, who),
                        "{label}: fixture: admitted before the drop"
                    );
                    assert_eq!(
                        drop_binding_of(&fx, owner(), who, BIND_AT),
                        Ok(()),
                        "{label}: the drop"
                    );
                    assert_eq!(
                        admits(&fx, who),
                        who == owner() || matches!(rule, WorldAccessRule::Open),
                        "{label}: admitted after the drop"
                    );
                }
            }
        }
    }

    /// Under `Allowlist`, after the owner's drop of a character owner, the re-check of its
    /// kept row is answered under a newer handle: the row moves to that handle and the list
    /// stays as the drop left it, with no write call on `world_allowlist`, so the identity is
    /// still not admitted.
    ///
    /// kills: the dropped account let back in by a re-check that lists its newer handle.
    #[test]
    fn a_recheck_under_a_newer_handle_after_the_drop_lists_nothing_wr261211c_e1() {
        const RECHECK_AT: i64 = BIND_AT + 60_000;
        let profile = build_profile(BuildFeatures {
            official: false,
            world: false,
            dev_issuers: false,
            open_join: true,
            dev_reducers: false,
            load_test_zones: false,
        });
        assert!(
            profile.world_check_url.is_some(),
            "fixture: the build names an account service"
        );
        for shape in SHAPES {
            let label = format!("{shape:?}");
            let fx = fixture();
            let (w, chars) = character_world(&fx, WorldAccessRule::Allowlist);
            give_character(&fx, &chars, alice(), shape);
            assert_eq!(
                drop_binding_of(&fx, owner(), alice(), BIND_AT),
                Ok(()),
                "{label}: the drop"
            );
            assert_eq!(
                encs(&w.accounts.rows()),
                encs(&[alice_row(), bob_row()]),
                "{label}: fixture: alice's row is kept"
            );
            assert_eq!(
                allowed(&w),
                strings(&[OTHER_HANDLE]),
                "{label}: fixture: alice's handle is off the list"
            );
            let mut http = HttpQueue::new();
            http.push(HttpAnswer::status(
                200,
                serde_json::json!({ "handle": NEWER_HANDLE, "entitled": true }).to_string(),
            ));
            fx.reset_writes();
            let got = fx.run_procedure(Caller::Database, at(RECHECK_AT), &mut http, |ctx| {
                crate::account_checks::recheck_account_under(ctx, &profile, recheck_row(alice(), 1))
            });
            assert_eq!(got, Ok(()), "{label}: the re-check");
            assert_eq!(
                encs(&w.accounts.rows()),
                encs(&[
                    WorldAccount {
                        handle: NEWER_HANDLE.to_string(),
                        checked_at_ms: RECHECK_AT,
                        ..alice_row()
                    },
                    bob_row(),
                ]),
                "{label}: the re-check stores the newer handle on alice's row"
            );
            assert_eq!(
                allowed(&w),
                strings(&[OTHER_HANDLE]),
                "{label}: the newer handle is not listed"
            );
            assert_eq!(
                fx.writes_to("world_allowlist"),
                0,
                "{label}: no write call on world_allowlist"
            );
            assert!(!admits(&fx, alice()), "{label}: alice is not admitted");
        }
    }

    // --- A binding alone is erased whatever the identity owns -------------------------------

    /// A character owner holding a binding, a nonce and an admission row and no account row,
    /// under every rule, dropped by the owner: `Ok`; its binding and nonce go, its admission
    /// row stays, and nothing else is written.
    ///
    /// kills: the binding or the nonce kept for a character owner; the admission row
    /// withdrawn, or the list written, for an identity with no account row.
    #[test]
    fn control_a_character_owner_holding_only_a_binding_loses_the_binding_wr261211c_e1() {
        for rule in RULES {
            for shape in SHAPES {
                let label = format!("{rule:?}, {shape:?}");
                let fx = fixture();
                let (w, chars) = character_world(&fx, rule);
                assert_eq!(
                    w.accounts.remove(alice()),
                    1,
                    "fixture: alice holds no account row"
                );
                assert_eq!(
                    w.rechecks.remove(alice()),
                    1,
                    "fixture: alice holds no re-check"
                );
                give_character(&fx, &chars, alice(), shape);
                assert_only(&fx, &w, &chars, &BINDING_AND_NONCE, &label, || {
                    drop_binding_of(&fx, owner(), alice(), BIND_AT)
                });
                assert_eq!(
                    bindings(&w),
                    vec![bob_binding()],
                    "{label}: alice's binding goes"
                );
                assert_eq!(nonces(&w), vec![bob_nonce()], "{label}: alice's nonce goes");
                assert_eq!(
                    admitted(&w),
                    sorted(vec![alice().to_byte_array(), bob().to_byte_array()]),
                    "{label}: alice's admission row stays"
                );
            }
        }
    }

    // --- The unbind of a character owner runs the account-deletion sweep -----------------

    mod sweep {
        use super::super::join_fixture::join_world;
        use super::*;
        use crate::account_checks::{WorldCheckBudget, WorldMove, REJECT_CALLER_OWNS_CHARACTER};
        use crate::accounts::AccountDeletionReaperSchedule;
        use crate::movement::MovementTickSchedule;
        use crate::native_host_tests::DEFAULT_DATABASE_IDENTITY;
        use crate::playtest::{PlaytestEvent, PlaytestReaperSchedule};
        use crate::privacy::ExportBundleReaperSchedule;
        use crate::pvp::BattleChallengeReaperSchedule;
        use crate::schema::{
            Battle, BattleChallenge, BattleClock, BattleDeploy, BattleEvent, BattleSecret,
            BattleSummary, BattleTactical, BattleUnit, BattleWildUnit, ChallengeStatus, Character,
            DeployPick, ExportBundle, LeaderboardTop, MonsterPub, MoveClassRow, MoveIntent,
            PlayerConversation, SideRow, SpeciesRow, StanceRow, TradeOffer, TradeSession,
            TradeSessionSnapshot, WorldAdmissionAttempt,
        };
        use crate::tactics::{BattleGcSched, TacticalAdvanceSched, TacticalDeadlineSched};
        use crate::trading::TradeOfferReaperSchedule;
        use crate::trading_session::TradeSessionReaperSchedule;
        use crate::world_binding::REJECT_UNBIND_NOT_NOW;
        use game_core::tactics::tuning::BattleKind;
        use game_core::tactics::types::{MoveAction, Phase, QueuedAction};

        /// The identity [`alice`] meets in her challenges.
        fn carol() -> Identity {
            id(0x33)
        }

        /// The identity [`bob`] meets in his challenges, his battle, his offer and his session.
        fn peer() -> Identity {
            id(0x44)
        }

        /// The finished battle [`alice`] fought against [`bob`].
        const SHARED_BATTLE: u64 = 2001;
        /// The finished battle [`bob`] fought against [`peer`].
        const BOB_BATTLE: u64 = 2002;
        /// A well-formed ticket: 43 base64url characters.
        const TICKET: &str = "VWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        /// When an account checks in after the unbind.
        const CHECK_AT: i64 = BIND_AT + 10_000;
        /// The export reaper's schedule: the purge re-arms it from the bundles left, so its row
        /// is the purge's bookkeeping, not a row of the caller's.
        const HOUSEKEEPING: [&str; 1] = ["export_bundle_reaper_schedule"];

        /// The link tables and the tables `accounts::owns_character` reads: what the sweep of
        /// a caller whose rows [`character_world`] and `give_character` seeded changes.
        const SWEPT: [&str; 18] = [
            "world_account",
            "recheck_schedule",
            "world_admission",
            "world_binding",
            "world_bind_nonce",
            "world_allowlist",
            "player",
            "monster",
            "pending_evolution_notice",
            "inventory",
            "player_wallet",
            "profile",
            "player_quest",
            "player_dialogue_state",
            "heal_cooldown",
            "player_formation",
            "last_position",
            "player_handle",
        ];

        /// Every table the sweep deletes a caller's rows from, each of which the population
        /// test seeds for the caller.
        const CALLER_TABLES: &[&str] = &[
            "player",
            "character",
            "move_intent",
            "monster",
            "monster_pub",
            "pending_evolution_notice",
            "inventory",
            "player_quest",
            "player_dialogue_state",
            "player_conversation",
            "heal_cooldown",
            "last_position",
            "player_handle",
            "player_wallet",
            "playtest_event",
            "battle_challenge",
            "battle_challenge_reaper_schedule",
            "export_bundle",
            "player_session",
            "world_admission",
            "world_admission_attempt",
            "world_allowlist",
            "world_binding",
            "world_bind_nonce",
            "world_account",
            "recheck_schedule",
            "world_move",
            "battle_tactical",
            "battle_secret",
            "battle_event",
            "battle_unit",
            "battle_queue",
            "battle_deploy",
            "battle_clock",
            "player_formation",
        ];

        /// One seeded row: its table and its bytes.
        type Seeded = (&'static str, Vec<u8>);
        /// One seeded row the sweep rewrites: its table, its bytes, the bytes it must end as.
        type Swapped = (&'static str, Vec<u8>, Vec<u8>);
        /// Every table's rows, sorted.
        type Rows = Vec<(&'static str, Vec<Vec<u8>>)>;
        /// The link tables: account rows, re-checks, admitted identities, bindings, nonces,
        /// listed handles.
        type Links = (
            Vec<Vec<u8>>,
            Vec<Vec<u8>>,
            Vec<[u8; 32]>,
            Vec<BindingView>,
            Vec<NonceView>,
            Vec<String>,
        );

        /// Every table the sweep, the check-in and the join reach beyond [`W`], each
        /// registered on every index those paths read or write through and writable, as the
        /// account-deletion cascade's own suite registers them.
        struct S<'a> {
            player: Handle<'a, Player>,
            character: Handle<'a, Character, u64>,
            intent: Handle<'a, MoveIntent, u64>,
            monster: Handle<'a, Monster>,
            monster_pub: Handle<'a, MonsterPub, u64>,
            notice: Handle<'a, PendingEvolutionNotice>,
            inventory: Handle<'a, Inventory>,
            quest: Handle<'a, PlayerQuestRow>,
            dialogue: Handle<'a, PlayerDialogueStateRow>,
            conversation: Handle<'a, PlayerConversation>,
            heal: Handle<'a, HealCooldown>,
            saved: Handle<'a, LastPosition>,
            wallet: Handle<'a, PlayerWallet>,
            profile: Handle<'a, Profile>,
            ladder: Handle<'a, LeaderboardTop>,
            trade: Handle<'a, TradeOffer>,
            trade_reaper: Handle<'a, TradeOfferReaperSchedule, u64>,
            challenge: Handle<'a, BattleChallenge>,
            challenge_reaper: Handle<'a, BattleChallengeReaperSchedule, u64>,
            playtest: Handle<'a, PlaytestEvent, u64>,
            playtest_reaper: Handle<'a, PlaytestReaperSchedule, u64>,
            export: Handle<'a, ExportBundle>,
            export_reaper: Handle<'a, ExportBundleReaperSchedule, u64>,
            battle: Handle<'a, Battle>,
            tactical: Handle<'a, BattleTactical, u64>,
            unit: Handle<'a, BattleUnit, u64>,
            queue: Handle<'a, BattleQueue, u64>,
            deploy: Handle<'a, BattleDeploy, u64>,
            clock: Handle<'a, BattleClock, u64>,
            secret: Handle<'a, BattleSecret, u64>,
            wild_unit: Handle<'a, BattleWildUnit, u64>,
            event: Handle<'a, BattleEvent, u64>,
            summary: Handle<'a, BattleSummary, u64>,
            deadline: Handle<'a, TacticalDeadlineSched, u64>,
            advance: Handle<'a, TacticalAdvanceSched, u64>,
            gc: Handle<'a, BattleGcSched, u64>,
            formation: Handle<'a, PlayerFormation>,
            handle: Handle<'a, PlayerHandle>,
            trade_session: Handle<'a, TradeSession, u64>,
            trade_snapshot: Handle<'a, TradeSessionSnapshot, u64>,
            trade_session_reaper: Handle<'a, TradeSessionReaperSchedule, u64>,
            attempt: Handle<'a, WorldAdmissionAttempt>,
            moves: Handle<'a, WorldMove>,
            ticks: Handle<'a, MovementTickSchedule, u64>,
            species: Handle<'a, SpeciesRow, u32>,
            budget: Handle<'a, WorldCheckBudget, u32>,
            host_check: Handle<'a, HostCheckSchedule, u64>,
        }

        use crate::schema::BattleQueue;

        impl<'a> S<'a> {
            fn register(fx: &'a Fixture) -> Self {
                // The join's tables, its auto-inc keys and the starter species.
                let _ = join_world(fx);
                let _ =
                    fx.table::<MonsterPub>("monster_pub", "owner_identity", |r| r.owner_identity);
                let _ = fx.table_keyed::<PlayerQuestRow, u64>("player_quest", "pq_id", |r| r.pq_id);
                let _ =
                    fx.table_keyed::<TradeOffer, u64>("trade_offer", "trade_id", |r| r.trade_id);
                let _ = fx.table_keyed::<TradeOfferReaperSchedule, u64>(
                    "trade_offer_reaper_schedule",
                    "scheduled_id",
                    |r| r.scheduled_id,
                );
                let _ = fx.table::<BattleChallenge>("battle_challenge", "target", |r| r.target);
                let _ = fx.table_keyed::<BattleChallenge, u64>(
                    "battle_challenge",
                    "challenge_id",
                    |r| r.challenge_id,
                );
                let _ = fx.table_keyed::<BattleChallengeReaperSchedule, u64>(
                    "battle_challenge_reaper_schedule",
                    "scheduled_id",
                    |r| r.scheduled_id,
                );
                let _ = fx
                    .table_keyed::<ExportBundle, u64>("export_bundle", "chunk_id", |r| r.chunk_id);
                let _ =
                    fx.table_keyed::<ExportBundle, i64>("export_bundle", "created_at_ms", |r| {
                        r.created_at_ms
                    });
                let _ = fx.table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id);
                let _ = fx
                    .table_keyed::<BattleTactical, u32>("battle_tactical", "map_id", |r| r.map_id);
                let _ = fx.table_keyed::<BattleUnit, u32>("battle_unit", "unit_id", |r| r.unit_id);
                let _ =
                    fx.table_keyed::<BattleQueue, u32>("battle_queue", "unit_id", |r| r.unit_id);
                let _ = fx.table::<BattleQueue>("battle_queue", "owner", |r| r.owner);
                let _ = fx.table_keyed::<BattleDeploy, u64>("battle_deploy", "deploy_id", |r| {
                    r.deploy_id
                });
                let _ = fx.table::<BattleDeploy>("battle_deploy", "owner", |r| r.owner);
                let _ =
                    fx.table_keyed::<BattleClock, u64>("battle_clock", "clock_id", |r| r.clock_id);
                let _ = fx.table::<BattleClock>("battle_clock", "player", |r| r.player);
                let _ = fx.table_keyed::<BattleWildUnit, u64>(
                    "battle_wild_unit",
                    "wild_unit_id",
                    |r| r.wild_unit_id,
                );
                let _ =
                    fx.table_keyed::<BattleEvent, u64>("battle_event", "event_id", |r| r.event_id);
                let _ = fx.table::<BattleSummary>("battle_summary", "player_identity", |r| {
                    r.player_identity
                });
                let _ = fx.table::<BattleSummary>("battle_summary", "opponent_identity", |r| {
                    r.opponent_identity
                });
                let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
                let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
                let _ = fx.table_keyed::<TradeSessionSnapshot, u64>(
                    "trade_session_snapshot",
                    "snapshot_id",
                    |r| r.snapshot_id,
                );
                let _ = fx.table_keyed::<TradeSessionSnapshot, u64>(
                    "trade_session_snapshot",
                    "monster_id",
                    |r| r.monster_id,
                );
                let _ = fx.table_keyed::<TradeSessionReaperSchedule, u64>(
                    "trade_session_reaper_schedule",
                    "scheduled_id",
                    |r| r.scheduled_id,
                );
                // A departure from the game publishes a leave.
                let _ = fx
                    .table_keyed::<crate::schema::MoveEvent, u32>("move_event", "zone_id", |r| {
                        r.zone_id
                    })
                    .writable();
                S {
                    player: fx
                        .table::<Player>("player", "identity", |r| r.identity)
                        .writable()
                        .unique(),
                    character: fx
                        .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
                        .writable(),
                    intent: fx
                        .table_keyed::<MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id)
                        .writable(),
                    monster: fx
                        .table::<Monster>("monster", "owner_identity", |r| r.owner_identity)
                        .writable(),
                    monster_pub: fx
                        .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| {
                            r.monster_id
                        })
                        .writable(),
                    notice: fx
                        .table::<PendingEvolutionNotice>(
                            "pending_evolution_notice",
                            "owner_identity",
                            |r| r.owner_identity,
                        )
                        .writable(),
                    inventory: fx
                        .table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity)
                        .writable(),
                    quest: fx
                        .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable(),
                    dialogue: fx
                        .table::<PlayerDialogueStateRow>(
                            "player_dialogue_state",
                            "owner_identity",
                            |r| r.owner_identity,
                        )
                        .writable(),
                    conversation: fx
                        .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable(),
                    heal: fx
                        .table::<HealCooldown>("heal_cooldown", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable(),
                    saved: fx
                        .table::<LastPosition>("last_position", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .unique()
                        .writable(),
                    wallet: fx
                        .table::<PlayerWallet>("player_wallet", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable(),
                    profile: fx
                        .table::<Profile>("profile", "identity", |r| r.identity)
                        .writable(),
                    ladder: fx.ladder(),
                    trade: fx
                        .table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator)
                        .writable(),
                    trade_reaper: fx
                        .table_keyed::<TradeOfferReaperSchedule, u64>(
                            "trade_offer_reaper_schedule",
                            "trade_id",
                            |r| r.trade_id,
                        )
                        .writable(),
                    challenge: fx
                        .table::<BattleChallenge>("battle_challenge", "challenger", |r| {
                            r.challenger
                        })
                        .writable(),
                    challenge_reaper: fx
                        .table_keyed::<BattleChallengeReaperSchedule, u64>(
                            "battle_challenge_reaper_schedule",
                            "challenge_id",
                            |r| r.challenge_id,
                        )
                        .writable(),
                    playtest: fx
                        .table_keyed::<PlaytestEvent, u64>("playtest_event", "event_id", |r| {
                            r.event_id
                        })
                        .writable()
                        .scannable(),
                    playtest_reaper: fx
                        .table_keyed::<PlaytestReaperSchedule, u64>(
                            "playtest_reaper_schedule",
                            "id",
                            |r| r.id,
                        )
                        .writable()
                        .scannable()
                        .unique(),
                    export: fx
                        .table::<ExportBundle>("export_bundle", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable()
                        .scannable()
                        .auto_inc(|r| r.chunk_id, |r, v| r.chunk_id = v),
                    export_reaper: fx
                        .table_keyed::<ExportBundleReaperSchedule, u64>(
                            "export_bundle_reaper_schedule",
                            "id",
                            |r| r.id,
                        )
                        .writable()
                        .scannable()
                        .auto_inc(|r| r.id, |r, v| r.id = v),
                    battle: fx
                        .table::<Battle>("battle", "player_identity", |r| r.player_identity)
                        .writable(),
                    tactical: fx
                        .table_keyed::<BattleTactical, u64>("battle_tactical", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    unit: fx
                        .table_keyed::<BattleUnit, u64>("battle_unit", "battle_id", |r| r.battle_id)
                        .writable()
                        .scannable(),
                    queue: fx
                        .table_keyed::<BattleQueue, u64>("battle_queue", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    deploy: fx
                        .table_keyed::<BattleDeploy, u64>("battle_deploy", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    clock: fx
                        .table_keyed::<BattleClock, u64>("battle_clock", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    secret: fx
                        .table_keyed::<BattleSecret, u64>("battle_secret", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    wild_unit: fx
                        .table_keyed::<BattleWildUnit, u64>("battle_wild_unit", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    event: fx
                        .table_keyed::<BattleEvent, u64>("battle_event", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    summary: fx
                        .table_keyed::<BattleSummary, u64>("battle_summary", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    deadline: fx
                        .table_keyed::<TacticalDeadlineSched, u64>(
                            "tactical_deadline_sched",
                            "battle_id",
                            |r| r.battle_id,
                        )
                        .writable(),
                    advance: fx
                        .table_keyed::<TacticalAdvanceSched, u64>(
                            "tactical_advance_sched",
                            "battle_id",
                            |r| r.battle_id,
                        )
                        .writable(),
                    gc: fx
                        .table_keyed::<BattleGcSched, u64>("battle_gc_sched", "battle_id", |r| {
                            r.battle_id
                        })
                        .writable(),
                    formation: fx
                        .table::<PlayerFormation>("player_formation", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .unique()
                        .writable(),
                    handle: fx
                        .table::<PlayerHandle>("player_handle", "owner_identity", |r| {
                            r.owner_identity
                        })
                        .writable(),
                    trade_session: fx
                        .table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| {
                            r.session_id
                        })
                        .unique()
                        .writable()
                        .auto_inc(|r| r.session_id, |r, v| r.session_id = v),
                    trade_snapshot: fx
                        .table_keyed::<TradeSessionSnapshot, u64>(
                            "trade_session_snapshot",
                            "session_id",
                            |r| r.session_id,
                        )
                        .writable()
                        .auto_inc(|r| r.snapshot_id, |r, v| r.snapshot_id = v),
                    trade_session_reaper: fx
                        .table_keyed::<TradeSessionReaperSchedule, u64>(
                            "trade_session_reaper_schedule",
                            "session_id",
                            |r| r.session_id,
                        )
                        .writable()
                        .auto_inc(|r| r.scheduled_id, |r, v| r.scheduled_id = v),
                    attempt: fx
                        .table::<WorldAdmissionAttempt>(
                            "world_admission_attempt",
                            "identity",
                            |r| r.identity,
                        )
                        .unique()
                        .writable(),
                    moves: fx
                        .table::<WorldMove>("world_move", "identity", |r| r.identity)
                        .unique()
                        .writable(),
                    ticks: fx.table_keyed::<MovementTickSchedule, u64>(
                        "movement_tick_schedule",
                        "id",
                        |r| r.id,
                    ),
                    species: fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id),
                    budget: fx
                        .table_keyed::<WorldCheckBudget, u32>("world_check_budget", "id", |r| r.id)
                        .unique()
                        .writable(),
                    host_check: fx.table_keyed::<HostCheckSchedule, u64>(
                        "host_check_schedule",
                        "scheduled_id",
                        |r| r.scheduled_id,
                    ),
                }
            }

            /// Each table's rows.
            fn tables(&self) -> Rows {
                vec![
                    ("player", encs(&self.player.rows())),
                    ("character", encs(&self.character.rows())),
                    ("move_intent", encs(&self.intent.rows())),
                    ("monster", encs(&self.monster.rows())),
                    ("monster_pub", encs(&self.monster_pub.rows())),
                    ("pending_evolution_notice", encs(&self.notice.rows())),
                    ("inventory", encs(&self.inventory.rows())),
                    ("player_quest", encs(&self.quest.rows())),
                    ("player_dialogue_state", encs(&self.dialogue.rows())),
                    ("player_conversation", encs(&self.conversation.rows())),
                    ("heal_cooldown", encs(&self.heal.rows())),
                    ("last_position", encs(&self.saved.rows())),
                    ("player_wallet", encs(&self.wallet.rows())),
                    ("profile", encs(&self.profile.rows())),
                    ("leaderboard_top", encs(&self.ladder.rows())),
                    ("trade_offer", encs(&self.trade.rows())),
                    (
                        "trade_offer_reaper_schedule",
                        encs(&self.trade_reaper.rows()),
                    ),
                    ("battle_challenge", encs(&self.challenge.rows())),
                    (
                        "battle_challenge_reaper_schedule",
                        encs(&self.challenge_reaper.rows()),
                    ),
                    ("playtest_event", encs(&self.playtest.rows())),
                    (
                        "playtest_reaper_schedule",
                        encs(&self.playtest_reaper.rows()),
                    ),
                    ("export_bundle", encs(&self.export.rows())),
                    (
                        "export_bundle_reaper_schedule",
                        encs(&self.export_reaper.rows()),
                    ),
                    ("battle", encs(&self.battle.rows())),
                    ("battle_tactical", encs(&self.tactical.rows())),
                    ("battle_unit", encs(&self.unit.rows())),
                    ("battle_queue", encs(&self.queue.rows())),
                    ("battle_deploy", encs(&self.deploy.rows())),
                    ("battle_clock", encs(&self.clock.rows())),
                    ("battle_secret", encs(&self.secret.rows())),
                    ("battle_wild_unit", encs(&self.wild_unit.rows())),
                    ("battle_event", encs(&self.event.rows())),
                    ("battle_summary", encs(&self.summary.rows())),
                    ("tactical_deadline_sched", encs(&self.deadline.rows())),
                    ("tactical_advance_sched", encs(&self.advance.rows())),
                    ("battle_gc_sched", encs(&self.gc.rows())),
                    ("player_formation", encs(&self.formation.rows())),
                    ("player_handle", encs(&self.handle.rows())),
                    ("trade_session", encs(&self.trade_session.rows())),
                    ("trade_session_snapshot", encs(&self.trade_snapshot.rows())),
                    (
                        "trade_session_reaper_schedule",
                        encs(&self.trade_session_reaper.rows()),
                    ),
                    ("world_admission_attempt", encs(&self.attempt.rows())),
                    ("world_move", encs(&self.moves.rows())),
                    ("movement_tick_schedule", encs(&self.ticks.rows())),
                    ("species_row", encs(&self.species.rows())),
                    ("world_check_budget", encs(&self.budget.rows())),
                    ("host_check_schedule", encs(&self.host_check.rows())),
                ]
            }
        }

        /// [`character_world`] under `rule` with `account` writable and every table of [`S`]
        /// registered.
        fn sweep_world(fx: &Fixture, rule: WorldAccessRule) -> (W<'_>, Chars<'_>, S<'_>) {
            let (w, chars) = character_world(fx, rule);
            let _ = fx
                .table::<Account>("account", "identity", |r| r.identity)
                .unique()
                .writable();
            (w, chars, S::register(fx))
        }

        /// [`footprint`] and every table of [`S`], with each table's write count.
        fn all(fx: &Fixture, w: &W<'_>, s: &S<'_>) -> Footprint {
            let mut fp = footprint(fx, w);
            for (table, rows) in s.tables() {
                fp.push((table, rows, fx.writes_to(table)));
            }
            fp
        }

        /// `fp` without its write counts, each table's rows sorted.
        fn rows_of(fp: &Footprint) -> Rows {
            fp.iter()
                .map(|(table, rows, _)| (*table, sorted(rows.clone())))
                .collect()
        }

        /// The rows of `before` with every `gone` row taken out and every `swapped` row
        /// rewritten. Each named row is read back from `before` first.
        fn expected(before: &Footprint, gone: &[Seeded], swapped: &[Swapped]) -> Rows {
            before
                .iter()
                .map(|(table, rows, _)| {
                    let mut rows = rows.clone();
                    for (t, bytes) in gone.iter().filter(|(t, _)| t == table) {
                        let at = rows
                            .iter()
                            .position(|r| r == bytes)
                            .unwrap_or_else(|| panic!("fixture: the seeded `{t}` row is stored"));
                        rows.remove(at);
                    }
                    for (t, old, new) in swapped.iter().filter(|(t, _, _)| t == table) {
                        let at = rows
                            .iter()
                            .position(|r| r == old)
                            .unwrap_or_else(|| panic!("fixture: the seeded `{t}` row is stored"));
                        rows[at] = new.clone();
                    }
                    rows.sort();
                    (*table, rows)
                })
                .collect()
        }

        /// Seed `row` through `h` and record it as a row of `table`.
        fn put<R: Serialize, K: Serialize>(
            log: &mut Vec<Seeded>,
            table: &'static str,
            h: &Handle<'_, R, K>,
            row: &R,
        ) {
            h.seed(row);
            log.push((table, enc(row)));
        }

        /// The link rows [`character_world`] gives [`alice`].
        fn alice_links() -> Vec<Seeded> {
            vec![
                ("world_account", enc(&alice_row())),
                ("recheck_schedule", enc(&recheck_row(alice(), 1))),
                ("world_admission", enc(&admission_row(alice()))),
                (
                    "world_binding",
                    enc(&binding_row(alice(), SUB, T0 - 1_000, true, dev_kid())),
                ),
                (
                    "world_bind_nonce",
                    enc(&nonce_row(alice(), NONCE_A, NONCE_EXPIRES)),
                ),
                (
                    "world_allowlist",
                    enc(&WorldAllowlist {
                        account_subject: HANDLE.to_string(),
                    }),
                ),
            ]
        }

        /// The link tables as they stand.
        fn links(w: &W<'_>) -> Links {
            (
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&w.rechecks.rows())),
                admitted(w),
                bindings(w),
                nonces(w),
                allowed(w),
            )
        }

        /// The link tables holding what [`character_world`] gives each of `keep` (each
        /// [`alice`] or [`bob`]) and nothing else.
        fn links_of(keep: &[Identity]) -> Links {
            let rows: Vec<WorldAccount> = keep
                .iter()
                .map(|&k| if k == alice() { alice_row() } else { bob_row() })
                .collect();
            let rechecks: Vec<RecheckSchedule> = keep
                .iter()
                .map(|&k| recheck_row(k, if k == alice() { 1 } else { 2 }))
                .collect();
            (
                sorted(encs(&rows)),
                sorted(encs(&rechecks)),
                sorted(keep.iter().map(|k| k.to_byte_array()).collect()),
                sorted(keep.iter().map(|&k| seeded(k).0).collect()),
                sorted(keep.iter().map(|&k| seeded(k).1).collect()),
                sorted(keep.iter().map(|&k| seeded(k).2.to_string()).collect()),
            )
        }

        fn active_account(who: Identity) -> Account {
            Account {
                status: AccountStatus::Active,
                deletion_requested_at_ms: None,
                ..deleting_account(who)
            }
        }

        fn character_row(entity_id: u64) -> Character {
            Character {
                entity_id,
                zone_id: 0,
                tile_x: 1,
                tile_y: 2,
                facing: game_core::Direction::South,
                action: game_core::ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            }
        }

        fn intent_row(entity_id: u64) -> MoveIntent {
            MoveIntent {
                entity_id,
                last_input_seq: 4,
                lock_allowance: 0,
                pending_relocation: None,
                held: None,
                held_until_ms: 0,
                pos: None,
                zone_id: 0,
                facing: game_core::Direction::South,
                action: game_core::ActionState::Idle,
                slot_start_ms: 0,
                slot_dur_ms: 0,
                prev_kind: None,
                stepped_since_press: false,
                pending_effect: None,
                prev_slot_start_ms: 0,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                tile_slot_start_ms: 0,
            }
        }

        fn challenge_row(
            challenge_id: u64,
            challenger: Identity,
            target: Identity,
            status: ChallengeStatus,
        ) -> BattleChallenge {
            BattleChallenge {
                challenge_id,
                challenger,
                target,
                challenger_party_ids: vec![],
                status,
                created_at_ms: 1,
                format: 0,
            }
        }

        fn trade_row(trade_id: u64, initiator: Identity, counterparty: Identity) -> TradeOffer {
            TradeOffer {
                trade_id,
                initiator,
                counterparty,
                initiator_monster_ids: vec![],
                initiator_items: vec![],
                initiator_currency: 5,
                counterparty_monster_ids: vec![],
                counterparty_items: vec![],
                counterparty_currency: 0,
                initiator_cards: vec![],
                counterparty_cards: vec![],
                status: game_core::TradeStatus::Pending,
                created_at_ms: 1,
            }
        }

        fn session_row(session_id: u64, opener: Identity, partner: Identity) -> TradeSession {
            TradeSession {
                session_id,
                opener,
                partner,
                opener_offer: game_core::trading::TradeSessionOffer::default(),
                partner_offer: game_core::trading::TradeSessionOffer::default(),
                opener_confirmed: false,
                partner_confirmed: false,
                revision: 3,
                created_at_ms: T0 - 100,
            }
        }

        /// A battle between `player` and `opponent` with `outcome`.
        fn battle_row(
            battle_id: u64,
            player: Identity,
            opponent: Identity,
            outcome: game_core::BattleOutcome,
        ) -> Battle {
            let lead = game_core::BattleMonster {
                species_id: 1,
                affinity: game_core::Affinity::Fire,
                level: 7,
                current_hp: 30,
                max_hp: 30,
                stats: game_core::StatBlock {
                    hp: 30,
                    attack: 20,
                    defense: 20,
                    speed: 20,
                    sp_attack: 20,
                    sp_defense: 20,
                },
                known_skill_ids: vec![1],
                status: None,
            };
            Battle {
                battle_id,
                player_identity: player,
                opponent_identity: opponent,
                state: game_core::BattleState {
                    side_a: game_core::BattleSide {
                        active: 0,
                        team: vec![lead.clone()],
                    },
                    side_b: game_core::BattleSide {
                        active: 0,
                        team: vec![lead],
                    },
                    outcome,
                    turn_number: 1,
                    weather: None,
                },
                party_monster_ids: vec![],
                opponent_monster_ids: vec![],
                created_at_ms: 1,
            }
        }

        fn unit_id_of(battle_id: u64, n: u64) -> u32 {
            u32::try_from(battle_id * 10 + n).expect("a fixture unit id fits a u32")
        }

        fn side_key(side: SideRow) -> u64 {
            match side {
                SideRow::A => 1,
                SideRow::B => 2,
            }
        }

        fn tactical_row(battle_id: u64) -> BattleTactical {
            BattleTactical {
                battle_id,
                kind: BattleKind::Pvp,
                format: 1,
                map_id: 3,
                content_version: crate::CONTENT_VERSION,
                phase: Phase::Finished,
                round: 2,
                initiative: vec![unit_id_of(battle_id, 1), unit_id_of(battle_id, 3)],
                turn_idx: 0,
                turn_state: game_core::tactics::types::TurnState::Waiting(unit_id_of(battle_id, 1)),
                tie_priority_side: SideRow::A,
                pending_pad_ms: 400,
                attack_damage_dealt_a: 12,
                attack_damage_dealt_b: 9,
                whiteout_zone_a: None,
                whiteout_zone_b: None,
            }
        }

        fn unit_row(battle_id: u64, n: u64, side: SideRow, owner: Identity) -> BattleUnit {
            let slot: u8 = if n % 2 == 1 { 0 } else { 1 };
            BattleUnit {
                unit_id: unit_id_of(battle_id, n),
                battle_id,
                side,
                owner: Some(owner),
                slot,
                monster_id: Some(battle_id * 10 + n),
                wild_index: None,
                species_id: 1,
                level: 7,
                affinity: game_core::Affinity::Fire,
                x: slot,
                y: match side {
                    SideRow::A => 0,
                    SideRow::B => 6,
                },
                cur_hp: 30,
                stats: game_core::StatBlock {
                    hp: 30,
                    attack: 20,
                    defense: 20,
                    speed: 20,
                    sp_attack: 20,
                    sp_defense: 20,
                },
                skill_ids: vec![1, 2],
                status: None,
                ap: 6,
                strides_used: 0,
                attacks: 0,
                budget_last: None,
                guard: false,
                first_stand: true,
                movement: MoveClassRow::Walk,
                stride: 2,
                stance: None::<StanceRow>,
                state: game_core::tactics::resolve::UnitState::Active,
            }
        }

        fn clock_row(battle_id: u64, side: SideRow, player: Identity) -> BattleClock {
            BattleClock {
                clock_id: battle_id * 10 + side_key(side),
                battle_id,
                side,
                player,
                window_seq: 3,
                window_open_ms: Some(T0),
                deadline_ms: Some(T0 + 30_000),
                windows_this_unit_turn: 1,
                idle_ms_total: 1_500,
                autopass_count: 0,
            }
        }

        fn queue_row(battle_id: u64, n: u64, owner: Identity) -> BattleQueue {
            BattleQueue {
                unit_id: unit_id_of(battle_id, n),
                battle_id,
                owner,
                entries: vec![
                    QueuedAction::Move(MoveAction {
                        x: 2,
                        y: 3,
                        strides: 1,
                    }),
                    QueuedAction::EndTurn,
                ],
                submitted_at_ms: T0,
            }
        }

        fn deploy_row(battle_id: u64, side: SideRow, owner: Identity) -> BattleDeploy {
            BattleDeploy {
                deploy_id: battle_id * 10 + side_key(side),
                battle_id,
                owner,
                side,
                picks: vec![DeployPick {
                    monster_id: battle_id * 100 + side_key(side),
                    slot: 0,
                }],
                locked: false,
            }
        }

        fn summary_row(battle_id: u64, player: Identity, opponent: Identity) -> BattleSummary {
            BattleSummary {
                battle_id,
                player_identity: player,
                opponent_identity: opponent,
                kind: BattleKind::Pvp,
                outcome: game_core::BattleOutcome::SideAWins,
                rounds: 5,
                wall_ms: 90_000,
                idle_ms_a: 1_000,
                idle_ms_b: 2_000,
                windows_histogram: vec![0, 3, 1],
                autopasses: 0,
                recruit_attempts: 0,
                recruit_successes: 0,
                weaken_first: false,
                items_used: 1,
                damage_dealt_a: 40,
                damage_dealt_b: 30,
                hits: 6,
                misses: 2,
                unit_turns_prequeued: 3,
                unit_turns_live: 4,
                halted_plans: 1,
                se_kos_after_r1: 0,
                kos_after_r1: 0,
                end_how: None,
            }
        }

        /// `b` with each of its sides that names `who` naming the tombstone identity.
        fn tombstoned(b: Battle, who: Identity) -> Battle {
            let swap = |side: Identity| {
                if side == who {
                    crate::TOMBSTONE_IDENTITY
                } else {
                    side
                }
            };
            Battle {
                player_identity: swap(b.player_identity),
                opponent_identity: swap(b.opponent_identity),
                ..b
            }
        }

        /// `s` with each of its sides that names `who` naming the tombstone identity.
        fn tombstoned_summary(s: BattleSummary, who: Identity) -> BattleSummary {
            let swap = |side: Identity| {
                if side == who {
                    crate::TOMBSTONE_IDENTITY
                } else {
                    side
                }
            };
            BattleSummary {
                player_identity: swap(s.player_identity),
                opponent_identity: swap(s.opponent_identity),
                ..s
            }
        }

        /// A finished PvP battle, `a` on side A and `b` on side B, with its tactical row,
        /// secret, an event, three units, a clock, a plan and a deploy per side, and its
        /// summary. Returns the anchor, the summary and every per-battle row.
        fn seed_battle(
            s: &S<'_>,
            battle_id: u64,
            a: Identity,
            b: Identity,
        ) -> (Battle, BattleSummary, Vec<Seeded>) {
            let anchor = battle_row(battle_id, a, b, game_core::BattleOutcome::SideAWins);
            s.battle.seed(&anchor);
            let summary = summary_row(battle_id, a, b);
            s.summary.seed(&summary);
            let mut rows = Vec::new();
            put(
                &mut rows,
                "battle_tactical",
                &s.tactical,
                &tactical_row(battle_id),
            );
            put(
                &mut rows,
                "battle_secret",
                &s.secret,
                &BattleSecret {
                    battle_id,
                    seed: battle_id ^ 0x5EED_5EED,
                    action_seq: 7,
                },
            );
            put(
                &mut rows,
                "battle_event",
                &s.event,
                &BattleEvent {
                    event_id: battle_id * 10 + 1,
                    battle_id,
                    seq: 1,
                    round: 1,
                    payload: game_core::tactics::events::EventPayload::RoundEnded(
                        game_core::tactics::events::RoundEndedEvent { round: 1 },
                    ),
                },
            );
            for (n, side, owner) in [(1, SideRow::A, a), (2, SideRow::A, a), (3, SideRow::B, b)] {
                put(
                    &mut rows,
                    "battle_unit",
                    &s.unit,
                    &unit_row(battle_id, n, side, owner),
                );
            }
            for (n, side, owner) in [(1, SideRow::A, a), (3, SideRow::B, b)] {
                put(
                    &mut rows,
                    "battle_clock",
                    &s.clock,
                    &clock_row(battle_id, side, owner),
                );
                put(
                    &mut rows,
                    "battle_queue",
                    &s.queue,
                    &queue_row(battle_id, n, owner),
                );
                put(
                    &mut rows,
                    "battle_deploy",
                    &s.deploy,
                    &deploy_row(battle_id, side, owner),
                );
            }
            (anchor, summary, rows)
        }

        /// The rows of battle `id` in each table the sweep deletes by battle id.
        fn battle_rows(s: &S<'_>, id: u64) -> Rows {
            fn of<R: Serialize>(rows: Vec<R>, id: u64, battle_of: fn(&R) -> u64) -> Vec<Vec<u8>> {
                encs(
                    &rows
                        .into_iter()
                        .filter(|r| battle_of(r) == id)
                        .collect::<Vec<_>>(),
                )
            }
            vec![
                (
                    "battle_tactical",
                    of(s.tactical.rows(), id, |r| r.battle_id),
                ),
                ("battle_secret", of(s.secret.rows(), id, |r| r.battle_id)),
                (
                    "battle_wild_unit",
                    of(s.wild_unit.rows(), id, |r| r.battle_id),
                ),
                ("battle_event", of(s.event.rows(), id, |r| r.battle_id)),
                ("battle_unit", of(s.unit.rows(), id, |r| r.battle_id)),
                ("battle_queue", of(s.queue.rows(), id, |r| r.battle_id)),
                ("battle_deploy", of(s.deploy.rows(), id, |r| r.battle_id)),
                ("battle_clock", of(s.clock.rows(), id, |r| r.battle_id)),
            ]
        }

        /// `who`'s profile row `k`.
        fn profile_row(who: Identity, k: u64) -> Profile {
            Profile {
                identity: who,
                name: format!("p{k}"),
                rating: 1_500 + i32::try_from(k).expect("a fixture key fits an i32"),
                wins: 7,
                losses: 2,
            }
        }

        /// `who` holds profile row `k` and a seat on the ladder, as a ladder rescan leaves it.
        fn seed_profile(s: &S<'_>, who: Identity, k: u64) -> Profile {
            let row = profile_row(who, k);
            s.profile.seed(&row);
            s.ladder.seed(&LeaderboardTop { identity: who });
            row
        }

        /// One row of `who`'s in each table the sweep deletes from, besides the link rows,
        /// the profile and the battles; `k` keeps keys and values apart per identity and
        /// `rival` is the other side of its two challenges. Returns the rows seeded.
        fn populate(w: &W<'_>, s: &S<'_>, who: Identity, k: u64, rival: Identity) -> Vec<Seeded> {
            let mut rows = Vec::new();
            let entity = 600 + k;
            put(
                &mut rows,
                "player",
                &s.player,
                &Player {
                    identity: who,
                    entity_id: entity,
                    name: format!("name{k}"),
                    online: true,
                    discriminator: 0,
                    lead_level: 0,
                },
            );
            put(&mut rows, "character", &s.character, &character_row(entity));
            put(&mut rows, "move_intent", &s.intent, &intent_row(entity));
            let m = monster_row(100 + k, who);
            put(
                &mut rows,
                "monster_pub",
                &s.monster_pub,
                &crate::marshal::pub_from_monster(&m, 0),
            );
            put(&mut rows, "monster", &s.monster, &m);
            put(
                &mut rows,
                "pending_evolution_notice",
                &s.notice,
                &PendingEvolutionNotice {
                    owner_identity: who,
                    entries: vec![EvolutionRevealRow {
                        monster_id: 100 + k,
                        from_species: 1,
                        to_species: 2,
                        evolved_at_ms: 3,
                    }],
                },
            );
            put(
                &mut rows,
                "inventory",
                &s.inventory,
                &Inventory {
                    inv_id: 200 + k,
                    owner_identity: who,
                    item_id: 4,
                    count: 5,
                },
            );
            put(
                &mut rows,
                "player_quest",
                &s.quest,
                &PlayerQuestRow {
                    pq_id: 300 + k,
                    owner_identity: who,
                    quest_id: format!("q{k}"),
                    step_index: 1,
                },
            );
            put(
                &mut rows,
                "player_dialogue_state",
                &s.dialogue,
                &PlayerDialogueStateRow {
                    owner_identity: who,
                    flags: vec![format!("flag{k}")],
                    done_quests: vec![],
                },
            );
            put(
                &mut rows,
                "player_conversation",
                &s.conversation,
                &PlayerConversation {
                    owner_identity: who,
                    npc_entity_id: 3,
                    current_node_id: "n".to_string(),
                },
            );
            put(
                &mut rows,
                "heal_cooldown",
                &s.heal,
                &HealCooldown {
                    owner_identity: who,
                    last_heal_at_ms: 40,
                },
            );
            put(
                &mut rows,
                "last_position",
                &s.saved,
                &LastPosition {
                    owner_identity: who,
                    zone_id: 1,
                    tile_x: 2 + i32::try_from(k).expect("a fixture key fits an i32"),
                    tile_y: 3,
                    facing: game_core::Direction::West,
                    ready_at_ms: 0,
                    tile_slot_start_ms: 0,
                },
            );
            put(
                &mut rows,
                "player_wallet",
                &s.wallet,
                &PlayerWallet {
                    owner_identity: who,
                    balance: 1_000 + k,
                },
            );
            put(
                &mut rows,
                "player_handle",
                &s.handle,
                &PlayerHandle {
                    owner_identity: who,
                    discriminator: 9_100_000 + u32::try_from(k).expect("a fixture key fits a u32"),
                },
            );
            put(
                &mut rows,
                "playtest_event",
                &s.playtest,
                &PlaytestEvent {
                    event_id: 700 + k,
                    identity: who,
                    kind: 1,
                    created_at_ms: 1,
                    battle_id: 0,
                    species_id: 1,
                    hp_permille: 500,
                    bait_item_id: 0,
                    success: true,
                },
            );
            put(
                &mut rows,
                "battle_challenge",
                &s.challenge,
                &challenge_row(1_000 + k, who, rival, ChallengeStatus::Pending),
            );
            put(
                &mut rows,
                "battle_challenge_reaper_schedule",
                &s.challenge_reaper,
                &BattleChallengeReaperSchedule {
                    scheduled_id: 1_000 + k,
                    scheduled_at: spacetimedb::ScheduleAt::Time(at(T0)),
                    challenge_id: 1_000 + k,
                },
            );
            put(
                &mut rows,
                "battle_challenge",
                &s.challenge,
                &challenge_row(1_100 + k, rival, who, ChallengeStatus::Accepted),
            );
            put(
                &mut rows,
                "export_bundle",
                &s.export,
                &ExportBundle {
                    chunk_id: 1_200 + k,
                    owner_identity: who,
                    request_id: 7 + k,
                    table_name: "monster".to_string(),
                    chunk_index: 0,
                    total_chunks: 1,
                    payload_json: "{}".to_string(),
                    created_at_ms: T0 - 7,
                },
            );
            put(
                &mut rows,
                "player_session",
                &w.session,
                &PlayerSession {
                    connection_id: ConnectionId::from_u128(1_300 + u128::from(k)),
                    identity: who,
                },
            );
            put(
                &mut rows,
                "world_admission_attempt",
                &s.attempt,
                &WorldAdmissionAttempt {
                    identity: who,
                    wrong_at_ms: vec![T0 - 50],
                    last_wrong_at_ms: T0 - 50,
                },
            );
            put(
                &mut rows,
                "world_move",
                &s.moves,
                &WorldMove {
                    identity: who,
                    moved_at_ms: T0 - 70,
                },
            );
            put(
                &mut rows,
                "player_formation",
                &s.formation,
                &PlayerFormation {
                    owner_identity: who,
                    monster_ids: vec![100 + k],
                },
            );
            rows
        }

        /// Every table the sweep reaches holding no row of `who`'s: the call answers `Ok`;
        /// every table outside [`SWEPT`], [`HOUSEKEEPING`] and `leaderboard_top` holds what it
        /// held; the link tables hold exactly `want`; no row of the character tables stays,
        /// its profile row included; and of the ladder seats only `who`'s goes.
        fn assert_swept(
            fx: &Fixture,
            w: &W<'_>,
            chars: &Chars<'_>,
            s: &S<'_>,
            who: Identity,
            want: Links,
            label: &str,
        ) {
            let seats_left: Vec<Vec<u8>> = encs(
                &s.ladder
                    .rows()
                    .into_iter()
                    .filter(|r| r.identity != who)
                    .collect::<Vec<_>>(),
            );
            let skip: Vec<&str> = SWEPT
                .iter()
                .chain(HOUSEKEEPING.iter())
                .copied()
                .chain(["leaderboard_top"])
                .collect();
            fx.reset_writes();
            let before = all(fx, w, s);
            assert_eq!(unbind(fx, who, BIND_AT), Ok(()), "{label}: the unbind");
            assert_eq!(
                rows_of(&but(&all(fx, w, s), &skip)),
                rows_of(&but(&before, &skip)),
                "{label}: every other table as it was"
            );
            assert_eq!(
                links(w),
                want,
                "{label}: its account row, re-check, admission row, binding, nonce and listed \
                 handle go; every other stays"
            );
            for (table, rows) in chars.tables() {
                assert_eq!(
                    rows,
                    Vec::<Vec<u8>>::new(),
                    "{label}: `{table}` after the unbind holds no row"
                );
            }
            assert_eq!(
                encs(&s.ladder.rows()),
                seats_left,
                "{label}: its seat on the ladder goes; every other stays"
            );
        }

        /// `act` answers exactly `want`, and every registered table holds what it held, with
        /// no write call.
        fn assert_untouched(
            fx: &Fixture,
            w: &W<'_>,
            s: &S<'_>,
            want: Result<(), String>,
            label: &str,
            act: impl FnOnce() -> Result<(), String>,
        ) {
            fx.reset_writes();
            let before = all(fx, w, s);
            assert_eq!(act(), want, "{label}");
            assert_eq!(
                all(fx, w, s),
                before,
                "{label}: every table as seeded, and no write call"
            );
        }

        /// The `test` build's profile: it names an account service.
        fn check_profile() -> BuildProfile {
            build_profile(BuildFeatures {
                official: false,
                world: false,
                dev_issuers: false,
                open_join: true,
                dev_reducers: false,
                load_test_zones: false,
            })
        }

        /// `who` checks [`TICKET`] in at `ms`; the service answers [`HANDLE`], entitled, under
        /// [`WORLD`].
        fn check_in(fx: &Fixture, who: Identity, ms: i64) -> Result<bool, String> {
            let profile = check_profile();
            assert!(
                profile.world_check_url.is_some(),
                "fixture: the build names an account service"
            );
            let mut http = HttpQueue::new();
            http.push(HttpAnswer::status(
                200,
                serde_json::json!({ "handle": HANDLE, "entitled": true, "name": WORLD })
                    .to_string(),
            ));
            fx.run_procedure(Caller::Sender(who), at(ms), &mut http, |ctx| {
                crate::account_checks::check_account_under(ctx, &profile, TICKET)
            })
        }

        /// The fresh row a check-in at [`CHECK_AT`] stores for `who` under [`HANDLE`].
        fn fresh_row(who: Identity) -> WorldAccount {
            WorldAccount {
                handle: HANDLE.to_string(),
                identity: who,
                entitled: true,
                checked_at_ms: CHECK_AT,
                is_host: false,
            }
        }

        /// `who` joins with the starter kit the content cache holds, over its connection.
        fn join_kit(fx: &Fixture, who: Identity, ms: i64) -> Result<(), String> {
            call(fx, who, ms, |ctx| {
                crate::movement::join_with_kit(
                    ctx,
                    "Ada".to_string(),
                    crate::content_cache::cached_starter_kit(),
                )
            })
        }

        fn monsters_of(s: &S<'_>, who: Identity) -> usize {
            s.monster
                .rows()
                .iter()
                .filter(|m| m.owner_identity == who)
                .count()
        }

        /// Every `log` record of this test process. One logger per process: nextest runs each
        /// test in its own.
        struct SweepLogSink(std::sync::Mutex<Vec<String>>);

        impl log::Log for SweepLogSink {
            fn enabled(&self, _: &log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, record: &log::Record<'_>) {
                self.0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(record.args().to_string());
            }
            fn flush(&self) {}
        }

        static SWEEP_LOGS: SweepLogSink = SweepLogSink(std::sync::Mutex::new(Vec::new()));

        /// How many captured lines carry the event `evt`.
        fn lines_of(evt: &str) -> usize {
            let tag = format!("\"evt\":\"{evt}\"");
            SWEEP_LOGS
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|line| line.contains(&tag))
                .count()
        }

        // --- The sweep and its answer -------------------------------------------------------

        /// Under `Open`, alice (her link rows, a listed handle, an account row) and bob each
        /// hold a row in every table the sweep deletes from, a profile and a seat on the
        /// ladder; alice fought bob in a finished battle and bob fought a third identity in
        /// another. Alice's unbind answers `Ok`, and every table then holds exactly what it
        /// held less alice's rows: her profile row and her seat go, her side of the shared
        /// battle and its summary names the tombstone identity, that battle's tactical rows
        /// go, and bob's rows, his profile and seat among them, are byte for byte as they were.
        ///
        /// kills: a refusal for a character owner; any delegate of the sweep left out; a
        /// delete keyed on the wrong identity; the player row kept; the profile kept, under
        /// the tombstone name or with its standing zeroed; the seat kept; the shared battle's
        /// anchor deleted, or both its sides tombstoned; a write to the account table's rows.
        #[test]
        fn the_unbind_of_a_character_owner_erases_its_rows_from_every_table_and_nothing_else_wr261211d_1(
        ) {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&active_account(alice()));
            w.account.seed(&active_account(bob()));
            let mut gone = alice_links();
            gone.extend(populate(&w, &s, alice(), 1, carol()));
            let _ = populate(&w, &s, bob(), 2, peer());
            let mine = seed_profile(&s, alice(), 1);
            let _ = seed_profile(&s, bob(), 2);
            gone.push(("profile", enc(&mine)));
            gone.push((
                "leaderboard_top",
                enc(&LeaderboardTop { identity: alice() }),
            ));
            let (anchor, summary, battle) = seed_battle(&s, SHARED_BATTLE, alice(), bob());
            gone.extend(battle);
            let _ = seed_battle(&s, BOB_BATTLE, bob(), peer());
            let swapped: Vec<Swapped> = vec![
                ("battle", enc(&anchor), enc(&tombstoned(anchor, alice()))),
                (
                    "battle_summary",
                    enc(&summary),
                    enc(&tombstoned_summary(summary, alice())),
                ),
            ];
            for table in CALLER_TABLES {
                assert!(
                    gone.iter().any(|(t, _)| t == table),
                    "fixture: alice holds a `{table}` row"
                );
            }
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            let want = expected(&before, &gone, &swapped);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            for ((table, got), (_, wanted)) in rows_of(&all(&fx, &w, &s)).into_iter().zip(want) {
                if HOUSEKEEPING.contains(&table) {
                    continue;
                }
                assert_eq!(
                    got, wanted,
                    "`{table}`: alice's rows go, her anonymized rows are rewritten, every \
                     other row stays"
                );
            }
        }

        /// Under every rule, a caller (alice or bob) holding an account row, a re-check, an
        /// admission row, a binding, a nonce and a listed handle, owning a character of
        /// either shape, unbinds: `Ok`; all of those go, its character rows go, every other
        /// table holds what it held, and it owns no character afterwards.
        ///
        /// kills: the sweep for one shape or one handle only; the listed handle kept under a
        /// rule; the admission row kept; a link row of the other identity erased.
        #[test]
        fn a_character_owners_unbind_sweeps_it_under_every_rule_whichever_its_handle_wr261211d_1() {
            for rule in RULES {
                for shape in SHAPES {
                    for (who, other) in [(alice(), bob()), (bob(), alice())] {
                        let label = format!("{rule:?}, {shape:?}, {who:?}");
                        let fx = fixture();
                        let (w, chars, s) = sweep_world(&fx, rule);
                        give_character(&fx, &chars, who, shape);
                        assert_swept(&fx, &w, &chars, &s, who, links_of(&[other]), &label);
                        assert!(!owns(&fx, who), "{label}: it owns no character afterwards");
                    }
                }
            }
        }

        /// For each source of game data alone (a profile row comes with its seat), the
        /// caller's unbind answers `Ok` and leaves no row of that source and no seat, and the
        /// caller owns no character afterwards.
        ///
        /// kills: the sweep narrowed to some of the sources `owns_character` counts; the
        /// profile kept, under the tombstone name, under its own name or with its standing
        /// zeroed; the seat kept.
        #[test]
        fn each_source_of_game_data_alone_is_swept_by_the_unbind_wr261211d_1() {
            for source in GAME_DATA {
                let label = format!("{source:?}");
                let fx = fixture();
                let (w, chars, s) = sweep_world(&fx, WorldAccessRule::Password);
                give_character(&fx, &chars, alice(), source);
                if matches!(source, Source::Profile) {
                    s.ladder.seed(&LeaderboardTop { identity: alice() });
                }
                assert_swept(&fx, &w, &chars, &s, alice(), links_of(&[bob()]), &label);
                assert!(
                    !owns(&fx, alice()),
                    "{label}: it owns no character afterwards"
                );
            }
        }

        /// Under every rule, the world's owner, holding an account row (host-marked or not), a
        /// re-check, a binding, a nonce, an admission row and a listed handle and owning a
        /// character of either shape, unbinds: `Ok`; its handle leaves the list, its row goes
        /// with the host mark, and alice's and bob's links stay.
        ///
        /// kills: the world's owner exempted from the sweep; its listed handle kept; a
        /// host-marked row kept.
        #[test]
        fn the_owners_own_unbind_as_a_character_owner_sweeps_it_wr261211d_1() {
            for rule in RULES {
                for shape in SHAPES {
                    for is_host in [false, true] {
                        let label = format!("{rule:?}, {shape:?}, host {is_host}");
                        let fx = fixture();
                        let (w, chars, s) = sweep_world(&fx, rule);
                        let row = WorldAccount {
                            is_host,
                            ..owner_row()
                        };
                        seed_owner(&fx, &w, &chars, &row, shape);
                        assert_swept(
                            &fx,
                            &w,
                            &chars,
                            &s,
                            owner(),
                            links_of(&[alice(), bob()]),
                            &label,
                        );
                    }
                }
            }
        }

        /// Under every rule, a character owner holding a binding, a nonce and an admission row
        /// and no account row unbinds: `Ok`; its character rows, binding, nonce and admission
        /// row go, and the list is not written.
        ///
        /// kills: the sweep decided on the account row; the admission row kept; the list
        /// written for an identity with no account row.
        #[test]
        fn a_character_owner_holding_only_a_binding_is_swept_too_wr261211d_1() {
            for rule in RULES {
                for shape in SHAPES {
                    let label = format!("{rule:?}, {shape:?}");
                    let fx = fixture();
                    let (w, chars, s) = sweep_world(&fx, rule);
                    assert_eq!(
                        w.accounts.remove(alice()),
                        1,
                        "fixture: alice holds no account row"
                    );
                    assert_eq!(
                        w.rechecks.remove(alice()),
                        1,
                        "fixture: alice holds no re-check"
                    );
                    give_character(&fx, &chars, alice(), shape);
                    let (accounts, rechecks, holders, bound, issued, _) = links_of(&[bob()]);
                    let want = (
                        accounts,
                        rechecks,
                        holders,
                        bound,
                        issued,
                        sorted(strings(&[HANDLE, OTHER_HANDLE])),
                    );
                    assert_swept(&fx, &w, &chars, &s, alice(), want, &label);
                    assert_eq!(
                        fx.writes_to("world_allowlist"),
                        0,
                        "{label}: no write call on world_allowlist"
                    );
                }
            }
        }

        /// A caller holding a player row and a profile row with a standing and a seat unbinds
        /// while bob holds a profile and a seat: alice has no profile row (none tombstoned,
        /// none zeroed) and no seat, and owns no character; bob's profile row and seat stay
        /// byte for byte.
        ///
        /// kills: the profile kept under the tombstone name; the standing zeroed instead of
        /// the row deleted; the seat kept; bob's row or seat deleted with hers.
        #[test]
        fn a_held_profile_is_deleted_by_the_unbind_and_the_caller_owns_no_character_wr261211d_1() {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            give_character(&fx, &chars, alice(), Source::Profile);
            s.ladder.seed(&LeaderboardTop { identity: alice() });
            let bobs = seed_profile(&s, bob(), 2);
            assert_eq!(
                s.profile.rows().len(),
                2,
                "fixture: alice and bob each hold a profile row"
            );
            assert_eq!(
                encs(&s.ladder.rows()),
                encs(&[
                    LeaderboardTop { identity: alice() },
                    LeaderboardTop { identity: bob() }
                ]),
                "fixture: alice and bob each hold a seat"
            );
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                encs(&s.profile.rows()),
                vec![enc(&bobs)],
                "alice holds no profile row; bob's stays byte for byte"
            );
            assert_eq!(
                encs(&s.ladder.rows()),
                vec![enc(&LeaderboardTop { identity: bob() })],
                "alice holds no seat; bob's stays"
            );
            assert!(!owns(&fx, alice()), "alice owns no character");
        }

        /// A finished PvP battle naming the caller (side A) and bob (side B): after the unbind
        /// the anchor names the tombstone identity on the caller's side and bob on his, the
        /// battle's tactical rows are gone, and bob's battle with a third identity is
        /// untouched.
        ///
        /// kills: the anchor deleted; both sides tombstoned, or neither; the tactical rows
        /// left; another battle's rows erased.
        #[test]
        fn the_callers_side_of_a_finished_battle_becomes_the_tombstone_and_its_tactical_rows_go_wr261211d_1(
        ) {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            let (anchor, _, _) = seed_battle(&s, SHARED_BATTLE, alice(), bob());
            let _ = seed_battle(&s, BOB_BATTLE, bob(), peer());
            for (table, rows) in battle_rows(&s, SHARED_BATTLE) {
                if table != "battle_wild_unit" {
                    assert!(
                        !rows.is_empty(),
                        "fixture: the shared battle has `{table}` rows"
                    );
                }
            }
            let want = Battle {
                player_identity: crate::TOMBSTONE_IDENTITY,
                ..anchor
            };
            let others = battle_rows(&s, BOB_BATTLE);
            let other_anchor: Vec<Vec<u8>> = encs(
                &s.battle
                    .rows()
                    .into_iter()
                    .filter(|b| b.battle_id == BOB_BATTLE)
                    .collect::<Vec<_>>(),
            );
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            let anchors = |id: u64| -> Vec<Vec<u8>> {
                encs(
                    &s.battle
                        .rows()
                        .into_iter()
                        .filter(|b| b.battle_id == id)
                        .collect::<Vec<_>>(),
                )
            };
            assert_eq!(
                anchors(SHARED_BATTLE),
                vec![enc(&want)],
                "the anchor names the tombstone on alice's side and bob on his"
            );
            for (table, rows) in battle_rows(&s, SHARED_BATTLE) {
                assert!(rows.is_empty(), "the shared battle's `{table}` rows go");
            }
            assert_eq!(
                battle_rows(&s, BOB_BATTLE),
                others,
                "bob's other battle keeps every tactical row"
            );
            assert_eq!(
                anchors(BOB_BATTLE),
                other_anchor,
                "bob's other anchor stays"
            );
        }

        /// The unbind of a character owner holding an account record makes no write call on
        /// the `account` table, which holds its row unchanged, and logs no
        /// `account_deletion_cascade` line, while the sink does capture this process's lines.
        ///
        /// kills: the terminal stamp written by the unbind; the cascade's log line written by
        /// the unbind.
        #[test]
        fn the_unbind_writes_no_account_row_and_logs_no_cascade_line_wr261211d_1() {
            log::set_logger(&SWEEP_LOGS)
                .expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let fx = fixture();
            let (w, chars, _s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&active_account(alice()));
            give_character(&fx, &chars, alice(), Source::Player);
            crate::observability::mr_log("sweep_probe", "\"probe\":1");
            assert_eq!(
                lines_of("sweep_probe"),
                1,
                "fixture: the sink captures this process's lines"
            );
            let account_before = encs(&w.account.rows());
            fx.reset_writes();
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(fx.writes_to("account"), 0, "no write call on account");
            assert_eq!(
                encs(&w.account.rows()),
                account_before,
                "the account row as it stood"
            );
            assert_eq!(
                lines_of("account_deletion_cascade"),
                0,
                "no account_deletion_cascade line"
            );
        }

        /// A second unbind right after the sweep answers `Ok` and makes no write call on any
        /// table.
        ///
        /// kills: a no-op write on the second call (a delete of an absent row, an unchanged
        /// update).
        #[test]
        fn a_second_unbind_after_the_sweep_writes_nothing_wr261211d_1() {
            let fx = fixture();
            let (w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the first unbind");
            assert_untouched(&fx, &w, &s, Ok(()), "the second unbind", || {
                unbind(&fx, alice(), BIND_AT + 1)
            });
        }

        /// An identity whose character moved away (it holds a `world_move` row, a binding and
        /// a nonce, no account row, no character) unbinds: `Ok`; its binding and nonce go and
        /// its `world_move` row stays, with no write call on `world_move`.
        ///
        /// kills: the sweep run for an identity that owns no character; the `world_move` row
        /// erased by the unbind of an identity without a character.
        #[test]
        fn a_moved_away_identity_keeps_its_world_move_row_through_the_unbind_wr261211d_1() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(
                w.accounts.remove(alice()),
                1,
                "fixture: alice holds no account row"
            );
            assert_eq!(
                w.rechecks.remove(alice()),
                1,
                "fixture: alice holds no re-check"
            );
            s.moves.seed(&WorldMove {
                identity: alice(),
                moved_at_ms: T0 - 3_000,
            });
            s.moves.seed(&WorldMove {
                identity: bob(),
                moved_at_ms: T0 - 4_000,
            });
            assert!(!owns(&fx, alice()), "fixture: alice owns no character");
            let moves_before = encs(&s.moves.rows());
            fx.reset_writes();
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                encs(&s.moves.rows()),
                moves_before,
                "every world_move row stays"
            );
            assert_eq!(fx.writes_to("world_move"), 0, "no write call on world_move");
            assert_eq!(bindings(&w), vec![bob_binding()], "alice's binding goes");
            assert_eq!(nonces(&w), vec![bob_nonce()], "alice's nonce goes");
        }

        // --- The account comes back as a new account ----------------------------------------

        /// Alice joins (a player row, a starter monster), unbinds, and the account then checks
        /// in from carol: a fresh row for carol, no `world_move` row written, no character
        /// moved; carol's join grants one starter, so the account owns one character with one
        /// monster, carol's.
        ///
        /// kills: a sweep that leaves the handle's row (the check-in would move a character);
        /// a starter withheld from the fresh account, or a second character kept on alice.
        #[test]
        fn after_the_unbind_the_account_checks_in_from_another_identity_and_joins_once_wr261211d_2()
        {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            assert_eq!(monsters_of(&s, alice()), 1, "fixture: alice's starter");
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            assert_eq!(
                check_in(&fx, carol(), CHECK_AT),
                Ok(true),
                "carol checks in"
            );
            assert_eq!(
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&[bob_row(), fresh_row(carol())])),
                "a fresh row for carol under the handle"
            );
            assert_eq!(
                fx.writes_to("world_move"),
                0,
                "no world_move row is written"
            );
            let stored = ["world_account", "world_check_budget"];
            assert_eq!(
                rows_of(&but(&all(&fx, &w, &s), &stored)),
                rows_of(&but(&before, &stored)),
                "no character moves"
            );
            assert_eq!(join_kit(&fx, carol(), CHECK_AT + 1), Ok(()), "carol joins");
            assert_eq!(
                (monsters_of(&s, alice()), monsters_of(&s, carol())),
                (0, 1),
                "the account holds exactly 1 monster, carol's starter"
            );
            assert_eq!(
                (owns(&fx, alice()), owns(&fx, carol())),
                (false, true),
                "exactly one identity owns a character under the handle"
            );
        }

        /// Alice joins, unbinds and, over the same connection with no disconnect, checks the
        /// account in again herself: a fresh row, no `world_move` row written, no character
        /// moved; her join grants one starter, so she owns exactly 1 monster.
        ///
        /// kills: the player row kept by the unbind (the join answers `already joined`); the
        /// starter marker kept (the join grants no starter); a check-in refused for the
        /// identity that unbound.
        #[test]
        fn after_the_unbind_the_same_identity_checks_in_again_and_joins_once_wr261211d_2() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            assert!(
                s.player.rows().iter().any(|p| p.identity == alice()),
                "fixture: alice holds a player row"
            );
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            assert_eq!(
                check_in(&fx, alice(), CHECK_AT),
                Ok(true),
                "alice checks in"
            );
            assert_eq!(
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&[bob_row(), fresh_row(alice())])),
                "a fresh row for alice under the handle"
            );
            assert_eq!(
                fx.writes_to("world_move"),
                0,
                "no world_move row is written"
            );
            let stored = ["world_account", "world_check_budget"];
            assert_eq!(
                rows_of(&but(&all(&fx, &w, &s), &stored)),
                rows_of(&but(&before, &stored)),
                "no character moves"
            );
            assert_eq!(join_kit(&fx, alice(), CHECK_AT + 1), Ok(()), "alice joins");
            assert_eq!(monsters_of(&s, alice()), 1, "alice holds exactly 1 monster");
            assert!(owns(&fx, alice()), "alice owns the new character");
        }

        /// Alice holds a profile row and a player row and unbinds. The account checks in from
        /// carol, alice then holds a new character (a player row), and checks in under the
        /// same handle: refused with the caller-owns-a-character reason, and no table but the
        /// redeem budget sees a write.
        ///
        /// kills: the move path taken onto an identity that owns a character.
        #[test]
        fn a_caller_holding_a_new_character_is_refused_the_handle_another_identity_took_wr261211d_2(
        ) {
            let fx = fixture();
            let (w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            give_character(&fx, &chars, alice(), Source::Profile);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                check_in(&fx, carol(), CHECK_AT),
                Ok(true),
                "carol checks in"
            );
            give_character(&fx, &chars, alice(), Source::Player);
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            assert_eq!(
                check_in(&fx, alice(), CHECK_AT + 1),
                Err(REJECT_CALLER_OWNS_CHARACTER.to_string()),
                "alice's check-in under the handle carol holds"
            );
            let budget = ["world_check_budget"];
            assert_eq!(
                but(&all(&fx, &w, &s), &budget),
                but(&before, &budget),
                "every table but the redeem budget as it was, with no write call"
            );
        }

        // --- Refusals ahead of the sweep ----------------------------------------------------

        /// Alice, holding every link row and a row in every table the sweep deletes from, is
        /// the player of an ongoing battle: refused with no write; once the battle row goes
        /// her unbind answers `Ok`.
        ///
        /// kills: the busy check missing, or placed after the sweep; the player arm of the
        /// battle check dropped.
        #[test]
        fn an_ongoing_battle_as_player_refuses_the_unbind_with_no_write_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, alice(), 1, carol());
            s.battle.seed(&battle_row(
                3_001,
                alice(),
                bob(),
                game_core::BattleOutcome::Ongoing,
            ));
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_UNBIND_NOT_NOW.to_string()),
                "an ongoing battle as player",
                || unbind(&fx, alice(), BIND_AT),
            );
            assert_eq!(s.battle.remove(alice()), 1, "the battle row goes");
            assert_eq!(
                unbind(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "then the unbind runs"
            );
        }

        /// The same as the opponent of an ongoing battle.
        ///
        /// kills: the opponent arm of the battle check dropped.
        #[test]
        fn an_ongoing_battle_as_opponent_refuses_the_unbind_with_no_write_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, alice(), 1, carol());
            s.battle.seed(&battle_row(
                3_002,
                bob(),
                alice(),
                game_core::BattleOutcome::Ongoing,
            ));
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_UNBIND_NOT_NOW.to_string()),
                "an ongoing battle as opponent",
                || unbind(&fx, alice(), BIND_AT),
            );
            assert_eq!(s.battle.remove(bob()), 1, "the battle row goes");
            assert_eq!(
                unbind(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "then the unbind runs"
            );
        }

        /// The same with a trade offer alice sent.
        ///
        /// kills: the initiator arm of the offer check dropped.
        #[test]
        fn a_trade_offer_the_caller_sent_refuses_the_unbind_with_no_write_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, alice(), 1, carol());
            s.trade.seed(&trade_row(4_001, alice(), bob()));
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_UNBIND_NOT_NOW.to_string()),
                "a trade offer alice sent",
                || unbind(&fx, alice(), BIND_AT),
            );
            assert_eq!(s.trade.remove(alice()), 1, "the offer goes");
            assert_eq!(
                unbind(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "then the unbind runs"
            );
        }

        /// The same with a trade offer addressed to alice.
        ///
        /// kills: the counterparty arm of the offer check dropped.
        #[test]
        fn a_trade_offer_to_the_caller_refuses_the_unbind_with_no_write_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, alice(), 1, carol());
            s.trade.seed(&trade_row(4_002, bob(), alice()));
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_UNBIND_NOT_NOW.to_string()),
                "a trade offer to alice",
                || unbind(&fx, alice(), BIND_AT),
            );
            assert_eq!(s.trade.remove(bob()), 1, "the offer goes");
            assert_eq!(
                unbind(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "then the unbind runs"
            );
        }

        /// The same with a trade session naming alice, as opener and as partner.
        ///
        /// kills: either arm of the session check dropped.
        #[test]
        fn a_trade_session_naming_the_caller_refuses_the_unbind_with_no_write_wr261211d_3() {
            for (label, opener, partner) in [
                ("alice opened the session", alice(), bob()),
                ("alice is the session's partner", bob(), alice()),
            ] {
                let fx = fixture();
                let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
                let _ = populate(&w, &s, alice(), 1, carol());
                s.trade_session.seed(&session_row(5_001, opener, partner));
                assert_untouched(
                    &fx,
                    &w,
                    &s,
                    Err(REJECT_UNBIND_NOT_NOW.to_string()),
                    label,
                    || unbind(&fx, alice(), BIND_AT),
                );
                assert_eq!(
                    s.trade_session.remove(5_001),
                    1,
                    "{label}: the session goes"
                );
                assert_eq!(
                    unbind(&fx, alice(), BIND_AT + 1),
                    Ok(()),
                    "{label}: then the unbind runs"
                );
            }
        }

        /// A character owner both pending deletion and in an ongoing battle gets the deletion
        /// gate's reason, with no write.
        ///
        /// kills: the busy check placed ahead of the deletion gate.
        #[test]
        fn pending_deletion_is_answered_ahead_of_the_battle_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&deleting_account(alice()));
            let _ = populate(&w, &s, alice(), 1, carol());
            s.battle.seed(&battle_row(
                3_003,
                alice(),
                bob(),
                game_core::BattleOutcome::Ongoing,
            ));
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_DELETION_GATED.to_string()),
                "pending deletion and in a battle",
                || unbind(&fx, alice(), BIND_AT),
            );
        }

        /// A character owner in an ongoing battle that holds neither an account row nor a
        /// binding unbinds: `Ok`, with no write.
        ///
        /// kills: the busy check placed ahead of the answer for a caller that holds nothing.
        #[test]
        fn a_caller_holding_no_link_in_a_battle_unbinds_with_no_write_wr261211d_3() {
            let fx = fixture();
            let (w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(
                w.accounts.remove(alice()),
                1,
                "fixture: alice holds no account row"
            );
            assert_eq!(
                w.rechecks.remove(alice()),
                1,
                "fixture: alice holds no re-check"
            );
            assert_eq!(
                w.binding.remove(alice()),
                1,
                "fixture: alice holds no binding"
            );
            give_character(&fx, &chars, alice(), Source::Player);
            s.battle.seed(&battle_row(
                3_004,
                alice(),
                bob(),
                game_core::BattleOutcome::Ongoing,
            ));
            assert_untouched(
                &fx,
                &w,
                &s,
                Ok(()),
                "no account row, no binding, in a battle",
                || unbind(&fx, alice(), BIND_AT),
            );
        }

        /// A caller holding its links and no character, in a trade, is refused the same way;
        /// once the offer goes its unbind answers `Ok`.
        ///
        /// kills: the busy check placed after the ownership test (only a character owner
        /// refused).
        #[test]
        fn a_linked_caller_with_no_character_in_a_trade_is_refused_wr261211d_3() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            s.trade.seed(&trade_row(4_003, alice(), bob()));
            assert!(!owns(&fx, alice()), "fixture: alice owns no character");
            assert_untouched(
                &fx,
                &w,
                &s,
                Err(REJECT_UNBIND_NOT_NOW.to_string()),
                "a linked caller with no character, in a trade",
                || unbind(&fx, alice(), BIND_AT),
            );
            assert_eq!(s.trade.remove(alice()), 1, "the offer goes");
            assert_eq!(
                unbind(&fx, alice(), BIND_AT + 1),
                Ok(()),
                "then the unbind runs"
            );
        }

        /// The refusal's text.
        #[test]
        fn the_unbind_refusal_for_a_battle_or_a_trade_reads_as_specified_wr261211d_3() {
            assert_eq!(
                REJECT_UNBIND_NOT_NOW,
                "this identity is in a battle or a trade; unlink when it ends"
            );
        }

        // --- What the account row says does not decide the sweep ------------------------------

        /// Thirty days: a row checked this long before [`BIND_AT`] is far past the age at which
        /// a connection arms its re-check.
        const MONTH_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

        /// Whatever alice's account row says (entitled or not, checked a month ago or seconds
        /// ago, its re-check armed or not), and whether or not she also holds a binding and a
        /// nonce, her unbind as a character owner of either shape answers `Ok` and erases her
        /// account row, re-check, admission row, binding and nonce if any, listed handle and
        /// character rows, so she owns no character afterwards; bob, owning a character of the
        /// same shape, keeps every row byte for byte, and every other table holds what it held.
        ///
        /// kills: the sweep run only for an entitled row (`owns_character && row.entitled`, an
        /// unentitled owner keeps its character rows); the sweep decided on the row's age or on
        /// an armed re-check; the sweep run only for a caller that also holds a binding (a
        /// checked-in owner with no binding keeps its character rows); `forget_account` run for
        /// a character owner under any of those rows.
        #[test]
        fn the_unbind_sweeps_a_character_owner_whatever_its_account_row_says_wr261211d_1() {
            for shape in SHAPES {
                for entitled in [false, true] {
                    for checked_at_ms in [BIND_AT - MONTH_MS, T0 - 9_000] {
                        for armed in [false, true] {
                            for bound in [true, false] {
                                sweeps_whatever_the_row_says(
                                    shape,
                                    entitled,
                                    checked_at_ms,
                                    armed,
                                    bound,
                                );
                            }
                        }
                    }
                }
            }
        }

        /// One combination of the test above, on its own fixture: alice's account row replaced by one that says `entitled` and
        /// `checked_at_ms`, her re-check kept only when `armed`, her binding and nonce kept only
        /// when `bound`.
        fn sweeps_whatever_the_row_says(
            shape: Source,
            entitled: bool,
            checked_at_ms: i64,
            armed: bool,
            bound: bool,
        ) {
            let label = format!(
                "{shape:?}, entitled {entitled}, checked at {checked_at_ms}, \
                 re-check armed {armed}, bound {bound}"
            );
            let fx = fixture();
            let (w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(
                w.accounts.remove(alice()),
                1,
                "{label}: fixture: alice's row is replaced"
            );
            let row = account_row(alice(), HANDLE, entitled, checked_at_ms);
            w.accounts.seed(&row);
            if !armed {
                assert_eq!(
                    w.rechecks.remove(alice()),
                    1,
                    "{label}: fixture: alice's re-check is disarmed"
                );
            }
            if !bound {
                assert_eq!(
                    w.binding.remove(alice()),
                    1,
                    "{label}: fixture: alice's binding is removed"
                );
                assert_eq!(
                    w.nonce.remove(alice()),
                    1,
                    "{label}: fixture: alice's nonce is removed"
                );
            }
            give_character(&fx, &chars, bob(), shape);
            let bobs = chars.tables();
            give_character(&fx, &chars, alice(), shape);
            assert_eq!(
                w.accounts
                    .rows()
                    .iter()
                    .filter(|r| r.identity == alice())
                    .map(enc)
                    .collect::<Vec<_>>(),
                vec![enc(&row)],
                "{label}: fixture: alice's account row as seeded"
            );
            assert_eq!(
                w.rechecks.rows().iter().any(|r| r.identity == alice()),
                armed,
                "{label}: fixture: alice's re-check armed as seeded"
            );
            let alice_bytes = alice().to_byte_array();
            assert_eq!(
                bindings(&w).iter().any(|b| b.0 == alice_bytes),
                bound,
                "{label}: fixture: alice holds a binding exactly when bound"
            );
            assert_eq!(
                nonces(&w).iter().any(|n| n.0 == alice_bytes),
                bound,
                "{label}: fixture: alice holds a nonce exactly when bound"
            );
            assert!(
                bindings(&w).contains(&bob_binding()) && nonces(&w).contains(&bob_nonce()),
                "{label}: fixture: bob holds his binding and nonce"
            );
            assert!(
                owns(&fx, alice()),
                "{label}: fixture: alice owns a character"
            );
            let skip: Vec<&str> = SWEPT.iter().chain(HOUSEKEEPING.iter()).copied().collect();
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "{label}: the unbind");
            assert_eq!(
                links(&w),
                links_of(&[bob()]),
                "{label}: alice's account row, re-check, admission row, binding, nonce and \
                 listed handle go; bob's stay byte for byte"
            );
            assert_eq!(
                chars.tables(),
                bobs,
                "{label}: alice's character rows go; bob's stay byte for byte"
            );
            assert_eq!(
                rows_of(&but(&all(&fx, &w, &s), &skip)),
                rows_of(&but(&before, &skip)),
                "{label}: every other table as it was"
            );
            assert!(
                !owns(&fx, alice()),
                "{label}: alice owns no character afterwards"
            );
            assert!(owns(&fx, bob()), "{label}: bob still owns his");
        }

        /// Alice joins (one starter) and holds an account row and no binding or nonce. She
        /// unbinds, checks the account in again and joins (one starter), then unbinds a second
        /// time; carol then checks the same handle in and joins. At the end carol alone owns a
        /// character under the handle, the account holds exactly 1 monster, no `world_move` row
        /// exists, and alice holds no row in any table the sweep deletes from.
        ///
        /// kills: the sweep run only for a caller that also holds a binding (a checked-in owner
        /// keeps its character through either unbind, and carol's join starts a second one);
        /// the second unbind of the same identity not sweeping; a check-in that moves a
        /// character instead of storing a fresh row.
        #[test]
        fn a_checked_in_owner_unbinds_rejoins_and_unbinds_and_the_handle_starts_once_wr261211d_2() {
            const REJOIN_AT: i64 = CHECK_AT + 1;
            const SECOND_UNBIND_AT: i64 = CHECK_AT + 2;
            const CAROL_AT: i64 = CHECK_AT + 3;
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert!(s.moves.rows().is_empty(), "fixture: no world_move row");
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            assert_eq!(monsters_of(&s, alice()), 1, "fixture: alice's starter");
            assert_eq!(
                w.binding.remove(alice()),
                1,
                "fixture: alice's binding is removed"
            );
            assert_eq!(
                w.nonce.remove(alice()),
                1,
                "fixture: alice's nonce is removed"
            );
            assert_eq!(
                (bindings(&w), nonces(&w)),
                (vec![bob_binding()], vec![bob_nonce()]),
                "fixture: alice holds no binding or nonce"
            );
            assert!(
                w.accounts.rows().iter().any(|r| r.identity == alice()),
                "fixture: alice holds an account row"
            );
            let mut entities: Vec<_> = s
                .player
                .rows()
                .iter()
                .filter(|p| p.identity == alice())
                .map(|p| p.entity_id)
                .collect();
            assert_eq!(entities.len(), 1, "fixture: alice holds a player row");

            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the first unbind");
            assert!(
                !owns(&fx, alice()),
                "the first unbind leaves alice no character"
            );
            assert_eq!(
                monsters_of(&s, alice()),
                0,
                "the first unbind takes her starter"
            );

            assert_eq!(
                check_in(&fx, alice(), CHECK_AT),
                Ok(true),
                "alice checks in again"
            );
            assert_eq!(
                join_kit(&fx, alice(), REJOIN_AT),
                Ok(()),
                "alice joins again"
            );
            assert_eq!(
                monsters_of(&s, alice()),
                1,
                "alice's second join grants one starter"
            );
            assert_eq!(
                bindings(&w),
                vec![bob_binding()],
                "fixture: alice rejoined holding no binding"
            );
            assert!(
                w.accounts.rows().iter().any(|r| r.identity == alice()),
                "fixture: alice's check-in stored an account row"
            );
            entities.extend(
                s.player
                    .rows()
                    .iter()
                    .filter(|p| p.identity == alice())
                    .map(|p| p.entity_id),
            );
            assert_eq!(entities.len(), 2, "fixture: alice holds a player row again");

            assert_eq!(
                unbind(&fx, alice(), SECOND_UNBIND_AT),
                Ok(()),
                "the second unbind"
            );
            assert!(
                !owns(&fx, alice()),
                "the second unbind leaves alice no character"
            );
            assert_eq!(
                monsters_of(&s, alice()),
                0,
                "the second unbind takes her starter"
            );

            assert_eq!(
                check_in(&fx, carol(), CAROL_AT),
                Ok(true),
                "carol checks in"
            );
            assert_eq!(join_kit(&fx, carol(), CAROL_AT + 1), Ok(()), "carol joins");

            assert_eq!(
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&[
                    bob_row(),
                    WorldAccount {
                        checked_at_ms: CAROL_AT,
                        ..fresh_row(carol())
                    }
                ])),
                "the handle's one row is carol's"
            );
            assert_eq!(
                (owns(&fx, alice()), owns(&fx, carol())),
                (false, true),
                "exactly one identity owns a character under the handle"
            );
            assert_eq!(
                (monsters_of(&s, alice()), monsters_of(&s, carol())),
                (0, 1),
                "the account holds exactly 1 monster, carol's starter"
            );
            assert!(
                s.moves.rows().is_empty(),
                "no world_move row exists for anyone"
            );
            let alice_bytes = alice().to_byte_array();
            let names_alice = |r: &Vec<u8>| r.windows(alice_bytes.len()).any(|x| x == alice_bytes);
            for (table, rows, _) in all(&fx, &w, &s) {
                if CALLER_TABLES.contains(&table) {
                    assert!(
                        !rows.iter().any(names_alice),
                        "alice holds no `{table}` row"
                    );
                }
            }
            assert!(
                !s.character
                    .rows()
                    .iter()
                    .any(|c| entities.contains(&c.entity_id)),
                "no character row of alice's entities"
            );
            assert!(
                !s.intent
                    .rows()
                    .iter()
                    .any(|i| entities.contains(&i.entity_id)),
                "no move_intent row of alice's entities"
            );
        }

        // --- The reaper's count of purged export chunks ---------------------------------------

        /// `count` export chunks of one request of `who`'s, keyed from `first`.
        fn export_chunks(who: Identity, first: u64, count: u32) -> Vec<ExportBundle> {
            (0..count)
                .map(|i| ExportBundle {
                    chunk_id: first + u64::from(i),
                    owner_identity: who,
                    request_id: first,
                    table_name: "monster".to_string(),
                    chunk_index: i,
                    total_chunks: count,
                    payload_json: "{}".to_string(),
                    created_at_ms: T0 - 7,
                })
                .collect()
        }

        /// The export chunks `who` holds.
        fn chunks_of(s: &S<'_>, who: Identity) -> Vec<Vec<u8>> {
            encs(
                &s.export
                    .rows()
                    .into_iter()
                    .filter(|c| c.owner_identity == who)
                    .collect::<Vec<_>>(),
            )
        }

        /// Every captured `account_deletion_cascade` line, parsed.
        fn cascade_lines() -> Vec<serde_json::Value> {
            let tag = "\"evt\":\"account_deletion_cascade\"";
            SWEEP_LOGS
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|line| line.contains(tag))
                .map(|line| serde_json::from_str(line).expect("a cascade line is one JSON object"))
                .collect()
        }

        /// The real `account_deletion_reaper` runs as the scheduler at the grace end of the
        /// deletion [`deleting_account`] requests for `who`.
        fn reap(fx: &Fixture, who: Identity) {
            let requested = deleting_account(who)
                .deletion_requested_at_ms
                .expect("fixture: a pending deletion carries its request instant");
            let grace_end = crate::accounts::deletion_fire_at_ms(requested);
            let sched = AccountDeletionReaperSchedule {
                scheduled_id: 1,
                scheduled_at: spacetimedb::ScheduleAt::Time(at(grace_end)),
                account_identity: who,
            };
            assert_eq!(
                fx.run_as_at(
                    Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY),
                    at(grace_end),
                    |ctx| crate::accounts::account_deletion_reaper(ctx, sched)
                ),
                Ok(()),
                "the reaper runs the cascade"
            );
        }

        /// A subject pending deletion past its grace end holds 3 export chunks and bob holds
        /// 2; the reaper's one `account_deletion_cascade` line names the subject with
        /// `"export_bundle":3`, the subject's chunks are gone and bob's 2 stay byte for byte.
        /// This is a test of the reaper, placed here because this module owns the fixture that
        /// registers every table the shared sweep touches.
        ///
        /// kills: `erase_all` answering 0 or any constant; a count of the whole table, or of
        /// another identity's chunks; the reaper logging a count other than the purge's.
        #[test]
        fn the_reaper_logs_the_count_of_export_chunks_the_sweep_purged_wr261211d_4() {
            log::set_logger(&SWEEP_LOGS)
                .expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&deleting_account(alice()));
            w.account.seed(&active_account(bob()));
            for c in export_chunks(alice(), 1, 3) {
                s.export.seed(&c);
            }
            for c in export_chunks(bob(), 10, 2) {
                s.export.seed(&c);
            }
            assert_eq!(
                chunks_of(&s, alice()).len(),
                3,
                "fixture: alice holds 3 chunks"
            );
            let bobs = chunks_of(&s, bob());
            assert_eq!(bobs.len(), 2, "fixture: bob holds 2 chunks");
            assert!(cascade_lines().is_empty(), "fixture: no cascade line yet");
            reap(&fx, alice());
            let lines = cascade_lines();
            assert_eq!(lines.len(), 1, "one account_deletion_cascade line");
            assert_eq!(
                lines[0]["subject"].as_str(),
                Some(alice().to_string().as_str()),
                "the line names the subject"
            );
            assert_eq!(
                lines[0]["export_bundle"].as_u64(),
                Some(3),
                "the line carries the 3 chunks the sweep purged"
            );
            assert!(chunks_of(&s, alice()).is_empty(), "alice's chunks are gone");
            assert_eq!(
                chunks_of(&s, bob()),
                bobs,
                "bob's 2 chunks stay byte for byte"
            );
        }

        /// A subject pending deletion past its grace end that holds no export chunk, while bob
        /// holds 2: the reaper's one `account_deletion_cascade` line carries
        /// `"export_bundle":0`, and bob's chunks stay. This is a test of the reaper, placed here
        /// because this module owns the fixture that registers every table the shared sweep
        /// touches.
        ///
        /// kills: a constant non-zero count; a count of the whole table.
        #[test]
        fn the_reaper_logs_zero_export_chunks_for_a_subject_holding_none_wr261211d_4() {
            log::set_logger(&SWEEP_LOGS)
                .expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&deleting_account(alice()));
            w.account.seed(&active_account(bob()));
            for c in export_chunks(bob(), 10, 2) {
                s.export.seed(&c);
            }
            assert!(
                chunks_of(&s, alice()).is_empty(),
                "fixture: alice holds no chunk"
            );
            let bobs = chunks_of(&s, bob());
            assert_eq!(bobs.len(), 2, "fixture: bob holds 2 chunks");
            reap(&fx, alice());
            let lines = cascade_lines();
            assert_eq!(lines.len(), 1, "one account_deletion_cascade line");
            assert_eq!(
                lines[0]["subject"].as_str(),
                Some(alice().to_string().as_str()),
                "the line names the subject"
            );
            assert_eq!(
                lines[0]["export_bundle"].as_u64(),
                Some(0),
                "the line carries 0 chunks purged"
            );
            assert_eq!(
                chunks_of(&s, bob()),
                bobs,
                "bob's 2 chunks stay byte for byte"
            );
        }

        // --- The caller's socket closes after the unbind --------------------------------------

        /// Alice, holding a `player_session` row for her connection, joins over it (a `player`,
        /// a `character` and a `move_intent` row, a starter monster) and unbinds; bob holds a
        /// row in every table the sweep deletes from. Her socket then closes: `on_disconnect`
        /// returns and every registered table holds what it held, so no `last_position`, no
        /// `player` and no other row of hers is written and bob's rows stay byte for byte. She
        /// then checks the account in again and joins: exactly 1 monster is hers.
        ///
        /// kills: the `player` row, its `character` or `move_intent` row, or her
        /// `player_session` row kept by the unbind (the close would save a `last_position` and
        /// delete them); a close that writes for an identity the sweep left nothing; a rejoin
        /// refused, or granted no starter, after the close.
        #[test]
        fn the_callers_socket_closes_after_the_unbind_and_it_joins_again_wr261211d_1() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, bob(), 2, peer());
            w.session.seed(&PlayerSession {
                connection_id: ConnectionId::from_u128(conn_of(alice())),
                identity: alice(),
            });
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            let entity = s
                .player
                .rows()
                .into_iter()
                .find(|p| p.identity == alice())
                .map(|p| p.entity_id)
                .expect("fixture: alice holds a player row");
            assert!(
                s.character.rows().iter().any(|c| c.entity_id == entity),
                "fixture: alice holds a character row"
            );
            assert!(
                s.intent.rows().iter().any(|i| i.entity_id == entity),
                "fixture: alice holds a move_intent row"
            );
            assert_eq!(
                sessions_of(&w, alice()),
                vec![conn_of(alice())],
                "fixture: alice holds a player_session row for her connection"
            );
            assert_eq!(monsters_of(&s, alice()), 1, "fixture: alice's starter");
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            let before = all(&fx, &w, &s);
            call(&fx, alice(), BIND_AT + 1, crate::on_disconnect);
            assert_eq!(
                rows_of(&all(&fx, &w, &s)),
                rows_of(&before),
                "the close writes no row: every table as it was, bob's rows included"
            );
            assert!(
                !s.saved.rows().iter().any(|p| p.owner_identity == alice()),
                "alice holds no last_position row"
            );
            assert!(
                !s.player.rows().iter().any(|p| p.identity == alice()),
                "alice holds no player row"
            );
            assert_eq!(
                check_in(&fx, alice(), CHECK_AT),
                Ok(true),
                "alice checks in again"
            );
            assert_eq!(join_kit(&fx, alice(), CHECK_AT + 1), Ok(()), "alice joins");
            assert_eq!(monsters_of(&s, alice()), 1, "alice holds exactly 1 monster");
            assert!(owns(&fx, alice()), "alice owns the new character");
        }

        // --- The unbind deletes the caller's ladder entry ----------------------------------

        /// The `n`th of the identities that fill the ladder around the caller.
        fn ladder_entrant(n: u8) -> Identity {
            let mut bytes = [0x77; 32];
            bytes[31] = n;
            Identity::from_byte_array(bytes)
        }

        /// The profile row of [`ladder_entrant`] `n`: rating `1_200 + n`, so entrant 0 ranks
        /// lowest of them and every entrant ranks below [`profile_row`] 1 (rating 1 501).
        fn entrant_profile(n: u8) -> Profile {
            Profile {
                identity: ladder_entrant(n),
                name: format!("e{n}"),
                rating: 1_200 + i32::from(n),
                wins: 4,
                losses: 3,
            }
        }

        /// One arm of the test below, on its own fixture: alice (her link rows, or with
        /// `with_account_row` false her binding, nonce and admission row and no account row)
        /// and bob each hold a row in every table the sweep deletes from, a profile and a seat;
        /// alice fought bob in a finished battle and bob fought a third identity in another.
        /// Alice's unbind answers `Ok` and every table then holds exactly what it held less
        /// alice's rows, her profile row and her seat among them; her side of the shared battle
        /// and its summary name the tombstone identity.
        fn unbind_leaves_a_ranked_owner_no_trace(with_account_row: bool) {
            let label = format!("account row held {with_account_row}");
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&active_account(alice()));
            w.account.seed(&active_account(bob()));
            let mut gone: Vec<Seeded> = if with_account_row {
                alice_links()
            } else {
                assert_eq!(
                    w.accounts.remove(alice()),
                    1,
                    "{label}: fixture: alice holds no account row"
                );
                assert_eq!(
                    w.rechecks.remove(alice()),
                    1,
                    "{label}: fixture: alice holds no re-check"
                );
                alice_links()
                    .into_iter()
                    .filter(|(t, _)| {
                        !["world_account", "recheck_schedule", "world_allowlist"].contains(t)
                    })
                    .collect()
            };
            gone.extend(populate(&w, &s, alice(), 1, carol()));
            let _ = populate(&w, &s, bob(), 2, peer());
            let mine = seed_profile(&s, alice(), 1);
            let bobs = seed_profile(&s, bob(), 2);
            assert_eq!(
                (mine.rating, mine.wins, mine.losses),
                (1_501, 7, 2),
                "{label}: fixture: alice's standing is not the default one"
            );
            gone.push(("profile", enc(&mine)));
            gone.push((
                "leaderboard_top",
                enc(&LeaderboardTop { identity: alice() }),
            ));
            let (anchor, summary, battle) = seed_battle(&s, SHARED_BATTLE, alice(), bob());
            gone.extend(battle);
            let _ = seed_battle(&s, BOB_BATTLE, bob(), peer());
            let swapped: Vec<Swapped> = vec![
                ("battle", enc(&anchor), enc(&tombstoned(anchor, alice()))),
                (
                    "battle_summary",
                    enc(&summary),
                    enc(&tombstoned_summary(summary, alice())),
                ),
            ];
            assert!(
                encs(&s.profile.rows()).contains(&enc(&bobs))
                    && encs(&s.ladder.rows()).contains(&enc(&LeaderboardTop { identity: bob() })),
                "{label}: fixture: bob holds a profile row and a seat"
            );
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            let want = expected(&before, &gone, &swapped);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "{label}: the unbind");
            for ((table, got), (_, wanted)) in rows_of(&all(&fx, &w, &s)).into_iter().zip(want) {
                if HOUSEKEEPING.contains(&table) {
                    continue;
                }
                assert_eq!(
                    got, wanted,
                    "{label}: `{table}`: alice's rows go, her profile row and seat among them; \
                     every other row stays"
                );
            }
            assert!(
                !s.profile.rows().iter().any(|p| p.identity == alice()),
                "{label}: alice holds no profile row, tombstoned or zeroed"
            );
            assert!(
                !s.ladder.rows().iter().any(|r| r.identity == alice()),
                "{label}: alice holds no seat"
            );
        }

        /// A ranked character owner, holding an account row or linked by its binding alone,
        /// unbinds: its profile row and its seat go in the same call, every other identity's
        /// profile row and seat stay byte for byte, and every other table holds what it held
        /// less the owner's rows.
        ///
        /// kills: the profile kept (under the tombstone name, or with its standing zeroed to
        /// the default); the seat kept (the row deleted with no ladder rescan); the delete run
        /// only for a caller holding an account row; `profile_exists` dropped from the game
        /// data check instead of the row deleted; another identity's profile or seat deleted.
        #[test]
        fn a_ranked_owners_unbind_deletes_its_profile_and_seat_whatever_links_it_rb163_1() {
            for with_account_row in [true, false] {
                unbind_leaves_a_ranked_owner_no_trace(with_account_row);
            }
        }

        /// The ladder holds 101 profiles with distinct ratings and its 100 seats as a rescan
        /// leaves them; alice ranks first. After her unbind the board holds exactly the other
        /// 100 identities: the 101st takes the seat she left, and every other profile row
        /// stays byte for byte.
        ///
        /// kills: the profile row deleted with no ladder rescan (her seat stays, the 101st
        /// stays out); her seat deleted with no refill.
        #[test]
        fn the_seat_an_unbind_frees_goes_to_the_next_ranked_identity_rb163_1() {
            assert_eq!(
                std::hint::black_box(game_core::LEADERBOARD_TOP_K),
                100,
                "the board holds 100 seats"
            );
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            let _ = seed_profile(&s, alice(), 1);
            let entrants =
                u8::try_from(game_core::LEADERBOARD_TOP_K).expect("the board size fits a u8");
            for n in 0..entrants {
                s.profile.seed(&entrant_profile(n));
                if n > 0 {
                    s.ladder.seed(&LeaderboardTop {
                        identity: ladder_entrant(n),
                    });
                }
            }
            assert_eq!(s.profile.rows().len(), 101, "fixture: 101 profile rows");
            let seats = s.ladder.rows();
            assert_eq!(seats.len(), 100, "fixture: 100 seats");
            assert!(
                seats.iter().any(|r| r.identity == alice())
                    && !seats.iter().any(|r| r.identity == ladder_entrant(0)),
                "fixture: alice holds a seat and the lowest entrant ranks 101st, unseated"
            );
            let others: Vec<Vec<u8>> =
                encs(&(0..entrants).map(entrant_profile).collect::<Vec<_>>());
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                encs(&s.profile.rows()),
                others,
                "alice holds no profile row; every entrant's row stays byte for byte"
            );
            let board: Vec<LeaderboardTop> = (0..entrants)
                .map(|n| LeaderboardTop {
                    identity: ladder_entrant(n),
                })
                .collect();
            assert_eq!(
                encs(&s.ladder.rows()),
                encs(&board),
                "the 100 other identities hold the board: the 101st takes the seat alice left"
            );
        }

        /// The ladder holds 100 seated entrants and alice ranks 101st, holding a profile row
        /// and no seat. Her unbind deletes her profile row, leaves the board byte for byte with
        /// no write call on `leaderboard_top`, and every entrant's row stays.
        ///
        /// kills: the profile kept for an unseated owner; a seat written for a membership that
        /// does not change.
        #[test]
        fn an_unseated_owners_unbind_deletes_its_profile_and_leaves_the_board_unwritten_rb163_1() {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            s.profile.seed(&Profile {
                identity: alice(),
                name: "p1".to_string(),
                rating: 1_100,
                wins: 7,
                losses: 2,
            });
            let entrants =
                u8::try_from(game_core::LEADERBOARD_TOP_K).expect("the board size fits a u8");
            for n in 0..entrants {
                s.profile.seed(&entrant_profile(n));
                s.ladder.seed(&LeaderboardTop {
                    identity: ladder_entrant(n),
                });
            }
            let board = encs(&s.ladder.rows());
            assert_eq!(board.len(), 100, "fixture: 100 seats");
            assert!(
                !s.ladder.rows().iter().any(|r| r.identity == alice()),
                "fixture: alice ranks 101st and holds no seat"
            );
            let others: Vec<Vec<u8>> =
                encs(&(0..entrants).map(entrant_profile).collect::<Vec<_>>());
            fx.reset_writes();
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                encs(&s.profile.rows()),
                others,
                "alice holds no profile row; every entrant's row stays byte for byte"
            );
            assert_eq!(encs(&s.ladder.rows()), board, "the board as it was");
            assert_eq!(
                fx.writes_to("leaderboard_top"),
                0,
                "no write call on leaderboard_top"
            );
        }

        /// A character owner holding no profile row unbinds while bob holds a profile row the
        /// board has not seated yet (no rescan has run since its write): no write call on
        /// `profile` or `leaderboard_top`, and both hold what they held.
        ///
        /// kills: a delete of the caller's profile run whether or not it holds one; a ladder
        /// rescan run when no profile row went.
        #[test]
        fn an_owner_holding_no_profile_unbinds_with_no_ladder_write_rb163_1() {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            s.profile.seed(&profile_row(bob(), 2));
            assert!(
                s.ladder.rows().is_empty(),
                "fixture: bob's profile row holds no seat yet"
            );
            assert!(
                !s.profile.rows().iter().any(|p| p.identity == alice()),
                "fixture: alice holds no profile row"
            );
            let profiles = encs(&s.profile.rows());
            fx.reset_writes();
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(fx.writes_to("profile"), 0, "no write call on profile");
            assert_eq!(
                fx.writes_to("leaderboard_top"),
                0,
                "no write call on leaderboard_top"
            );
            assert_eq!(encs(&s.profile.rows()), profiles, "bob's profile row stays");
            assert!(s.ladder.rows().is_empty(), "the board holds no seat");
        }

        /// Alice, holding a row in every table the sweep deletes from, a profile row with a
        /// standing and a seat, beside bob's profile row and seat, is the player of an ongoing
        /// battle, then (in a fresh world) the sender of a trade offer: each unbind is refused
        /// with no write, no write call on `profile` or `leaderboard_top`, and alice's profile
        /// row and seat stay byte for byte.
        ///
        /// kills: the caller's ladder entry deleted ahead of the battle-or-trade refusal.
        #[test]
        fn a_ranked_owner_refused_in_a_battle_or_a_trade_keeps_its_profile_and_seat_rb163_1() {
            for in_battle in [true, false] {
                let label = if in_battle {
                    "an ongoing battle as player"
                } else {
                    "a trade offer alice sent"
                };
                let fx = fixture();
                let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
                let _ = populate(&w, &s, alice(), 1, carol());
                let mine = seed_profile(&s, alice(), 1);
                let _ = seed_profile(&s, bob(), 2);
                if in_battle {
                    s.battle.seed(&battle_row(
                        3_001,
                        alice(),
                        bob(),
                        game_core::BattleOutcome::Ongoing,
                    ));
                } else {
                    s.trade.seed(&trade_row(4_001, alice(), bob()));
                }
                let seat = enc(&LeaderboardTop { identity: alice() });
                assert_eq!(
                    (mine.rating, mine.wins, mine.losses),
                    (1_501, 7, 2),
                    "{label}: fixture: alice's standing is not the default one"
                );
                assert!(
                    encs(&s.profile.rows()).contains(&enc(&mine)),
                    "{label}: fixture: alice holds a profile row"
                );
                assert!(
                    encs(&s.ladder.rows()).contains(&seat),
                    "{label}: fixture: alice holds a seat"
                );
                assert_untouched(
                    &fx,
                    &w,
                    &s,
                    Err(REJECT_UNBIND_NOT_NOW.to_string()),
                    label,
                    || unbind(&fx, alice(), BIND_AT),
                );
                assert_eq!(
                    fx.writes_to("profile"),
                    0,
                    "{label}: no write call on profile"
                );
                assert_eq!(
                    fx.writes_to("leaderboard_top"),
                    0,
                    "{label}: no write call on leaderboard_top"
                );
                assert!(
                    encs(&s.profile.rows()).contains(&enc(&mine)),
                    "{label}: alice's profile row stays byte for byte"
                );
                assert!(
                    encs(&s.ladder.rows()).contains(&seat),
                    "{label}: alice's seat stays"
                );
            }
        }

        // --- Opponents keep their results ---------------------------------------------------

        /// Alice and bob each hold a profile and a seat and fought a finished battle; bob
        /// fought a third identity in another; carol holds a profile under the tombstone name
        /// with a standing and a seat, as an account deletion leaves it. Alice unbinds: bob's
        /// profile row and seat stay byte for byte, carol's too, alice has neither; the shared
        /// battle's anchor and summary name the tombstone identity on alice's side and bob on
        /// his; bob's other battle keeps its anchor, summary and every tactical row.
        ///
        /// kills: every profile under the tombstone name deleted; the opponent's profile or
        /// seat deleted, or both sides'; the shared battle's anchor or summary deleted; bob's
        /// side tombstoned; another battle's rows touched.
        #[test]
        fn the_opponent_and_a_deleted_players_entry_keep_their_rows_through_the_unbind_rb163_2() {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            let _ = seed_profile(&s, alice(), 1);
            let bobs = seed_profile(&s, bob(), 2);
            let deleted = Profile {
                identity: carol(),
                name: game_core::TOMBSTONE_DISPLAY_NAME.to_string(),
                rating: 1_580,
                wins: 9,
                losses: 4,
            };
            s.profile.seed(&deleted);
            s.ladder.seed(&LeaderboardTop { identity: carol() });
            let (anchor, summary, _) = seed_battle(&s, SHARED_BATTLE, alice(), bob());
            let _ = seed_battle(&s, BOB_BATTLE, bob(), peer());
            let anchors = |id: u64| -> Vec<Vec<u8>> {
                encs(
                    &s.battle
                        .rows()
                        .into_iter()
                        .filter(|b| b.battle_id == id)
                        .collect::<Vec<_>>(),
                )
            };
            let summaries = |id: u64| -> Vec<Vec<u8>> {
                encs(
                    &s.summary
                        .rows()
                        .into_iter()
                        .filter(|r| r.battle_id == id)
                        .collect::<Vec<_>>(),
                )
            };
            let bob_anchor = anchors(BOB_BATTLE);
            let bob_summary = summaries(BOB_BATTLE);
            let bob_rows = battle_rows(&s, BOB_BATTLE);
            assert!(
                !bob_anchor.is_empty() && !bob_summary.is_empty(),
                "fixture: bob's other battle holds an anchor and a summary"
            );
            assert_eq!(s.profile.rows().len(), 3, "fixture: three profile rows");
            assert_eq!(s.ladder.rows().len(), 3, "fixture: three seats");
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                encs(&s.profile.rows()),
                sorted(vec![enc(&bobs), enc(&deleted)]),
                "bob's and carol's profile rows stay byte for byte; alice holds none"
            );
            assert_eq!(
                encs(&s.ladder.rows()),
                encs(&[
                    LeaderboardTop { identity: bob() },
                    LeaderboardTop { identity: carol() }
                ]),
                "bob and carol keep their seats; alice holds none"
            );
            assert_eq!(
                anchors(SHARED_BATTLE),
                vec![enc(&tombstoned(anchor, alice()))],
                "the shared anchor names the tombstone on alice's side and bob on his"
            );
            assert_eq!(
                summaries(SHARED_BATTLE),
                vec![enc(&tombstoned_summary(summary, alice()))],
                "the shared summary names the tombstone on alice's side and bob on his"
            );
            assert_eq!(anchors(BOB_BATTLE), bob_anchor, "bob's other anchor stays");
            assert_eq!(
                summaries(BOB_BATTLE),
                bob_summary,
                "bob's other summary stays"
            );
            assert_eq!(
                battle_rows(&s, BOB_BATTLE),
                bob_rows,
                "bob's other battle keeps every tactical row"
            );
        }

        // --- The rejoin starts from a blank slate -------------------------------------------

        /// Alice joins, holds a profile with a standing (1 501, 7 wins, 2 losses) and a seat,
        /// unbinds, checks in again and joins again: before any rated battle she holds no
        /// profile row and no seat. Her first rated win against bob (1 100) then gives her the
        /// row a never-ranked identity gets: rating 1 020, 1 win, 0 losses, her live name.
        ///
        /// kills: the profile kept by the unbind (the settle builds on 1 501 and 7 wins); the
        /// standing zeroed instead of the row deleted (a row exists before the settle); the
        /// join writing a profile row.
        #[test]
        fn a_rejoin_is_unranked_until_its_first_rated_win_starts_it_from_the_default_rb163_3() {
            let fx = fixture();
            let (_w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            let erased = seed_profile(&s, alice(), 1);
            assert_eq!(
                (erased.rating, erased.wins, erased.losses),
                (1_501, 7, 2),
                "fixture: alice's standing"
            );
            s.profile.seed(&Profile {
                identity: bob(),
                name: "p2".to_string(),
                rating: 1_100,
                wins: 3,
                losses: 4,
            });
            s.ladder.seed(&LeaderboardTop { identity: bob() });
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                check_in(&fx, alice(), CHECK_AT),
                Ok(true),
                "alice checks in again"
            );
            assert_eq!(
                join_kit(&fx, alice(), CHECK_AT + 1),
                Ok(()),
                "alice joins again"
            );
            assert!(
                !s.profile.rows().iter().any(|p| p.identity == alice()),
                "after the rejoin and before a rated battle alice holds no profile row"
            );
            assert!(
                !s.ladder.rows().iter().any(|r| r.identity == alice()),
                "after the rejoin and before a rated battle alice holds no seat"
            );
            assert_eq!(
                std::hint::black_box(game_core::INITIAL_RATING),
                1_000,
                "the default rating"
            );
            let won = battle_row(3_101, alice(), bob(), game_core::BattleOutcome::SideAWins);
            call(&fx, alice(), CHECK_AT + 2, |ctx| {
                crate::ranking::apply_pvp_rating(ctx, &won);
            });
            let live = s
                .player
                .rows()
                .into_iter()
                .find(|p| p.identity == alice())
                .map(|p| p.name)
                .expect("fixture: alice holds a player row");
            let fresh = s
                .profile
                .rows()
                .into_iter()
                .find(|p| p.identity == alice())
                .map(|p| (p.name, p.rating, p.wins, p.losses));
            assert_eq!(
                fresh,
                Some((live, 1_020, 1, 0)),
                "a fresh standing: 1000 + (32 / 2 - floor((1000 - 1100) / 25)) = 1000 + 20 = \
                 1020, 1 win, 0 losses"
            );
        }

        // --- The deletion cascade keeps the anonymized profile ------------------------------

        /// Alice and bob each hold a profile and a seat. The shared erase sweep
        /// (`accounts::erase_all`) run on alice leaves her profile row under the tombstone
        /// name with her rating, wins and losses, and her seat; bob's row and seat stay.
        ///
        /// kills: the profile delete placed in the shared sweep.
        #[test]
        fn the_shared_erase_sweep_keeps_the_subjects_profile_under_the_tombstone_name_rb163_4() {
            let fx = fixture();
            let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            give_character(&fx, &chars, alice(), Source::Player);
            let mine = seed_profile(&s, alice(), 1);
            let bobs = seed_profile(&s, bob(), 2);
            let purged = call(&fx, alice(), BIND_AT, |ctx| {
                crate::accounts::erase_all(ctx, alice())
            });
            assert_eq!(purged, 0, "alice held no export chunk");
            assert_eq!(
                encs(&s.profile.rows()),
                sorted(vec![
                    enc(&Profile {
                        name: game_core::TOMBSTONE_DISPLAY_NAME.to_string(),
                        ..mine
                    }),
                    enc(&bobs)
                ]),
                "alice's row stays under the tombstone name with her standing; bob's stays"
            );
            assert_eq!(
                encs(&s.ladder.rows()),
                encs(&[
                    LeaderboardTop { identity: alice() },
                    LeaderboardTop { identity: bob() }
                ]),
                "alice and bob keep their seats"
            );
        }

        /// Alice's account is pending deletion past its grace end; she and bob each hold a
        /// profile and a seat. The real reaper runs the cascade: alice's profile row stays
        /// under the tombstone name with her rating, wins and losses, she keeps her seat, bob's
        /// row and seat stay, and her account row carries the terminal stamp.
        ///
        /// kills: the profile delete placed in the shared sweep, which the reaper runs.
        #[test]
        fn the_deletion_reaper_keeps_the_subjects_profile_under_the_tombstone_name_rb163_4() {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            w.account.seed(&deleting_account(alice()));
            w.account.seed(&active_account(bob()));
            let mine = seed_profile(&s, alice(), 1);
            let bobs = seed_profile(&s, bob(), 2);
            reap(&fx, alice());
            assert_eq!(
                encs(&s.profile.rows()),
                sorted(vec![
                    enc(&Profile {
                        name: game_core::TOMBSTONE_DISPLAY_NAME.to_string(),
                        ..mine
                    }),
                    enc(&bobs)
                ]),
                "alice's row stays under the tombstone name with her standing; bob's stays"
            );
            assert_eq!(
                encs(&s.ladder.rows()),
                encs(&[
                    LeaderboardTop { identity: alice() },
                    LeaderboardTop { identity: bob() }
                ]),
                "alice and bob keep their seats"
            );
            let grace_end = deleting_account(alice())
                .deletion_requested_at_ms
                .map(crate::accounts::deletion_fire_at_ms);
            assert!(grace_end.is_some(), "fixture: the deletion has a grace end");
            assert_eq!(
                w.account
                    .rows()
                    .into_iter()
                    .find(|a| a.identity == alice())
                    .and_then(|a| a.terminal_at_ms),
                grace_end,
                "alice's account row is terminal, stamped at the grace end"
            );
        }

        // --- After the unbind the identity owns nothing -------------------------------------

        /// A caller whose only game data is a profile row with a seat, and a caller holding a
        /// player row and a profile row with a seat, each unbind: afterwards neither owns a
        /// character, while bob, holding a profile row, still owns his.
        ///
        /// kills: the profile kept (it counts as a character); the standing zeroed instead of
        /// the row deleted.
        #[test]
        fn after_the_unbind_an_owner_whose_character_held_a_profile_owns_nothing_rb163_5() {
            for sources in [
                &[Source::Profile][..],
                &[Source::Player, Source::Profile][..],
            ] {
                let label = format!("{sources:?}");
                let fx = fixture();
                let (_w, chars, s) = sweep_world(&fx, WorldAccessRule::Open);
                for &source in sources {
                    give_character(&fx, &chars, alice(), source);
                }
                s.ladder.seed(&LeaderboardTop { identity: alice() });
                give_character(&fx, &chars, bob(), Source::Profile);
                s.ladder.seed(&LeaderboardTop { identity: bob() });
                assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "{label}: the unbind");
                assert!(!owns(&fx, alice()), "{label}: alice owns no character");
                assert!(owns(&fx, bob()), "{label}: bob still owns his");
            }
        }

        /// Alice joins, holds a profile and a seat, and unbinds; bob holds a row in every table
        /// the sweep deletes from, a profile, a seat and a battle. The account then checks in
        /// from carol: a fresh row for carol, no `world_move` write, no other table changed;
        /// carol's join grants exactly one starter; alice owns nothing and carol owns a
        /// character.
        ///
        /// kills: the profile kept (alice still owns a character under the handle carol
        /// holds); the standing zeroed instead of the row deleted.
        #[test]
        fn after_a_ranked_owners_unbind_another_identity_checks_in_and_starts_one_character_rb163_5(
        ) {
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, bob(), 2, peer());
            let _ = seed_profile(&s, bob(), 2);
            let _ = seed_battle(&s, BOB_BATTLE, bob(), peer());
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            let _ = seed_profile(&s, alice(), 1);
            assert_eq!(monsters_of(&s, alice()), 1, "fixture: alice's starter");
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert!(
                s.profile.rows().iter().any(|p| p.identity == bob())
                    && s.ladder.rows().iter().any(|r| r.identity == bob()),
                "fixture: bob holds a profile row and a seat"
            );
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            assert_eq!(
                check_in(&fx, carol(), CHECK_AT),
                Ok(true),
                "carol checks in"
            );
            assert_eq!(
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&[bob_row(), fresh_row(carol())])),
                "a fresh row for carol under the handle"
            );
            assert_eq!(
                fx.writes_to("world_move"),
                0,
                "no world_move row is written"
            );
            let stored = ["world_account", "world_check_budget"];
            assert_eq!(
                rows_of(&but(&all(&fx, &w, &s), &stored)),
                rows_of(&but(&before, &stored)),
                "no character moves"
            );
            assert_eq!(join_kit(&fx, carol(), CHECK_AT + 1), Ok(()), "carol joins");
            assert_eq!(
                (monsters_of(&s, alice()), monsters_of(&s, carol())),
                (0, 1),
                "the account holds exactly 1 monster, carol's starter"
            );
            assert_eq!(
                (owns(&fx, alice()), owns(&fx, carol())),
                (false, true),
                "alice owns nothing; carol owns a character"
            );
        }

        /// Alice joins, holds a profile and a seat, and unbinds; carol checks the account in and
        /// has not joined; alice then checks in under that handle. She owns nothing, so she is
        /// not refused as a caller that owns a character: the check answers `Ok(true)`, the
        /// handle's row names alice (checked at that instant), carol gets a `world_move` row
        /// stamped then, and no other table but the redeem budget and [`HOUSEKEEPING`]
        /// changes; neither owns a character.
        ///
        /// kills: the profile kept (the check is refused with the caller-owns-a-character
        /// reason); the standing zeroed instead of the row deleted.
        #[test]
        fn after_the_unbind_the_identity_takes_back_the_handle_another_identity_checked_in_rb163_5()
        {
            const TAKE_BACK_AT: i64 = CHECK_AT + 1;
            let fx = fixture();
            let (w, _chars, s) = sweep_world(&fx, WorldAccessRule::Open);
            let _ = populate(&w, &s, bob(), 2, peer());
            let _ = seed_profile(&s, bob(), 2);
            assert_eq!(join_kit(&fx, alice(), T0), Ok(()), "fixture: alice joins");
            let _ = seed_profile(&s, alice(), 1);
            assert_eq!(unbind(&fx, alice(), BIND_AT), Ok(()), "the unbind");
            assert_eq!(
                check_in(&fx, carol(), CHECK_AT),
                Ok(true),
                "carol checks in"
            );
            assert!(!owns(&fx, carol()), "fixture: carol has not joined");
            let mut moves_want = encs(&s.moves.rows());
            assert!(
                !moves_want.is_empty(),
                "fixture: bob holds a world_move row"
            );
            moves_want.push(enc(&WorldMove {
                identity: carol(),
                moved_at_ms: TAKE_BACK_AT,
            }));
            moves_want.sort();
            fx.reset_writes();
            let before = all(&fx, &w, &s);
            let got = check_in(&fx, alice(), TAKE_BACK_AT);
            assert_ne!(
                got,
                Err(REJECT_CALLER_OWNS_CHARACTER.to_string()),
                "alice is not refused as a caller that owns a character"
            );
            assert_eq!(
                got,
                Ok(true),
                "alice's check-in under the handle carol holds"
            );
            assert_eq!(
                sorted(encs(&w.accounts.rows())),
                sorted(encs(&[
                    bob_row(),
                    WorldAccount {
                        checked_at_ms: TAKE_BACK_AT,
                        ..fresh_row(alice())
                    }
                ])),
                "the handle's row names alice"
            );
            assert_eq!(
                encs(&s.moves.rows()),
                moves_want,
                "carol gets a world_move row; bob's stays"
            );
            let changed: Vec<&str> = ["world_account", "world_move", "world_check_budget"]
                .into_iter()
                .chain(HOUSEKEEPING)
                .collect();
            assert_eq!(
                rows_of(&but(&all(&fx, &w, &s), &changed)),
                rows_of(&but(&before, &changed)),
                "every other table as it was"
            );
            assert_eq!(
                (owns(&fx, alice()), owns(&fx, carol())),
                (false, false),
                "neither owns a character"
            );
        }
    }
}
