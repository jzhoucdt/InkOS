use reqwest::header::{HeaderValue, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
};
use url::Url;

const CHUNK_SIZE: u64 = 1024 * 1024;
const CACHE_CHUNKS: usize = 24;
const MAX_STREAMS: usize = 4;

#[derive(Clone)]
pub struct LocalStreamerState {
    inner: Arc<Mutex<Inner>>,
    validation_policy: Arc<UpstreamValidationPolicy>,
}

struct Inner {
    secret: String,
    port: Option<u16>,
    streams: HashMap<String, StreamEntry>,
    by_doc: HashMap<String, String>,
    client: reqwest::Client,
}

#[derive(Default)]
struct UpstreamValidationPolicy {
    allowed: Vec<AllowedNetwork>,
}

struct AllowedNetwork {
    address: IpAddr,
    prefix: u32,
}

impl AllowedNetwork {
    fn parse(entry: &str) -> Option<Self> {
        let (address, prefix) = match entry.split_once('/') {
            Some((address, prefix)) => {
                if !prefix.bytes().all(|byte| byte.is_ascii_digit())
                    || (prefix.len() > 1 && prefix.starts_with('0'))
                {
                    return None;
                }
                (
                    address.parse::<IpAddr>().ok()?,
                    Some(prefix.parse::<u32>().ok()?),
                )
            }
            None => (entry.parse::<IpAddr>().ok()?, None),
        };
        let (width, zeros) = match address {
            IpAddr::V4(ip) => (32, ip.to_bits().trailing_zeros()),
            IpAddr::V6(ip) => (128, ip.to_bits().trailing_zeros()),
        };
        let prefix = prefix.unwrap_or(width);
        (prefix <= width && width - prefix <= zeros).then_some(Self { address, prefix })
    }

    fn contains(&self, address: IpAddr) -> bool {
        let shared_bits = match (self.address, address) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => {
                (network.to_bits() ^ ip.to_bits()).leading_zeros()
            }
            (IpAddr::V6(network), IpAddr::V6(ip)) => {
                (network.to_bits() ^ ip.to_bits()).leading_zeros()
            }
            _ => return false,
        };
        shared_bits >= self.prefix
    }
}

impl UpstreamValidationPolicy {
    fn parse(value: &str) -> Self {
        Self {
            allowed: value
                .split(',')
                .filter_map(|entry| AllowedNetwork::parse(entry.trim()))
                .collect(),
        }
    }

    fn allows(&self, ip: IpAddr) -> bool {
        !is_non_public_ip(ip) || self.allowed.iter().any(|network| network.contains(ip))
    }
}

#[derive(Clone)]
struct StreamEntry {
    doc_id: Option<String>,
    url: String,
    headers: HashMap<String, String>,
    filename: String,
    size: Option<u64>,
    content_type: Option<String>,
    expires_at: Option<u64>,
    cache: HashMap<u64, Vec<u8>>,
    cache_order: VecDeque<u64>,
    in_flight: HashMap<u64, InFlightChunkRx>,
    resolved_url: Arc<tokio::sync::RwLock<Option<String>>>,
}

type InFlightChunkRx = watch::Receiver<Option<Result<Vec<u8>, String>>>;

impl Default for LocalStreamerState {
    fn default() -> Self {
        let configured = std::env::var("INKOS_STREAMER_ALLOWED_CIDRS").unwrap_or_default();
        Self::with_policy(UpstreamValidationPolicy::parse(&configured))
    }
}

impl LocalStreamerState {
    fn with_policy(policy: UpstreamValidationPolicy) -> Self {
        let client = build_upstream_client_builder()
            .build()
            .expect("reqwest client");
        Self {
            inner: Arc::new(Mutex::new(Inner {
                secret: random_hex(32).expect("OS cryptographic random source unavailable"),
                port: None,
                streams: HashMap::new(),
                by_doc: HashMap::new(),
                client,
            })),
            validation_policy: Arc::new(policy),
        }
    }
}

fn build_upstream_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .pool_idle_timeout(std::time::Duration::from_secs(20))
        .tcp_keepalive(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(60))
}

fn build_fresh_upstream_client() -> Result<reqwest::Client, String> {
    build_upstream_client_builder()
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDirectStreamRequest {
    pub doc_id: Option<String>,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub filename: String,
    pub size: Option<u64>,
    pub content_type: Option<String>,
    pub expires_at: Option<u64>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDirectStreamResponse {
    pub stream_id: String,
    pub local_url: String,
    pub expires_at: Option<u64>,
}

#[derive(Clone)]
struct RequestInfo {
    method: String,
    path: String,
    headers: HashMap<String, String>,
}

#[tauri::command]
pub async fn register_direct_stream(
    request: RegisterDirectStreamRequest,
    state: tauri::State<'_, LocalStreamerState>,
) -> Result<RegisterDirectStreamResponse, String> {
    validate_and_resolve_upstream_url(&request.url, &state.validation_policy).await?;
    validate_headers(&request.headers)?;
    let _ = HeaderValue::from_str(
        request
            .content_type
            .as_deref()
            .unwrap_or("application/octet-stream"),
    )
    .map_err(|_| "invalid content type".to_owned())?;
    let state = Arc::new(state.inner().clone());
    register_stream(&state, request).await
}

async fn register_stream(
    state: &Arc<LocalStreamerState>,
    request: RegisterDirectStreamRequest,
) -> Result<RegisterDirectStreamResponse, String> {
    let _port = ensure_server(state).await?;
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "streamer state poisoned".to_owned())?;
    if let Some(doc_id) = request.doc_id.as_deref() {
        if let Some(stream_id) = inner.by_doc.get(doc_id).cloned() {
            if let Some(entry) = inner.streams.get_mut(&stream_id) {
                let same_file = entry.filename == request.filename && entry.size == request.size;
                entry.url = request.url;
                entry.headers = request.headers;
                entry.filename = request.filename;
                entry.size = request.size;
                entry.content_type = request.content_type;
                entry.expires_at = request.expires_at;
                if !same_file {
                    entry.cache.clear();
                    entry.cache_order.clear();
                }
                entry.in_flight.clear();
                entry.resolved_url = Arc::new(tokio::sync::RwLock::new(None));
                return Ok(response_for(&inner, &stream_id));
            }
        }
    }
    if inner.streams.len() >= MAX_STREAMS {
        return Err("maximum number of active direct streams reached".to_owned());
    }
    let stream_id = random_hex(16).expect("OS cryptographic random source unavailable");
    if let Some(doc_id) = request.doc_id.clone() {
        inner.by_doc.insert(doc_id, stream_id.clone());
    }
    inner.streams.insert(
        stream_id.clone(),
        StreamEntry {
            doc_id: request.doc_id,
            url: request.url,
            headers: request.headers,
            filename: request.filename,
            size: request.size,
            content_type: request.content_type,
            expires_at: request.expires_at,
            cache: HashMap::new(),
            cache_order: VecDeque::new(),
            in_flight: HashMap::new(),
            resolved_url: Arc::new(tokio::sync::RwLock::new(None)),
        },
    );
    Ok(response_for(&inner, &stream_id))
}

#[tauri::command]
pub fn unregister_direct_stream(
    stream_id: String,
    state: tauri::State<'_, LocalStreamerState>,
) -> Result<(), String> {
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "streamer state poisoned".to_owned())?;
    if let Some(entry) = inner.streams.remove(&stream_id) {
        if let Some(doc_id) = entry.doc_id {
            inner.by_doc.remove(&doc_id);
        }
    }
    Ok(())
}

fn response_for(inner: &Inner, stream_id: &str) -> RegisterDirectStreamResponse {
    let port = inner.port.expect("server started");
    let entry = inner.streams.get(stream_id).expect("stream exists");
    RegisterDirectStreamResponse {
        stream_id: stream_id.to_owned(),
        local_url: format!("http://127.0.0.1:{port}/s/{}/{stream_id}", inner.secret),
        expires_at: entry.expires_at,
    }
}

