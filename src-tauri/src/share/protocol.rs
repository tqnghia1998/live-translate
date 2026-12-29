use crate::config::SupportedLanguage;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use url::Url;

pub const STREAM_PATH: &str = "/stream";
pub const PERSONAL_PATH: &str = "/v1/translate";
pub const HEARTBEAT_MS: u64 = 1_500;
pub const LEASE_MS: u64 = 4_500;

pub fn room_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[\w-]{16,64}$").unwrap())
}

pub fn token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[\w-]{22,128}$").unwrap())
}

fn base_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^/(?:[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*)?$").unwrap())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCredentials {
    pub origin: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomInvite {
    pub origin: String,
    pub token: String,
    pub room: String,
    pub language: SupportedLanguage,
    pub role: String, // "listen"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomAccess {
    pub origin: String,
    pub room: String,
    pub languages: Vec<SupportedLanguage>,
    pub owner_token: String,
    pub listener_token: String,
    pub publisher_token: String,
}

pub fn parse_origin(input: &str) -> Result<Url, String> {
    let raw = input.trim();
    if raw.contains('\\') {
        return Err("Use a valid server URL path without traversal.".to_string());
    }
    if let Some(after_scheme) = raw.split("://").nth(1) {
        if let Some(slash_idx) = after_scheme.find('/') {
            let path_part = &after_scheme[slash_idx..];
            if path_part.split('/').any(|seg| seg == "." || seg == "..") {
                return Err("Use a valid server URL path without traversal.".to_string());
            }
        }
    }
    let url = Url::parse(raw).map_err(|_| "Enter a valid server URL.".to_string())?;
    let host = url.host_str().unwrap_or("");
    let is_loopback = url.scheme() == "http"
        && (host == "127.0.0.1" || host == "localhost" || host == "[::1]" || host == "::1");
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || (url.scheme() != "https" && !is_loopback)
    {
        return Err("Use an HTTPS server address, or HTTP on this device only.".to_string());
    }
    let trimmed_path = url.path().trim_end_matches('/');
    if !trimmed_path.is_empty() {
        if !base_path_re().is_match(trimmed_path)
            || trimmed_path.split('/').any(|seg| seg == "." || seg == "..")
        {
            return Err(
                "Use a valid server URL path without query strings, fragments, or traversal."
                    .to_string(),
            );
        }
    }
    let mut normalized = Url::parse(&url.origin().ascii_serialization())
        .map_err(|_| "Enter a valid server URL.".to_string())?;
    normalized.set_path(if trimmed_path.is_empty() {
        "/"
    } else {
        trimmed_path
    });
    Ok(normalized)
}

pub fn parse_server_base_url(input: &str) -> Result<String, String> {
    let url = parse_origin(input)?;
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    if path.is_empty() {
        Ok(origin)
    } else {
        Ok(format!("{origin}{path}"))
    }
}

pub fn socket_url(origin: &str, pathname: &str) -> Result<String, String> {
    let mut url = parse_origin(origin)?;
    let ws_scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    let _ = url.set_scheme(ws_scheme);
    let base_path = url.path().trim_end_matches('/');
    let suffix = if pathname.starts_with('/') {
        pathname.to_string()
    } else {
        format!("/{pathname}")
    };
    url.set_path(&format!("{base_path}{suffix}"));
    Ok(url.to_string())
}

pub fn validate_server_credentials(origin: &str, token: &str) -> Result<ServerCredentials, String> {
    let clean_token = token.trim();
    if !token_re().is_match(clean_token) {
        return Err("Enter a valid server access token.".to_string());
    }
    let clean_origin = parse_server_base_url(origin)?;
    Ok(ServerCredentials {
        origin: clean_origin,
        token: clean_token.to_string(),
    })
}

pub fn read_invite(input: &str) -> Result<RoomInvite, String> {
    if input.len() > 2048 {
        return Err("Invalid room invitation.".to_string());
    }
    let url = Url::parse(input.trim()).map_err(|_| "Invalid room invitation.".to_string())?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err("Invalid room invitation.".to_string());
    }
    let origin_part = format!("{}{}", url.origin().ascii_serialization(), url.path());
    let origin = parse_server_base_url(&origin_part)?;
    let fragment = url.fragment().unwrap_or("");
    let mut room = String::new();
    let mut language: Option<SupportedLanguage> = None;
    let mut token = String::new();
    let mut role = "listen".to_string();
    for (k, v) in url::form_urlencoded::parse(fragment.as_bytes()) {
        match k.as_ref() {
            "room" => room = v.into_owned(),
            "language" => language = SupportedLanguage::from_str_opt(&v),
            "token" => token = v.into_owned(),
            "role" => role = v.into_owned(),
            _ => {}
        }
    }
    let Some(lang) = language else {
        return Err("Invalid room invitation.".to_string());
    };
    if !room_id_re().is_match(&room) || !token_re().is_match(&token) || role != "listen" {
        return Err("Invalid room invitation.".to_string());
    }
    Ok(RoomInvite {
        origin,
        token,
        room,
        language: lang,
        role: "listen".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_invite_and_rejects_http_remote() {
        let inv = read_invite(
            "https://relay.example.com/app/#room=room_1234567890123456&language=vi&token=tok_1234567890123456789012&role=listen",
        )
        .unwrap();
        assert_eq!(inv.origin, "https://relay.example.com/app");
        assert_eq!(inv.language, SupportedLanguage::Vi);
        assert!(parse_server_base_url("http://remote.example.com").is_err());
        assert!(parse_server_base_url("http://127.0.0.1:8787").is_ok());
    }
}
