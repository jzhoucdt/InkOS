use serde::{Deserialize, Serialize};
use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager};

const MAX_IMAGE_BASE64: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OcrEngine {
    Rapidocr,
    Pix2text,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum OcrMode {
    Auto,
    Formula,
    Text,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRequest {
    cluster_id: String,
    engine: OcrEngine,
    image_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<OcrMode>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResponse {
    cluster_id: String,
    text: String,
    latex: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WorkerResponse {
    Error { error: String },
    Transcription(OcrResponse),
}

struct OcrWorker {
    child: Child,
    input: ChildStdin,
    replies: mpsc::Receiver<String>,
}

impl OcrWorker {
    fn start(app: &AppHandle) -> Result<Self, String> {
        let mut command = worker_command(app)?;
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("Local OCR worker unavailable: {err}"))?;
        let input = child.stdin.take().expect("OCR worker stdin is piped");
        let output = child.stdout.take().expect("OCR worker stdout is piped");
        let (sender, replies) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut line = String::new();
                match reader
                    .by_ref()
                    .take(MAX_RESPONSE_BYTES)
                    .read_line(&mut line)
                {
                    Ok(0) | Err(_) => break,
                    Ok(_) if !line.ends_with('\n') => break,
                    Ok(_) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Ok(Self {
            child,
            input,
            replies,
        })
    }

    fn exchange(&mut self, request: &OcrRequest) -> Result<WorkerResponse, String> {
        serde_json::to_writer(&mut self.input, request).map_err(|err| err.to_string())?;
        self.input.write_all(b"\n").map_err(|err| err.to_string())?;
        self.input.flush().map_err(|err| err.to_string())?;
        let line = self
            .replies
            .recv_timeout(RESPONSE_TIMEOUT)
            .map_err(|err| match err {
                mpsc::RecvTimeoutError::Timeout => "Local OCR worker timed out".to_owned(),
                mpsc::RecvTimeoutError::Disconnected => "Local OCR worker exited".to_owned(),
            })?;
        serde_json::from_str(&line).map_err(|err| format!("Invalid local OCR response: {err}"))
    }
}

impl Drop for OcrWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn worker_command(app: &AppHandle) -> Result<Command, String> {
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("sidecar"));
    let local = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("sidecar"));
    let development =
        cfg!(debug_assertions).then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../sidecar"));
    let directories = [resource.as_ref(), local.as_ref(), development.as_ref()];
    let binary_name = format!("inkos-ocr-worker{}", env::consts::EXE_SUFFIX);
    let binary = directories
        .iter()
        .flatten()
        .map(|dir| dir.join(&binary_name))
        .find(|path| path.is_file());
    let mut command = if let Some(binary) = binary {
        Command::new(binary)
    } else {
        let script = directories
            .iter()
            .flatten()
            .map(|dir| dir.join("ocr_worker.py"))
            .find(|path| path.is_file())
            .ok_or_else(|| "Local OCR worker is unavailable".to_owned())?;
        let python = env::var_os("FOLVEN_OCR_PYTHON")
            .or_else(|| env::var_os("INKOS_OCR_PYTHON"))
            .filter(|value| Path::new(value).is_absolute())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(if cfg!(windows) {
                    "python.exe"
                } else {
                    "python3"
                })
            });
        let mut python_command = Command::new(python);
        python_command.arg("-u").arg(script);
        python_command
    };
    if env::var_os("FOLVEN_OCR_MODEL_DIR").is_none() && env::var_os("INKOS_OCR_MODEL_DIR").is_none() {
        if let Some(models) = directories
            .iter()
            .flatten()
            .map(|dir| dir.join("models"))
            .find(|path| path.is_dir())
        {
            command.env("FOLVEN_OCR_MODEL_DIR", &models);
            command.env("INKOS_OCR_MODEL_DIR", models);
        }
    }
    Ok(command)
}

#[derive(Default)]
pub struct LocalOcr(Mutex<Option<OcrWorker>>);

#[tauri::command]
pub async fn run_local_ocr_cluster(
    app: AppHandle,
    request: OcrRequest,
) -> Result<OcrResponse, String> {
    if request.cluster_id.is_empty() || request.cluster_id.len() > 256 {
        return Err("Invalid OCR cluster ID".to_owned());
    }
    if request.image_base64.is_empty() || request.image_base64.len() > MAX_IMAGE_BASE64 {
        return Err("Invalid OCR image size".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let service = app.state::<LocalOcr>();
        let mut slot = service.0.lock().map_err(|err| err.to_string())?;
        if slot.is_none() {
            *slot = Some(OcrWorker::start(&app)?);
        }
        let response = slot
            .as_mut()
            .expect("OCR worker is initialized")
            .exchange(&request);
        match response {
            Ok(WorkerResponse::Transcription(result))
                if result.cluster_id == request.cluster_id =>
            {
                Ok(result)
            }
            Ok(WorkerResponse::Error { error }) => Err(error),
            response => {
                *slot = None;
                Err(response
                    .err()
                    .unwrap_or_else(|| "Mismatched OCR response".to_owned()))
            }
        }
    })
    .await
    .map_err(|err| err.to_string())?
}
