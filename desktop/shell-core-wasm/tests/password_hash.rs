//! The world password's hash against answers another Argon2id implementation gave (Node's
//! `crypto.argon2Sync`: 19456 KiB, 2 passes, 1 lane, a 32-byte tag), and the inputs it refuses.

use shell_core_wasm::argon2id;

const PASSWORD: &[u8] = b"correct horse battery staple";

/// The salt bytes 0, 1, 2, …
fn counting_salt() -> [u8; 16] {
    let mut salt = [0; 16];
    for (byte, value) in salt.iter_mut().zip(0..) {
        *byte = value;
    }
    salt
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn lpw_14_6_argon2id_gives_the_known_answer() {
    assert_eq!(
        argon2id(PASSWORD, &counting_salt()).map(|tag| hex(&tag)),
        Ok("818259b6310026a8e0dbac5d2e6927abcfdb07b32258fac4f61b18b80f929085".to_owned())
    );
}

#[test]
fn lpw_14_6_argon2id_hashes_the_utf8_bytes_with_a_long_salt() {
    let password = "p\u{e4}ssw\u{f6}rd-\u{fc}n\u{ef}code";
    assert_eq!(
        argon2id(password.as_bytes(), &[0xa5; 32]).map(|tag| hex(&tag)),
        Ok("c5cfb1a10200c732c4488eefd576faa57800b3a2944dedf3cdd978044eac210f".to_owned())
    );
}

#[test]
fn lpw_14_6_argon2id_refuses_an_empty_or_too_long_password() {
    let salt = counting_salt();
    assert!(argon2id(b"", &salt).is_err());
    assert!(argon2id(&[b'a'; 1025], &salt).is_err());
    assert!(argon2id(&[b'a'; 1024], &salt).is_ok());
}

#[test]
fn lpw_14_6_argon2id_refuses_a_salt_outside_16_to_64_bytes() {
    assert!(argon2id(PASSWORD, &[7; 15]).is_err());
    assert!(argon2id(PASSWORD, &[7; 65]).is_err());
    assert!(argon2id(PASSWORD, &[7; 64]).is_ok());
}
