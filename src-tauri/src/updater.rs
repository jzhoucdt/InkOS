use std::{cmp::Ordering, time::Duration};

use reqwest::{Client, StatusCode};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;
use url::Url;

#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};
#[cfg(any(windows, test))]
use std::io::{self, Write};
#[cfg(desktop)]
use std::sync::{Arc, Mutex};
#[cfg(any(desktop, windows))]
use tauri::Emitter;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;
#[cfg(any(windows, test))]
use tempfile::{NamedTempFile, TempPath};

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

fn resolve_endpoints(config: &UpdaterConfig, custom: Option<String>) -> Result<Vec<Url>, String> {
    let endpoint = custom
        .filter(|endpoint| !endpoint.trim().is_empty())
        .or_else(|| std::env::var("INKOS_UPDATER_ENDPOINT").ok())
        .filter(|endpoint| !endpoint.trim().is_empty());
    if let Some(endpoint) = endpoint {
        return Ok(vec![https_url(&endpoint)?]);
    }
    config
        .endpoints
        .iter()
        .map(|endpoint| https_url(endpoint))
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

    Ok(AvailableUpdate {
        version: parse_version(&version)?.to_string(),
        notes: manifest_text(manifest, "notes"),
        pub_date: manifest_text(manifest, "pub_date"),
        url: https_url(url)?.to_string(),
        signature: manifest_text(artifact, "signature"),
        sha256: manifest_text(artifact, "sha256").or_else(|| manifest_text(manifest, "sha256")),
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
pub(crate) async fn install_update(
    app: AppHandle,
    endpoint: Option<String>,
) -> Result<&'static str, String> {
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
    https_url(update.download_url.as_str())?;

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
    let _ = (app, endpoint);
    Err("桌面端才支持安装更新。".to_owned())
}

#[cfg(any(windows, test))]
fn installer_extension(filename: &str) -> Result<&'static str, String> {
    let extension = [".exe", ".msi"].into_iter().find(|extension| {
        filename
            .get(filename.len().saturating_sub(extension.len())..)
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(extension))
    });
    let Some(extension) = extension else {
        return Err("安装包文件名必须以 .exe 或 .msi 结尾。".to_owned());
    };
    let stem = &filename[..filename.len() - extension.len()];
    let device = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || device
            .strip_prefix("COM")
            .or_else(|| device.strip_prefix("LPT"))
            .is_some_and(|number| {
                matches!(
                    number,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
                )
            });
    if filename.len() > 128
        || !stem
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        || filename.contains("..")
        || !filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        || reserved
    {
        return Err("安装包文件名必须使用安全的 ASCII 字符。".to_owned());
    }
    Ok(extension)
}

#[cfg(any(windows, test))]
fn expected_sha256(raw: Option<&str>) -> Result<String, String> {
    raw.filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "安装包必须提供 64 位十六进制 SHA-256 校验值。".to_owned())
}

#[cfg(any(windows, test))]
struct InstallerDownload {
    file: NamedTempFile,
    digest: Sha256,
}

#[cfg(any(windows, test))]
impl InstallerDownload {
    fn new(extension: &str) -> io::Result<Self> {
        let file = tempfile::Builder::new()
            .prefix("inkos-update-")
            .suffix(extension)
            .tempfile()?;
        Ok(Self {
            file,
            digest: Sha256::new(),
        })
    }

    fn write_chunk(&mut self, chunk: &[u8]) -> io::Result<()> {
        self.file.write_all(chunk)?;
        self.digest.update(chunk);
        Ok(())
    }

    fn verify(mut self, expected: &str) -> Result<TempPath, String> {
        let actual = format!("{:x}", self.digest.finalize());
        if actual != expected {
            self.file
                .close()
                .map_err(|error| format!("安装包 SHA-256 校验失败，无法删除临时文件：{error}"))?;
            return Err("安装包 SHA-256 校验失败，临时文件已删除。".to_owned());
        }
        self.file
            .flush()
            .map_err(|error| format!("无法写入安装包：{error}"))?;
        Ok(self.file.into_temp_path())
    }
}

