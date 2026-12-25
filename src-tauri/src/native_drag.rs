use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_PNG_BYTES: usize = 25 * 1024 * 1024;
const STALE_FILE_TTL: Duration = Duration::from_secs(60 * 60);
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
static FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize)]
pub struct NativeDragResult {
    pub status: &'static str,
    pub path: Option<String>,
}

pub fn decode_and_validate_png(png_base64: &str) -> Result<Vec<u8>, String> {
    let encoded = png_base64
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(png_base64);
    if encoded.is_empty() {
        return Err("PNG payload is empty".to_owned());
    }
    if encoded.len() > MAX_PNG_BYTES.div_ceil(3) * 4 {
        return Err("PNG payload exceeds the 25 MiB limit".to_owned());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|error| format!("Invalid PNG base64: {error}"))?;
    if bytes.is_empty() || bytes.len() > MAX_PNG_BYTES {
        return Err("PNG payload is empty or exceeds the 25 MiB limit".to_owned());
    }
    if !bytes.starts_with(&PNG_SIGNATURE) {
        return Err("Payload does not have a PNG signature".to_owned());
    }
    Ok(bytes)
}

pub fn prune_stale_drag_files(dir: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
                && entry
                    .metadata()
                    .ok()
                    .and_then(|metadata| metadata.modified().ok())
                    .and_then(|modified| now.duration_since(modified).ok())
                    .is_some_and(|age| age > max_age)
        })
        .filter(|entry| fs::remove_file(entry.path()).is_ok())
        .count()
}

pub fn write_temp_drag_png(dir: &Path, png_bytes: &[u8]) -> Result<PathBuf, String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create drag temp directory: {error}"))?;
    prune_stale_drag_files(dir, STALE_FILE_TTL, SystemTime::now());
    let elapsed_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let path = dir.join(format!(
        "folven-selection-{elapsed_ms}-{}.png",
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&path, png_bytes).map_err(|error| format!("Could not write drag PNG: {error}"))?;
    path.canonicalize()
        .map_err(|error| format!("Could not resolve drag PNG path: {error}"))
}

fn normalize_shell_path_str(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.to_owned()
    }
}

#[tauri::command]
pub async fn start_native_selection_drag(
    window: tauri::WebviewWindow,
    png_base64: String,
) -> Result<NativeDragResult, String> {
    let bytes = decode_and_validate_png(&png_base64)?;
    let path = write_temp_drag_png(&std::env::temp_dir().join("folven-canvas-drag"), &bytes)?;
    #[cfg(target_os = "windows")]
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                let result = run_windows_drag(&path);
                let _ = sender.send(result);
            })
            .map_err(|error| format!("Could not schedule native drag: {error}"))?;
        receiver
            .await
            .map_err(|error| format!("Native drag task ended: {error}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        let _ = normalize_shell_path_str(&path.to_string_lossy());
        Ok(NativeDragResult {
            status: "unsupported",
            path: None,
        })
    }
}

#[cfg(target_os = "windows")]
fn run_windows_drag(path: &Path) -> Result<NativeDragResult, String> {
    use windows::{
        core::{implement, BOOL, HRESULT, HSTRING},
        Win32::{
            Foundation::{DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, S_OK},
            System::{
                Ole::{
                    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize,
                    DROPEFFECT,
                },
                SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
            },
            UI::Shell::{BHID_DataObject, IShellItem, SHCreateItemFromParsingName},
        },
    };
    #[implement(IDropSource)]
    struct SelectionDropSource;
    impl IDropSource_Impl for SelectionDropSource_Impl {
        fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
            if escape.as_bool() {
                return DRAGDROP_S_CANCEL;
            }
            if keys.0 & MK_LBUTTON.0 == 0 {
                return DRAGDROP_S_DROP;
            }
            S_OK
        }
        fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
            DRAGDROP_S_USEDEFAULTCURSORS
        }
    }

    unsafe {
        OleInitialize(None)
            .map_err(|error| format!("Could not initialize OLE on the UI thread: {error}"))?;
        struct OleGuard;
        impl Drop for OleGuard {
            fn drop(&mut self) {
                unsafe {
                    OleUninitialize();
                }
            }
        }
        let _ole = OleGuard;
        let path_string = normalize_shell_path_str(&path.to_string_lossy());
        let item: IShellItem =
            SHCreateItemFromParsingName(&HSTRING::from(path_string.as_str()), None)
                .map_err(|error| format!("Could not create Shell item: {error}"))?;
        let data_object = item
            .BindToHandler::<_, windows::Win32::System::Com::IDataObject>(None, &BHID_DataObject)
            .map_err(|error| format!("Could not create Shell drag data: {error}"))?;
        let drop_source: IDropSource = SelectionDropSource.into();
        let mut effect = DROPEFFECT(0);
        let result = DoDragDrop(&data_object, &drop_source, DROPEFFECT(1), &mut effect);
        if result == DRAGDROP_S_DROP {
            Ok(NativeDragResult {
                status: "dropped",
                path: Some(path_string),
            })
        } else if result == DRAGDROP_S_CANCEL {
            Ok(NativeDragResult {
                status: "cancelled",
                path: Some(path_string),
            })
        } else {
            Err(format!("Windows drag operation failed: {result:?}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn sample_png() -> Vec<u8> {
        vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3]
    }
    fn encode(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }
    fn temp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "folven-native-drag-test-{name}-{}",
            FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn decodes_png_with_and_without_data_url_prefix() {
        let bytes = sample_png();
        let encoded = encode(&bytes);
        assert_eq!(decode_and_validate_png(&encoded).unwrap(), bytes);
        assert_eq!(
            decode_and_validate_png(&format!("data:image/png;base64,{encoded}")).unwrap(),
            bytes
        );
    }

    #[test]
    fn rejects_invalid_png_payloads() {
        assert!(decode_and_validate_png("").is_err());
        assert!(decode_and_validate_png("%%%bad%%%").is_err());
        assert!(decode_and_validate_png(&encode(b"not a png")).is_err());
        assert!(decode_and_validate_png(&"A".repeat(MAX_PNG_BYTES.div_ceil(3) * 4 + 4)).is_err());
    }

    #[test]
    fn writes_exact_png_bytes_and_prunes_only_stale_pngs() {
        let dir = temp_dir("files");
        let bytes = sample_png();
        let path = write_temp_drag_png(&dir, &bytes).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let stale = dir.join("old.png");
        let fresh = dir.join("fresh.png");
        fs::write(&stale, b"old").unwrap();
        fs::write(&fresh, b"fresh").unwrap();
        let now = SystemTime::now();
        let old_time = now - Duration::from_secs(3601);
        use std::fs::{File, FileTimes};
        File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_times(FileTimes::new().set_modified(old_time))
            .unwrap();
        assert_eq!(
            prune_stale_drag_files(&dir, Duration::from_secs(3600), now),
            1
        );
        assert!(!stale.exists());
        assert!(fresh.exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn normalizes_windows_verbatim_paths_for_shell_drag() {
        assert_eq!(
            normalize_shell_path_str(r"\\?\C:\Users\Demo\Temp\selection.png"),
            r"C:\Users\Demo\Temp\selection.png"
        );
        assert_eq!(
            normalize_shell_path_str(r"\\?\UNC\server\share\selection.png"),
            r"\\server\share\selection.png"
        );
        assert_eq!(
            normalize_shell_path_str(r"C:\Temp\selection.png"),
            r"C:\Temp\selection.png"
        );
    }
}
