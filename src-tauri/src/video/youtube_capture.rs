use crate::config::{
    user_data_dir, write_private_file, BROWSER_CHROME_BUNDLE_ID, BROWSER_EDGE_BUNDLE_ID,
};
use crate::video::window_capture::NativeVideoFrame;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

type HmacSha256 = Hmac<Sha256>;

pub const YOUTUBE_BRIDGE_PORT: u16 = 38947;
const HEADER_BYTES: usize = 21;
const MAX_PACKET_BYTES: usize = 2 * 1024 * 1024;
const MAX_TABS: usize = 200;

fn extension_origin_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^chrome-extension://[a-p]{32}$").unwrap())
}

fn nonce_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^/youtube/([0-9a-f]{32})(?:/(chrome|edge))?$").unwrap())
}

fn hex64_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-f]{64}$").unwrap())
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect2D {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewportSize {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserVideoGeometry {
    pub browser: String,
    pub tab_id: i64,
    pub visible: bool,
    pub tab_active: bool,
    pub window_state: String,
    pub window_bounds: Option<Rect2D>,
    pub zoom_factor: f64,
    pub video_rect: Option<Rect2D>,
    pub clip_rect: Option<Rect2D>,
    pub viewport: Option<ViewportSize>,
    pub is_fullscreen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub id: i64,
    pub title: String,
    pub url: String,
    pub audible: bool,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabState {
    pub browser: String,
    pub extension_connected: bool,
    pub tabs: Vec<BrowserTabInfo>,
    pub selected_tab_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remembered_tab_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeTabState {
    pub active_browser: String,
    pub browsers: HashMap<String, BrowserTabState>,
    pub extension_connected: bool,
    pub tabs: Vec<BrowserTabInfo>,
    pub selected_tab_id: Option<i64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoLimits {
    pub max_width: u32,
    pub max_height: u32,
    pub fps: u32,
}

#[derive(Debug, Clone)]
pub enum YoutubeBridgeEvent {
    Frame(NativeVideoFrame),
    Status(String),
    Tabs(YoutubeTabState),
    Geometry(Option<BrowserVideoGeometry>),
}

fn slug_to_browser(slug: Option<&str>) -> String {
    if slug == Some("edge") {
        BROWSER_EDGE_BUNDLE_ID.to_string()
    } else {
        BROWSER_CHROME_BUNDLE_ID.to_string()
    }
}

fn empty_browser_state(browser: &str) -> BrowserTabState {
    BrowserTabState {
        browser: browser.to_string(),
        extension_connected: false,
        tabs: Vec::new(),
        selected_tab_id: None,
        remembered_tab_id: None,
    }
}

fn parse_browser_tabs(raw: Option<&serde_json::Value>) -> Vec<BrowserTabInfo> {
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut tabs = Vec::new();
    for item in arr {
        if tabs.len() >= MAX_TABS {
            break;
        }
        let Some(obj) = item.as_object() else { continue };
        let Some(id) = obj.get("id").and_then(|v| v.as_i64()) else { continue };
        if id <= 0 {
            continue;
        }
        let Some(url) = obj.get("url").and_then(|v| v.as_str()) else { continue };
        if !url.starts_with("http://") && !url.starts_with("https://") {
            continue;
        }
        let clean_url: String = url.chars().take(512).collect();
        let clean_title: String = obj
            .get("title")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(140).collect())
            .unwrap_or_else(|| clean_url.clone());
        tabs.push(BrowserTabInfo {
            id,
            title: clean_title,
            url: clean_url,
            audible: obj.get("audible").and_then(|v| v.as_bool()).unwrap_or(false),
            active: obj.get("active").and_then(|v| v.as_bool()).unwrap_or(false),
        });
    }
    tabs
}

fn parse_rect2d(raw: Option<&serde_json::Value>) -> Option<Rect2D> {
    let obj = raw?.as_object()?;
    let left = obj.get("left")?.as_f64()?;
    let top = obj.get("top")?.as_f64()?;
    let width = obj.get("width")?.as_f64()?;
    let height = obj.get("height")?.as_f64()?;
    if !left.is_finite() || !top.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    Some(Rect2D {
        left,
        top,
        width,
        height,
    })
}

fn parse_browser_geometry(
    obj: &serde_json::Map<String, serde_json::Value>,
    browser: &str,
) -> Option<BrowserVideoGeometry> {
    let tab_id = obj.get("tabId").and_then(|v| v.as_i64()).unwrap_or(0);
    if tab_id <= 0 {
        return None;
    }
    let viewport = obj.get("viewport").and_then(|v| v.as_object()).and_then(|vp| {
        let width = vp.get("width")?.as_f64()?;
        let height = vp.get("height")?.as_f64()?;
        if width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0 {
            Some(ViewportSize { width, height })
        } else {
            None
        }
    });
    let zoom_factor = obj
        .get("zoomFactor")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.0);
    Some(BrowserVideoGeometry {
        browser: browser.to_string(),
        tab_id,
        visible: obj.get("visible").and_then(|v| v.as_bool()).unwrap_or(false),
        tab_active: obj
            .get("tabActive")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        window_state: obj
            .get("windowState")
            .and_then(|v| v.as_str())
            .unwrap_or("normal")
            .to_string(),
        window_bounds: parse_rect2d(obj.get("windowBounds")),
        zoom_factor,
        video_rect: parse_rect2d(obj.get("videoRect")),
        clip_rect: parse_rect2d(obj.get("clipRect")),
        viewport,
        is_fullscreen: obj
            .get("isFullscreen")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    })
}

fn copy_dir_without_local_json(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == "local.json" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(name);
        if src_path.is_dir() {
            copy_dir_without_local_json(&src_path, &dst_path)?;
        } else {
            let src_bytes = fs::read(&src_path)?;
            let unchanged = fs::read(&dst_path).is_ok_and(|dst_bytes| dst_bytes == src_bytes);
            if !unchanged {
                fs::write(&dst_path, src_bytes)?;
            }
        }
    }
    Ok(())
}

fn read_valid_hex_key(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let key_hex = parsed.get("key").and_then(|v| v.as_str())?;
    if hex64_re().is_match(key_hex) {
        Some(key_hex.to_string())
    } else {
        None
    }
}

/// Resolves or provisions the browser extension mutual-auth key (`local.json`, mode 0600).
/// Uses `<userData>/extensions/youtube-player/local.json` as the single canonical per-machine
/// key shared across dev worktrees and packaged builds so switching branches or between dev
/// and packaged `.app` never breaks the installed browser extension handshake.
pub fn read_browser_bridge_key(is_dev: bool) -> Result<Vec<u8>, String> {
    let user_ext_dir = user_data_dir().join("extensions").join("youtube-player");
    let _ = fs::create_dir_all(&user_ext_dir);
    let canonical_key_file = user_ext_dir.join("local.json");

    let dev_key_file = if is_dev {
        let mut dev_candidates: Vec<PathBuf> = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            dev_candidates.push(cwd.join("extensions/youtube-player/local.json"));
            dev_candidates.push(cwd.join("../extensions/youtube-player/local.json"));
        }
        dev_candidates.push(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../extensions/youtube-player/local.json"),
        );
        dev_candidates
            .iter()
            .find(|p| p.parent().is_some_and(|dir| dir.is_dir()))
            .cloned()
    } else {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let bundled = dir.join("../Resources/extensions/youtube-player");
                if bundled.is_dir() {
                    let _ = copy_dir_without_local_json(&bundled, &user_ext_dir);
                }
            }
        }
        None
    };

    let key_hex = if let Some(k) = read_valid_hex_key(&canonical_key_file) {
        k
    } else if let Some(ref dev_path) = dev_key_file {
        if let Some(k) = read_valid_hex_key(dev_path) {
            let payload = serde_json::json!({ "key": k }).to_string();
            let _ = write_private_file(&canonical_key_file, payload.as_bytes());
            k
        } else {
            let mut key_bytes = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut key_bytes);
            let k = hex::encode(key_bytes);
            let payload = serde_json::json!({ "key": k }).to_string();
            write_private_file(&canonical_key_file, payload.as_bytes())
                .map_err(|e| format!("Could not create browser extension key: {e}"))?;
            k
        }
    } else {
        let mut key_bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key_bytes);
        let k = hex::encode(key_bytes);
        let payload = serde_json::json!({ "key": k }).to_string();
        write_private_file(&canonical_key_file, payload.as_bytes())
            .map_err(|e| format!("Could not create browser extension key: {e}"))?;
        k
    };

    // Keep dev workspace local.json synced to the canonical per-machine key.
    if let Some(ref dev_path) = dev_key_file {
        if read_valid_hex_key(dev_path).as_deref() != Some(key_hex.as_str()) {
            let payload = serde_json::json!({ "key": key_hex }).to_string();
            let _ = write_private_file(dev_path, payload.as_bytes());
        }
    }

    hex::decode(&key_hex)
        .map_err(|_| "Rebuild the app to configure the local browser video connection.".to_string())
}

