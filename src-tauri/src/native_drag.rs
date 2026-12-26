use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX_PNG_BYTES: usize = 25 * 1024 * 1024;
const STALE_FILE_TTL: Duration = Duration::from_secs(60 * 60);
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
static FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static DRAG_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static STAGED: OnceLock<Mutex<VecDeque<StagedFile>>> = OnceLock::new();

struct StagedFile {
    id: String,
    path: PathBuf,
    png_bytes: Vec<u8>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedNativeDrag {
    pub staged_id: String,
    pub path: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartNativeDragRequest {
    pub staged_id: Option<String>,
    pub png_base64: Option<String>,
    pub pointer_type: Option<String>,
    pub origin_screen_x: Option<f64>,
    pub origin_screen_y: Option<f64>,
    pub preview_width: Option<f64>,
    pub preview_height: Option<f64>,
    pub dpr: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDragResult {
    pub status: &'static str,
    pub path: Option<String>,
    pub drop_effect: u32,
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
                .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
                && entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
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

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_shell_path_str(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.to_owned()
    }
}

fn cache() -> &'static Mutex<VecDeque<StagedFile>> {
    STAGED.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn stage_bytes(bytes: Vec<u8>) -> Result<StagedNativeDrag, String> {
    let dir = std::env::temp_dir().join("folven-canvas-drag");
    let path = write_temp_drag_png(&dir, &bytes)?;
    let id = format!(
        "{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let mut entries = cache()
        .lock()
        .map_err(|_| "Staged drag cache is unavailable".to_owned())?;
    entries.push_back(StagedFile {
        id: id.clone(),
        path: path.clone(),
        png_bytes: bytes,
    });
    while entries.len() > 4 {
        entries.pop_front();
    }
    Ok(StagedNativeDrag {
        staged_id: id,
        path: path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub fn stage_native_selection_drag(png_base64: String) -> Result<StagedNativeDrag, String> {
    stage_bytes(decode_and_validate_png(&png_base64)?)
}

struct DragGuard;
impl DragGuard {
    fn acquire() -> Option<Self> {
        DRAG_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}
impl Drop for DragGuard {
    fn drop(&mut self) {
        DRAG_IN_PROGRESS.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub async fn start_native_selection_drag(
    window: tauri::WebviewWindow,
    request: StartNativeDragRequest,
) -> Result<NativeDragResult, String> {
    let Some(_guard) = DragGuard::acquire() else {
        return Ok(NativeDragResult {
            status: "busy",
            path: None,
            drop_effect: 0,
        });
    };
    let staged = if let Some(id) = request.staged_id.as_deref() {
        cache()
            .lock()
            .map_err(|_| "Staged drag cache is unavailable".to_owned())?
            .iter()
            .find(|entry| entry.id == id)
            .map(|entry| (entry.path.clone(), entry.png_bytes.clone()))
    } else {
        None
    };
    let (path, bytes) = if let Some(staged) = staged {
        staged
    } else if let Some(encoded) = request.png_base64.as_deref() {
        let bytes = decode_and_validate_png(encoded)?;
        let path = write_temp_drag_png(&std::env::temp_dir().join("folven-canvas-drag"), &bytes)?;
        (path, bytes)
    } else {
        return Err("A stagedId or pngBase64 is required".to_owned());
    };
    #[cfg(windows)]
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                let result = run_windows_drag(&path, &bytes, request);
                let _ = sender.send(result);
            })
            .map_err(|error| format!("Could not schedule native drag: {error}"))?;
        receiver
            .await
            .map_err(|error| format!("Native drag task ended: {error}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (window, path, bytes, request);
        Ok(NativeDragResult {
            status: "unsupported",
            path: None,
            drop_effect: 0,
        })
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragDecision {
    Continue,
    Drop,
    Cancel,
}
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug)]
struct ContinueDragTracker {
    pen: bool,
    saw_pressed: bool,
    started: Instant,
}
#[cfg_attr(not(windows), allow(dead_code))]
impl ContinueDragTracker {
    fn new(pointer_type: Option<&str>, started: Instant) -> Self {
        Self {
            pen: pointer_type == Some("pen"),
            saw_pressed: false,
            started,
        }
    }
    fn update(
        &mut self,
        escape: bool,
        key_state: u32,
        async_lbutton_down: bool,
        now: Instant,
    ) -> DragDecision {
        if escape {
            return DragDecision::Cancel;
        }
        let pressed = key_state & 1 != 0 || async_lbutton_down;
        if !self.pen {
            return if pressed {
                DragDecision::Continue
            } else {
                DragDecision::Drop
            };
        }
        if pressed {
            self.saw_pressed = true;
            DragDecision::Continue
        } else if self.saw_pressed || now.duration_since(self.started) >= Duration::from_millis(120)
        {
            DragDecision::Drop
        } else {
            DragDecision::Continue
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_hdrop_bytes(normalized_path: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(20 + (normalized_path.encode_utf16().count() + 2) * 2);
    bytes.extend_from_slice(&20u32.to_le_bytes());
    bytes.extend_from_slice(&0i32.to_le_bytes());
    bytes.extend_from_slice(&0i32.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
    bytes.extend_from_slice(&1u32.to_le_bytes());
    for unit in normalized_path.encode_utf16().chain([0, 0]) {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn spring_pop_scale(elapsed_secs: f64) -> f64 {
    let t = (elapsed_secs / 0.22).clamp(0.0, 1.0);
    if t < 0.5 {
        let progress = t * 2.0;
        0.86 + 0.18 * (1.0 - (1.0 - progress).powi(3))
    } else {
        let progress = (t - 0.5) * 2.0;
        1.04 - 0.04 * progress * progress * (3.0 - 2.0 * progress)
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn render_preview_frame_bgra(
    thumb: &[u8],
    width: usize,
    height: usize,
    pad: usize,
    radius: f32,
    phase: f32,
    scale: f32,
) -> Vec<u8> {
    let fw = width + pad * 2;
    let fh = height + pad * 2;
    let mut out = vec![0u8; fw * fh * 4];
    let lerp = |a: [f32; 3], b: [f32; 3], t: f32| {
        [
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
        ]
    };
    let stops = [
        [246., 184., 208.],
        [201., 182., 248.],
        [156., 216., 248.],
        [247., 212., 168.],
    ];
    for y in 0..fh {
        for x in 0..fw {
            let cx = fw as f32 * 0.5;
            let cy = fh as f32 * 0.5;
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let hx = width as f32 * scale * 0.5;
            let hy = height as f32 * scale * 0.5;
            let qx = dx.abs() - (hx - radius);
            let qy = dy.abs() - (hy - radius);
            let sdf = qx.max(qy).min(0.0) + qx.max(0.0).hypot(qy.max(0.0)) - radius;
            let angle = dy.atan2(dx) + phase;
            let u = (angle / std::f32::consts::TAU).rem_euclid(1.0) * 4.0;
            let color = lerp(
                stops[u.floor() as usize % 4],
                stops[(u.floor() as usize + 1) % 4],
                u.fract(),
            );
            let glow = ((1.0 - sdf.abs() / 16.0).clamp(0.0, 1.0) * 0.42).min(if sdf < 0.0 {
                0.12
            } else {
                0.42
            });
            let shadow_qx = dx.abs() - (hx - radius);
            let shadow_qy = (dy - 3.0).abs() - (hy - radius);
            let shadow_sdf = shadow_qx.max(shadow_qy).min(0.0)
                + shadow_qx.max(0.0).hypot(shadow_qy.max(0.0))
                - radius;
            let shadow = if shadow_sdf > 0.0 {
                0.20 * (-shadow_sdf * shadow_sdf / (2.0 * 7.0 * 7.0)).exp()
            } else {
                0.0
            };
            let ix = (dx / scale + width as f32 * 0.5).floor() as isize;
            let iy = (dy / scale + height as f32 * 0.5).floor() as isize;
            let mut a = (glow + shadow * (1.0 - glow)).clamp(0.0, 1.0);
            let mut rgb = [
                (color[0] / 255.0 * glow + 0.035 * shadow * (1.0 - glow)).clamp(0.0, a),
                (color[1] / 255.0 * glow + 0.035 * shadow * (1.0 - glow)).clamp(0.0, a),
                (color[2] / 255.0 * glow + 0.04 * shadow * (1.0 - glow)).clamp(0.0, a),
            ];
            let card_coverage = (0.5 - sdf).clamp(0.0, 1.0);
            if ix >= 0
                && iy >= 0
                && (ix as usize) < width
                && (iy as usize) < height
                && card_coverage > 0.0
            {
                let at = (iy as usize * width + ix as usize) * 4;
                let alpha = (thumb[at + 3] as f32 / 255.0) * 0.84 * card_coverage;
                rgb = [
                    thumb[at] as f32 / 255.0 * alpha + rgb[0] * (1.0 - alpha),
                    thumb[at + 1] as f32 / 255.0 * alpha + rgb[1] * (1.0 - alpha),
                    thumb[at + 2] as f32 / 255.0 * alpha + rgb[2] * (1.0 - alpha),
                ];
                a = (alpha + a * (1.0 - alpha)).clamp(0.0, 1.0);
                if sdf > -1.5 && sdf <= 0.5 {
                    let rim = 0.42 * card_coverage;
                    rgb = [
                        rgb[0] * (1.0 - rim) + a * rim,
                        rgb[1] * (1.0 - rim) + a * rim,
                        rgb[2] * (1.0 - rim) + a * rim,
                    ];
                }
            }
            let a_u8 = (a * 255.0).round().clamp(0.0, 255.0) as u8;
            let max_c = a_u8 as f32;
            let at = (y * fw + x) * 4;
            out[at] = (rgb[2].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 1] = (rgb[1].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 2] = (rgb[0].clamp(0.0, a) * 255.0).round().clamp(0.0, max_c) as u8;
            out[at + 3] = a_u8;
        }
    }
    out
}

#[cfg(windows)]
struct PreviewState {
    hwnd: windows::Win32::Foundation::HWND,
    frame: Vec<u8>,
    thumb: Vec<u8>,
    thumb_width: usize,
    thumb_height: usize,
    pad: usize,
    dpr: f32,
    width: i32,
    height: i32,
    started: Instant,
    origin: Option<(f64, f64)>,
}
#[cfg(windows)]
unsafe impl Send for PreviewState {}

#[cfg(windows)]
static PREVIEW: OnceLock<Mutex<Option<PreviewState>>> = OnceLock::new();
#[cfg(windows)]
static PREVIEW_CLASS: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
fn preview_state() -> &'static Mutex<Option<PreviewState>> {
    PREVIEW.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
unsafe extern "system" fn preview_wnd_proc(
    hwnd: windows::Win32::Foundation::HWND,
    message: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::WindowsAndMessaging::{
        DefWindowProcW, HTTRANSPARENT, MA_NOACTIVATE, WM_MOUSEACTIVATE, WM_NCHITTEST, WM_TIMER,
    };
    match message {
        WM_NCHITTEST => windows::Win32::Foundation::LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => windows::Win32::Foundation::LRESULT(MA_NOACTIVATE as isize),
        WM_TIMER => {
            tick_preview();
            windows::Win32::Foundation::LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
    }
}

#[cfg(windows)]
fn decode_png_rgba(bytes: &[u8]) -> Result<(Vec<u8>, usize, usize), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("Could not decode drag PNG: {e}"))?;
    let mut output = vec![0; reader.output_buffer_size().unwrap_or(0)];
    let info = reader
        .next_frame(&mut output)
        .map_err(|e| format!("Could not decode drag PNG frame: {e}"))?;
    let pixels = &output[..info.buffer_size()];
    let width = info.width as usize;
    let height = info.height as usize;
    let mut rgba = Vec::with_capacity(width * height * 4);
    match info.color_type {
        png::ColorType::Rgba => rgba.extend_from_slice(pixels),
        png::ColorType::Rgb => {
            for p in pixels.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[p[0], p[1], p[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for p in pixels.as_chunks::<2>().0 {
                rgba.extend_from_slice(&[p[0], p[0], p[0], p[1]]);
            }
        }
        png::ColorType::Grayscale => {
            for &v in pixels {
                rgba.extend_from_slice(&[v, v, v, 255]);
            }
        }
        png::ColorType::Indexed => {
            return Err("Indexed drag PNG was not expanded by the decoder".to_owned())
        }
    }
    Ok((rgba, width, height))
}

#[cfg(windows)]
fn create_preview_window(
    png: &[u8],
    request: &StartNativeDragRequest,
) -> Result<PreviewWindowGuard, String> {
    use windows::{
        core::w,
        Win32::{
            Foundation::HWND,
            System::LibraryLoader::GetModuleHandleW,
            UI::WindowsAndMessaging::{
                CreateWindowExW, RegisterClassW, SetTimer, ShowWindow, SW_SHOWNOACTIVATE,
                WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
                WS_EX_TRANSPARENT, WS_POPUP,
            },
        },
    };
    unsafe {
        let module = GetModuleHandleW(None).map_err(|e| e.to_string())?;
        if !PREVIEW_CLASS.swap(true, Ordering::AcqRel) {
            let class = WNDCLASSW {
                lpfnWndProc: Some(preview_wnd_proc),
                hInstance: module.into(),
                lpszClassName: w!("FolvenCanvasNativeDragPreview"),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                PREVIEW_CLASS.store(false, Ordering::Release);
                return Err("Could not register native drag preview window class".to_owned());
            }
        }
        let (rgba, tw, th) = decode_png_rgba(png)?;
        let dpr = request.dpr.unwrap_or(1.0).clamp(0.5, 4.0) as f32;
        let bound = 180.0 * dpr;
        let longest = tw.max(th) as f32;
        let ratio = if longest < 72.0 * dpr {
            72.0 * dpr / longest
        } else if longest > bound {
            bound / longest
        } else {
            1.0
        };
        let width = ((tw as f32 * ratio).round() as usize).max(1);
        let height = ((th as f32 * ratio).round() as usize).max(1);
        let thumb = if width == tw && height == th {
            rgba
        } else {
            resize_rgba_bilinear(&rgba, tw, th, width, height)
        };
        let pad = (24.0 * dpr).round() as usize;
        let frame = render_preview_frame_bgra(&thumb, width, height, pad, 14.0 * dpr, 0.0, 0.86);
        let fw = (width + pad * 2) as i32;
        let fh = (height + pad * 2) as i32;
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            w!("FolvenCanvasNativeDragPreview"),
            w!(""),
            WS_POPUP,
            0,
            0,
            fw,
            fh,
            Some(HWND::default()),
            None,
            Some(module.into()),
            None,
        )
        .map_err(|e| e.to_string())?;
        let guard = PreviewWindowGuard { hwnd };
        let _ = SetTimer(Some(hwnd), 1, 16, None);
        let origin = request.origin_screen_x.zip(request.origin_screen_y);
        *preview_state()
            .lock()
            .map_err(|_| "Preview state unavailable".to_owned())? = Some(PreviewState {
            hwnd,
            frame,
            thumb,
            thumb_width: width,
            thumb_height: height,
            pad,
            dpr,
            width: fw,
            height: fh,
            started: Instant::now(),
            origin,
        });
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        tick_preview();
        Ok(guard)
    }
}

#[cfg(windows)]
fn resize_rgba_bilinear(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0; dw * dh * 4];
    for y in 0..dh {
        for x in 0..dw {
            let fx = (x as f32 + 0.5) * sw as f32 / dw as f32 - 0.5;
            let fy = (y as f32 + 0.5) * sh as f32 / dh as f32 - 0.5;
            let x0 = fx.floor().max(0.) as usize;
            let y0 = fy.floor().max(0.) as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let y1 = (y0 + 1).min(sh - 1);
            let tx = fx.fract().clamp(0., 1.);
            let ty = fy.fract().clamp(0., 1.);
            for c in 0..4 {
                let a = src[(y0 * sw + x0) * 4 + c] as f32;
                let b = src[(y0 * sw + x1) * 4 + c] as f32;
                let d = src[(y1 * sw + x0) * 4 + c] as f32;
                let e = src[(y1 * sw + x1) * 4 + c] as f32;
                out[(y * dw + x) * 4 + c] =
                    ((a + (b - a) * tx) * (1. - ty) + (d + (e - d) * tx) * ty).round() as u8;
            }
        }
    }
    out
}

#[cfg(windows)]
fn tick_preview() {
    use windows::Win32::{
        Foundation::{POINT, SIZE},
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
            SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            BLENDFUNCTION, DIB_RGB_COLORS,
        },
        UI::WindowsAndMessaging::{GetCursorPos, UpdateLayeredWindow, ULW_ALPHA},
    };
    let state_guard = preview_state().lock();
    let Ok(mut state_guard) = state_guard else {
        return;
    };
    let Some(state) = state_guard.as_mut() else {
        return;
    };
    unsafe {
        let elapsed = state.started.elapsed().as_secs_f64();
        state.frame = render_preview_frame_bgra(
            &state.thumb,
            state.thumb_width,
            state.thumb_height,
            state.pad,
            14.0 * state.dpr,
            (elapsed as f32 * 0.8).rem_euclid(std::f32::consts::TAU),
            spring_pop_scale(elapsed) as f32,
        );
        let mut cursor = POINT::default();
        let _ = GetCursorPos(&mut cursor);
        let progress = (state.started.elapsed().as_secs_f64() / 0.11).clamp(0., 1.);
        let mut x = cursor.x;
        let mut y = cursor.y;
        if let Some((ox, oy)) = state.origin {
            if (ox - cursor.x as f64).hypot(oy - cursor.y as f64) < 900. {
                x = (ox + (cursor.x as f64 - ox) * progress) as i32;
                y = (oy + (cursor.y as f64 - oy) * progress) as i32;
            }
        }
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(Some(screen));
        let mut bits = std::ptr::null_mut();
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: state.width,
                biHeight: -state.height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let Ok(bitmap) = CreateDIBSection(Some(memory), &info, DIB_RGB_COLORS, &mut bits, None, 0)
        else {
            let _ = DeleteDC(memory);
            let _ = ReleaseDC(None, screen);
            return;
        };
        if !bits.is_null() {
            std::ptr::copy_nonoverlapping(
                state.frame.as_ptr(),
                bits.cast::<u8>(),
                state.frame.len(),
            );
        }
        let prior = SelectObject(memory, bitmap.into());
        let size = SIZE {
            cx: state.width,
            cy: state.height,
        };
        let point = POINT {
            x: x - state.width / 2,
            y: y - state.height / 2,
        };
        let source = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let _ = UpdateLayeredWindow(
            state.hwnd,
            Some(screen),
            Some(&point),
            Some(&size),
            Some(memory),
            Some(&source),
            windows::Win32::Foundation::COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        );
        let _ = SelectObject(memory, prior);
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        let _ = ReleaseDC(None, screen);
    }
}

#[cfg(windows)]
struct PreviewWindowGuard {
    hwnd: windows::Win32::Foundation::HWND,
}
#[cfg(windows)]
impl Drop for PreviewWindowGuard {
    fn drop(&mut self) {
        use windows::Win32::UI::WindowsAndMessaging::{DestroyWindow, KillTimer};
        unsafe {
            let _ = KillTimer(Some(self.hwnd), 1);
            let _ = DestroyWindow(self.hwnd);
        }
        if let Ok(mut state) = preview_state().lock() {
            *state = None;
        }
    }
}

#[cfg(windows)]
fn run_windows_drag(
    path: &Path,
    png: &[u8],
    request: StartNativeDragRequest,
) -> Result<NativeDragResult, String> {
    use windows::{
        core::{implement, BOOL, HRESULT},
        Win32::{
            Foundation::{DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, S_OK},
            System::{
                Ole::{
                    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize,
                    DROPEFFECT,
                },
                SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
            },
            UI::Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON},
        },
    };
    let _ = (request.preview_width, request.preview_height);
    unsafe {
        let init = OleInitialize(None);
        if init.is_err() {
            return Err(format!(
                "Could not initialize OLE on UI thread: {:?}",
                init.err()
            ));
        }
        struct OleGuard;
        impl Drop for OleGuard {
            fn drop(&mut self) {
                unsafe {
                    OleUninitialize();
                }
            }
        }
        let _ole = OleGuard;
        let _ = ReleaseCapture();
        if request.pointer_type.as_deref() != Some("pen")
            && (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) == 0
        {
            return Ok(NativeDragResult {
                status: "released",
                path: Some(path.to_string_lossy().into_owned()),
                drop_effect: 0,
            });
        }
        #[implement(IDropSource)]
        struct Source {
            tracker: Mutex<ContinueDragTracker>,
        }
        impl IDropSource_Impl for Source_Impl {
            fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
                let down = unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 };
                let mut tracker = self.tracker.lock().unwrap();
                match tracker.update(
                    escape.as_bool(),
                    if keys.0 & MK_LBUTTON.0 != 0 { 1 } else { 0 },
                    down,
                    Instant::now(),
                ) {
                    DragDecision::Continue => S_OK,
                    DragDecision::Drop => DRAGDROP_S_DROP,
                    DragDecision::Cancel => DRAGDROP_S_CANCEL,
                }
            }
            fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
                tick_preview();
                windows::Win32::Foundation::DRAGDROP_S_USEDEFAULTCURSORS
            }
        }
        let source: IDropSource = Source {
            tracker: Mutex::new(ContinueDragTracker::new(
                request.pointer_type.as_deref(),
                Instant::now(),
            )),
        }
        .into();
        let data = create_file_drop_data_object(&path.to_string_lossy())?;
        let _preview = create_preview_window(png, &request).ok();
        let mut effect = DROPEFFECT(0);
        let result = DoDragDrop(&data, &source, DROPEFFECT(1), &mut effect);
        let status = if result == DRAGDROP_S_DROP {
            "dropped"
        } else if result == DRAGDROP_S_CANCEL {
            "cancelled"
        } else {
            return Err(format!("Windows drag operation failed: {result:?}"));
        };
        Ok(NativeDragResult {
            status,
            path: Some(path.to_string_lossy().into_owned()),
            drop_effect: effect.0,
        })
    }
}

#[cfg(windows)]
fn create_file_drop_data_object(
    path: &str,
) -> Result<windows::Win32::System::Com::IDataObject, String> {
    use std::mem::ManuallyDrop;
    use windows::{
        core::implement,
        Win32::{
            Foundation::{
                DATA_S_SAMEFORMATETC, DV_E_DVASPECT, DV_E_FORMATETC, DV_E_LINDEX, DV_E_TYMED,
                E_NOTIMPL, OLE_E_ADVISENOTSUPPORTED, S_FALSE, S_OK,
            },
            System::{
                Com::{
                    IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumFORMATETC_Impl,
                    DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0,
                    TYMED_HGLOBAL,
                },
                DataExchange::RegisterClipboardFormatW,
                Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            },
        },
    };

    fn formats() -> Vec<FORMATETC> {
        let preferred =
            unsafe { RegisterClipboardFormatW(windows::core::w!("Preferred DropEffect")) } as u16;
        vec![
            FORMATETC {
                cfFormat: 15,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            },
            FORMATETC {
                cfFormat: preferred,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
            },
        ]
    }
    #[implement(IEnumFORMATETC)]
    struct FormatEtcEnum {
        items: Vec<FORMATETC>,
        position: Mutex<usize>,
    }
    impl IEnumFORMATETC_Impl for FormatEtcEnum_Impl {
        fn Next(
            &self,
            count: u32,
            out: *mut FORMATETC,
            fetched: *mut u32,
        ) -> windows::core::HRESULT {
            if out.is_null() {
                return windows::core::HRESULT(0x80004003u32 as i32);
            }
            let mut position = self.position.lock().unwrap();
            let mut copied = 0;
            while copied < count as usize && *position < self.items.len() {
                unsafe {
                    out.add(copied).write(self.items[*position]);
                }
                *position += 1;
                copied += 1;
            }
            if !fetched.is_null() {
                unsafe {
                    *fetched = copied as u32;
                }
            }
            if copied == count as usize {
                S_OK
            } else {
                S_FALSE
            }
        }
        fn Skip(&self, count: u32) -> windows::core::Result<()> {
            let mut p = self.position.lock().unwrap();
            let remaining = self.items.len().saturating_sub(*p);
            *p += (count as usize).min(remaining);
            if count as usize <= remaining {
                Ok(())
            } else {
                Err(windows::core::Error::from_hresult(S_FALSE))
            }
        }
        fn Reset(&self) -> windows::core::Result<()> {
            *self.position.lock().unwrap() = 0;
            Ok(())
        }
        fn Clone(&self) -> windows::core::Result<IEnumFORMATETC> {
            Ok(FormatEtcEnum {
                items: self.items.clone(),
                position: Mutex::new(*self.position.lock().unwrap()),
            }
            .into())
        }
    }
    #[implement(IDataObject)]
    struct FileDropDataObject {
        path: String,
    }
    impl IDataObject_Impl for FileDropDataObject_Impl {
        fn GetData(&self, format: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
            let query = self.QueryGetData(format);
            if query.is_err() {
                return Err(windows::core::Error::from_hresult(query));
            }
            let preferred =
                unsafe { RegisterClipboardFormatW(windows::core::w!("Preferred DropEffect")) }
                    as u16;
            let bytes = if unsafe { (*format).cfFormat } == preferred {
                1u32.to_le_bytes().to_vec()
            } else {
                build_hdrop_bytes(&self.path)
            };
            unsafe {
                let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len())?;
                let ptr = GlobalLock(handle);
                if ptr.is_null() {
                    let _ = windows::Win32::Foundation::GlobalFree(Some(handle));
                    return Err(windows::core::Error::from_thread());
                }
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
                let _ = GlobalUnlock(handle);
                Ok(STGMEDIUM {
                    tymed: TYMED_HGLOBAL.0 as u32,
                    u: STGMEDIUM_0 { hGlobal: handle },
                    pUnkForRelease: ManuallyDrop::new(None),
                })
            }
        }
        fn GetDataHere(
            &self,
            _format: *const FORMATETC,
            _medium: *mut STGMEDIUM,
        ) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(E_NOTIMPL))
        }
        fn QueryGetData(&self, format: *const FORMATETC) -> windows::core::HRESULT {
            if format.is_null() {
                return DV_E_FORMATETC;
            }
            let f = unsafe { &*format };
            let allowed = formats().iter().any(|item| item.cfFormat == f.cfFormat);
            if !allowed {
                return DV_E_FORMATETC;
            }
            if f.dwAspect != DVASPECT_CONTENT.0 {
                return DV_E_DVASPECT;
            }
            if f.lindex != -1 {
                return DV_E_LINDEX;
            }
            if f.tymed & TYMED_HGLOBAL.0 as u32 == 0 {
                return DV_E_TYMED;
            }
            S_OK
        }
        fn GetCanonicalFormatEtc(
            &self,
            input: *const FORMATETC,
            output: *mut FORMATETC,
        ) -> windows::core::HRESULT {
            if input.is_null() || output.is_null() {
                return DV_E_FORMATETC;
            }
            unsafe {
                *output = *input;
                (*output).ptd = std::ptr::null_mut();
            }
            DATA_S_SAMEFORMATETC
        }
        fn SetData(
            &self,
            _: *const FORMATETC,
            _: *const STGMEDIUM,
            _: windows::core::BOOL,
        ) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(E_NOTIMPL))
        }
        fn EnumFormatEtc(&self, direction: u32) -> windows::core::Result<IEnumFORMATETC> {
            if direction != DATADIR_GET.0 as u32 {
                return Err(windows::core::Error::from_hresult(E_NOTIMPL));
            }
            Ok(FormatEtcEnum {
                items: formats(),
                position: Mutex::new(0),
            }
            .into())
        }
        fn DAdvise(
            &self,
            _: *const FORMATETC,
            _: u32,
            _: windows::core::Ref<windows::Win32::System::Com::IAdviseSink>,
        ) -> windows::core::Result<u32> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
        fn DUnadvise(&self, _: u32) -> windows::core::Result<()> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
        fn EnumDAdvise(&self) -> windows::core::Result<windows::Win32::System::Com::IEnumSTATDATA> {
            Err(windows::core::Error::from_hresult(OLE_E_ADVISENOTSUPPORTED))
        }
    }
    let normalized = normalize_shell_path_str(path);
    let object: IDataObject = FileDropDataObject { path: normalized }.into();
    Ok(object)
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let b = sample_png();
        let e = encode(&b);
        assert_eq!(decode_and_validate_png(&e).unwrap(), b);
        assert_eq!(
            decode_and_validate_png(&format!("data:image/png;base64,{e}")).unwrap(),
            b
        );
    }
    #[test]
    fn rejects_invalid_png_payloads() {
        assert!(decode_and_validate_png("").is_err());
        assert!(decode_and_validate_png("%%%bad%%%").is_err());
        assert!(decode_and_validate_png(&encode(b"no png")).is_err());
    }
    #[test]
    fn writes_exact_png_bytes_and_prunes_only_stale_pngs() {
        let dir = temp_dir("files");
        let b = sample_png();
        let path = write_temp_drag_png(&dir, &b).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b);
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
    fn hdrop_contains_header_path_and_double_nul() {
        let path = r"C:\Temp\selection.png";
        let b = build_hdrop_bytes(path);
        assert_eq!(u32::from_le_bytes(b[0..4].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(b[16..20].try_into().unwrap()), 1);
        let units: Vec<u16> = b[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        assert_eq!(
            &units[..path.encode_utf16().count()],
            &path.encode_utf16().collect::<Vec<_>>()
        );
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
    }
    #[test]
    fn hdrop_strips_verbatim_prefixes_before_encoding_paths() {
        assert_eq!(
            normalize_shell_path_str(r"\\?\C:\Temp\a.png"),
            r"C:\Temp\a.png"
        );
        assert_eq!(
            normalize_shell_path_str(r"\\?\UNC\server\share\a.png"),
            r"\\server\share\a.png"
        );
        let b = build_hdrop_bytes(&normalize_shell_path_str(r"\\?\C:\Temp\a.png"));
        let text: String = String::from_utf16(
            &b[20..b.len() - 4]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|u| u16::from_le_bytes(*u))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(text, r"C:\Temp\a.png");
    }
    #[test]
    fn pen_and_mouse_trackers_respect_release_and_grace() {
        let now = Instant::now();
        let mut mouse = ContinueDragTracker::new(Some("mouse"), now);
        assert_eq!(mouse.update(false, 1, false, now), DragDecision::Continue);
        assert_eq!(mouse.update(false, 0, false, now), DragDecision::Drop);
        assert_eq!(mouse.update(true, 1, true, now), DragDecision::Cancel);
        let mut pen = ContinueDragTracker::new(Some("pen"), now);
        assert_eq!(pen.update(false, 0, false, now), DragDecision::Continue);
        let mut promoted = ContinueDragTracker::new(Some("pen"), now);
        assert_eq!(
            promoted.update(false, 1, false, now),
            DragDecision::Continue
        );
        assert_eq!(
            promoted.update(false, 0, false, now + Duration::from_millis(2)),
            DragDecision::Drop
        );
        assert_eq!(
            pen.update(false, 0, false, now + Duration::from_millis(130)),
            DragDecision::Drop
        );
        assert_eq!(pen.update(true, 0, false, now), DragDecision::Cancel);
    }
    #[test]
    fn spring_and_frame_render_are_valid() {
        assert!((spring_pop_scale(0.0) - 0.86).abs() < 0.01);
        assert!((spring_pop_scale(0.11) - 1.04).abs() < 0.01);
        assert_eq!(spring_pop_scale(1.0), 1.0);
        let f = render_preview_frame_bgra(&vec![255; 4 * 8 * 8], 8, 8, 16, 4., 0., 1.);
        assert_eq!(f.len(), 40 * 40 * 4);
        for px in f.as_chunks::<4>().0 {
            assert!(px[0] <= px[3] && px[1] <= px[3] && px[2] <= px[3]);
        }
        let at = 20 * 40 * 4 + 20 * 4;
        assert!(
            f[at + 3] > 180,
            "thumbnail center should remain translucent and visible"
        );
        let halo = 20 * 40 * 4 + 8 * 4;
        assert!(
            f[halo + 3] > 0,
            "perimeter halo should render outside the card"
        );
        assert_eq!(f[3], 0, "far corner should remain transparent");
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_drop_data_object_supports_hdrop_and_preferred_copy() {
        use windows::{
            core::w,
            Win32::{
                Foundation::S_OK,
                System::{
                    Com::{DATADIR_GET, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL},
                    DataExchange::RegisterClipboardFormatW,
                    Memory::{GlobalLock, GlobalUnlock},
                    Ole::{OleInitialize, OleUninitialize, ReleaseStgMedium},
                },
            },
        };
        unsafe {
            OleInitialize(None).unwrap();
        }
        struct OleTestGuard;
        impl Drop for OleTestGuard {
            fn drop(&mut self) {
                unsafe {
                    OleUninitialize();
                }
            }
        }
        let _ole = OleTestGuard;
        let dir = temp_dir("com");
        let bytes = sample_png();
        let path = write_temp_drag_png(&dir, &bytes).unwrap();
        let path_string = normalize_shell_path_str(&path.to_string_lossy());
        let data = create_file_drop_data_object(&path_string).unwrap();
        let hdrop = FORMATETC {
            cfFormat: 15,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        assert_eq!(unsafe { data.QueryGetData(&hdrop) }, S_OK);
        let mut invalid = hdrop;
        invalid.cfFormat = 0x7fff;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.dwAspect = 2;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.lindex = 0;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut invalid = hdrop;
        invalid.tymed = 0;
        assert!(unsafe { data.QueryGetData(&invalid) }.is_err());
        let mut formats = [FORMATETC::default(); 2];
        let mut fetched = 0;
        let enumerator = unsafe { data.EnumFormatEtc(DATADIR_GET.0 as u32).unwrap() };
        assert_eq!(
            unsafe { enumerator.Next(&mut formats, Some(&mut fetched)) },
            S_OK
        );
        assert_eq!(fetched, 2);
        assert_eq!(formats[0].cfFormat, 15);
        unsafe {
            enumerator.Reset().unwrap();
        }
        let mut first = [FORMATETC::default(); 1];
        let mut one = 0;
        assert_eq!(unsafe { enumerator.Next(&mut first, Some(&mut one)) }, S_OK);
        assert_eq!(one, 1);
        assert_eq!(first[0].cfFormat, 15);
        unsafe {
            enumerator.Reset().unwrap();
            enumerator.Skip(1).unwrap();
        }
        let clone = unsafe { enumerator.Clone().unwrap() };
        let mut second = [FORMATETC::default(); 1];
        let mut second_count = 0;
        assert_eq!(
            unsafe { clone.Next(&mut second, Some(&mut second_count)) },
            S_OK
        );
        assert_eq!(second_count, 1);
        assert_ne!(second[0].cfFormat, 15);
        let mut medium = unsafe { data.GetData(&hdrop).unwrap() };
        let handle = unsafe { medium.u.hGlobal };
        let ptr = unsafe { GlobalLock(handle) }.cast::<u8>();
        assert!(!ptr.is_null());
        let hdrop_bytes = unsafe {
            std::slice::from_raw_parts(ptr, 20 + (path_string.encode_utf16().count() + 2) * 2)
        }
        .to_vec();
        unsafe {
            let _ = GlobalUnlock(handle);
            ReleaseStgMedium(&mut medium);
        }
        assert_eq!(
            u32::from_le_bytes(hdrop_bytes[0..4].try_into().unwrap()),
            20
        );
        assert_eq!(
            u32::from_le_bytes(hdrop_bytes[16..20].try_into().unwrap()),
            1
        );
        let units: Vec<u16> = hdrop_bytes[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        let decoded =
            String::from_utf16(&units[..units.iter().position(|u| *u == 0).unwrap()]).unwrap();
        assert_eq!(decoded, path_string);
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
        assert!(fs::read(decoded).unwrap().starts_with(&PNG_SIGNATURE));
        let preferred = unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) } as u16;
        let preferred_format = FORMATETC {
            cfFormat: preferred,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        let mut medium = unsafe { data.GetData(&preferred_format).unwrap() };
        let handle = unsafe { medium.u.hGlobal };
        let ptr = unsafe { GlobalLock(handle) }.cast::<u32>();
        assert_eq!(unsafe { *ptr }, 1);
        unsafe {
            let _ = GlobalUnlock(handle);
            ReleaseStgMedium(&mut medium);
        }
        let _ = fs::remove_dir_all(dir);
    }
}