#[cfg(windows)]
#[tauri::command]
pub(crate) async fn download_and_run_installer(
    app: AppHandle,
    url: String,
    filename: String,
    expected_sha256: Option<String>,
) -> Result<String, String> {
    use std::{os::windows::process::CommandExt, process::Command};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let url = https_url(&url)?;
    let extension = installer_extension(&filename)?;
    let expected = self::expected_sha256(expected_sha256.as_deref())?;
    let mut response = https_client(Duration::from_secs(600))?
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("无法下载安装包：{error}"))?;
    let mut installer = InstallerDownload::new(extension)
        .map_err(|error| format!("无法创建临时安装包：{error}"))?;
    let mut progress = DownloadProgress {
        downloaded: 0,
        total: response.content_length(),
    };
    progress.emit(&app, "downloading");
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("下载安装包中断：{error}"))?
    {
        installer
            .write_chunk(&chunk)
            .map_err(|error| format!("无法写入安装包：{error}"))?;
        progress.downloaded += chunk.len() as u64;
        progress.emit(&app, "downloading");
    }

    let path = installer.verify(&expected)?;
    let mut command = if extension == ".msi" {
        let root = std::env::var_os("SystemRoot")
            .map(std::path::PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or_else(|| "无法定位 Windows Installer。".to_owned())?;
        let mut command = Command::new(root.join("System32").join("msiexec.exe"));
        command
            .arg("/i")
            .arg(path.as_os_str())
            .args(["/passive", "/norestart"]);
        command
    } else {
        Command::new(path.as_os_str())
    };
    let path = path
        .keep()
        .map_err(|error| format!("无法保存已验证的安装包：{error}"))?;
    progress.emit(&app, "installing");
    if let Err(error) = command.creation_flags(CREATE_NO_WINDOW).spawn() {
        let _ = std::fs::remove_file(&path);
        return Err(format!("无法启动已验证的安装包：{error}"));
    }
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(not(windows))]
#[tauri::command]
pub(crate) async fn download_and_run_installer(
    app: AppHandle,
    url: String,
    filename: String,
    expected_sha256: Option<String>,
) -> Result<String, String> {
    let _ = (app, url, filename, expected_sha256);
    Err("当前系统无法运行 Windows 安装包。".to_owned())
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
                        "url": "https://example.com/inkos.exe",
                        "signature": "release signature",
                        "sha256": "a".repeat(64),
                    },
                    "darwin-x86_64": { "url": "https://example.com/inkos.dmg" },
                },
            }))
            .unwrap();
            assert_eq!(release.version, "0.2.1");
            assert_eq!(release.notes.as_deref(), Some("Desktop update"));
            assert_eq!(release.pub_date.as_deref(), Some("2026-12-08T12:00:00Z"));
            assert_eq!(release.url, "https://example.com/inkos.exe");
            assert_eq!(release.signature.as_deref(), Some("release signature"));
            assert_eq!(release.sha256, Some("a".repeat(64)));
        }
    }

    #[test]
    fn prioritizes_explicit_nsis_artifact_and_uses_manifest_hash_when_needed() {
        let release = parse_release_manifest(&json!({
            "version": "0.3.0-rc.1",
            "url": "https://example.com/flat.exe",
            "signature": "flat signature",
            "sha256": "b".repeat(64),
            "platforms": {
                "windows-x86_64": { "url": "https://example.com/generic.exe" },
                "windows-x86_64-nsis": {
                    "url": "https://example.com/nsis.exe",
                    "signature": "nsis signature",
                },
            },
        }))
        .unwrap();
        assert_eq!(release.url, "https://example.com/nsis.exe");
        assert_eq!(release.signature.as_deref(), Some("nsis signature"));
        assert_eq!(release.sha256, Some("b".repeat(64)));
    }

    #[test]
    fn parses_flat_manifest_and_rejects_invalid_artifacts() {
        let manifest = json!({
            "version": "0.2.1",
            "notes": "Installer update",
            "pub_date": "2026-12-08T00:00:00Z",
            "url": "https://example.com/inkos.msi",
            "signature": "flat signature",
            "sha256": "c".repeat(64),
        });
        let release = parse_release_manifest(&manifest).unwrap();
        assert_eq!(release.url, "https://example.com/inkos.msi");
        assert_eq!(release.signature.as_deref(), Some("flat signature"));
        assert_eq!(release.sha256, Some("c".repeat(64)));
        assert_eq!(release.notes.as_deref(), Some("Installer update"));
        assert_eq!(release.pub_date.as_deref(), Some("2026-12-08T00:00:00Z"));

        for invalid in [
            json!(null),
            json!({"version": "0.2.1"}),
            json!({"version": "latest", "url": "https://example.com/installer.msi"}),
            json!({"version": "0.2.1", "url": "http://example.com/installer.msi"}),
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
        let config = json!({ "pubkey": " ", "endpoints": ["https://example.com/latest.json"] });
        let blank_key = read_updater_config(Some(&config));
        assert!(!blank_key.configured);
        assert!(!blank_key.has_pubkey);
        assert_eq!(blank_key.endpoints, ["https://example.com/latest.json"]);

        let config = json!({ "pubkey": "configured public key", "endpoints": [" "] });
        let blank_endpoint = read_updater_config(Some(&config));
        assert!(!blank_endpoint.configured);
        assert!(blank_endpoint.has_pubkey);
        assert!(blank_endpoint.endpoints.is_empty());

        let config = json!({ "pubkey": "configured public key", "endpoints": ["https://example.com/latest.json"] });
        let configured = read_updater_config(Some(&config));
        assert!(configured.configured);
        assert!(configured.has_pubkey);
        assert_eq!(configured.endpoints, ["https://example.com/latest.json"]);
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
            "https://example.com/latest json",
            r"https://example.com\latest.json",
            "file:///installer.exe",
        ] {
            assert!(https_url(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn validates_ascii_windows_installer_filenames() {
        assert_eq!(
            installer_extension("InkOS-0.2.1_x64-setup.exe").unwrap(),
            ".exe"
        );
        assert_eq!(installer_extension("InkOS.0.2.1_x64.MSI").unwrap(), ".msi");
        for invalid in [
            "",
            ".exe",
            "../inkos.exe",
            r"C:\inkos.msi",
            "inkos/setup.exe",
            "inkos..exe",
            "inkos.exe ",
            "inkos:payload.msi",
            "download.zip",
            "更新.exe",
            "aux.exe",
            "LPT1.backup.msi",
        ] {
            assert!(installer_extension(invalid).is_err(), "accepted {invalid}");
        }
        assert!(installer_extension(&format!("{}.exe", "A".repeat(129))).is_err());
    }

    const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn requires_full_hex_sha256_and_accepts_uppercase() {
        assert_eq!(
            expected_sha256(Some(&ABC_SHA256.to_ascii_uppercase())).unwrap(),
            ABC_SHA256
        );
        assert!(expected_sha256(None).is_err());
        assert!(expected_sha256(Some("0123")).is_err());
        assert!(expected_sha256(Some(&"z".repeat(64))).is_err());
    }

    #[test]
    fn verifies_sha256_written_over_multiple_chunks() {
        let mut download = InstallerDownload::new(".exe").unwrap();
        download.write_chunk(b"a").unwrap();
        download.write_chunk(b"bc").unwrap();
        let path = download.verify(ABC_SHA256).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abc");
        assert_eq!(std::path::Path::new(&path).extension().unwrap(), "exe");
    }

    #[test]
    fn deletes_installer_immediately_on_sha256_mismatch() {
        let mut download = InstallerDownload::new(".msi").unwrap();
        let path = download.file.path().to_owned();
        download.write_chunk(b"invalid installer contents").unwrap();
        assert!(path.exists());
        let error = download.verify(ABC_SHA256).unwrap_err();
        assert!(error.contains("SHA-256"));
        assert!(!path.exists());
    }

    #[test]
    fn drops_partial_installer_after_an_interrupted_download() {
        let mut download = InstallerDownload::new(".exe").unwrap();
        let path = download.file.path().to_owned();
        download.write_chunk(b"partial").unwrap();
        drop(download);
        assert!(!path.exists());
    }
}
