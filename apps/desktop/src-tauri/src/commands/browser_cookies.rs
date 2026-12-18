//! Cookies of one of the user's Chrome profiles → PromptOps browser.
//!
//! Copying the `Cookies` file is not enough: a Chrome started with remote
//! debugging on its own data folder encrypts cookies with another key and
//! drops those of the source profile. So here the database of the chosen
//! profile is READ, the values are decrypted with Chrome's key (Keychain on
//! macOS: the system asks the user for consent) and handed to the browser
//! over CDP. The values are never written to disk or to the logs.

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{ConnectOptions, Row};
use std::path::Path;

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;

/// Since schema 24 every encrypted value starts with SHA-256(host_key).
const HOST_HASH_SCHEMA: i64 = 24;
/// Microseconds between 1601-01-01 (Chrome's epoch) and 1970-01-01.
const CHROME_EPOCH_OFFSET_SECS: i64 = 11_644_473_600;

#[derive(Default)]
pub struct Keys {
    pub v10: Option<[u8; 16]>,
    pub v11: Option<[u8; 16]>,
}

pub struct Decrypted {
    /// Cookies in the `Network.setCookies` format.
    pub cookies: Vec<Value>,
    /// Unreadable rows (different key, partitioned cookies, non-text values).
    pub skipped: usize,
}

