const PREFIX: &str = "dpapi:user:v1:";

fn sensitive(key: &str) -> bool {
    matches!(key, "amap_api_key" | "llm_api_key" | "preview_cache")
}

pub(super) fn encode(key: &str, value: &str) -> Result<String, String> {
    if !sensitive(key) || value.is_empty() {
        return Ok(value.to_owned());
    }
    #[cfg(windows)]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let bytes = dpapi(value.as_bytes(), true).ok_or("Windows 密钥保护失败")?;
        Ok(format!("{PREFIX}{}", STANDARD.encode(bytes)))
    }
    #[cfg(not(windows))]
    Ok(value.to_owned())
}

pub(super) fn decode(key: &str, value: String) -> String {
    if !sensitive(key) || !value.starts_with(PREFIX) {
        return value;
    }
    // Never forward an unreadable encrypted value as a credential.
    #[cfg(windows)]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD
            .decode(&value[PREFIX.len()..])
            .ok()
            .and_then(|bytes| dpapi(&bytes, false))
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    String::new()
}

#[cfg(windows)]
fn dpapi(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    if data.is_empty() {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().ok()?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // Both APIs borrow the input for the call and allocate the output via LocalAlloc.
    // No machine-wide flag. Decryption requires the current user's Windows profile.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !protect {
            for i in 0..out.cbData as usize {
                out.pbData.add(i).write_volatile(0);
            }
        }
        LocalFree(out.pbData.cast());
        Some(bytes)
    }
}

#[cfg(all(test, windows))]
#[test]
fn user_bound_settings_roundtrip() {
    for key in ["amap_api_key", "llm_api_key"] {
        let stored = encode(key, "mock-only").unwrap();
        assert!(stored.starts_with(PREFIX));
        assert!(!stored.contains("mock-only"));
        assert_eq!(decode(key, stored), "mock-only");
        assert_eq!(decode(key, "old-format".into()), "old-format");
        assert_eq!(encode(key, "").unwrap(), "");
        assert_eq!(decode(key, format!("{PREFIX}invalid")), "");
    }
    assert_eq!(encode("home_city", "广州").unwrap(), "广州");
}
