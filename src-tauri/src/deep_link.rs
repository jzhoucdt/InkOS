use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

pub struct PendingDeepLink(pub Mutex<Option<String>>);

impl PendingDeepLink {
    pub fn from_env_args() -> Self {
        Self(Mutex::new(extract_deep_link_from_args(std::env::args())))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DeepLinkRoute {
    Share {
        token: String,
        server_origin: Option<String>,
    },
    Workspace {
        workspace_id: String,
        server_origin: Option<String>,
    },
    AuthCallback,
}

fn is_native_scheme(scheme: &str) -> bool {
    scheme.eq_ignore_ascii_case("folven-canvas") || scheme.eq_ignore_ascii_case("inkos")
}

fn has_native_scheme_prefix(raw: &str) -> bool {
    raw.get(..16)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("folven-canvas://"))
        || raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("inkos://"))
}

fn decode_identifier(raw: &str) -> Option<String> {
    let mut decoded = Vec::new();
    let mut bytes = raw.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = (bytes.next()? as char).to_digit(16)?;
            let low = (bytes.next()? as char).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
        } else {
            decoded.push(byte);
        }
    }
    let id = String::from_utf8(decoded).ok()?;
    if id.trim().is_empty() || id.chars().any(char::is_control) {
        return None;
    }
    Some(id)
}

pub fn parse_deep_link(raw: &str) -> Option<DeepLinkRoute> {
    let mut value = raw.trim().to_owned();
    for _ in 0..5 {
        let relative = value.starts_with('/') && !value.starts_with("//");
        let url = if relative {
            Url::parse("https://inkos.invalid")
                .ok()?
                .join(&value)
                .ok()?
        } else {
            Url::parse(&value).ok()?
        };
        if !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        if is_native_scheme(url.scheme()) && url.host_str() == Some("open") {
            value = url
                .query_pairs()
                .find(|(key, _)| key == "url")?
                .1
                .into_owned();
            continue;
        }
        let native = is_native_scheme(url.scheme());
        if native
            && url.host_str() == Some("auth")
            && url.path().trim_end_matches('/') == "/callback"
        {
            return Some(DeepLinkRoute::AuthCallback);
        }
        if !native && url.scheme() != "http" && url.scheme() != "https" {
            return None;
        }
        let path = if native {
            format!("/{}{}", url.host_str()?, url.path())
        } else {
            url.path().to_owned()
        };
        let route_path = path.strip_prefix('/')?;
        let parts: Vec<_> = route_path
            .strip_suffix('/')
            .unwrap_or(route_path)
            .split('/')
            .collect();
        if parts.len() != 2 {
            return None;
        }
        let id = decode_identifier(parts[1])?;
        let server_origin = (!native && !relative).then(|| url.origin().ascii_serialization());
        return match parts[0] {
            "s" => Some(DeepLinkRoute::Share {
                token: id,
                server_origin,
            }),
            "w" => Some(DeepLinkRoute::Workspace {
                workspace_id: id,
                server_origin,
            }),
            _ => None,
        };
    }
    None
}

pub fn extract_deep_link_from_args<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().find_map(|arg| {
        let raw = arg.as_ref().trim();
        (has_native_scheme_prefix(raw) && parse_deep_link(raw).is_some()).then(|| raw.to_owned())
    })
}