struct BrowserClient {
    conn_id: u64,
    tx: mpsc::UnboundedSender<String>,
    tabs: Vec<BrowserTabInfo>,
    selected_tab_id: Option<i64>,
    last_timestamp: i64,
    needs_keyframe: bool,
}

struct BridgeState {
    listening: bool,
    active_browser: String,
    accept_frames: bool,
    last_geometry: Option<BrowserVideoGeometry>,
    clients: HashMap<String, BrowserClient>,
    next_conn_id: u64,
    event_tx: Option<mpsc::UnboundedSender<YoutubeBridgeEvent>>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl BridgeState {
    fn snapshot_tabs(&self, browser: Option<&str>) -> YoutubeTabState {
        let active = browser.unwrap_or(&self.active_browser).to_string();
        let mut browsers = HashMap::new();
        browsers.insert(
            BROWSER_CHROME_BUNDLE_ID.to_string(),
            empty_browser_state(BROWSER_CHROME_BUNDLE_ID),
        );
        browsers.insert(
            BROWSER_EDGE_BUNDLE_ID.to_string(),
            empty_browser_state(BROWSER_EDGE_BUNDLE_ID),
        );
        for (bundle_id, client) in &self.clients {
            browsers.insert(
                bundle_id.clone(),
                BrowserTabState {
                    browser: bundle_id.clone(),
                    extension_connected: true,
                    tabs: client.tabs.clone(),
                    selected_tab_id: client.selected_tab_id,
                    remembered_tab_id: None,
                },
            );
        }
        let active_state = browsers
            .get(&active)
            .cloned()
            .unwrap_or_else(|| empty_browser_state(&active));
        YoutubeTabState {
            active_browser: active,
            browsers,
            extension_connected: active_state.extension_connected,
            tabs: active_state.tabs,
            selected_tab_id: active_state.selected_tab_id,
        }
    }

    fn emit_tabs(&self) {
        if let Some(tx) = &self.event_tx {
            let _ = tx.send(YoutubeBridgeEvent::Tabs(self.snapshot_tabs(None)));
        }
    }
}

#[derive(Clone)]
pub struct YoutubeCapture {
    inner: Arc<Mutex<BridgeState>>,
    port: u16,
}

impl YoutubeCapture {
    pub fn new(port: u16) -> Self {
        Self {
            inner: Arc::new(Mutex::new(BridgeState {
                listening: false,
                active_browser: BROWSER_CHROME_BUNDLE_ID.to_string(),
                accept_frames: false,
                last_geometry: None,
                clients: HashMap::new(),
                next_conn_id: 0,
                event_tx: None,
                shutdown_tx: None,
            })),
            port,
        }
    }