fn derive_key(secret: &[u8], iterations: u32) -> [u8; 16] {
    let mut key = [0u8; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(secret, b"saltysalt", iterations, &mut key);
    key
}

/// Keys the user's Chrome encrypts cookies with on this machine.
pub fn system_keys() -> Result<Keys, String> {
    #[cfg(target_os = "macos")]
    {
        let secret = keyring::Entry::new("Chrome Safe Storage", "Chrome")
            .and_then(|e| e.get_password())
            .map_err(|e| format!("macOS did not release Chrome's cookie key (Keychain item \"Chrome Safe Storage\"): allow it when asked, then retry. ({e})"))?;
        Ok(Keys {
            v10: Some(derive_key(secret.as_bytes(), 1003)),
            v11: None,
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // v10 = Chromium's fixed key without a keyring; v11 (desktop keyring) is not read yet.
        Ok(Keys {
            v10: Some(derive_key(b"peanuts", 1)),
            v11: None,
        })
    }
    #[cfg(windows)]
    {
        Err("importing cookies from Chrome is not available on Windows yet".into())
    }
}

/// Plain value of a row, or `None` if it cannot be read with these keys.
pub fn decrypt_value(encrypted: &[u8], keys: &Keys, host: &str, schema: i64) -> Option<String> {
    if encrypted.len() < 3 + 16 {
        return None;
    }
    let key = match &encrypted[..3] {
        b"v10" => keys.v10?,
        b"v11" => keys.v11?,
        _ => return None,
    };
    let mut buf = encrypted[3..].to_vec();
    let plain = Aes128CbcDec::new(&key.into(), &[b' '; 16].into())
        .decrypt_padded_mut::<Pkcs7>(&mut buf)
        .ok()?;
    let plain = if schema >= HOST_HASH_SCHEMA {
        if plain.len() < 32 || plain[..32] != Sha256::digest(host.as_bytes())[..] {
            return None;
        }
        &plain[32..]
    } else {
        plain
    };
    String::from_utf8(plain.to_vec()).ok()
}

/// Database row → `Network.setCookies` parameter.
#[allow(clippy::too_many_arguments)]
pub fn cdp_cookie(
    host: &str,
    name: &str,
    value: &str,
    path: &str,
    expires_utc: i64,
    has_expires: bool,
    secure: bool,
    http_only: bool,
    same_site: i64,
    now_secs: i64,
) -> Option<Value> {
    let mut c = json!({ "name": name, "value": value, "path": path, "secure": secure, "httpOnly": http_only });
    if has_expires {
        let secs = expires_utc / 1_000_000 - CHROME_EPOCH_OFFSET_SECS;
        if secs <= now_secs {
            return None;
        }
        c["expires"] = json!(secs);
    }
    match same_site {
        0 => c["sameSite"] = json!("None"),
        1 => c["sameSite"] = json!("Lax"),
        2 => c["sameSite"] = json!("Strict"),
        _ => {}
    }
    // With the leading dot it is a domain cookie; without it, it applies to that host only (required for `__Host-`).
    if host.starts_with('.') {
        c["domain"] = json!(host);
    } else {
        c["url"] = json!(format!(
            "{}://{host}{path}",
            if secure { "https" } else { "http" }
        ));
    }
    Some(c)
}

/// Reads and decrypts the cookies of a Chrome profile (from a copy of the database: the original may be in use).
pub async fn read_profile(profile: &Path, keys: &Keys) -> Result<Decrypted, String> {
    let source = ["Cookies", "Network/Cookies"]
        .iter()
        .map(|rel| profile.join(rel))
        .find(|p| p.is_file())
        .ok_or_else(|| "this Chrome profile has no cookies".to_string())?;
    let tmp = std::env::temp_dir().join(format!(
        "promptops-cookies-{}.db",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::copy(&source, &tmp).map_err(|e| format!("cannot read Chrome's cookies: {e}"))?;
    let result = read_database(&tmp, keys).await;
    let _ = std::fs::remove_file(&tmp);
    result
}

async fn read_database(db: &Path, keys: &Keys) -> Result<Decrypted, String> {
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(db)
        .read_only(true)
        .connect()
        .await
        .map_err(|e| format!("cannot open Chrome's cookies: {e}"))?;
    let schema: i64 = sqlx::query("SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'version'")
        .fetch_optional(&mut conn)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.try_get(0).ok())
        .unwrap_or(0);
    let rows = sqlx::query(
        "SELECT host_key, name, value, encrypted_value, path, expires_utc, has_expires, is_secure, is_httponly, samesite, top_frame_site_key FROM cookies",
    )
    .fetch_all(&mut conn)
    .await
    .map_err(|e| format!("cannot read Chrome's cookies: {e}"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let mut out = Decrypted {
        cookies: Vec::with_capacity(rows.len()),
        skipped: 0,
    };
    for row in rows {
        let host: String = row.try_get("host_key").unwrap_or_default();
        let plain: String = row.try_get("value").unwrap_or_default();
        let encrypted: Vec<u8> = row.try_get("encrypted_value").unwrap_or_default();
        let partition: String = row.try_get("top_frame_site_key").unwrap_or_default();
        // Partitioned cookies (CHIPS) apply only inside another site: they are left out.
        let value = if !partition.is_empty() {
            None
        } else if !plain.is_empty() || encrypted.is_empty() {
            Some(plain)
        } else {
            decrypt_value(&encrypted, keys, &host, schema)
        };
        let cookie = value.and_then(|value| {
            cdp_cookie(
                &host,
                &row.try_get::<String, _>("name").unwrap_or_default(),
                &value,
                &row.try_get::<String, _>("path")
                    .unwrap_or_else(|_| "/".into()),
                row.try_get("expires_utc").unwrap_or(0),
                row.try_get::<i64, _>("has_expires").unwrap_or(0) != 0,
                row.try_get::<i64, _>("is_secure").unwrap_or(0) != 0,
                row.try_get::<i64, _>("is_httponly").unwrap_or(0) != 0,
                row.try_get("samesite").unwrap_or(-1),
                now,
            )
        });
        match cookie {
            Some(c) => out.cookies.push(c),
            None => out.skipped += 1,
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockEncryptMut;

    fn encrypt(key: [u8; 16], plain: &[u8]) -> Vec<u8> {
        let mut out = b"v10".to_vec();
        out.extend(
            cbc::Encryptor::<aes::Aes128>::new(&key.into(), &[b' '; 16].into())
                .encrypt_padded_vec_mut::<Pkcs7>(plain),
        );
        out
    }

    #[test]
    fn a_value_decrypts_only_with_the_right_key_and_host() {
        let key = derive_key(b"secret", 1003);
        let keys = Keys {
            v10: Some(key),
            v11: None,
        };
        let mut plain = Sha256::digest(b".example.com").to_vec();
        plain.extend(b"session-1");
        let enc = encrypt(key, &plain);
        assert_eq!(
            decrypt_value(&enc, &keys, ".example.com", 24).as_deref(),
            Some("session-1")
        );
        assert!(decrypt_value(&enc, &keys, ".evil.example", 24).is_none());
        assert!(decrypt_value(
            &enc,
            &Keys {
                v10: Some(derive_key(b"other", 1003)),
                v11: None
            },
            ".example.com",
            24
        )
        .is_none());
        // Before schema 24 there is no prefix with the host hash.
        assert_eq!(
            decrypt_value(&encrypt(key, b"old"), &keys, ".example.com", 23).as_deref(),
            Some("old")
        );
        assert!(decrypt_value(b"v20xxxxxxxxxxxxxxxxxxxxxxxx", &keys, ".example.com", 24).is_none());
    }

    #[test]
    fn rows_become_cdp_cookies_and_expired_ones_are_dropped() {
        let future = (2_000_000_000 + CHROME_EPOCH_OFFSET_SECS) * 1_000_000;
        let domain = cdp_cookie(
            ".example.com",
            "a",
            "1",
            "/",
            future,
            true,
            true,
            true,
            1,
            1_700_000_000,
        )
        .unwrap();
        assert_eq!(domain["domain"], json!(".example.com"));
        assert_eq!(domain["expires"], json!(2_000_000_000i64));
        assert_eq!(domain["sameSite"], json!("Lax"));
        let host_only = cdp_cookie(
            "app.example.com",
            "__Host-s",
            "1",
            "/",
            0,
            false,
            true,
            false,
            -1,
            1_700_000_000,
        )
        .unwrap();
        assert_eq!(host_only["url"], json!("https://app.example.com/"));
        assert!(
            host_only.get("domain").is_none()
                && host_only.get("expires").is_none()
                && host_only.get("sameSite").is_none()
        );
        assert!(cdp_cookie(
            ".example.com",
            "a",
            "1",
            "/",
            CHROME_EPOCH_OFFSET_SECS * 1_000_000,
            true,
            false,
            false,
            0,
            1_700_000_000
        )
        .is_none());
    }
}