async fn ensure_server(state: &Arc<LocalStreamerState>) -> Result<u16, String> {
    if let Some(port) = state
        .inner
        .lock()
        .map_err(|_| "streamer state poisoned")?
        .port
    {
        return Ok(port);
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind loopback streamer: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let mut inner = state.inner.lock().map_err(|_| "streamer state poisoned")?;
    if let Some(existing) = inner.port {
        return Ok(existing);
    }
    inner.port = Some(port);
    drop(inner);
    let task_state = state.clone();
    tauri::async_runtime::spawn(async move {
        accept_loop(listener, task_state).await;
    });
    Ok(port)
}

async fn accept_loop(listener: TcpListener, state: Arc<LocalStreamerState>) {
    loop {
        let (socket, _) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => break,
        };
        let state = state.clone();
        tauri::async_runtime::spawn(async move {
            let _ = handle_connection(socket, state).await;
        });
    }
}

async fn handle_connection(
    mut socket: tokio::net::TcpStream,
    state: Arc<LocalStreamerState>,
) -> Result<(), String> {
    let mut buf = vec![0u8; 16 * 1024];
    let n = socket.read(&mut buf).await.map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(());
    }
    let req = parse_request(&buf[..n]).ok_or_else(|| "bad request".to_owned())?;
    let origin = req.headers.get("origin").cloned();
    if req.method == "OPTIONS" {
        write_response(&mut socket, 204, "No Content", &[], origin.as_deref()).await?;
        return Ok(());
    }
    let path = routing_path(&req.path);
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 4
        || parts[1] != "s"
        || !constant_time_eq(
            parts[2].as_bytes(),
            state
                .inner
                .lock()
                .map_err(|_| "state poisoned")?
                .secret
                .as_bytes(),
        )
    {
        write_response(&mut socket, 404, "Not Found", &[], origin.as_deref()).await?;
        return Ok(());
    }
    let stream_id = parts[3].to_owned();
    let entry = {
        let inner = state.inner.lock().map_err(|_| "state poisoned")?;
        inner.streams.get(&stream_id).cloned()
    };
    let Some(entry) = entry else {
        write_response(&mut socket, 404, "Not Found", &[], origin.as_deref()).await?;
        return Ok(());
    };
    if let Some(expires) = entry.expires_at {
        if now_secs() >= expires {
            let headers = vec![
                ("Cache-Control", "no-store".to_owned()),
                ("X-Streamer-Reason", "expired".to_owned()),
            ];
            write_response_with_headers(&mut socket, 410, "Gone", &headers, &[], origin.as_deref())
                .await?;
            return Ok(());
        }
    }
    if !matches!(req.method.as_str(), "GET" | "HEAD") {
        write_response(
            &mut socket,
            405,
            "Method Not Allowed",
            &[],
            origin.as_deref(),
        )
        .await?;
        return Ok(());
    }
    let range = req.headers.get("range").and_then(|v| parse_range(v));
    if req.method == "HEAD" {
        match probe_head(&state, &entry).await {
            Ok((total, upstream_type)) => {
                let headers = vec![
                    ("Accept-Ranges", "bytes".to_owned()),
                    ("Cache-Control", "private, max-age=300".to_owned()),
                    ("Content-Length", total.unwrap_or(0).to_string()),
                    (
                        "Content-Type",
                        video_content_type(&entry, upstream_type.as_deref()),
                    ),
                ];
                return write_response_with_headers(
                    &mut socket,
                    200,
                    "OK",
                    &headers,
                    &[],
                    origin.as_deref(),
                )
                .await;
            }
            Err(_) => {
                write_response(&mut socket, 502, "Bad Gateway", &[], origin.as_deref()).await?;
                return Ok(());
            }
        }
    }
    stream_range_response(
        &mut socket,
        &state,
        &stream_id,
        &entry,
        range,
        origin.as_deref(),
    )
    .await
}

fn parse_request(buf: &[u8]) -> Option<RequestInfo> {
    let text = std::str::from_utf8(buf).ok()?;
    let head = text.split("\r\n\r\n").next()?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split_whitespace();
    let method = first.next()?.to_owned();
    let path = first.next()?.to_owned();
    let mut headers = HashMap::new();
    for line in lines {
        let (name, value) = line.split_once(':')?;
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
    }
    Some(RequestInfo {
        method,
        path,
        headers,
    })
}

fn routing_path(path: &str) -> &str {
    path.split('?').next().unwrap_or(path)
}

fn parse_range(value: &str) -> Option<(u64, u64)> {
    let value = value.strip_prefix("bytes=")?;
    if value.contains(',') {
        return None;
    }
    let (start, end) = value.split_once('-')?;
    let start = start.parse().ok()?;
    let end = if end.is_empty() {
        u64::MAX
    } else {
        end.parse().ok()?
    };
    Some((start, end))
}

fn open_ended_window(start: u64, total: Option<u64>) -> u64 {
    let last = start.saturating_add(4 * 1024 * 1024 - 1);
    total.map_or(last, |size| last.min(size.saturating_sub(1)))
}

async fn stream_range_response(
    socket: &mut tokio::net::TcpStream,
    state: &Arc<LocalStreamerState>,
    stream_id: &str,
    entry: &StreamEntry,
    range: Option<(u64, u64)>,
    origin: Option<&str>,
) -> Result<(), String> {
    if range.is_none() {
        return stream_full_response(socket, state, stream_id, entry, origin).await;
    }
    let start = range.map_or(0, |(start, _)| start);
    let known_total = entry.size;
    let mut end = match range {
        Some((_, u64::MAX)) => open_ended_window(start, known_total),
        Some((_, end)) => known_total.map_or(end, |total| end.min(total.saturating_sub(1))),
        None => known_total.map_or(u64::MAX, |total| total.saturating_sub(1)),
    };
    if known_total.is_some_and(|total| start >= total) {
        let headers = [("Content-Range", format!("bytes */{known_total:?}"))];
        write_response_with_headers(socket, 416, "Range Not Satisfiable", &headers, &[], origin)
            .await?;
        return Ok(());
    }
    let first_idx = start / CHUNK_SIZE;
    let first = match get_chunk(state, stream_id, entry, first_idx).await {
        Ok(bytes) => bytes,
        Err(_) => {
            write_response(socket, 502, "Bad Gateway", &[], origin).await?;
            return Ok(());
        }
    };
    if first.is_empty() {
        write_response(socket, 502, "Bad Gateway", &[], origin).await?;
        return Ok(());
    }
    let total = known_total.or_else(|| {
        state
            .inner
            .lock()
            .ok()
            .and_then(|inner| inner.streams.get(stream_id).and_then(|stream| stream.size))
    });
    if range.is_none() {
        end = total.map_or(u64::MAX, |size| size.saturating_sub(1));
    }
    if matches!(range, Some((_, u64::MAX))) {
        end = open_ended_window(start, total);
    }
    if let Some(total) = total {
        end = end.min(total.saturating_sub(1));
    }
    let status = if range.is_some() { 206 } else { 200 };
    let mut headers = vec![
        ("Accept-Ranges", "bytes".to_owned()),
        ("Cache-Control", "private, max-age=300".to_owned()),
        (
            "Content-Type",
            video_content_type(entry, entry.content_type.as_deref()),
        ),
    ];
    if end != u64::MAX {
        headers.push((
            "Content-Length",
            end.saturating_sub(start).saturating_add(1).to_string(),
        ));
    }
    if status == 206 {
        headers.push((
            "Content-Range",
            format!(
                "bytes {start}-{end}/{}",
                total.map_or("*".to_owned(), |v| v.to_string())
            ),
        ));
    }
    let reason = if status == 206 {
        "Partial Content"
    } else {
        "OK"
    };
    write_response_with_headers(socket, status, reason, &headers, &[], origin).await?;
    let mut pos = start;
    let mut chunk = first;
    while pos <= end {
        let chunk_start = (pos / CHUNK_SIZE) * CHUNK_SIZE;
        let from = (pos - chunk_start) as usize;
        if from >= chunk.len() {
            break;
        }
        let available_end = chunk_start
            .saturating_add(chunk.len() as u64)
            .saturating_sub(1);
        let to = end
            .min(available_end)
            .saturating_sub(chunk_start)
            .saturating_add(1) as usize;
        if socket.write_all(&chunk[from..to]).await.is_err() {
            return Ok(());
        }
        pos = chunk_start.saturating_add(to as u64);
        let next_idx = pos / CHUNK_SIZE;
        if pos <= end && pos.is_multiple_of(CHUNK_SIZE) {
            prefetch_chunks(
                state.clone(),
                stream_id.to_owned(),
                entry.clone(),
                next_idx + 1,
            );
            match get_chunk(state, stream_id, entry, next_idx).await {
                Ok(next) if !next.is_empty() => chunk = next,
                Ok(_) => break,
                Err(_) => return Ok(()),
            }
        } else if chunk.len() < CHUNK_SIZE as usize {
            break;
        }
    }
    Ok(())
}