    pub fn is_listening(&self) -> bool {
        self.inner.lock().listening
    }

    pub fn get_tab_state(&self, browser: Option<&str>) -> YoutubeTabState {
        self.inner.lock().snapshot_tabs(browser)
    }

    pub fn set_event_sender(&self, tx: mpsc::UnboundedSender<YoutubeBridgeEvent>) {
        self.inner.lock().event_tx = Some(tx);
    }

    pub fn set_active_browser(&self, browser: &str) {
        let mut g = self.inner.lock();
        if g.active_browser != browser {
            let prev_browser = g.active_browser.clone();
            if let Some(prev) = g.clients.get_mut(&prev_browser) {
                if prev.selected_tab_id.is_some() {
                    prev.needs_keyframe = true;
                    prev.selected_tab_id = None;
                    let _ = prev.tx.send(r#"{"type":"stop-tab"}"#.to_string());
                }
            }
            g.active_browser = browser.to_string();
        }
        if let Some(client) = g.clients.get_mut(browser) {
            client.last_timestamp = -1;
            client.needs_keyframe = true;
        }
    }

    pub fn set_accept_frames(&self, accept: bool) {
        let mut g = self.inner.lock();
        g.accept_frames = accept;
        if accept {
            let ab = g.active_browser.clone();
            if let Some(client) = g.clients.get_mut(&ab) {
                client.needs_keyframe = true;
            }
        }
    }

    pub fn select_tab(&self, tab_id: i64, browser: Option<&str>) -> bool {
        if tab_id <= 0 {
            return false;
        }
        let target = {
            let g = self.inner.lock();
            browser.unwrap_or(&g.active_browser).to_string()
        };
        self.set_active_browser(&target);
        let mut g = self.inner.lock();
        if let Some(client) = g.clients.get_mut(&target) {
            client.last_timestamp = -1;
            client.needs_keyframe = true;
            if client.selected_tab_id == Some(tab_id) {
                // Tab is already attached (e.g. Pause -> Resume with keepBrowserTab=true).
                // Request a fresh keyframe without tearing down captureStream on a background tab
                // or triggering a spurious `tab-ended` reconnect loop in the extension.
                let payload =
                    serde_json::json!({ "type": "request-keyframe", "tabId": tab_id }).to_string();
                let sent = client.tx.send(payload).is_ok();
                if sent && g.accept_frames {
                    if let Some(ev) = &g.event_tx {
                        let _ = ev.send(YoutubeBridgeEvent::Status("connected".to_string()));
                    }
                }
                return sent;
            }
            let payload = serde_json::json!({ "type": "select-tab", "tabId": tab_id }).to_string();
            return client.tx.send(payload).is_ok();
        }
        false
    }

    pub fn request_keyframe(&self) {
        let g = self.inner.lock();
        if let Some(client) = g.clients.get(&g.active_browser) {
            if let Some(tab_id) = client.selected_tab_id {
                let payload =
                    serde_json::json!({ "type": "request-keyframe", "tabId": tab_id }).to_string();
                let _ = client.tx.send(payload);
            }
        }
    }

    pub fn stop_tab(&self, browser: Option<&str>) {
        let mut g = self.inner.lock();
        let keys: Vec<String> = match browser {
            Some(b) => vec![b.to_string()],
            None => g.clients.keys().cloned().collect(),
        };
        for k in keys {
            if let Some(client) = g.clients.get_mut(&k) {
                client.needs_keyframe = true;
                client.selected_tab_id = None;
                let _ = client.tx.send(r#"{"type":"stop-tab"}"#.to_string());
            }
        }
        if browser.is_none() || browser == Some(g.active_browser.as_str()) {
            g.last_geometry = None;
            if let Some(tx) = &g.event_tx {
                let _ = tx.send(YoutubeBridgeEvent::Geometry(None));
            }
        }
    }

    pub fn request_tabs(&self, browser: Option<&str>) {
        let g = self.inner.lock();
        let keys: Vec<String> = match browser {
            Some(b) => vec![b.to_string()],
            None => g.clients.keys().cloned().collect(),
        };
        for k in keys {
            if let Some(client) = g.clients.get(&k) {
                let _ = client.tx.send(r#"{"type":"list-tabs"}"#.to_string());
            }
        }
    }

    pub async fn start(
        &self,
        key: Vec<u8>,
        limits: VideoLimits,
        accept_frames: bool,
        active_browser: String,
        event_tx: mpsc::UnboundedSender<YoutubeBridgeEvent>,
    ) -> Result<u16, String> {
        self.stop();

        let listener = TcpListener::bind(("127.0.0.1", self.port))
            .await
            .map_err(|e| format!("Could not bind local browser video bridge on 127.0.0.1:{}: {e}", self.port))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("Could not read local port: {e}"))?
            .port();

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        {
            let mut g = self.inner.lock();
            g.listening = true;
            g.active_browser = active_browser;
            g.accept_frames = accept_frames;
            g.last_geometry = None;
            g.clients.clear();
            g.event_tx = Some(event_tx);
            g.shutdown_tx = Some(shutdown_tx);
        }

        let inner = self.inner.clone();
        let key_arc = Arc::new(key);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accept_res = listener.accept() => {
                        let Ok((stream, _)) = accept_res else { continue; };
                        let _ = stream.set_nodelay(true);
                        let inner_c = inner.clone();
                        let key_c = key_arc.clone();
                        tokio::spawn(async move {
                            handle_incoming_connection(stream, inner_c, key_c, limits).await;
                        });
                    }
                }
            }
        });

