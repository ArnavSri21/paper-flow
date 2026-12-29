use crate::json::Json;
use crate::news::{extract_host, is_blocked_host, now_ms};
use std::env;
use std::io::Write;
use std::process::{Command, Stdio};

#[derive(Clone)]
pub struct VapidConfig {
    pub public_key: String,
    pub private_key: String,
    pub subject: String,
}

impl VapidConfig {
    pub fn from_env() -> Option<Self> {
        let public_key = env::var("VAPID_PUBLIC_KEY").unwrap_or_default().trim().to_string();
        let private_key = env::var("VAPID_PRIVATE_KEY").unwrap_or_default().trim().to_string();
        if public_key.is_empty() || private_key.is_empty() {
            return None;
        }
        let subject = env::var("VAPID_SUBJECT")
            .unwrap_or_else(|_| "mailto:admin@paperflow.hs.vc".to_string())
            .trim()
            .to_string();
        Some(Self {
            public_key,
            private_key,
            subject,
        })
    }

    pub fn is_configured() -> bool {
        Self::from_env().is_some()
    }
}

pub fn dispatch_to_subscribers(
    subs: &[Json],
    target_user_lower: Option<&str>,
    _payload_title: &str,
    _payload_body: &str,
) -> (usize, Vec<String>, bool) {
    let Some(cfg) = VapidConfig::from_env() else {
        return (0, Vec::new(), false);
    };

    let mut sent = 0usize;
    let mut expired_endpoints = Vec::new();
    let exp_secs = (now_ms() / 1000) + 12 * 3600;

    for entry in subs {
        if let Some(target) = target_user_lower {
            let entry_user = entry
                .get("usernameLower")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if entry_user != target {
                continue;
            }
        }
        let Some(sub) = entry.get("subscription") else {
            continue;
        };
        let Some(endpoint) = sub.get("endpoint").and_then(|v| v.as_str()) else {
            continue;
        };
        if !endpoint.starts_with("https://") {
            continue;
        }
        let Some(host) = extract_host(endpoint) else {
            continue;
        };
        if is_blocked_host(&host) {
            continue;
        }
        let aud = format!("https://{}", host);
        let Some(jwt) = sign_vapid_jwt(&cfg, &aud, exp_secs) else {
            continue;
        };

        // Send a standards-compliant empty-payload VAPID wake push (service worker fetches full alert safely via /api/background-notifications).
        let auth_header = format!("Authorization: vapid t={}, k={}", jwt, cfg.public_key);
        let output = Command::new("curl")
            .arg("-sS")
            .arg("-o")
            .arg("/dev/null")
            .arg("-w")
            .arg("%{http_code}")
            .arg("-X")
            .arg("POST")
            .arg("--max-time")
            .arg("6")
            .arg("-H")
            .arg(&auth_header)
            .arg("-H")
            .arg("TTL: 86400")
            .arg("-H")
            .arg("Content-Length: 0")
            .arg(endpoint)
            .output();

        if let Ok(out) = output {
            let code = String::from_utf8_lossy(&out.stdout).trim().parse::<u16>().unwrap_or(0);
            if (200..300).contains(&code) {
                sent += 1;
            } else if code == 404 || code == 410 {
                expired_endpoints.push(endpoint.to_string());
            }
        }
    }

    (sent, expired_endpoints, true)
}

fn sign_vapid_jwt(cfg: &VapidConfig, aud: &str, exp_secs: i64) -> Option<String> {
    let header_b64 = b64url_encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = format!(
        "{{\"aud\":{},\"exp\":{},\"sub\":{}}}",
        Json::str(aud).to_json_string(),
        exp_secs,
        Json::str(&cfg.subject).to_json_string()
    );
    let claims_b64 = b64url_encode(claims.as_bytes());
    let signing_input = format!("{}.{}", header_b64, claims_b64);

    let key_pem = build_p256_private_pem(&cfg.private_key)?;
    let key_path = format!("/tmp/pf_vapid_{}_{}.pem", std::process::id(), now_ms());
    if std::fs::write(&key_path, key_pem).is_err() {
        return None;
    }

    let sig_der = Command::new("openssl")
        .arg("dgst")
        .arg("-sha256")
        .arg("-sign")
        .arg(&key_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()
        .and_then(|mut child| {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(signing_input.as_bytes());
            }
            let out = child.wait_with_output().ok()?;
            if out.status.success() {
                Some(out.stdout)
            } else {
                None
            }
        });

    let _ = std::fs::remove_file(&key_path);
    let raw_sig = der_ecdsa_to_p1363(&sig_der?)?;
    Some(format!("{}.{}", signing_input, b64url_encode(&raw_sig)))
}

fn build_p256_private_pem(raw_or_pem: &str) -> Option<String> {
    if raw_or_pem.contains("BEGIN") {
        return Some(raw_or_pem.to_string());
    }
    let scalar = b64url_decode(raw_or_pem)?;
    if scalar.len() != 32 {
        return None;
    }
    // PKCS#8 P-256 private key wrapper (RFC 5958 / SEC1)
    let mut der = Vec::with_capacity(67);
    der.extend_from_slice(&[
        0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02,
        0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25,
        0x02, 0x01, 0x01, 0x04, 0x20,
    ]);
    der.extend_from_slice(&scalar);
    let b64 = b64_std_encode(&der);
    let mut pem = String::from("-----BEGIN PRIVATE KEY-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        pem.push_str(std::str::from_utf8(chunk).ok()?);
        pem.push('\n');
    }
    pem.push_str("-----END PRIVATE KEY-----\n");
    Some(pem)
}

fn der_ecdsa_to_p1363(der: &[u8]) -> Option<[u8; 64]> {
    if der.len() < 8 || der[0] != 0x30 {
        return None;
    }
    let mut idx = 2usize;
    if der[1] & 0x80 != 0 {
        let len_bytes = (der[1] & 0x7f) as usize;
        idx = 2 + len_bytes;
    }
    if *der.get(idx)? != 0x02 {
        return None;
    }
    let r_len = *der.get(idx + 1)? as usize;
    let r_start = idx + 2;
    let r_slice = der.get(r_start..r_start + r_len)?;
    idx = r_start + r_len;
    if *der.get(idx)? != 0x02 {
        return None;
    }
    let s_len = *der.get(idx + 1)? as usize;
    let s_start = idx + 2;
    let s_slice = der.get(s_start..s_start + s_len)?;

    let mut out = [0u8; 64];
    copy_padded_32(r_slice, &mut out[..32]);
    copy_padded_32(s_slice, &mut out[32..]);
    Some(out)
}

fn copy_padded_32(src: &[u8], dst: &mut [u8]) {
    let trimmed = if src.len() > 32 && src[0] == 0 {
        &src[1..]
    } else {
        src
    };
    let take = trimmed.len().min(32);
    let offset = 32 - take;
    dst[offset..].copy_from_slice(&trimmed[trimmed.len() - take..]);
}

fn b64_std_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64url_encode(data: &[u8]) -> String {
    b64_std_encode(data)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let clean = s.trim().trim_end_matches('=');
    let mut buf = Vec::with_capacity(clean.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits: u8 = 0;
    for b in clean.bytes() {
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'\r' | b'\n' | b' ' => continue,
            _ => return None,
        };
        acc = (acc << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            buf.push(((acc >> bits) & 0xff) as u8);
        }
    }
    Some(buf)
}