async fn stream_full_response(
    socket: &mut tokio::net::TcpStream,
    state: &Arc<LocalStreamerState>,
    stream_id: &str,
    entry: &StreamEntry,
    origin: Option<&str>,
) -> Result<(), String> {
    let Some(total) = entry.size.filter(|size| *size > 0) else {
        return stream_unranged_response(socket, state, entry, origin).await;
    };

    let mut first_response =
        match send_upstream_response(state, entry, Some((0, CHUNK_SIZE - 1))).await {
            Ok(response) => response,
            Err(_) => {
                write_response(socket, 502, "Bad Gateway", &[], origin).await?;
                return Ok(());
            }
        };
    if first_response.status() == reqwest::StatusCode::OK {
        return write_upstream_response(socket, first_response, entry, Some(total), origin).await;
    }
    if first_response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        write_response(socket, 502, "Bad Gateway", &[], origin).await?;
        return Ok(());
    }

    let content_type = response_content_type(&first_response, entry);
    let mut first = Vec::with_capacity(CHUNK_SIZE as usize);
    while first.len() < CHUNK_SIZE as usize {
        let Some(bytes) = first_response
            .chunk()
            .await
            .map_err(|error| error.to_string())?
        else {
            break;
        };
        let remaining = CHUNK_SIZE as usize - first.len();
        first.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
    }
    if first.is_empty() {
        write_response(socket, 502, "Bad Gateway", &[], origin).await?;
        return Ok(());
    }

    let headers = vec![
        ("Accept-Ranges", "bytes".to_owned()),
        ("Cache-Control", "private, max-age=300".to_owned()),
        ("Content-Length", total.to_string()),
        ("Content-Type", content_type),
    ];
    write_response_with_headers(socket, 200, "OK", &headers, &[], origin).await?;
    if socket.write_all(&first).await.is_err() {
        return Ok(());
    }

    let chunk_count = total.div_ceil(CHUNK_SIZE);
    let mut pending = VecDeque::new();
    let mut next_to_schedule = 1;
    while next_to_schedule < chunk_count && pending.len() < 4 {
        pending.push_back(spawn_chunk_fetch(
            state.clone(),
            stream_id.to_owned(),
            entry.clone(),
            next_to_schedule,
        ));
        next_to_schedule += 1;
    }
    while let Some(fetch) = pending.pop_front() {
        let chunk = match fetch.await {
            Ok(Ok(chunk)) => chunk,
            _ => return Ok(()),
        };
        if socket.write_all(&chunk).await.is_err() {
            return Ok(());
        }
        if next_to_schedule < chunk_count {
            pending.push_back(spawn_chunk_fetch(
                state.clone(),
                stream_id.to_owned(),
                entry.clone(),
                next_to_schedule,
            ));
            next_to_schedule += 1;
        }
    }
    Ok(())
}

fn spawn_chunk_fetch(
    state: Arc<LocalStreamerState>,
    stream_id: String,
    entry: StreamEntry,
    idx: u64,
) -> tokio::task::JoinHandle<Result<Vec<u8>, String>> {
    tokio::spawn(async move { get_chunk(&state, &stream_id, &entry, idx).await })
}

async fn stream_unranged_response(
    socket: &mut tokio::net::TcpStream,
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
    origin: Option<&str>,
) -> Result<(), String> {
    let response = match send_upstream_response(state, entry, None).await {
        Ok(response) => response,
        Err(_) => {
            write_response(socket, 502, "Bad Gateway", &[], origin).await?;
            return Ok(());
        }
    };
    write_upstream_response(socket, response, entry, entry.size, origin).await
}

async fn write_upstream_response(
    socket: &mut tokio::net::TcpStream,
    mut response: reqwest::Response,
    entry: &StreamEntry,
    known_size: Option<u64>,
    origin: Option<&str>,
) -> Result<(), String> {
    if response.status() != reqwest::StatusCode::OK {
        write_response(socket, 502, "Bad Gateway", &[], origin).await?;
        return Ok(());
    }
    let content_length = known_size.or_else(|| {
        response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
    });
    let headers = vec![("Content-Type", response_content_type(&response, entry))];
    let mut headers = headers;
    if let Some(length) = content_length {
        headers.push(("Content-Length", length.to_string()));
    }
    write_response_with_headers(socket, 200, "OK", &headers, &[], origin).await?;
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if socket.write_all(&chunk).await.is_err() {
            break;
        }
    }
    Ok(())
}

fn response_content_type(response: &reqwest::Response, entry: &StreamEntry) -> String {
    let upstream = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok());
    video_content_type(entry, upstream)
}

fn prefetch_chunks(
    state: Arc<LocalStreamerState>,
    stream_id: String,
    entry: StreamEntry,
    first: u64,
) {
    for idx in first..first + 3 {
        let state = state.clone();
        let stream_id = stream_id.clone();
        let entry = entry.clone();
        tauri::async_runtime::spawn(async move {
            let _ = get_chunk(&state, &stream_id, &entry, idx).await;
        });
    }
}

async fn get_chunk(
    state: &Arc<LocalStreamerState>,
    stream_id: &str,
    entry: &StreamEntry,
    idx: u64,
) -> Result<Vec<u8>, String> {
    let (mut receiver, sender) = {
        let mut inner = state.inner.lock().map_err(|_| "state poisoned")?;
        let entry_state = inner
            .streams
            .get_mut(stream_id)
            .ok_or_else(|| "stream was unregistered".to_owned())?;
        if let Some(bytes) = entry_state.cache.get(&idx) {
            return Ok(bytes.clone());
        }
        if let Some(receiver) = entry_state.in_flight.get(&idx) {
            (receiver.clone(), None)
        } else {
            let (sender, receiver) = watch::channel(None);
            entry_state.in_flight.insert(idx, receiver.clone());
            (receiver, Some(sender))
        }
    };
    let Some(sender) = sender else {
        receiver
            .wait_for(|result| result.is_some())
            .await
            .map_err(|_| "upstream range request was cancelled".to_owned())?;
        return receiver
            .borrow()
            .clone()
            .ok_or_else(|| "upstream range request returned no result".to_owned())?;
    };
    let start = idx * CHUNK_SIZE;
    let end = start + CHUNK_SIZE - 1;
    let result =
        fetch_upstream(state, entry, Some((start, end)))
            .await
            .map(|(bytes, upstream_total, _)| {
                if let Ok(mut inner) = state.inner.lock() {
                    if let Some(current) = inner.streams.get_mut(stream_id) {
                        if current.url == entry.url {
                            if current.size.is_none() {
                                current.size = upstream_total;
                            }
                            current.cache.insert(idx, bytes.clone());
                            current.cache_order.push_back(idx);
                            while current.cache_order.len() > CACHE_CHUNKS {
                                if let Some(old) = current.cache_order.pop_front() {
                                    current.cache.remove(&old);
                                }
                            }
                        }
                    }
                }
                bytes
            });
    if let Ok(mut inner) = state.inner.lock() {
        if let Some(current) = inner.streams.get_mut(stream_id) {
            if current.url == entry.url {
                current.in_flight.remove(&idx);
            }
        }
    }
    let _ = sender.send(Some(result.clone()));
    result
}

async fn probe_head(
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
) -> Result<(Option<u64>, Option<String>), String> {
    let (bytes, total, ct) = fetch_upstream(state, entry, Some((0, 0))).await?;
    Ok((
        total.or(if bytes.is_empty() {
            None
        } else {
            Some(bytes.len() as u64)
        }),
        ct,
    ))
}

fn video_content_type(entry: &StreamEntry, upstream: Option<&str>) -> String {
    let supplied = upstream
        .or(entry.content_type.as_deref())
        .unwrap_or_default()
        .trim();
    if !supplied.is_empty() && !supplied.eq_ignore_ascii_case("application/octet-stream") {
        return supplied.to_owned();
    }
    let filename = entry.filename.to_ascii_lowercase();
    let extension_type = [
        (".mp4", "video/mp4"),
        (".m4v", "video/mp4"),
        (".webm", "video/webm"),
        (".mkv", "video/x-matroska"),
        (".mov", "video/quicktime"),
        (".avi", "video/x-msvideo"),
        (".flv", "video/x-flv"),
        (".ts", "video/mp2t"),
        (".m2ts", "video/mp2t"),
        (".ogv", "video/ogg"),
    ]
    .iter()
    .find_map(|(extension, mime)| filename.ends_with(extension).then_some(*mime));
    extension_type
        .unwrap_or("application/octet-stream")
        .to_owned()
}

