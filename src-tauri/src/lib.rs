use serde::Serialize;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Component, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{ipc::Response, AppHandle, Manager};
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter,
};

mod ocr_sidecar;
mod updater;
#[cfg(desktop)]
mod web_pane;

/// A tile rectangle in raster pixels for a zero-based PDF page.
pub struct PdfTileRequest {
    pub page_index: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// Implementations can be shared with Tauri's blocking thread pool.
pub trait PdfiumTileRenderer: Send + Sync {
    type Error;

    /// Returns tightly packed RGBA pixels in row-major order.
    fn render_tile(&self, pdf: &[u8], request: PdfTileRequest) -> Result<Vec<u8>, Self::Error>;
}

/// A rectangle in the target's world coordinates.
pub struct ViewportBounds {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

pub trait SqliteViewportChunkStore: Send + Sync {
    type Chunk;
    type Error;

    fn read_viewport_chunks(
        &self,
        target_id: &str,
        bounds: ViewportBounds,
    ) -> Result<Vec<Self::Chunk>, Self::Error>;
}

#[derive(Serialize)]
struct RuntimeCapabilities {
    pdfium: bool,
    sqlite: bool,
    tray: bool,
    updater: bool,
}

#[derive(Serialize)]
struct RuntimeInfo {
    platform: &'static str,
    version: &'static str,
    capabilities: RuntimeCapabilities,
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn get_runtime_info() -> RuntimeInfo {
    RuntimeInfo {
        platform: std::env::consts::OS,
        version: env!("CARGO_PKG_VERSION"),
        capabilities: RuntimeCapabilities {
            pdfium: false,
            sqlite: false,
            tray: cfg!(desktop),
            updater: cfg!(desktop),
        },
    }
}

struct TraySettings(AtomicBool);

impl Default for TraySettings {
    fn default() -> Self {
        Self(AtomicBool::new(true))
    }
}

impl TraySettings {
    fn is_enabled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

#[tauri::command]
fn set_minimize_to_tray(enabled: bool, state: tauri::State<'_, TraySettings>) {
    state.inner().0.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn get_minimize_to_tray(state: tauri::State<'_, TraySettings>) -> bool {
    state.is_enabled()
}

#[cfg(any(desktop, test))]
fn should_hide_to_tray_on_close(window_label: &str, minimize_to_tray: bool) -> bool {
    window_label == "main" && minimize_to_tray
}

#[cfg(desktop)]
fn reveal_main_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "打开 InkOS", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "立即同步", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "完全退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &sync, &separator, &quit])?;

    let mut tray = TrayIconBuilder::with_id("inkos-tray")
        .tooltip("InkOS · 后台同步与 P2P 加速")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => reveal_main_window(app),
            "sync" => {
                let _ = app.emit("inkos://tray-sync", ());
            }
            "quit" => {
                reveal_main_window(app);
                if let Some(window) = app.get_window("main") {
                    let _ = window.emit("app-close-requested", ());
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                reveal_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Read up to `length` bytes from a file relative to the app's local data directory.
#[tauri::command]
async fn read_local_file_chunk(
    app: AppHandle,
    path: PathBuf,
    offset: u64,
    length: u32,
) -> Result<Response, String> {
    const MAX_CHUNK_BYTES: u32 = 8 * 1024 * 1024;

    if length > MAX_CHUNK_BYTES {
        return Err(format!(
            "Chunk length must not exceed {MAX_CHUNK_BYTES} bytes"
        ));
    }
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Expected a path relative to the InkOS local data directory".to_owned());
    }

    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| err.to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let root = data_dir.canonicalize().map_err(|err| err.to_string())?;
        let path = root
            .join(path)
            .canonicalize()
            .map_err(|err| err.to_string())?;
        if !path.starts_with(&root) || !path.is_file() {
            return Err("Expected a file inside the InkOS local data directory".to_owned());
        }

        let mut file = File::open(path).map_err(|err| err.to_string())?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|err| err.to_string())?;
        let mut bytes = Vec::new();
        file.take(u64::from(length))
            .read_to_end(&mut bytes)
            .map_err(|err| err.to_string())?;
        Ok(bytes)
    })
    .await
    .map_err(|err| err.to_string())??;