        Ok(local_port)
    }

    pub fn stop(&self) {
        let mut g = self.inner.lock();
        if !g.listening {
            return;
        }
        g.listening = false;
        g.last_geometry = None;
        g.clients.clear();
        if let Some(tx) = g.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(tx) = &g.event_tx {
            let _ = tx.send(YoutubeBridgeEvent::Geometry(None));
            let _ = tx.send(YoutubeBridgeEvent::Tabs(g.snapshot_tabs(None)));
        }
    }
}

async fn handle_incoming_connection(
    mut stream: TcpStream,
    inner: Arc<Mutex<BridgeState>>,
    key: Arc<Vec<u8>>,
    limits: VideoLimits,
) {
    let mut peek_buf = [0u8; 256];
    let n = match tokio::time::timeout(std::time::Duration::from_secs(3), stream.peek(&mut peek_buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return,
    };
    let head_str = String::from_utf8_lossy(&peek_buf[..n]);

    // Handle plain HTTP `HEAD /youtube/ping` probe from the Chrome/Edge extension
    if head_str.starts_with("HEAD ") {
        let mut req_buf = vec![0u8; 2048];
        let read_n = stream.read(&mut req_buf).await.unwrap_or(0);
        let req_text = String::from_utf8_lossy(&req_buf[..read_n]);
        let first_line = req_text.lines().next().unwrap_or("");
        let path = first_line.split_whitespace().nth(1).unwrap_or("");
        if path != "/youtube/ping" {
            let _ = stream
                .write_all(b"HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 16\r\n\r\nUpgrade Required")
                .await;
            return;
        }
        let origin = req_text.lines().find_map(|line| {
            let (k, v) = line.split_once(':')?;
            if k.eq_ignore_ascii_case("origin") {
                Some(v.trim().to_string())
            } else {
                None
            }
        });
        if let Some(ref orig) = origin {
            if !extension_origin_re().is_match(orig) {
                let _ = stream
                    .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n")
                    .await;
                return;
            }
            let resp = format!(
                "HTTP/1.1 204 No Content\r\nConnection: close\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: {}\r\n\r\n",
                orig
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        } else {
            let _ = stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n")
                .await;
        }
        return;
    }

    if !head_str.starts_with("GET ") {
        let _ = stream
            .write_all(b"HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 16\r\n\r\nUpgrade Required")
            .await;
        return;
    }

    let captured_nonce: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
    let captured_nonce_cb = captured_nonce.clone();
    let inner_cb = inner.clone();

    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.max_message_size = Some(MAX_PACKET_BYTES);
    ws_cfg.max_frame_size = Some(MAX_PACKET_BYTES);

    let ws_stream = match tokio_tungstenite::accept_hdr_async_with_config(
        stream,
        move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
            let origin = req
                .headers()
                .get("origin")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let path = req.uri().path();
            let valid_clients = inner_cb.lock().clients.len() < 8;
            if !valid_clients || !extension_origin_re().is_match(origin) {
                return Err(Response::builder().status(403).body(None).unwrap());
            }
            let Some(caps) = nonce_path_re().captures(path) else {
                return Err(Response::builder().status(403).body(None).unwrap());
            };
            let client_nonce = caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
            let browser = slug_to_browser(caps.get(2).map(|m| m.as_str()));
            *captured_nonce_cb.lock() = Some((client_nonce, browser));
            Ok(resp)
        },
        Some(ws_cfg),
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let Some((client_nonce, browser)) = captured_nonce.lock().take() else {
        return;
    };

    let mut server_nonce_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut server_nonce_bytes);
    let server_nonce = hex::encode(server_nonce_bytes);

    let compute_proof = |role: &str| -> Vec<u8> {
        let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC key");
        mac.update(
            format!("live-translator/youtube/v1/{}/{}/{}", role, client_nonce, server_nonce)
                .as_bytes(),
        );
        mac.finalize().into_bytes().to_vec()
    };

    let desktop_proof = hex::encode(compute_proof("desktop"));
    let expected_ext_proof = compute_proof("extension");

    let (mut ws_sink, mut ws_rx) = ws_stream.split();
    let challenge = serde_json::json!({ "nonce": server_nonce, "proof": desktop_proof }).to_string();
    if ws_sink.send(Message::Text(challenge.into())).await.is_err() {
        return;
    }

    // 5-second authentication deadline
    let auth_msg = match tokio::time::timeout(std::time::Duration::from_secs(5), ws_rx.next()).await {
        Ok(Some(Ok(Message::Text(txt)))) => txt.to_string(),
        _ => return,
    };
    if auth_msg.len() != 64 || !hex64_re().is_match(&auth_msg) {
        let _ = ws_sink.close().await;
        return;
    }
    let Ok(provided_bytes) = hex::decode(&auth_msg) else {
        let _ = ws_sink.close().await;
        return;
    };
    // Constant-time compare
    let proof_ok = provided_bytes.len() == expected_ext_proof.len()
        && provided_bytes
            .iter()
            .zip(expected_ext_proof.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if !proof_ok {
        let _ = ws_sink.close().await;
        return;
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let conn_id = {
        let mut g = inner.lock();
        if !g.listening {
            return;
        }
        g.next_conn_id += 1;
        let id = g.next_conn_id;
        g.clients.insert(
            browser.clone(),
            BrowserClient {
                conn_id: id,
                tx: out_tx.clone(),
                tabs: Vec::new(),
                selected_tab_id: None,
                last_timestamp: -1,
                needs_keyframe: true,
            },
        );
        g.emit_tabs();
        if g.accept_frames && g.active_browser == browser {
            if let Some(ev) = &g.event_tx {
                let _ = ev.send(YoutubeBridgeEvent::Status("connected".to_string()));
            }
        }
        id
    };

    if let Ok(limits_json) = serde_json::to_string(&limits) {
        let _ = out_tx.send(limits_json);
    }

    let writer = tokio::spawn(async move {
        while let Some(txt) = out_rx.recv().await {
            if ws_sink.send(Message::Text(txt.into())).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });

    while let Some(msg_res) = ws_rx.next().await {
        let Ok(msg) = msg_res else { break; };
        match msg {
            Message::Text(txt) => {
                let text = txt.as_str();
                let mut g = inner.lock();
                if !g.listening {
                    break;
                }
                let is_active = g.active_browser == browser;
                let is_current = g
                    .clients
                    .get(&browser)
                    .is_some_and(|c| c.conn_id == conn_id);
                if !is_current {
                    break;
                }

                if text == "unsupported" {
                    if let Some(c) = g.clients.get_mut(&browser) {
                        c.needs_keyframe = true;
                        c.selected_tab_id = None;
                    }
                    g.emit_tabs();
                    if is_active {
                        g.last_geometry = None;
                        if let Some(ev) = &g.event_tx {
                            let _ = ev.send(YoutubeBridgeEvent::Geometry(None));
                            if g.accept_frames {
                                let _ = ev.send(YoutubeBridgeEvent::Status("unsupported".to_string()));
                            }
                        }
                    }
                } else if text == "waiting" {
                    if let Some(c) = g.clients.get_mut(&browser) {
                        c.needs_keyframe = true;
                    }
                    if is_active {
                        g.last_geometry = None;
                        if let Some(ev) = &g.event_tx {
                            let _ = ev.send(YoutubeBridgeEvent::Geometry(None));
                            if g.accept_frames {
                                let _ = ev.send(YoutubeBridgeEvent::Status("waiting".to_string()));
                            }
                        }
                    }
                } else if text.starts_with('{') {
                    if let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(text) {
                        match map.get("type").and_then(|v| v.as_str()) {
                            Some("tabs") => {
                                let tabs = parse_browser_tabs(map.get("tabs"));
                                let sel = map
                                    .get("selectedTabId")
                                    .and_then(|v| v.as_i64())
                                    .filter(|&id| id > 0);
                                if let Some(c) = g.clients.get_mut(&browser) {
                                    c.tabs = tabs;
                                    c.selected_tab_id = sel;
                                }
                                g.emit_tabs();
                            }
                            Some("tab-selected") => {
                                if let Some(tid) = map.get("tabId").and_then(|v| v.as_i64()).filter(|&id| id > 0) {
                                    if let Some(c) = g.clients.get_mut(&browser) {
                                        c.selected_tab_id = Some(tid);
                                        c.last_timestamp = -1;
                                        c.needs_keyframe = true;
                                    }
                                    g.emit_tabs();
                                    if g.accept_frames && is_active {
                                        if let Some(ev) = &g.event_tx {
                                            let _ = ev.send(YoutubeBridgeEvent::Status("connected".to_string()));
                                        }
                                    }
                                }
                            }
                            Some("tab-ended") => {
                                let ended_id = map.get("tabId").and_then(|v| v.as_i64());
                                if let Some(c) = g.clients.get_mut(&browser) {
                                    if ended_id.is_some() && c.selected_tab_id == ended_id {
                                        c.selected_tab_id = None;
                                    }
                                    c.needs_keyframe = true;
                                }
                                g.emit_tabs();
                                if is_active {
                                    g.last_geometry = None;
                                    if let Some(ev) = &g.event_tx {
                                        let _ = ev.send(YoutubeBridgeEvent::Geometry(None));
                                        if g.accept_frames {
                                            let _ = ev.send(YoutubeBridgeEvent::Status("ended".to_string()));
                                        }
                                    }
                                }
                            }
                            Some("geometry")
                                if is_active => {
                                    let geom = parse_browser_geometry(&map, &browser);
                                    g.last_geometry = geom.clone();
                                    if let Some(ev) = &g.event_tx {
                                        let _ = ev.send(YoutubeBridgeEvent::Geometry(geom));
                                    }
                                }
                            Some("waiting") => {
                                if let Some(c) = g.clients.get_mut(&browser) {
                                    c.needs_keyframe = true;
                                }
                                if is_active {
                                    g.last_geometry = None;
                                    if let Some(ev) = &g.event_tx {
                                        let _ = ev.send(YoutubeBridgeEvent::Geometry(None));
                                        if g.accept_frames {
                                            let _ = ev.send(YoutubeBridgeEvent::Status("waiting".to_string()));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            Message::Binary(data) => {
                let mut g = inner.lock();
                if !g.listening || !g.accept_frames || g.active_browser != browser {
                    continue;
                }
                if data.len() <= HEADER_BYTES {
                    continue;
                }
                let payload_len =
                    u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
                if payload_len != data.len() - HEADER_BYTES || data[20] > 1 {
                    continue;
                }
                let timestamp_us = u64::from_le_bytes(data[4..12].try_into().unwrap()) as i64;
                let captured_at_ms = u64::from_le_bytes(data[12..20].try_into().unwrap()) as i64;
                let is_key_frame = data[20] == 1;
                let now_ms = chrono::Utc::now().timestamp_millis();
                let age_ms = now_ms - captured_at_ms;

                let Some(client) = g.clients.get_mut(&browser) else {
                    continue;
                };
                if client.conn_id != conn_id {
                    break;
                }
                if timestamp_us <= client.last_timestamp
                    || age_ms.abs() > 3000
                    || (client.needs_keyframe && !is_key_frame)
                {
                    continue;
                }
                client.last_timestamp = timestamp_us;
                client.needs_keyframe = false;

                if let Some(ev) = &g.event_tx {
                    let _ = ev.send(YoutubeBridgeEvent::Frame(NativeVideoFrame {
                        data: data[HEADER_BYTES..].to_vec(),
                        timestamp_us,
                        is_key_frame,
                        captured_at_ms,
                    }));
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    writer.abort();
    let mut g = inner.lock();
    if g.clients
        .get(&browser)
        .is_some_and(|c| c.conn_id == conn_id)
    {
        g.clients.remove(&browser);
        g.emit_tabs();
        if g.active_browser == browser {
            g.last_geometry = None;
            if let Some(ev) = &g.event_tx {
                let _ = ev.send(YoutubeBridgeEvent::Geometry(None));
                if g.accept_frames {
                    let _ = ev.send(YoutubeBridgeEvent::Status("ended".to_string()));
                }
            }
        }
    }
}