async fn fetch_upstream(
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
    range: Option<(u64, u64)>,
) -> Result<(Vec<u8>, Option<u64>, Option<String>), String> {
    match fetch_upstream_once(state, entry, range, None).await {
        Ok(result) => Ok(result),
        Err(first_error) => {
            *entry.resolved_url.write().await = None;
            let client = build_fresh_upstream_client()?;
            fetch_upstream_once(state, entry, range, Some(&client))
                .await
                .map_err(|_| first_error)
        }
    }
}

async fn fetch_upstream_once(
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
    range: Option<(u64, u64)>,
    client: Option<&reqwest::Client>,
) -> Result<(Vec<u8>, Option<u64>, Option<String>), String> {
    let mut response = match client {
        Some(client) => send_upstream_response_using(state, entry, range, client).await?,
        None => send_upstream_response(state, entry, range).await?,
    };
    let status = response.status();
    if status != reqwest::StatusCode::OK && status != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(format!("upstream returned HTTP {status}"));
    }
    let headers = response.headers().clone();
    let total = headers
        .get(CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit('/').next())
        .and_then(|value| value.parse().ok())
        .or_else(|| {
            headers
                .get(CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse().ok())
        });
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut bytes = Vec::with_capacity(CHUNK_SIZE as usize);
    let max_bytes = range.map_or(CHUNK_SIZE as usize, |(start, end)| {
        end.saturating_sub(start).saturating_add(1).min(CHUNK_SIZE) as usize
    });
    let mut offset = 0u64;
    while bytes.len() < max_bytes {
        let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? else {
            break;
        };
        if status == reqwest::StatusCode::OK {
            if let Some((start, end)) = range {
                let chunk_end = offset.saturating_add(chunk.len() as u64);
                let selected_start = start.saturating_sub(offset).min(chunk.len() as u64) as usize;
                let selected_end = end
                    .saturating_add(1)
                    .saturating_sub(offset)
                    .min(chunk.len() as u64) as usize;
                if selected_start < selected_end {
                    let remaining = max_bytes - bytes.len();
                    bytes.extend_from_slice(
                        &chunk[selected_start..selected_end.min(selected_start + remaining)],
                    );
                }
                offset = chunk_end;
                if offset > end {
                    break;
                }
                continue;
            }
        }
        let remaining = max_bytes - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
    }
    Ok((bytes, total, content_type))
}

async fn send_upstream_response(
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
    range: Option<(u64, u64)>,
) -> Result<reqwest::Response, String> {
    let client = state
        .inner
        .lock()
        .map_err(|_| "state poisoned")?
        .client
        .clone();
    match send_upstream_response_using(state, entry, range, &client).await {
        Ok(response)
            if response.status() == reqwest::StatusCode::OK
                || response.status() == reqwest::StatusCode::PARTIAL_CONTENT =>
        {
            Ok(response)
        }
        Ok(response) => {
            *entry.resolved_url.write().await = None;
            let first_error = format!("upstream returned HTTP {}", response.status());
            let fresh_client = build_fresh_upstream_client()?;
            send_upstream_response_using(state, entry, range, &fresh_client)
                .await
                .and_then(|response| {
                    if response.status() == reqwest::StatusCode::OK
                        || response.status() == reqwest::StatusCode::PARTIAL_CONTENT
                    {
                        Ok(response)
                    } else {
                        Err(first_error)
                    }
                })
        }
        Err(first_error) => {
            *entry.resolved_url.write().await = None;
            let fresh_client = build_fresh_upstream_client()?;
            send_upstream_response_using(state, entry, range, &fresh_client)
                .await
                .map_err(|_| first_error)
        }
    }
}

async fn send_upstream_response_using(
    state: &Arc<LocalStreamerState>,
    entry: &StreamEntry,
    range: Option<(u64, u64)>,
    client: &reqwest::Client,
) -> Result<reqwest::Response, String> {
    let cached = entry.resolved_url.read().await.clone();
    let mut candidates = Vec::new();
    if let Some(url) = cached {
        candidates.push((url, true));
    }
    candidates.push((entry.url.clone(), false));
    let mut last_error = "upstream request failed".to_owned();
    for (base, using_cache) in candidates {
        match send_upstream_from(client, entry, &base, range, &state.validation_policy).await {
            Ok(response)
                if response.status() == reqwest::StatusCode::OK
                    || response.status() == reqwest::StatusCode::PARTIAL_CONTENT =>
            {
                let final_url = response.url().as_str().to_owned();
                if final_url != entry.url {
                    *entry.resolved_url.write().await = Some(final_url);
                }
                return Ok(response);
            }
            Ok(response) => {
                last_error = format!("upstream returned HTTP {}", response.status());
                if using_cache {
                    *entry.resolved_url.write().await = None;
                } else {
                    return Err(last_error);
                }
            }
            Err(error) => {
                last_error = error;
                if using_cache {
                    *entry.resolved_url.write().await = None;
                } else {
                    return Err(last_error);
                }
            }
        }
    }
    Err(last_error)
}

fn is_sensitive_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("authorization")
        || name.eq_ignore_ascii_case("proxy-authorization")
        || name.eq_ignore_ascii_case("x-api-key")
        || name.eq_ignore_ascii_case("x-auth-token")
        || name.eq_ignore_ascii_case("cookie")
        || name.eq_ignore_ascii_case("referer")
}

fn build_hop_client(
    shared_client: &reqwest::Client,
    url: &Url,
    resolved_addrs: &[SocketAddr],
) -> Result<reqwest::Client, String> {
    if let Some(url::Host::Domain(domain)) = url.host() {
        return build_upstream_client_builder()
            .resolve_to_addrs(domain, resolved_addrs)
            .build()
            .map_err(|error| error.to_string());
    }
    Ok(shared_client.clone())
}

async fn send_upstream_from(
    client: &reqwest::Client,
    entry: &StreamEntry,
    base_url: &str,
    range: Option<(u64, u64)>,
    validation_policy: &UpstreamValidationPolicy,
) -> Result<reqwest::Response, String> {
    let original_origin = Url::parse(&entry.url)
        .map_err(|error| error.to_string())?
        .origin();
    let (mut current, mut resolved_addrs) =
        validate_and_resolve_upstream_url(base_url, validation_policy).await?;
    for hop in 0..=8 {
        let same_origin = original_origin == current.origin();
        let hop_client = build_hop_client(client, &current, &resolved_addrs)?;
        let mut request = hop_client.get(current.clone());
        for (name, value) in &entry.headers {
            if same_origin || !is_sensitive_header(name) {
                request = request.header(name, value);
            }
        }
        if let Some((start, end)) = range {
            request = request.header(RANGE, format!("bytes={start}-{end}"));
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        if response.status().is_redirection() {
            if hop == 8 {
                return Err("too many redirects".to_owned());
            }
            let location = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "redirect missing location".to_owned())?;
            let next_url = current.join(location).map_err(|error| error.to_string())?;
            (current, resolved_addrs) =
                validate_and_resolve_upstream_url(next_url.as_str(), validation_policy).await?;
            continue;
        }
        return Ok(response);
    }
    Err("upstream request failed".to_owned())
}

async fn write_response(
    socket: &mut tokio::net::TcpStream,
    status: u16,
    text: &str,
    body: &[u8],
    origin: Option<&str>,
) -> Result<(), String> {
    write_response_with_headers(socket, status, text, &[], body, origin).await
}

async fn write_response_with_headers(
    socket: &mut tokio::net::TcpStream,
    status: u16,
    text: &str,
    headers: &[(&str, String)],
    body: &[u8],
    origin: Option<&str>,
) -> Result<(), String> {
    let mut out = format!("HTTP/1.1 {status} {text}\r\nConnection: close\r\n");
    if let Some(origin) = origin.filter(|v| allowed_origin(v)) {
        out.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        ));
    }
    out.push_str("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, Content-Type\r\n");
    for (k, v) in headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("\r\n");
    socket
        .write_all(out.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if !body.is_empty() {
        socket.write_all(body).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn allowed_origin(origin: &str) -> bool {
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default();
    let local_host = matches!(host, "tauri.localhost" | "localhost")
        || host
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback());
    local_host
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && (matches!(url.scheme(), "http" | "https")
            || (url.scheme() == "tauri" && host == "localhost"))
}

fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        || octets[0] == 0
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 198 && (octets[1] & 0xfe) == 18)
        || octets[0] >= 240
}

fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_non_public_ipv4(mapped);
    }
    let seg = ip.segments();
    let nat64 = seg[..6] == [0x64, 0xff9b, 0, 0, 0, 0] || seg[..3] == [0x64, 0xff9b, 1];
    let six_to_four = seg[0] == 0x2002;
    let teredo = seg[..2] == [0x2001, 0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || nat64
        || six_to_four
        || teredo
        || (seg[0] & 0xffc0) == 0xfe80
        || (seg[0] & 0xfe00) == 0xfc00
        || (seg[0] & 0xffc0) == 0xfec0
        || (seg[0] == 0x2001 && seg[1] == 0x0db8)
        || (seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0)
        || (seg[0] == 0x2001 && seg[1] == 0x0002 && seg[2] == 0)
        || (seg[0] == 0 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0)
}

fn is_non_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_non_public_ipv4(v4),
        IpAddr::V6(v6) => is_non_public_ipv6(v6),
    }
}

fn is_blocked_hostname(host: &str) -> bool {
    let normalized = host.trim_end_matches('.');
    normalized.eq_ignore_ascii_case("localhost")
        || normalized.to_ascii_lowercase().ends_with(".localhost")
        || normalized.eq_ignore_ascii_case("metadata.google.internal")
        || normalized.eq_ignore_ascii_case("metadata.goog")
        || normalized.eq_ignore_ascii_case("metadata.azure.internal")
        || normalized.eq_ignore_ascii_case("instance-data")
}

fn parse_and_check_url_structure(value: &str) -> Result<(Url, u16), String> {
    if value
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err("invalid upstream URL".to_owned());
    }
    let url = Url::parse(value).map_err(|_| "invalid upstream URL".to_owned())?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("upstream URL must use https".to_owned());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("upstream URL userinfo is not allowed".to_owned());
    }
    let host_str = url
        .host_str()
        .ok_or_else(|| "upstream URL host required".to_owned())?;
    if host_str.contains('%') {
        return Err("scoped IP upstream is not allowed".to_owned());
    }
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "invalid upstream URL port".to_owned())?;
    Ok((url, port))
}

async fn validate_and_resolve_upstream_url(
    value: &str,
    policy: &UpstreamValidationPolicy,
) -> Result<(Url, Vec<SocketAddr>), String> {
    let (url, port) = parse_and_check_url_structure(value)?;
    let addresses = match url.host().ok_or("upstream URL host required")? {
        url::Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
        url::Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
        url::Host::Domain(domain) => {
            if is_blocked_hostname(domain) {
                return Err("non-public upstream host is not allowed".to_owned());
            }
            tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| "unable to resolve upstream host".to_owned())?
                .collect()
        }
    };
    if addresses.is_empty() || addresses.iter().any(|address| !policy.allows(address.ip())) {
        return Err("non-public upstream address is not allowed".to_owned());
    }
    Ok((url, addresses))
}

