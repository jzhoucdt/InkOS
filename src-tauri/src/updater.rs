use std::{cmp::Ordering, time::Duration};

use reqwest::{Client, StatusCode};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;
use url::Url;

#[cfg(desktop)]
use std::sync::{Arc, Mutex};
#[cfg(any(desktop, windows))]
use tauri::Emitter;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const PLACEHOLDER_PUBKEY: &str = "REPLACE_WITH_TAURI_ED25519_PUBLIC_KEY";
const UNCONFIGURED_MESSAGE: &str = "当前构建未内置更新源，可在设置中填写自定义 HTTPS 更新源。";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdaterConfig {
    configured: bool,
    has_pubkey: bool,
    endpoints: Vec<String>,
    current_version: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheckResult {
    status: &'static str,
    current_version: &'static str,
    update: Option<AvailableUpdate>,
    message: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AvailableUpdate {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
    url: String,
    signature: Option<String>,
    sha256: Option<String>,
    min_server_version: Option<String>,
}

#[cfg(desktop)]
#[derive(Default)]
pub(crate) struct StagedUpdateState(std::sync::Mutex<Option<StagedUpdate>>);

#[cfg(desktop)]
struct StagedUpdate {
    version: String,
    url: String,
    endpoint: String,
    bytes: Vec<u8>,
    update: tauri_plugin_updater::Update,
}

#[cfg(desktop)]
impl StagedUpdateState {
    fn take_matching(&self, version: Option<&str>) -> Option<StagedUpdate> {
        let mut staged = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if version
            .is_some_and(|version| staged.as_ref().is_some_and(|item| item.version != version))
        {
            return None;
        }
        staged.take()
    }

    fn store(&self, update: StagedUpdate) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = Some(update);
    }

    fn ready_version(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .map(|item| item.version.clone())
    }

    fn ready_endpoint(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .map(|item| item.endpoint.clone())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadUpdateResult {
    status: &'static str,
    version: Option<String>,
}

#[cfg(any(desktop, windows))]
#[derive(Clone, Serialize)]
struct UpdateProgress {
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
    percent: u8,
}

#[cfg(any(desktop, windows))]
#[derive(Clone, Copy, Default)]
struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

#[cfg(any(desktop, windows))]
impl DownloadProgress {
    fn emit(self, app: &AppHandle, phase: &'static str) {
        let percent = if phase == "downloading" {
            self.total.filter(|total| *total > 0).map_or(0, |total| {
                (u128::from(self.downloaded) * 100 / u128::from(total)).min(100) as u8
            })
        } else {
            100
        };
        let _ = app.emit(
            "inkos://updater-progress",
            UpdateProgress {
                phase,
                downloaded: self.downloaded,
                total: self.total,
                percent,
            },
        );
    }
}

fn read_updater_config(config: Option<&Value>) -> UpdaterConfig {
    let has_pubkey = config
        .and_then(|config| config.get("pubkey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|key| !key.is_empty() && key != PLACEHOLDER_PUBKEY);
    let endpoints: Vec<_> = config
        .and_then(|config| config.get("endpoints"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|endpoint| !endpoint.is_empty())
        .map(str::to_owned)
        .collect();
    UpdaterConfig {
        configured: has_pubkey && !endpoints.is_empty(),
        has_pubkey,
        endpoints,
        current_version: CURRENT_VERSION,
    }
}

#[tauri::command]
pub(crate) fn get_updater_config(app: AppHandle) -> UpdaterConfig {
    read_updater_config(app.config().plugins.0.get("updater"))
}

fn https_url(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let valid_prefix = raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    let url = Url::parse(raw).ok().filter(|url| {
        valid_prefix
            && !raw[8..].starts_with(['/', '?', '#'])
            && !raw
                .chars()
                .any(|character| character.is_whitespace() || character == '\\')
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    });
    url.ok_or_else(|| "更新源和安装包必须使用有效且不含凭据的 HTTPS URL。".to_owned())
}

fn trusted_release_url(raw: &str) -> Result<Url, String> {
    let url = https_url(raw)?;
    let host = url
        .host_str()
        .ok_or_else(|| "更新源必须包含主机名".to_owned())?
        .to_ascii_lowercase();
    let trusted = match host.as_str() {
        "github.com" => {
            url.path().starts_with("/jzhoucdt/folven-canvas/releases/")
                || url.path().starts_with("/jzhoucdt/InkOS/releases/")
        }
        "dl.jzhou.zj.cn" => url.path().starts_with("/inkos/") || url.path().starts_with("/folven-canvas/"),
        "dl.folven.cn" => {
            url.path().starts_with("/folven-canvas/") || url.path().starts_with("/inkos/")
        }
        "releases.inkos.app" => true,
        _ => false,
    };
    if !trusted {
        return Err("更新源必须来自 素幅 · Folven Canvas 官方发布源".to_owned());
    }
    if let Ok(address) = host.parse::<std::net::IpAddr>() {
        if address.is_loopback() || address.is_unspecified() || address.is_multicast() {
            return Err("更新源不得使用本机或保留 IP 地址".to_owned());
        }
        if let std::net::IpAddr::V4(address) = address {
            let octets = address.octets();
            if octets[0] == 10
                || (octets[0] == 172 && (16..=31).contains(&octets[1]))
                || (octets[0] == 192 && octets[1] == 168)
            {
                return Err("更新源不得使用私有 IP 地址".to_owned());
            }
        }
    }
    Ok(url)
}

fn resolve_endpoints(config: &UpdaterConfig, custom: Option<String>) -> Result<Vec<Url>, String> {
    let endpoint = custom.filter(|endpoint| !endpoint.trim().is_empty());
    if let Some(endpoint) = endpoint {
        return Ok(vec![trusted_release_url(&endpoint)?]);
    }
    config
        .endpoints
        .iter()
        .map(|endpoint| trusted_release_url(endpoint))
        .collect()
}

fn parse_version(raw: &str) -> Result<Version, String> {
    let raw = raw.trim();
    Version::parse(raw.strip_prefix(['v', 'V']).unwrap_or(raw))
        .map_err(|error| format!("版本号无效（{raw}）：{error}"))
}

fn compare_versions(current: &str, available: &str) -> Result<Ordering, String> {
    Ok(parse_version(current)?.cmp_precedence(&parse_version(available)?))
}

fn manifest_text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn parse_release_manifest(manifest: &Value) -> Result<AvailableUpdate, String> {
    let version =
        manifest_text(manifest, "version").ok_or_else(|| "更新信息缺少版本号。".to_owned())?;
    let platforms = manifest.get("platforms");
    let (artifact, url) = ["windows-x86_64-nsis", "windows-x86_64"]
        .into_iter()
        .filter_map(|platform| platforms.and_then(|platforms| platforms.get(platform)))
        .chain(std::iter::once(manifest))
        .find_map(|entry| {
            let url = entry.get("url")?.as_str()?;
            (!url.trim().is_empty()).then_some((entry, url))
        })
        .ok_or_else(|| "更新信息缺少安装包地址。".to_owned())?;

    let min_server_version = manifest
        .get("min_server_version")
        .or_else(|| manifest.get("minServerVersion"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(|version| parse_version(version).map(|parsed| parsed.to_string()))
        .transpose()?;
    Ok(AvailableUpdate {
        version: parse_version(&version)?.to_string(),
        notes: manifest_text(manifest, "notes"),
        pub_date: manifest_text(manifest, "pub_date"),
        url: trusted_release_url(url)?.to_string(),
        signature: manifest_text(artifact, "signature"),
        sha256: manifest_text(artifact, "sha256").or_else(|| manifest_text(manifest, "sha256")),
        min_server_version,
    })
    .and_then(|update| {
        if update.signature.is_none() && update.sha256.is_none() {
            return Err("更新清单必须包含签名或 SHA-256 校验值".to_owned());
        }
        Ok(update)
    })
}

fn https_client(timeout: Duration) -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .timeout(timeout)
        .build()
        .map_err(|error| format!("无法初始化更新连接：{error}"))
}

async fn fetch_manifest(client: &Client, endpoint: Url) -> Result<Option<AvailableUpdate>, String> {
    let response = client
        .get(endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| format!("无法连接更新源：{error}"))?;
    if matches!(
        response.status(),
        StatusCode::NO_CONTENT | StatusCode::NOT_FOUND
    ) {
        return Ok(None);
    }
    let manifest = response
        .error_for_status()
        .map_err(|error| format!("更新源请求失败：{error}"))?
        .json::<Value>()
        .await
        .map_err(|error| format!("无法读取更新信息：{error}"))?;
    parse_release_manifest(&manifest).map(Some)
}

#[tauri::command]
pub(crate) async fn check_for_update(
    app: AppHandle,
    endpoint: Option<String>,
) -> Result<UpdateCheckResult, String> {
    let endpoints = resolve_endpoints(&get_updater_config(app), endpoint)?;
    let mut result = UpdateCheckResult {
        status: "up-to-date",
        current_version: CURRENT_VERSION,
        update: None,
        message: None,
    };
    if endpoints.is_empty() {
        result.status = "unconfigured";
        result.message = Some(UNCONFIGURED_MESSAGE);
        return Ok(result);
    }

    let client = https_client(Duration::from_secs(10))?;
    let mut last_error = None;
    for endpoint in endpoints {
        match fetch_manifest(&client, endpoint).await {
            Ok(update) => {
                if let Some(update) = update {
                    if compare_versions(CURRENT_VERSION, &update.version)?.is_lt() {
                        result.status = "available";
                        result.update = Some(update);
                    }
                }
                return Ok(result);
            }
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| "无法检查更新。".to_owned()))
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn download_update(
    app: AppHandle,
    endpoint: Option<String>,
    state: tauri::State<'_, StagedUpdateState>,
) -> Result<DownloadUpdateResult, String> {
    let config = get_updater_config(app.clone());
    let endpoints = resolve_endpoints(&config, endpoint)?;
    if endpoints.is_empty() {
        return Err(UNCONFIGURED_MESSAGE.to_owned());
    }
    if !config.has_pubkey {
        return Err("Updater signing public key is not configured".to_owned());
    }
    let progress = Arc::new(Mutex::new(DownloadProgress::default()));
    let updater = app
        .updater_builder()
        .endpoints(endpoints.clone())
        .map_err(|error| format!("Invalid updater endpoint: {error}"))?
        .configure_client(|client| client.https_only(true))
        .version_comparator(|current, release| current.cmp_precedence(&release.version).is_lt());
    #[cfg(windows)]
    let updater = {
        let app = app.clone();
        let progress = Arc::clone(&progress);
        updater.on_before_exit(move || {
            progress
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .emit(&app, "restarting");
            app.cleanup_before_exit();
        })
    };
    let updater = updater
        .build()
        .map_err(|error| format!("Could not initialize signed updater: {error}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|error| format!("Could not check signed update: {error}"))?
    else {
        return Ok(DownloadUpdateResult {
            status: "up-to-date",
            version: None,
        });
    };
    trusted_release_url(update.download_url.as_str())?;
    let endpoint = endpoints.first().map(Url::as_str);
    if state.ready_version().as_deref() == Some(update.version.as_str())
        && state.ready_endpoint().as_deref() == endpoint
    {
        return Ok(DownloadUpdateResult {
            status: "ready",
            version: Some(update.version),
        });
    }
    let callback_progress = Arc::clone(&progress);
    let callback_app = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                let mut progress = callback_progress
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                progress.downloaded += chunk as u64;
                progress.total = total;
                progress.emit(&callback_app, "downloading");
            },
            || {},
        )
        .await
        .map_err(|error| format!("Could not download signed update: {error}"))?;
    let version = update.version.clone();
    let endpoint = endpoints.first().map(Url::to_string).unwrap_or_default();
    state.store(StagedUpdate {
        version: version.clone(),
        url: update.download_url.to_string(),
        endpoint,
        bytes,
        update,
    });
    Ok(DownloadUpdateResult {
        status: "ready",
        version: Some(version),
    })
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn apply_downloaded_update(
    app: AppHandle,
    endpoint: Option<String>,
    version: Option<String>,
    state: tauri::State<'_, StagedUpdateState>,
) -> Result<&'static str, String> {
    install_update(app, endpoint, version, state).await
}
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    endpoint: Option<String>,
    version: Option<String>,
    state: tauri::State<'_, StagedUpdateState>,
) -> Result<&'static str, String> {
    if let Some(staged) = state.take_matching(version.as_deref()) {
        trusted_release_url(&staged.url)?;
        staged
            .update
            .install(&staged.bytes)
            .map_err(|error| format!("Could not install signed update: {error}"))?;
        app.restart();
    }
    let config = get_updater_config(app.clone());
    let endpoints = resolve_endpoints(&config, endpoint)?;
    if endpoints.is_empty() {
        return Err(UNCONFIGURED_MESSAGE.to_owned());
    }
    if !config.has_pubkey {
        return Err("当前构建未配置 Tauri 更新签名公钥。".to_owned());
    }

    let progress = Arc::new(Mutex::new(DownloadProgress::default()));
    let updater = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|error| format!("无效的更新源：{error}"))?
        .configure_client(|client| client.https_only(true))
        .version_comparator(|current, release| current.cmp_precedence(&release.version).is_lt());
    #[cfg(windows)]
    let updater = {
        let app = app.clone();
        let progress = Arc::clone(&progress);
        // Tauri hands relaunch to the Windows installer and exits after starting it.
        updater.on_before_exit(move || {
            progress
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .emit(&app, "restarting");
            app.cleanup_before_exit();
        })
    };
    let updater = updater
        .build()
        .map_err(|error| format!("无法初始化签名更新：{error}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|error| format!("无法检查签名更新：{error}"))?
    else {
        return Ok("up-to-date");
    };
    trusted_release_url(update.download_url.as_str())?;

    update
        .download_and_install(
            |chunk, total| {
                let mut progress = progress.lock().unwrap_or_else(|error| error.into_inner());
                progress.downloaded += chunk as u64;
                progress.total = total;
                progress.emit(&app, "downloading");
            },
            || {
                progress
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .emit(&app, "installing");
            },
        )
        .await
        .map_err(|error| format!("无法安装签名更新：{error}"))?;
    progress
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .emit(&app, "restarting");
    app.restart()
}

#[cfg(not(desktop))]
#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    endpoint: Option<String>,
) -> Result<&'static str, String> {
    let _ = (app, endpoint, version);
    Err("桌面端才支持安装更新。".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compares_semver_tags_and_prereleases() {
        for (current, available, ordering) in [
            ("0.2.0", "0.2.1", Ordering::Less),
            ("0.2.0", "v0.3.0", Ordering::Less),
            ("0.2.0", "0.2.0", Ordering::Equal),
            ("0.2.0+current", "V0.2.0+release", Ordering::Equal),
            ("0.2.0", "0.2.0-rc.1", Ordering::Greater),
            ("0.2.1-rc.2", "0.2.1-rc.10", Ordering::Less),
            ("0.2.1-rc.1", "0.2.1", Ordering::Less),
        ] {
            assert_eq!(compare_versions(current, available).unwrap(), ordering);
        }
        assert!(compare_versions("0.2.0", "latest").is_err());
        assert!(compare_versions("0.2.0", "0.02.0").is_err());
    }

    #[test]
    fn parses_windows_platform_manifest_metadata() {
        for platform in ["windows-x86_64", "windows-x86_64-nsis"] {
            let release = parse_release_manifest(&json!({
                "version": "v0.2.1",
                "notes": "Desktop update",
                "pub_date": "2026-12-08T12:00:00Z",
                "platforms": {
                    (platform): {
                        "url": "https://releases.inkos.app/inkos.exe",
                        "signature": "release signature",
                        "sha256": "a".repeat(64),
                    },
                    "darwin-x86_64": { "url": "https://releases.inkos.app/inkos.dmg" },
                },
            }))
            .unwrap();
            assert_eq!(release.version, "0.2.1");
            assert_eq!(release.notes.as_deref(), Some("Desktop update"));
            assert_eq!(release.pub_date.as_deref(), Some("2026-12-08T12:00:00Z"));
            assert_eq!(release.url, "https://releases.inkos.app/inkos.exe");
            assert_eq!(release.signature.as_deref(), Some("release signature"));
            assert_eq!(release.sha256, Some("a".repeat(64)));
        }
    }

    #[test]
    fn prioritizes_explicit_nsis_artifact_and_uses_manifest_hash_when_needed() {
        let release = parse_release_manifest(&json!({
            "version": "0.3.0-rc.1",
            "url": "https://releases.inkos.app/flat.exe",
            "signature": "flat signature",
            "sha256": "b".repeat(64),
            "platforms": {
                "windows-x86_64": { "url": "https://releases.inkos.app/generic.exe" },
                "windows-x86_64-nsis": {
                    "url": "https://releases.inkos.app/nsis.exe",
                    "signature": "nsis signature",
                },
            },
        }))
        .unwrap();
        assert_eq!(release.url, "https://releases.inkos.app/nsis.exe");
        assert_eq!(release.signature.as_deref(), Some("nsis signature"));
        assert_eq!(release.sha256, Some("b".repeat(64)));
    }

    #[test]
    fn parses_flat_manifest_and_rejects_invalid_artifacts() {
        let manifest = json!({
            "version": "0.2.1",
            "notes": "Installer update",
            "pub_date": "2026-12-08T00:00:00Z",
            "url": "https://releases.inkos.app/inkos.msi",
            "signature": "flat signature",
            "sha256": "c".repeat(64),
        });
        let release = parse_release_manifest(&manifest).unwrap();
        assert_eq!(release.url, "https://releases.inkos.app/inkos.msi");
        assert_eq!(release.signature.as_deref(), Some("flat signature"));
        assert_eq!(release.sha256, Some("c".repeat(64)));
        assert_eq!(release.notes.as_deref(), Some("Installer update"));
        assert_eq!(release.pub_date.as_deref(), Some("2026-12-08T00:00:00Z"));

        for invalid in [
            json!(null),
            json!({"version": "0.2.1"}),
            json!({"version": "latest", "url": "https://releases.inkos.app/installer.msi"}),
            json!({"version": "0.2.1", "url": "http://example.com/installer.msi"}),
            json!({"version": "0.2.1", "url": "https://releases.inkos.app/installer.msi"}),
        ] {
            assert!(parse_release_manifest(&invalid).is_err());
        }
    }

    #[test]
    fn detects_oss_updater_configuration() {
        let empty = read_updater_config(None);
        assert!(!empty.configured);
        assert!(!empty.has_pubkey);
        assert!(empty.endpoints.is_empty());
        assert_eq!(empty.current_version, CURRENT_VERSION);

        let config = json!({ "pubkey": PLACEHOLDER_PUBKEY, "endpoints": [] });
        let oss = read_updater_config(Some(&config));
        assert!(!oss.configured);
        assert!(!oss.has_pubkey);
        let config =
            json!({ "pubkey": " ", "endpoints": ["https://releases.inkos.app/latest.json"] });
        let blank_key = read_updater_config(Some(&config));
        assert!(!blank_key.configured);
        assert!(!blank_key.has_pubkey);
        assert_eq!(
            blank_key.endpoints,
            ["https://releases.inkos.app/latest.json"]
        );

        let config = json!({ "pubkey": "configured public key", "endpoints": [" "] });
        let blank_endpoint = read_updater_config(Some(&config));
        assert!(!blank_endpoint.configured);
        assert!(blank_endpoint.has_pubkey);
        assert!(blank_endpoint.endpoints.is_empty());

        let config = json!({ "pubkey": "configured public key", "endpoints": ["https://releases.inkos.app/latest.json"] });
        let configured = read_updater_config(Some(&config));
        assert!(configured.configured);
        assert!(configured.has_pubkey);
        assert_eq!(
            configured.endpoints,
            ["https://releases.inkos.app/latest.json"]
        );
    }

    #[test]
    fn validates_https_endpoint_and_installer_urls() {
        let valid = https_url("  HTTPS://example.com/latest.json  ").unwrap();
        assert_eq!(valid.as_str(), "https://example.com/latest.json");
        for invalid in [
            "",
            "http://example.com/latest.json",
            "https://",
            "https:///example.com/latest.json",
            "https:example.com/latest.json",
            "https://name:pass@example.com/latest.json",
            "https://releases.inkos.app/latest json",
            r"https://example.com\latest.json",
            "file:///installer.exe",
        ] {
            assert!(https_url(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn restricts_updater_endpoints_to_official_origins() {
        assert!(trusted_release_url("https://releases.inkos.app/latest.json").is_ok());
        assert!(
            trusted_release_url("https://untrusted.example.test/releases/latest.json").is_err()
        );
        assert!(trusted_release_url(
            "https://github.com/jzhoucdt/folven-canvas/releases/latest/download/latest.json"
        )
        .is_ok());
        assert!(trusted_release_url("https://github.com/jzhoucdt/InkOS/releases/latest.json").is_ok());
        assert!(trusted_release_url("https://github.com/jzhoucdt/folven-canvas/raw/main/latest.json").is_err());
        assert!(trusted_release_url("https://github.com/jzhoucdt/InkOS/raw/main/latest.json").is_err());
        assert!(trusted_release_url("https://dl.jzhou.zj.cn/inkos/latest.json").is_ok());
        assert!(trusted_release_url("https://dl.folven.cn/folven-canvas/latest.json").is_ok());
        assert!(trusted_release_url("https://dl.folven.cn/inkos/latest.json").is_ok());
        assert!(trusted_release_url("https://dl.folven.cn/other/latest.json").is_err());
        assert!(trusted_release_url("http://dl.folven.cn/folven-canvas/latest.json").is_err());
        assert!(trusted_release_url("https://dl.jzhou.zj.cn/other/latest.json").is_err());
        for endpoint in [
            "https://example.com/latest.json",
            "http://releases.inkos.app/latest.json",
            "https://github.com/other/repo/latest.json",
            "https://127.0.0.1/latest.json",
            "https://user:pass@releases.inkos.app/latest.json",
        ] {
            assert!(
                trusted_release_url(endpoint).is_err(),
                "accepted {endpoint}"
            );
        }
    }

    #[test]
    fn every_configured_updater_endpoint_is_trusted() {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let endpoints = config["plugins"]["updater"]["endpoints"].as_array().unwrap();
        assert_eq!(endpoints.len(), 3);
        for endpoint in endpoints {
            assert!(trusted_release_url(endpoint.as_str().unwrap()).is_ok());
        }
    }

    #[test]
    fn parses_optional_minimum_server_version_aliases_and_rejects_invalid_values() {
        for key in ["min_server_version", "minServerVersion"] {
            let manifest = json!({
                "version": "0.9.0", "url": "https://releases.inkos.app/InkOS.exe",
                "signature": "signed", (key): "  v0.8.3  "
            });
            assert_eq!(
                parse_release_manifest(&manifest)
                    .unwrap()
                    .min_server_version
                    .as_deref(),
                Some("0.8.3")
            );
            let invalid = json!({
                "version": "0.9.0", "url": "https://releases.inkos.app/InkOS.exe",
                "signature": "signed", (key): "latest"
            });
            assert!(parse_release_manifest(&invalid).is_err());
        }
    }

    #[test]
    fn staged_state_starts_empty_and_version_filter_is_safe() {
        let state = StagedUpdateState::default();
        assert_eq!(state.ready_version(), None);
        assert_eq!(state.ready_endpoint(), None);
        assert!(state.take_matching(Some("0.9.0")).is_none());
        assert!(state.take_matching(None).is_none());
    }

    #[test]
    fn arbitrary_installer_command_is_absent() {
        assert!(!include_str!("updater.rs").contains(concat!("download_and_run_", "installer")));
    }
}