    Ok(Response::new(bytes))
}

#[cfg(windows)]
struct StartupLock(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl StartupLock {
    fn acquire(identifier: &str) -> std::io::Result<Self> {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, WAIT_ABANDONED, WAIT_OBJECT_0},
            System::Threading::{CreateMutexW, WaitForSingleObject, INFINITE},
        };

        let name: Vec<u16> = format!("{identifier}-startup")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // The single-instance plugin creates its activation window after claiming its mutex.
        // Serialize startup until that window exists so a simultaneous launch cannot miss it.
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        if matches!(
            unsafe { WaitForSingleObject(handle, INFINITE) },
            WAIT_OBJECT_0 | WAIT_ABANDONED
        ) {
            return Ok(Self(handle));
        }
        let error = std::io::Error::last_os_error();
        unsafe { CloseHandle(handle) };
        Err(error)
    }
}

#[cfg(windows)]
impl Drop for StartupLock {
    fn drop(&mut self) {
        use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::ReleaseMutex};

        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let startup_lock = StartupLock::acquire(&context.config().identifier)
        .expect("could not serialize InkOS startup");

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        // Return from the synchronous Windows activation message before showing the window.
        let app = app.clone();
        tauri::async_runtime::spawn(async move { reveal_main_window(&app) });
    }));

    #[cfg(desktop)]
    let builder = builder.manage(web_pane::WebPaneRegistry::default());
    let builder = builder
        .plugin(tauri_plugin_process::init())
        .manage(ocr_sidecar::LocalOcr::default())
        .manage(TraySettings::default())
        .invoke_handler(tauri::generate_handler![
            exit_app,
            get_runtime_info,
            set_minimize_to_tray,
            get_minimize_to_tray,
            read_local_file_chunk,
            #[cfg(desktop)]
            web_pane::web_pane_open,
            #[cfg(desktop)]
            web_pane::web_pane_navigate,
            #[cfg(desktop)]
            web_pane::web_pane_open_external,
            #[cfg(desktop)]
            web_pane::web_pane_set_bounds,
            #[cfg(desktop)]
            web_pane::web_pane_close,
            #[cfg(desktop)]
            web_pane::web_pane_get_anchor,
            #[cfg(desktop)]
            web_pane::web_pane_seek_anchor,
            #[cfg(desktop)]
            web_pane::web_pane_capture_region,
            ocr_sidecar::run_local_ocr_cluster,
            updater::get_updater_config,
            updater::check_for_update,
            updater::install_update,
            updater::download_and_run_installer
        ]);

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            setup_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window
                    .state::<web_pane::WebPaneRegistry>()
                    .remove_window(window.label());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Popouts have their own return-to-workspace close handler.
                if window.label() != "main" {
                    return;
                }
                api.prevent_close();
                let settings = window.state::<TraySettings>();
                if should_hide_to_tray_on_close(window.label(), settings.is_enabled()) {
                    let _ = window.hide();
                } else {
                    let _ = window.emit("app-close-requested", ());
                }
            }
        });

    let app = builder
        .build(context)
        .expect("error starting InkOS");
    #[cfg(windows)]
    drop(startup_lock);
    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_close_behavior_follows_tray_setting() {
        let settings = TraySettings::default();
        assert!(should_hide_to_tray_on_close("main", settings.is_enabled()));
        settings.0.store(false, Ordering::Relaxed);
        assert!(!should_hide_to_tray_on_close("main", settings.is_enabled()));
    }

    #[test]
    fn popout_closes_even_when_tray_is_enabled() {
        assert!(!should_hide_to_tray_on_close("popout-abc", true));
    }
}