#[tauri::command]
pub fn take_pending_deep_link(state: tauri::State<'_, PendingDeepLink>) -> Option<String> {
    state
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn handle_incoming_deep_link(app: &AppHandle, uri: String) {
    if parse_deep_link(&uri).is_none() {
        return;
    }
    *app.state::<PendingDeepLink>()
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(uri.clone());
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let _ = app.emit("folven-canvas://deep-link", uri);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_native_share_and_workspace_routes() {
        assert_eq!(
            parse_deep_link("folven-canvas://s/token"),
            Some(DeepLinkRoute::Share {
                token: "token".into(),
                server_origin: None
            })
        );
        assert_eq!(
            parse_deep_link("folven-canvas://w/my%20workspace"),
            Some(DeepLinkRoute::Workspace {
                workspace_id: "my workspace".into(),
                server_origin: None
            })
        );
        assert_eq!(
            parse_deep_link("folven-canvas://auth/callback?code=abc&state=xyz"),
            Some(DeepLinkRoute::AuthCallback)
        );
        assert_eq!(
            parse_deep_link("inkos://auth/callback?code=abc&state=xyz"),
            Some(DeepLinkRoute::AuthCallback)
        );
        assert_eq!(
            parse_deep_link("inkos://s/token"),
            Some(DeepLinkRoute::Share {
                token: "token".into(),
                server_origin: None
            })
        );
        assert_eq!(
            parse_deep_link("inkos://w/my%20workspace"),
            Some(DeepLinkRoute::Workspace {
                workspace_id: "my workspace".into(),
                server_origin: None
            })
        );
    }

    #[test]
    fn parses_web_routes_and_preserves_server_origin() {
        assert_eq!(
            parse_deep_link("https://example.org/s/token?x=1#page"),
            Some(DeepLinkRoute::Share {
                token: "token".into(),
                server_origin: Some("https://example.org".into())
            })
        );
        assert_eq!(
            parse_deep_link("http://localhost:8765/w/id"),
            Some(DeepLinkRoute::Workspace {
                workspace_id: "id".into(),
                server_origin: Some("http://localhost:8765".into())
            })
        );
    }

    #[test]
    fn parses_wrapped_web_and_relative_targets() {
        assert_eq!(
            parse_deep_link("folven-canvas://open?url=https%3A%2F%2Fexample.org%2Fs%2Ftoken"),
            parse_deep_link("https://example.org/s/token")
        );
        assert_eq!(
            parse_deep_link("folven-canvas://open?url=%2Fw%2Fid"),
            parse_deep_link("folven-canvas://w/id")
        );
        assert_eq!(
            parse_deep_link("inkos://open?url=https%3A%2F%2Fexample.org%2Fs%2Ftoken"),
            parse_deep_link("https://example.org/s/token")
        );
        assert_eq!(
            parse_deep_link("inkos://open?url=%2Fw%2Fid"),
            parse_deep_link("inkos://w/id")
        );
    }

    #[test]
    fn decodes_unicode_without_changing_literal_plus() {
        assert_eq!(
            parse_deep_link("/s/%E6%B5%8B%E8%AF%95+one"),
            Some(DeepLinkRoute::Share {
                token: "测试+one".into(),
                server_origin: None
            })
        );
    }

    #[test]
    fn rejects_invalid_and_unrelated_urls() {
        for raw in [
            "",
            "/s/",
            "/s/id/extra",
            "inkos://open",
            "inkos://unknown/id",
            "javascript:alert(1)",
            "file:///s/id",
            "//example.org/s/id",
            "/s/%zz",
            "/s/%00",
            "https://user:pass@example.org/s/id",
        ] {
            assert_eq!(parse_deep_link(raw), None, "accepted {raw}");
        }
    }

    #[test]
    fn extracts_only_valid_native_protocol_arguments() {
        assert_eq!(
            extract_deep_link_from_args([
                "Folven Canvas.exe",
                "--flag",
                "folven-canvas://invalid",
                "folven-canvas://s/token"
            ]),
            Some("folven-canvas://s/token".into())
        );
        assert_eq!(
            extract_deep_link_from_args([
                "Folven Canvas.exe",
                "folven-canvas://auth/callback?code=1&state=2"
            ]),
            Some("folven-canvas://auth/callback?code=1&state=2".into())
        );
        assert_eq!(
            extract_deep_link_from_args([
                "InkOS.exe",
                "--flag",
                "inkos://invalid",
                "inkos://s/token"
            ]),
            Some("inkos://s/token".into())
        );
        assert_eq!(
            extract_deep_link_from_args(["InkOS.exe", "https://example.org/s/token"]),
            None
        );
    }

    #[test]
    fn pending_link_is_consumed_once() {
        let pending = PendingDeepLink(Mutex::new(Some("inkos://s/token".into())));
        assert_eq!(
            pending.0.lock().unwrap().take(),
            Some("inkos://s/token".into())
        );
        assert_eq!(pending.0.lock().unwrap().take(), None);
    }

    #[test]
    fn limits_nested_open_wrappers() {
        let mut target = "/s/token".to_owned();
        for _ in 0..8 {
            let mut wrapper = Url::parse("inkos://open").unwrap();
            wrapper.query_pairs_mut().append_pair("url", &target);
            target = wrapper.into();
        }
        assert_eq!(parse_deep_link(&target), None);
    }
}