fn validate_headers(headers: &HashMap<String, String>) -> Result<(), String> {
    for (name, value) in headers {
        if !["user-agent", "authorization", "referer", "cookie", "accept"]
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed))
        {
            return Err("unsupported upstream header".to_owned());
        }
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-!#$%&'*+.^_`|~".contains(&b))
        {
            return Err("invalid upstream header name".to_owned());
        }
        if value.bytes().any(|byte| byte.is_ascii_control()) {
            return Err("invalid upstream header value".to_owned());
        }
    }
    Ok(())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= usize::from(a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0));
    }
    diff == 0
}
fn random_hex(bytes: usize) -> Result<String, String> {
    let mut data = vec![0u8; bytes];
    fill_random(&mut data)?;
    Ok(data.iter().map(|b| format!("{b:02x}")).collect())
}
#[cfg(unix)]
fn fill_random(data: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open("/dev/urandom").map_err(|error| error.to_string())?;
    file.read_exact(data).map_err(|error| error.to_string())
}
#[cfg(windows)]
fn fill_random(data: &mut [u8]) -> Result<(), String> {
    use windows_sys::Win32::Security::Cryptography::BCryptGenRandom;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            data.as_mut_ptr(),
            data.len() as u32,
            0x00000002,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!("OS cryptographic random source failed ({status})"))
    }
}
#[cfg(not(any(unix, windows)))]
fn fill_random(_data: &mut [u8]) -> Result<(), String> {
    Err("OS cryptographic random source unavailable".to_owned())
}
fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const MOCK_BYTES: usize = 2 * 1024 * 1024;

    fn test_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    async fn mock_upstream() -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let task_hits = hits.clone();
        tauri::async_runtime::spawn(async move {
            let bytes: Vec<u8> = (0..MOCK_BYTES).map(|index| (index % 251) as u8).collect();
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = vec![0; 4096];
                let size = match socket.read(&mut request).await {
                    Ok(size) => size,
                    Err(_) => continue,
                };
                let request = String::from_utf8_lossy(&request[..size]);
                let range = request.lines().find_map(|line| {
                    let normalized = line.to_ascii_lowercase();
                    normalized
                        .strip_prefix("range: bytes=")
                        .and_then(|value| value.trim().split_once('-'))
                        .and_then(|(start, end)| {
                            Some((start.parse::<usize>().ok()?, end.parse::<usize>().ok()?))
                        })
                });
                task_hits.fetch_add(1, Ordering::Relaxed);
                let (start, end, status) =
                    range.map_or((0, bytes.len() - 1, "200 OK"), |(start, end)| {
                        if start >= bytes.len() {
                            (bytes.len(), bytes.len(), "416 Range Not Satisfiable")
                        } else {
                            (start, end.min(bytes.len() - 1), "206 Partial Content")
                        }
                    });
                let body = if start < bytes.len() {
                    &bytes[start..=end]
                } else {
                    &[]
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Type: video/mp4\r\nConnection: close\r\n\r\n",
                    body.len(), bytes.len()
                );
                if socket.write_all(response.as_bytes()).await.is_ok() {
                    let _ = socket.write_all(body).await;
                }
            }
        });
        (format!("http://{address}/video"), hits)
    }

    fn test_request(url: String, size: Option<u64>) -> RegisterDirectStreamRequest {
        RegisterDirectStreamRequest {
            doc_id: Some("doc-test".to_owned()),
            url,
            headers: HashMap::new(),
            filename: "video.mp4".to_owned(),
            size,
            content_type: Some("video/mp4".to_owned()),
            expires_at: None,
        }
    }

    fn test_state_allowing_loopback() -> Arc<LocalStreamerState> {
        Arc::new(LocalStreamerState::with_policy(
            UpstreamValidationPolicy::parse("127.0.0.1"),
        ))
    }

    #[test]
    fn loopback_streamer_serves_ranges_head_auth_and_reuses_document_mapping() {
        test_runtime().block_on(async {
            let (upstream, hits) = mock_upstream().await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(
                &state,
                test_request(upstream.clone(), Some(MOCK_BYTES as u64)),
            )
            .await
            .unwrap();
            let stream_id = registered.stream_id.clone();
            let client = reqwest::Client::new();
            let local_url = registered.local_url.clone();
            let secret = local_url.split('/').nth(4).unwrap().to_owned();
            let wrong_secret = client
                .get(local_url.replace(&secret, "wrong"))
                .send()
                .await
                .unwrap();
            assert_eq!(wrong_secret.status(), reqwest::StatusCode::NOT_FOUND);

            let first = client
                .get(&local_url)
                .header(RANGE, "bytes=0-1023")
                .send()
                .await
                .unwrap();
            assert_eq!(first.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                first.headers().get(CONTENT_RANGE).unwrap(),
                "bytes 0-1023/2097152"
            );
            assert_eq!(first.bytes().await.unwrap().len(), 1024);
            let mut hits_after_prefetch = hits.load(Ordering::Relaxed);
            let mut stable_samples = 0;
            for _ in 0..50 {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let current_hits = hits.load(Ordering::Relaxed);
                if current_hits == hits_after_prefetch {
                    stable_samples += 1;
                    if stable_samples == 2 {
                        break;
                    }
                } else {
                    hits_after_prefetch = current_hits;
                    stable_samples = 0;
                }
            }

            let cached = client
                .get(&local_url)
                .header(RANGE, "bytes=0-1023")
                .send()
                .await
                .unwrap();
            assert_eq!(cached.bytes().await.unwrap().len(), 1024);
            assert_eq!(hits.load(Ordering::Relaxed), hits_after_prefetch);

            let seek = client
                .get(&local_url)
                .header(RANGE, "bytes=1048576-1572863")
                .send()
                .await
                .unwrap();
            assert_eq!(seek.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                seek.headers().get(CONTENT_RANGE).unwrap(),
                "bytes 1048576-1572863/2097152"
            );
            assert_eq!(seek.bytes().await.unwrap().len(), 512 * 1024);

            let head = client.head(&local_url).send().await.unwrap();
            assert_eq!(head.status(), reqwest::StatusCode::OK);
            assert_eq!(head.headers().get(CONTENT_LENGTH).unwrap(), "2097152");

            let before = {
                let inner = state.inner.lock().unwrap();
                response_for(&inner, &stream_id).local_url
            };
            let refreshed = register_stream(
                &state,
                test_request("https://example.com/refreshed".to_owned(), None),
            )
            .await
            .unwrap();
            assert_eq!(before, refreshed.local_url);
            assert_eq!(stream_id, refreshed.stream_id);
        });
    }

    async fn virtual_upstream(
        total: usize,
        status_code: Option<u16>,
    ) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let task_hits = hits.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let task_hits = task_hits.clone();
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let size = socket.read(&mut request).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&request[..size]);
                    task_hits.fetch_add(1, Ordering::Relaxed);
                    if let Some(code) = status_code {
                        let body = b"{\"error\":\"upstream denied\"}";
                        let reason = if code == 403 {
                            "Forbidden"
                        } else {
                            "Internal Server Error"
                        };
                        let response = format!("HTTP/1.1 {code} {reason}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n", body.len());
                        let _ = socket.write_all(response.as_bytes()).await;
                        let _ = socket.write_all(body).await;
                        return;
                    }
                    let parsed_range = request.lines().find_map(|line| {
                        let line = line.to_ascii_lowercase();
                        let value = line.strip_prefix("range: bytes=")?.trim();
                        let (start, end) = value.split_once('-')?;
                        Some((start.parse::<usize>().ok()?, end.parse::<usize>().ok()?))
                    });
                    let (start, end, status) = parsed_range.map_or(
                        (0, total.saturating_sub(1), "200 OK"),
                        |(start, end)| {
                            (
                                start,
                                end.min(total.saturating_sub(1)),
                                "206 Partial Content",
                            )
                        },
                    );
                    if start >= total {
                        return;
                    }
                    let length = end - start + 1;
                    let response = format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n");
                    if socket.write_all(response.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut offset = start;
                    let mut bytes = vec![0; 64 * 1024];
                    while offset <= end {
                        let count = bytes.len().min(end - offset + 1);
                        for (i, byte) in bytes[..count].iter_mut().enumerate() {
                            *byte = ((offset + i) % 251) as u8;
                        }
                        if socket.write_all(&bytes[..count]).await.is_err() {
                            break;
                        }
                        offset += count;
                    }
                });
            }
        });
        (format!("http://{address}/video"), hits)
    }

    async fn parallel_range_upstream(total: usize) -> (String, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let active = Arc::new(AtomicUsize::new(0));
        let maximum_active = Arc::new(AtomicUsize::new(0));
        let server_requests = requests.clone();
        let server_active = active.clone();
        let server_maximum = maximum_active.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let requests = server_requests.clone();
                let active = server_active.clone();
                let maximum = server_maximum.clone();
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let size = socket.read(&mut request).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&request[..size]);
                    let range = request.lines().find_map(|line| {
                        let line = line.to_ascii_lowercase();
                        let value = line.strip_prefix("range: bytes=")?.trim();
                        let (start, end) = value.split_once('-')?;
                        Some((start.parse::<usize>().ok()?, end.parse::<usize>().ok()?))
                    });
                    let (start, end) = range.unwrap_or((0, total - 1));
                    let end = end.min(total - 1);
                    requests.fetch_add(1, Ordering::Relaxed);
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    maximum.fetch_max(current, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    let body_len = end - start + 1;
                    let response = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {body_len}\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n"
                    );
                    if socket.write_all(response.as_bytes()).await.is_ok() {
                        let mut offset = start;
                        let mut bytes = vec![0; 64 * 1024];
                        while offset <= end {
                            let count = bytes.len().min(end - offset + 1);
                            for (index, byte) in bytes[..count].iter_mut().enumerate() {
                                *byte = ((offset + index) % 251) as u8;
                            }
                            if socket.write_all(&bytes[..count]).await.is_err() {
                                break;
                            }
                            offset += count;
                        }
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        (format!("http://{address}/video"), requests, maximum_active)
    }

    async fn range_ignoring_upstream(total: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tauri::async_runtime::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut request = vec![0; 4096];
                    let _ = socket.read(&mut request).await;
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n"
                    );
                    if socket.write_all(response.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut offset = 0usize;
                    let mut bytes = vec![0; 64 * 1024];
                    while offset < total {
                        let count = bytes.len().min(total - offset);
                        for (index, byte) in bytes[..count].iter_mut().enumerate() {
                            *byte = ((offset + index) % 251) as u8;
                        }
                        if socket.write_all(&bytes[..count]).await.is_err() {
                            break;
                        }
                        offset += count;
                    }
                });
            }
        });
        format!("http://{address}/video")
    }

    #[test]
    fn open_ended_range_is_bounded_and_infers_video_type() {
        test_runtime().block_on(async {
            let total = 104_857_600usize;
            let (upstream, hits) = virtual_upstream(total, None).await;
            let state = test_state_allowing_loopback();
            let mut request = test_request(upstream, Some(total as u64));
            request.filename = "lecture.mp4".to_owned();
            request.content_type = Some("application/octet-stream".to_owned());
            let registered = register_stream(&state, request).await.unwrap();
            let response = reqwest::Client::new()
                .get(&registered.local_url)
                .header(RANGE, "bytes=0-")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                response.headers().get(CONTENT_RANGE).unwrap(),
                "bytes 0-4194303/104857600"
            );
            assert_eq!(response.headers().get(CONTENT_LENGTH).unwrap(), "4194304");
            assert_eq!(response.headers().get(CONTENT_TYPE).unwrap(), "video/mp4");
            let body = response.bytes().await.unwrap();
            assert_eq!(body.len(), 4 * 1024 * 1024);
            assert_eq!(body[1_234_567], (1_234_567 % 251) as u8);
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            assert!(
                hits.load(Ordering::Relaxed) <= 8,
                "unexpected upstream requests: {}",
                hits.load(Ordering::Relaxed)
            );
            assert_eq!(
                open_ended_window(0, Some(total as u64)),
                4 * 1024 * 1024 - 1
            );
        });
    }

    #[test]
    fn full_download_fetches_ranges_in_parallel_and_streams_in_order() {
        test_runtime().block_on(async {
            let total = 5 * 1024 * 1024 + 137;
            let (upstream, requests, maximum_active) = parallel_range_upstream(total).await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(upstream, Some(total as u64)))
                .await
                .unwrap();
            let response = reqwest::Client::new()
                .get(&registered.local_url)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            assert_eq!(
                response.headers().get(CONTENT_LENGTH).unwrap(),
                total.to_string().as_str()
            );
            let body = response.bytes().await.unwrap();
            assert_eq!(body.len(), total);
            assert!(body
                .iter()
                .enumerate()
                .all(|(index, byte)| *byte == (index % 251) as u8));
            assert!(requests.load(Ordering::Relaxed) >= 6);
            assert!(maximum_active.load(Ordering::Relaxed) >= 3);
        });
    }

    #[test]
    fn full_download_falls_back_when_upstream_ignores_range() {
        test_runtime().block_on(async {
            let total = 2 * 1024 * 1024 + 37;
            let upstream = range_ignoring_upstream(total).await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(upstream, Some(total as u64)))
                .await
                .unwrap();
            let response = reqwest::Client::new()
                .get(&registered.local_url)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            let body = response.bytes().await.unwrap();
            assert_eq!(body.len(), total);
            assert!(body
                .iter()
                .enumerate()
                .all(|(index, byte)| *byte == (index % 251) as u8));
        });
    }

    #[test]
    fn upstream_forbidden_becomes_gateway_error() {
        test_runtime().block_on(async {
            let (upstream, _) = virtual_upstream(1024, Some(403)).await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(upstream, Some(1024)))
                .await
                .unwrap();
            let response = reqwest::Client::new()
                .get(&registered.local_url)
                .header(RANGE, "bytes=0-")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::BAD_GATEWAY);
            assert!(response.bytes().await.unwrap().is_empty());
        });
    }

    #[test]
    fn redirected_url_is_cached_and_recovered_after_cached_failure() {
        test_runtime().block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let redirects = Arc::new(AtomicUsize::new(0));
            let cdn_hits = Arc::new(AtomicUsize::new(0));
            let reject_once = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let server_redirects = redirects.clone();
            let server_cdn_hits = cdn_hits.clone();
            let server_reject = reject_once.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let redirects = server_redirects.clone();
                    let cdn_hits = server_cdn_hits.clone();
                    let reject_once = server_reject.clone();
                    tokio::spawn(async move {
                        let mut request = vec![0; 2048];
                        let size = socket.read(&mut request).await.unwrap_or(0);
                        let request = String::from_utf8_lossy(&request[..size]);
                        if request.starts_with("GET /redirect ") {
                            redirects.fetch_add(1, Ordering::Relaxed);
                            let response = "HTTP/1.1 302 Found\r\nLocation: /cdn\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(response.as_bytes()).await;
                        } else {
                            cdn_hits.fetch_add(1, Ordering::Relaxed);
                            if reject_once.swap(false, Ordering::Relaxed) {
                                let response = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                let _ = socket.write_all(response.as_bytes()).await;
                            } else {
                                let body = b"abcd";
                                let response = "HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 0-3/4\r\nConnection: close\r\n\r\n";
                                let _ = socket.write_all(response.as_bytes()).await;
                                let _ = socket.write_all(body).await;
                            }
                        }
                    });
                }
            });
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(format!("http://{address}/redirect"), Some(4))).await.unwrap();
            let entry = state.inner.lock().unwrap().streams.get(&registered.stream_id).unwrap().clone();
            for _ in 0..2 {
                let mut response = send_upstream_response(&state, &entry, Some((0, 3))).await.unwrap();
                while response.chunk().await.unwrap().is_some() {}
            }
            assert_eq!(redirects.load(Ordering::Relaxed), 1);
            assert_eq!(cdn_hits.load(Ordering::Relaxed), 2);
            reject_once.store(true, Ordering::Relaxed);
            let mut response = send_upstream_response(&state, &entry, Some((0, 3))).await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            while response.chunk().await.unwrap().is_some() {}
            assert_eq!(redirects.load(Ordering::Relaxed), 2);
            assert_eq!(cdn_hits.load(Ordering::Relaxed), 4);
        });
    }

    #[test]
    fn explicit_large_range_streams_all_chunks() {
        test_runtime().block_on(async {
            let total = 12 * 1024 * 1024usize;
            let (upstream, _) = virtual_upstream(total, None).await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(upstream, Some(total as u64)))
                .await
                .unwrap();
            let end = 8 * 1024 * 1024 + 321;
            let response = reqwest::Client::new()
                .get(&registered.local_url)
                .header(RANGE, format!("bytes=123-{end}"))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                response.headers().get(CONTENT_LENGTH).unwrap(),
                (end - 123 + 1).to_string().as_str()
            );
            let body = response.bytes().await.unwrap();
            assert_eq!(body.len(), end - 123 + 1);
            assert_eq!(body[0], 123);
            assert_eq!(body[body.len() - 1], (end % 251) as u8);
        });
    }

    #[test]
    fn rejects_loopback() {
        test_runtime().block_on(async {
            for blocked in [
                "http://127.0.0.1/file",
                "file:///tmp/x",
                "http://[::1]:8080/file",
                "http://[::ffff:127.0.0.1]:8080/file",
                "http://[::ffff:10.0.0.1]:8080/file",
                "http://[::ffff:169.254.169.254]/latest/meta-data/",
                "http://0.0.0.0/file",
                "http://0.1.2.3/file",
                "http://[::]/file",
                "http://169.254.169.254/latest/meta-data/",
                "http://[fe80::1]/file",
                "http://[64:ff9b::a00:1]/file",
                "http://[64:ff9b:1:ffff::1]/file",
                "http://[2002:c0a8:101::1]/file",
                "http://[2001:0:ffff::1]/file",
                "http://10.0.0.1/file",
                "http://172.16.0.1/file",
                "http://172.31.255.254/file",
                "http://192.168.1.1/file",
                "http://100.64.0.1/file",
                "http://100.100.100.200/latest/meta-data/",
                "http://[fc00::1]/file",
                "http://[fd00:ec2::254]/latest/meta-data/",
                "http://224.0.0.1/file",
                "http://[ff02::1]/file",
                "http://192.0.2.1/file",
                "http://198.51.100.1/file",
                "http://203.0.113.1/file",
                "http://[2001:db8::1]/file",
                "http://localhost/file",
                "http://foo.localhost/file",
                "http://metadata.google.internal/computeMetadata/v1/",
            ] {
                assert!(
                    validate_and_resolve_upstream_url(
                        blocked,
                        &UpstreamValidationPolicy::default()
                    )
                    .await
                    .is_err(),
                    "expected {blocked} to be rejected"
                );
            }
            for allowed in [
                "https://93.184.216.34/file",
                "http://[::ffff:93.184.216.34]:8080/file",
                "https://[2606:2800:220:1:248:1893:25c8:1946]/file",
            ] {
                assert!(
                    validate_and_resolve_upstream_url(
                        allowed,
                        &UpstreamValidationPolicy::default()
                    )
                    .await
                    .is_ok(),
                    "expected {allowed} to be accepted"
                );
            }
        });
    }

    #[test]
    fn upstream_allowlist_requires_explicit_valid_networks() {
        test_runtime().block_on(async {
            let empty = UpstreamValidationPolicy::parse("");
            let malformed = UpstreamValidationPolicy::parse(
                " ,bad,10.0.0.1/8,127.0.0.1/33,::/129,::/-1,0.0.0.0/+0,0.0.0.0/00,10.0.0.0/8/8,::/,localhost",
            );
            assert!(malformed.allowed.is_empty());
            let policy = UpstreamValidationPolicy::parse(
                " 192.168.5.0/24, 100.64.0.0/10,invalid,127.0.0.1,fd00:1234::/48,::1,64:ff9b::a00:1",
            );
            for host in ["192.168.5.99", "100.127.255.255", "127.0.0.1", "[fd00:1234::5]", "[::1]", "[64:ff9b::a00:1]"] {
                let url = format!("http://{host}:8080/file");
                assert!(validate_and_resolve_upstream_url(&url, &empty).await.is_err(), "{host}");
                assert!(validate_and_resolve_upstream_url(&url, &policy).await.is_ok(), "{host}");
            }
            for host in ["192.168.6.1", "127.0.0.2", "[fd00:1234:1::5]", "[64:ff9b::a00:2]", "169.254.169.254"] {
                let url = format!("http://{host}/file");
                assert!(validate_and_resolve_upstream_url(&url, &policy).await.is_err(), "{host}");
            }
        });
    }

    fn test_stream_entry(url: String, headers: HashMap<String, String>) -> StreamEntry {
        StreamEntry {
            doc_id: Some("doc-ssrf-test".to_owned()),
            url,
            headers,
            filename: "video.mp4".to_owned(),
            size: Some(4),
            content_type: Some("video/mp4".to_owned()),
            expires_at: None,
            cache: HashMap::new(),
            cache_order: VecDeque::new(),
            in_flight: HashMap::new(),
            resolved_url: Arc::new(tokio::sync::RwLock::new(None)),
        }
    }

    #[test]
    fn send_upstream_from_rejects_redirects_to_loopback_and_non_public_ips() {
        test_runtime().block_on(async {
            let blocked_listener = TcpListener::bind("127.0.0.2:0").await.unwrap();
            let blocked_addr = blocked_listener.local_addr().unwrap();
            let blocked_hits = Arc::new(AtomicUsize::new(0));
            let server_blocked_hits = blocked_hits.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok((mut socket, _)) = blocked_listener.accept().await {
                    server_blocked_hits.fetch_add(1, Ordering::Relaxed);
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret")
                        .await;
                }
            });

            let redirector = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let redirector_addr = redirector.local_addr().unwrap();
            let redirect_targets = Arc::new(vec![
                format!("http://{blocked_addr}/secret"),
                "http://[::1]:8080/secret".to_owned(),
                "http://169.254.169.254/latest/meta-data/".to_owned(),
            ]);
            let targets_for_server = redirect_targets.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok((mut socket, _)) = redirector.accept().await {
                    let targets = targets_for_server.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0; 2048];
                        let size = socket.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..size]);
                        let idx = if req.starts_with("GET /to-v6 ") {
                            1
                        } else if req.starts_with("GET /to-imds ") {
                            2
                        } else {
                            0
                        };
                        let response = format!(
                            "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            targets[idx]
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                    });
                }
            });

            let client = build_upstream_client_builder().build().unwrap();
            let strict_entry = test_stream_entry(
                format!("http://{redirector_addr}/to-loopback"),
                HashMap::new(),
            );
            assert!(
                send_upstream_from(&client, &strict_entry, &strict_entry.url, None, &UpstreamValidationPolicy::default())
                    .await
                    .is_err()
            );

            let policy = UpstreamValidationPolicy::parse("127.0.0.1");
            for path in ["/to-loopback", "/to-v6", "/to-imds"] {
                let url = format!("http://{redirector_addr}{path}");
                let entry = test_stream_entry(url.clone(), HashMap::new());
                let result =
                    send_upstream_from(&client, &entry, &url, None, &policy).await;
                assert!(
                    result.is_err(),
                    "expected redirect from {path} to be rejected"
                );
            }
            assert_eq!(blocked_hits.load(Ordering::Relaxed), 0);
        });
    }

    #[test]
    fn send_upstream_from_strips_sensitive_headers_across_origins_and_downgrades() {
        test_runtime().block_on(async {
            let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target_addr = target_listener.local_addr().unwrap();
            let target_received_headers: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
            let target_headers_for_server = target_received_headers.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok((mut socket, _)) = target_listener.accept().await {
                    let captured = target_headers_for_server.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0; 4096];
                        let size = socket.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..size]).into_owned();
                        captured.lock().unwrap().push(req);
                        let _ = socket
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndata")
                            .await;
                    });
                }
            });

            let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin_addr = origin_listener.local_addr().unwrap();
            let origin_received_headers: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
            let origin_headers_for_server = origin_received_headers.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok((mut socket, _)) = origin_listener.accept().await {
                    let captured = origin_headers_for_server.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0; 4096];
                        let size = socket.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..size]).into_owned();
                        captured.lock().unwrap().push(req);
                        let response = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                    });
                }
            });

            let mut headers = HashMap::new();
            let extra_headers = ["Proxy-Authorization", "X-API-Key", "x-AuTh-ToKeN"];
            for name in extra_headers {
                headers.insert(name.to_owned(), "fixture".to_owned());
            }
            headers.insert("Authorization".to_owned(), "Bearer test-value".to_owned());
            headers.insert("Cookie".to_owned(), "session=fixture".to_owned());
            headers.insert("Referer".to_owned(), "https://drive.example.com/private".to_owned());
            headers.insert("User-Agent".to_owned(), "StreamerTest/1.0".to_owned());

            let client = build_upstream_client_builder().build().unwrap();
            let policy = UpstreamValidationPolicy::parse("127.0.0.1");

            let origin_url = format!("http://{origin_addr}/start");
            let entry = test_stream_entry(origin_url.clone(), headers.clone());
            let response =
                send_upstream_from(&client, &entry, &origin_url, None, &policy)
                    .await
                    .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);

            let origin_req = origin_received_headers.lock().unwrap()[0].to_ascii_lowercase();
            assert!(origin_req.contains("authorization: bearer test-value"));
            assert!(origin_req.contains("cookie: session=fixture"));
            assert!(origin_req.contains("referer: https://drive.example.com/private"));
            assert!(origin_req.contains("user-agent: streamertest/1.0"));

            let target_req = target_received_headers.lock().unwrap()[0].to_ascii_lowercase();
            assert!(!target_req.contains("authorization:"));
            assert!(!target_req.contains("cookie:"));
            assert!(!target_req.contains("referer:"));
            assert!(target_req.contains("user-agent: streamertest/1.0"));

            let downgrade_entry = test_stream_entry(
                format!("https://{target_addr}/start"),
                headers,
            );
            let http_target_url = format!("http://{target_addr}/downgraded");
            let response = send_upstream_from(
                &client,
                &downgrade_entry,
                &http_target_url,
                None,
                &policy,
            )
            .await
            .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);

            let downgrade_req = target_received_headers.lock().unwrap()[1].to_ascii_lowercase();
            assert!(!downgrade_req.contains("authorization:"));
            for name in extra_headers {
                let header = format!("{}: fixture", name.to_ascii_lowercase());
                assert!(origin_req.contains(&header));
                assert!(!target_req.contains(&header));
                assert!(!downgrade_req.contains(&header));
            }
            assert!(!downgrade_req.contains("cookie:"));
            assert!(!downgrade_req.contains("referer:"));
            assert!(downgrade_req.contains("user-agent: streamertest/1.0"));
        });
    }

    #[test]
    fn send_upstream_response_clears_invalid_cached_resolved_url() {
        test_runtime().block_on(async {
            let (upstream, hits) = virtual_upstream(16, None).await;
            let state = test_state_allowing_loopback();
            let registered = register_stream(&state, test_request(upstream.clone(), Some(16)))
                .await
                .unwrap();
            let entry = state
                .inner
                .lock()
                .unwrap()
                .streams
                .get(&registered.stream_id)
                .unwrap()
                .clone();

            *entry.resolved_url.write().await =
                Some("http://169.254.169.254/latest/meta-data/".to_owned());

            let response = send_upstream_response(&state, &entry, Some((0, 3)))
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            assert!(entry.resolved_url.read().await.is_none());
            assert_eq!(hits.load(Ordering::Relaxed), 1);
        });
    }
    #[test]
    fn range_parser() {
        assert_eq!(parse_range("bytes=0-10"), Some((0, 10)));
        assert_eq!(parse_range("bytes=10-"), Some((10, u64::MAX)));
    }

    #[test]
    fn query_string_is_removed_before_route_matching() {
        assert_eq!(routing_path("/s/secret/id?r=1"), "/s/secret/id");
    }

    #[test]
    fn same_file_renewal_preserves_cached_chunks_and_resets_resolved_url() {
        test_runtime().block_on(async {
            let state = test_state_allowing_loopback();
            let (upstream, _) = mock_upstream().await;
            let registered = register_stream(
                &state,
                test_request(upstream.clone(), Some(MOCK_BYTES as u64)),
            )
            .await
            .unwrap();
            let resolved_url = {
                let inner = state.inner.lock().unwrap();
                inner.streams[&registered.stream_id].resolved_url.clone()
            };
            *resolved_url.write().await = Some("https://cdn.example/video".to_owned());
            {
                let mut inner = state.inner.lock().unwrap();
                let entry = inner.streams.get_mut(&registered.stream_id).unwrap();
                entry.cache.insert(2, vec![1, 2, 3]);
                entry.cache_order.push_back(2);
            }

            let mut renewal = test_request(upstream, Some(MOCK_BYTES as u64));
            renewal.expires_at = Some(now_secs() + 300);
            let renewed = register_stream(&state, renewal).await.unwrap();
            let renewed_resolved_url = {
                let inner = state.inner.lock().unwrap();
                let entry = &inner.streams[&renewed.stream_id];
                assert_eq!(entry.cache.get(&2), Some(&vec![1, 2, 3]));
                assert_eq!(entry.cache_order, VecDeque::from([2]));
                Arc::clone(&entry.resolved_url)
            };
            assert!(renewed_resolved_url.read().await.is_none());
        });
    }

    #[test]
    fn expired_stream_returns_gone_with_expiry_headers() {
        test_runtime().block_on(async {
            let state = test_state_allowing_loopback();
            let (upstream, _) = mock_upstream().await;
            let mut request = test_request(upstream, Some(4));
            request.expires_at = Some(now_secs().saturating_sub(1));
            let registered = register_stream(&state, request).await.unwrap();
            let response = reqwest::Client::new()
                .get(format!("{}?r=1", registered.local_url))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::GONE);
            assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
            assert_eq!(
                response.headers().get("x-streamer-reason").unwrap(),
                "expired"
            );
        });
    }
    #[test]
    fn constant_compare() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
    }
}
