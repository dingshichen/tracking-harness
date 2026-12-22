use base64::Engine as _;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

const MAX_PICKED_FILE_BYTES: u64 = 100 * 1024 * 1024;
#[allow(dead_code)]
const AUTHORIZED_FILE_READ_TTL: Duration = Duration::from_secs(300);

#[derive(Default)]
struct AuthorizedFileReadsState(Mutex<HashMap<PathBuf, Instant>>);

impl AuthorizedFileReadsState {
    #[allow(dead_code)]
    fn authorize(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|e| format!("无法解析已选文件路径 {}: {e}", path.display()))?;
        let mut guard = self
            .0
            .lock()
            .map_err(|_| "AuthorizedFileReadsState lock poisoned".to_string())?;
        let now = Instant::now();
        guard.retain(|_, exp| *exp > now);
        guard.insert(canonical.clone(), now + AUTHORIZED_FILE_READ_TTL);
        Ok(canonical)
    }

    fn consume(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|_| "拒绝读取未授权或不存在的本地文件路径。".to_string())?;
        let mut guard = self
            .0
            .lock()
            .map_err(|_| "AuthorizedFileReadsState lock poisoned".to_string())?;
        let now = Instant::now();
        guard.retain(|_, exp| *exp > now);
        if guard.remove(&canonical).is_some() {
            Ok(canonical)
        } else {
            Err("拒绝读取未授权的本地文件路径，请通过原生文件选择器选取文件。".to_string())
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedFilePayload {
    name: String,
    path: String,
    content_base64: String,
    size_bytes: u64,
}

struct DaemonManager {
    child: Option<Child>,
    log_path: Option<PathBuf>,
    last_error: Option<String>,
    daemon_token: Option<String>,
    active_port: u16,
}

struct DaemonState(Mutex<DaemonManager>);

struct PendingDesktopUpdate {
    update: tauri_plugin_updater::Update,
    downloaded_bytes: Option<Vec<u8>>,
}

#[derive(Default)]
struct UpdaterState(tauri::async_runtime::Mutex<Option<PendingDesktopUpdate>>);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateCheckResult {
    available: bool,
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    already_downloaded: bool,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateProgressPayload {
    version: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<u8>,
    finished: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateDownloadResult {
    version: String,
    total_bytes: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct EnsureLocalDaemonResult {
    ok: bool,
    url: String,
    token: Option<String>,
    error: Option<String>,
}

fn generate_daemon_token() -> String {
    let mut bytes = [0u8; 32];
    let mut filled = false;

    #[cfg(target_os = "windows")]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status == 0 {
            filled = true;
        }
    }

    #[cfg(unix)]
    {
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut bytes).is_ok() {
                filled = true;
            }
        }
    }

    if !filled {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let pid = std::process::id() as u128;
        let seed = now ^ (pid << 64) ^ ((&bytes as *const _ as usize) as u128);
        let mut x = seed;
        for chunk in bytes.chunks_mut(8) {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let b = (x as u64).to_le_bytes();
            for (dst, src) in chunk.iter_mut().zip(b.iter()) {
                *dst = *src;
            }
        }
    }

    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[tauri::command]
fn get_daemon_token(state: tauri::State<'_, DaemonState>) -> Option<String> {
    state.0.lock().ok().map(|mut g| {
        g.daemon_token
            .get_or_insert_with(generate_daemon_token)
            .clone()
    })
}

struct PreventSleepState {
    #[cfg(target_os = "windows")]
    tx: Mutex<std::sync::mpsc::Sender<bool>>,
    #[cfg(not(target_os = "windows"))]
    child: Mutex<Option<Child>>,
}

#[cfg(target_os = "windows")]
mod win_sleep {
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(es_flags: u32) -> u32;
    }

    pub fn spawn_worker() -> std::sync::mpsc::Sender<bool> {
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        std::thread::spawn(move || {
            let mut active = false;
            while let Ok(next) = rx.recv() {
                if next == active {
                    continue;
                }
                active = next;
                let flags = if active {
                    ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                } else {
                    ES_CONTINUOUS
                };
                unsafe {
                    SetThreadExecutionState(flags);
                }
            }
            if active {
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS);
                }
            }
        });
        tx
    }
}

impl PreventSleepState {
    fn new() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self {
                tx: Mutex::new(win_sleep::spawn_worker()),
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self {
                child: Mutex::new(None),
            }
        }
    }

    fn set_active(&self, active: bool, reason: Option<&str>) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            let _ = reason;
            let guard = self
                .tx
                .lock()
                .map_err(|_| "PreventSleepState lock poisoned".to_string())?;
            let _ = guard.send(active);
            Ok(())
        }
        #[cfg(target_os = "macos")]
        {
            let _ = reason;
            let mut guard = self
                .child
                .lock()
                .map_err(|_| "PreventSleepState lock poisoned".to_string())?;
            if active {
                if let Some(ref mut proc) = *guard {
                    if proc.try_wait().ok().flatten().is_none() {
                        return Ok(());
                    }
                }
                let child = Command::new("caffeinate")
                    .args(["-i", "-w", &std::process::id().to_string()])
                    .spawn()
                    .map_err(|e| format!("Failed to start caffeinate: {e}"))?;
                *guard = Some(child);
            } else if let Some(mut proc) = guard.take() {
                let _ = proc.kill();
                let _ = proc.wait();
            }
            Ok(())
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let mut guard = self
                .child
                .lock()
                .map_err(|_| "PreventSleepState lock poisoned".to_string())?;
            if active {
                if let Some(ref mut proc) = *guard {
                    if proc.try_wait().ok().flatten().is_none() {
                        return Ok(());
                    }
                }
                let why = reason.unwrap_or("Tracking Harness agent task running");
                if let Ok(child) = Command::new("systemd-inhibit")
                    .args([
                        "--what=idle",
                        "--who=Tracking Harness",
                        "--why",
                        why,
                        "--mode=block",
                        "sh",
                        "-c",
                        "while sleep 3600; do :; done",
                    ])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                {
                    *guard = Some(child);
                }
            } else if let Some(mut proc) = guard.take() {
                let _ = proc.kill();
                let _ = proc.wait();
            }
            Ok(())
        }
    }
}

impl Drop for PreventSleepState {
    fn drop(&mut self) {
        let _ = self.set_active(false, None);
    }
}

#[tauri::command]
fn set_prevent_sleep(
    state: tauri::State<'_, PreventSleepState>,
    active: bool,
    reason: Option<String>,
) -> Result<(), String> {
    state.set_active(active, reason.as_deref())
}

#[tauri::command]
fn send_notification(title: String, body: String) -> Result<(), String> {
    let clean_title: String = title.trim().chars().take(120).collect();
    let clean_body: String = body.trim().chars().take(400).collect();
    std::thread::spawn(move || {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = concat!(
                "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;",
                "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null;",
                "$t = [System.Security.SecurityElement]::Escape($env:TH_NOTIF_TITLE);",
                "$b = [System.Security.SecurityElement]::Escape($env:TH_NOTIF_BODY);",
                "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
                "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$t</text><text id='2'>$b</text></binding></visual></toast>\");",
                "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml);",
                "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)"
            );
            if let Ok(mut child) = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
                .env("TH_NOTIF_TITLE", &clean_title)
                .env("TH_NOTIF_BODY", &clean_body)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                let _ = child.wait();
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Ok(mut child) = Command::new("osascript")
                .args([
                    "-e",
                    "set t to system attribute \"TH_NOTIF_TITLE\"",
                    "-e",
                    "set b to system attribute \"TH_NOTIF_BODY\"",
                    "-e",
                    "display notification b with title t",
                ])
                .env("TH_NOTIF_TITLE", &clean_title)
                .env("TH_NOTIF_BODY", &clean_body)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                let _ = child.wait();
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            if let Ok(mut child) = Command::new("notify-send")
                .args(["--app-name=Tracking Harness", "--", &clean_title, &clean_body])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                let _ = child.wait();
            }
        }
    });
    Ok(())
}

struct SsoLoopbackHandle {
    listener: Option<TcpListener>,
    cancelled: Arc<AtomicBool>,
}

struct SsoLoopbackState(Mutex<Option<SsoLoopbackHandle>>);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SsoLoopbackStartInfo {
    port: u16,
    redirect_uri: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SsoLoopbackCallbackResult {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

fn daemon_port() -> u16 {
    std::env::var("HARNESS_SERVER_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(14310)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartupConfig {
    control_center_url: Option<String>,
    control_center_portal_url: Option<String>,
}

fn non_empty_trimmed(val: Option<String>) -> Option<String> {
    val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn read_cli_flag_value(flag_name: &str) -> Option<String> {
    let prefix = format!("{flag_name}=");
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if let Some(val) = arg.strip_prefix(&prefix) {
            if let Some(clean) = non_empty_trimmed(Some(val.to_string())) {
                return Some(clean);
            }
        } else if arg == flag_name {
            if let Some(clean) = non_empty_trimmed(args.next()) {
                return Some(clean);
            }
        }
    }
    None
}

fn read_control_center_url_from_file(path: PathBuf) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<StartupConfig>(&raw).ok()?;
    non_empty_trimmed(parsed.control_center_url)
}

fn read_control_center_portal_url_from_file(path: PathBuf) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<StartupConfig>(&raw).ok()?;
    non_empty_trimmed(parsed.control_center_portal_url)
}

#[tauri::command]
fn get_control_center_url(app: tauri::AppHandle) -> Option<String> {
    if let Some(from_arg) = read_cli_flag_value("--control-center-url") {
        return Some(from_arg);
    }
    if let Some(from_env) = non_empty_trimmed(std::env::var("CONTROL_CENTER_URL").ok()) {
        return Some(from_env);
    }
    if let Some(from_vite_env) = non_empty_trimmed(std::env::var("VITE_CONTROL_CENTER_URL").ok()) {
        return Some(from_vite_env);
    }
    if let Ok(config_dir) = app.path().app_config_dir() {
        if let Some(from_cfg) = read_control_center_url_from_file(config_dir.join("config.json")) {
            return Some(from_cfg);
        }
    }
    if let Ok(data_dir) = app.path().app_data_dir() {
        if let Some(from_data) = read_control_center_url_from_file(data_dir.join("config.json")) {
            return Some(from_data);
        }
    }
    None
}

#[tauri::command]
fn get_control_center_portal_url(app: tauri::AppHandle) -> Option<String> {
    if let Some(from_arg) = read_cli_flag_value("--control-center-portal-url") {
        return Some(from_arg);
    }
    if let Some(from_env) = non_empty_trimmed(std::env::var("CONTROL_CENTER_PORTAL_URL").ok()) {
        return Some(from_env);
    }
    if let Some(from_vite_env) =
        non_empty_trimmed(std::env::var("VITE_CONTROL_CENTER_PORTAL_URL").ok())
    {
        return Some(from_vite_env);
    }
    if let Ok(config_dir) = app.path().app_config_dir() {
        if let Some(from_cfg) =
            read_control_center_portal_url_from_file(config_dir.join("config.json"))
        {
            return Some(from_cfg);
        }
    }
    if let Ok(data_dir) = app.path().app_data_dir() {
        if let Some(from_data) =
            read_control_center_portal_url_from_file(data_dir.join("config.json"))
        {
            return Some(from_data);
        }
    }
    None
}

/// 使用 url::Url 严格校验外部链接：仅允许 http/https（大小写不敏感）与合法非空主机，拒绝控制字符与空白。
/// 作者: ding.shichen
fn validate_external_http_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("外部链接包含非法控制字符。".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace()) {
        return Err("外部链接格式无效。".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("http://") {
        r
    } else if let Some(r) = lower.strip_prefix("https://") {
        r
    } else {
        return Err("仅允许通过外部浏览器打开 http:// 或 https:// 链接。".to_string());
    };
    if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
        return Err("外部链接缺少有效主机名。".to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "仅允许通过外部浏览器打开合法的 http:// 或 https:// 链接。".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("仅允许通过外部浏览器打开 http:// 或 https:// 链接。".to_string());
    }
    match parsed.host_str() {
        Some(host) if !host.is_empty() => Ok(parsed.as_str().to_string()),
        _ => Err("外部链接缺少有效主机名。".to_string()),
    }
}

#[cfg(target_os = "windows")]
fn open_url_windows_shell_execute(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let operation: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let target: Vec<u16> = OsStr::new(url)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let result = unsafe {
        ShellExecuteW(
            core::ptr::null_mut(),
            operation.as_ptr(),
            target.as_ptr(),
            core::ptr::null(),
            core::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result <= 32 {
        return Err(format!("在 Windows 上通过 ShellExecuteW 打开浏览器失败（错误码：{result}）。"));
    }
    Ok(())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let normalized = validate_external_http_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        return open_url_windows_shell_execute(&normalized);
    }

    #[cfg(target_os = "macos")]
    {
        let mut child = Command::new("open")
            .arg(&normalized)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("在 macOS 上打开浏览器失败：{e}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut child = Command::new("xdg-open")
            .arg(&normalized)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("在 Linux 上打开浏览器失败：{e}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        return Ok(());
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = &input[i + 1..i + 3];
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut parts = pair.splitn(2, '=');
        let k = parts.next().unwrap_or("");
        let v = parts.next().unwrap_or("");
        if !k.is_empty() {
            map.insert(percent_decode(k), percent_decode(v));
        }
    }
    map
}

const SSO_AUTO_CLOSE_SCRIPT: &str = "setTimeout(function(){try{window.close();}catch(e){}}, 900);";
const SSO_AUTO_CLOSE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-nogiruzdLHjmSA0QuDvLTMXwIJ8us6rPxYzgAWRliFU='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SSO_NO_SCRIPT_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// 对插入 HTML 文档的动态文本进行严格 HTML 实体转义，防止反射型 XSS。
/// @author ding.shichen
fn escape_html(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: &str,
    body: &str,
    allow_auto_close_script: bool,
) {
    let csp = if allow_auto_close_script {
        SSO_AUTO_CLOSE_CSP
    } else {
        SSO_NO_SCRIPT_CSP
    };
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {csp}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn render_sso_result_html(success: bool, title: &str, detail: &str) -> String {
    let safe_title = escape_html(title);
    let safe_detail = escape_html(detail);
    let badge = if success { "✓" } else { "!" };
    let color = if success { "#15803d" } else { "#b91c1c" };
    let auto_close = if success {
        format!("<script>{SSO_AUTO_CLOSE_SCRIPT}</script>")
    } else {
        String::new()
    };
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><title>{safe_title}</title><style>body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7f5f0;color:#1c1b19}}.card{{max-width:420px;padding:32px;border-radius:16px;background:#fff;border:1px solid #e5e0d5;box-shadow:0 12px 32px rgba(0,0,0,.08);text-align:center}}.badge{{width:44px;height:44px;margin:0 auto 14px;border-radius:999px;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:700;color:#fff;background:{color}}}h1{{margin:0 0 8px;font-size:18px}}p{{margin:0;font-size:13px;line-height:1.6;color:#5c5852}}</style></head><body><div class=\"card\"><div class=\"badge\">{badge}</div><h1>{safe_title}</h1><p>{safe_detail}</p></div>{auto_close}</body></html>"
    )
}

/// 执行本地回环 SSO 回调监听循环：对所有分支（含 error）强制校验 state，不匹配时返回 400 并继续等待合法回调。
/// @author ding.shichen
fn run_sso_loopback_loop<F>(
    listener: TcpListener,
    cancelled: Arc<AtomicBool>,
    expected_state: &str,
    wait_timeout: Duration,
    mut on_matched: F,
) -> Result<SsoLoopbackCallbackResult, String>
where
    F: FnMut(),
{
    let deadline = Instant::now() + wait_timeout;
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return Err("已取消 SSO 登录。".to_string());
        }
        if Instant::now() >= deadline {
            return Err("等待浏览器 SSO 回调超时。".to_string());
        }

        match listener.accept() {
            Ok((mut stream, _addr)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let raw_target = first_line.split_whitespace().nth(1).unwrap_or("/");
                let (path_part, query_part) = raw_target
                    .split_once('?')
                    .unwrap_or((raw_target, ""));

                if path_part == "/favicon.ico" {
                    write_http_response(&mut stream, "204 No Content", "text/plain", "", false);
                    continue;
                }
                if path_part != "/auth/callback" {
                    let html = render_sso_result_html(
                        false,
                        "无效的回调路径",
                        "请关闭此页面并在 Tracking Harness 中重新发起登录。",
                    );
                    write_http_response(
                        &mut stream,
                        "404 Not Found",
                        "text/html; charset=utf-8",
                        &html,
                        false,
                    );
                    continue;
                }

                let params = parse_query_params(query_part);
                let code = params.get("code").cloned();
                let cb_state = params.get("state").cloned();
                let err = params.get("error").cloned();
                let err_desc = params.get("error_description").cloned();

                if cb_state.as_deref() != Some(expected_state) {
                    let html = render_sso_result_html(
                        false,
                        "登录状态校验失败",
                        "state 参数缺失或不匹配，已忽略此回调请求，请继续在原始浏览器窗口完成登录。",
                    );
                    write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        "text/html; charset=utf-8",
                        &html,
                        false,
                    );
                    continue;
                }

                if let Some(ref e_code) = err {
                    let html = render_sso_result_html(
                        false,
                        "授权未完成",
                        err_desc.as_deref().unwrap_or(e_code.as_str()),
                    );
                    write_http_response(
                        &mut stream,
                        "200 OK",
                        "text/html; charset=utf-8",
                        &html,
                        false,
                    );
                } else {
                    let html = render_sso_result_html(
                        true,
                        "登录成功",
                        "您已成功授权 Tracking Harness 客户端，正在返回应用（可关闭此浏览器标签页）。",
                    );
                    write_http_response(
                        &mut stream,
                        "200 OK",
                        "text/html; charset=utf-8",
                        &html,
                        true,
                    );
                }

                on_matched();

                return Ok(SsoLoopbackCallbackResult {
                    code,
                    state: cb_state,
                    error: err,
                    error_description: err_desc,
                });
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(60));
            }
            Err(e) => {
                return Err(format!("SSO loopback accept failed: {e}"));
            }
        }
    }
}

#[tauri::command]
fn start_sso_loopback(
    state: tauri::State<'_, SsoLoopbackState>,
) -> Result<SsoLoopbackStartInfo, String> {
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("Failed to bind SSO loopback: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to configure SSO loopback: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read loopback addr: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/auth/callback");

    let mut guard = state
        .0
        .lock()
        .map_err(|_| "SSO loopback state lock poisoned".to_string())?;
    if let Some(prev) = guard.take() {
        prev.cancelled.store(true, Ordering::SeqCst);
    }
    *guard = Some(SsoLoopbackHandle {
        listener: Some(listener),
        cancelled: Arc::new(AtomicBool::new(false)),
    });

    Ok(SsoLoopbackStartInfo { port, redirect_uri })
}

#[tauri::command]
fn cancel_sso_loopback(state: tauri::State<'_, SsoLoopbackState>) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "SSO loopback state lock poisoned".to_string())?;
    if let Some(prev) = guard.take() {
        prev.cancelled.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
async fn await_sso_loopback(
    app: tauri::AppHandle,
    state: tauri::State<'_, SsoLoopbackState>,
    expected_state: String,
    timeout_ms: Option<u64>,
) -> Result<SsoLoopbackCallbackResult, String> {
    let (listener, cancelled) = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SSO loopback state lock poisoned".to_string())?;
        let handle = guard
            .as_mut()
            .ok_or_else(|| "SSO loopback listener is not active.".to_string())?;
        let listener = handle
            .listener
            .take()
            .ok_or_else(|| "SSO loopback listener already awaited.".to_string())?;
        (listener, handle.cancelled.clone())
    };

    let wait_timeout = Duration::from_millis(timeout_ms.unwrap_or(300_000).clamp(5_000, 600_000));
    let app_handle = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        run_sso_loopback_loop(listener, cancelled, &expected_state, wait_timeout, || {
            if let Some(w) = app_handle.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        })
    })
    .await
    .map_err(|e| format!("SSO loopback task failed: {e}"))?;

    if let Ok(mut guard) = state.0.lock() {
        *guard = None;
    }
    result
}

#[tauri::command]
fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

fn build_desktop_update_endpoint(control_center_url: &str) -> Result<url::Url, String> {
    let trimmed = control_center_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("未配置中控服务地址，无法检查客户端更新。".to_string());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("中控服务地址必须以 http:// 或 https:// 开头。".to_string());
    }
    let endpoint = format!("{trimmed}/api/desktop/updates/latest.json");
    url::Url::parse(&endpoint).map_err(|e| format!("无效的中控更新地址：{e}"))
}

#[tauri::command]
async fn check_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdaterState>,
    control_center_url: String,
) -> Result<DesktopUpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let endpoint = build_desktop_update_endpoint(&control_center_url)?;

    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("初始化更新源失败：{e}"))?
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("构建更新客户端失败：{e}"))?;

    let update_opt = updater
        .check()
        .await
        .map_err(|e| format!("检查更新失败：{e}"))?;

    let mut guard = state.0.lock().await;
    match update_opt {
        Some(update) => {
            let version = update.version.clone();
            let notes = update
                .body
                .as_ref()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let pub_date = update.date.map(|d| d.to_string());

            // 若相同版本已完成下载与签名校验，保留已缓存安装包避免重复下载
            let already_downloaded = guard
                .as_ref()
                .map(|prev| prev.update.version == version && prev.downloaded_bytes.is_some())
                .unwrap_or(false);

            if !already_downloaded {
                *guard = Some(PendingDesktopUpdate {
                    update,
                    downloaded_bytes: None,
                });
            }

            Ok(DesktopUpdateCheckResult {
                available: true,
                current_version,
                version: Some(version),
                notes,
                pub_date,
                already_downloaded,
            })
        }
        None => {
            *guard = None;
            Ok(DesktopUpdateCheckResult {
                available: false,
                current_version,
                version: None,
                notes: None,
                pub_date: None,
                already_downloaded: false,
            })
        }
    }
}

#[tauri::command]
async fn download_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdaterState>,
) -> Result<DesktopUpdateDownloadResult, String> {
    let mut guard = state.0.lock().await;
    let pending = guard
        .as_mut()
        .ok_or_else(|| "当前没有可下载的更新，请先检查更新。".to_string())?;

    let version = pending.update.version.clone();
    if let Some(ref bytes) = pending.downloaded_bytes {
        let total = bytes.len() as u64;
        let _ = app.emit(
            "desktop-update-progress",
            DesktopUpdateProgressPayload {
                version: version.clone(),
                downloaded_bytes: total,
                total_bytes: Some(total),
                percent: Some(100),
                finished: true,
            },
        );
        return Ok(DesktopUpdateDownloadResult {
            version,
            total_bytes: total,
        });
    }

    let downloaded_acc = Arc::new(AtomicU64::new(0));
    let last_emit_ms = Arc::new(AtomicU64::new(0));
    let started_at = Instant::now();

    let app_for_chunk = app.clone();
    let version_for_chunk = version.clone();
    let downloaded_for_chunk = downloaded_acc.clone();
    let last_emit_for_chunk = last_emit_ms.clone();

    let app_for_finish = app.clone();
    let version_for_finish = version.clone();
    let downloaded_for_finish = downloaded_acc.clone();

    let bytes = pending
        .update
        .download(
            move |chunk_len, content_length| {
                let downloaded =
                    downloaded_for_chunk.fetch_add(chunk_len as u64, Ordering::Relaxed)
                        + chunk_len as u64;
                let elapsed_ms = started_at.elapsed().as_millis() as u64;
                let prev_ms = last_emit_for_chunk.load(Ordering::Relaxed);
                let should_emit = elapsed_ms.saturating_sub(prev_ms) >= 120
                    || content_length.map(|t| downloaded >= t).unwrap_or(false);
                if should_emit {
                    last_emit_for_chunk.store(elapsed_ms, Ordering::Relaxed);
                    let percent = content_length.and_then(|total| {
                        if total == 0 {
                            None
                        } else {
                            Some(((downloaded.saturating_mul(100) / total).min(100)) as u8)
                        }
                    });
                    let _ = app_for_chunk.emit(
                        "desktop-update-progress",
                        DesktopUpdateProgressPayload {
                            version: version_for_chunk.clone(),
                            downloaded_bytes: downloaded,
                            total_bytes: content_length,
                            percent,
                            finished: false,
                        },
                    );
                }
            },
            move || {
                let total = downloaded_for_finish.load(Ordering::Relaxed);
                let _ = app_for_finish.emit(
                    "desktop-update-progress",
                    DesktopUpdateProgressPayload {
                        version: version_for_finish.clone(),
                        downloaded_bytes: total,
                        total_bytes: if total > 0 { Some(total) } else { None },
                        percent: Some(100),
                        finished: true,
                    },
                );
            },
        )
        .await
        .map_err(|e| format!("下载或校验更新包失败：{e}"))?;

    let total_bytes = bytes.len() as u64;
    pending.downloaded_bytes = Some(bytes);

    Ok(DesktopUpdateDownloadResult {
        version,
        total_bytes,
    })
}

/// 终止并回收托管中的本地守护进程子进程，避免持锁阻塞 wait 或残留僵死进程。
/// @author ding.shichen
fn terminate_managed_daemon_child(state: &DaemonState) {
    let child = state
        .0
        .lock()
        .ok()
        .and_then(|mut guard| guard.child.take());
    if let Some(mut proc) = child {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let pid = proc.id();
            if let Ok(mut tk) = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                let _ = tk.wait();
            }
        }
        let _ = proc.kill();
        let _ = proc.wait();
    }
}

fn stop_local_daemon_for_update(app: &tauri::AppHandle) {
    let sleep_state = app.state::<PreventSleepState>();
    let _ = sleep_state.set_active(false, None);

    let daemon_state = app.state::<DaemonState>();
    let (child, token, port) = if let Ok(mut guard) = daemon_state.0.lock() {
        (
            guard.child.take(),
            guard.daemon_token.clone(),
            guard.active_port,
        )
    } else {
        (None, None, daemon_port())
    };
    if child.is_some() {
        shutdown_daemon_gracefully(port, token.as_deref(), child);
    } else if probe_daemon_status(port, token.as_deref()) == DaemonProbeStatus::Unauthorized {
        let _ = reclaim_stale_unauthorized_daemon(port, token.as_deref());
    }
}

/// 桌面更新安装失败后恢复拉起本地守护进程并等待健康就绪，避免本机模式失联。
/// @author ding.shichen
fn recover_local_daemon_after_update_failure(app: &tauri::AppHandle) -> Result<(), String> {
    let daemon_state = app.state::<DaemonState>();
    let _ = wait_for_daemon_ready(app, &daemon_state, Duration::from_secs(15))?;
    Ok(())
}

/// 执行更新安装并在失败时触发恢复回调，同时始终保留原始安装失败错误信息。
/// @author ding.shichen
fn run_update_install_with_recovery<FInstall, FRecover, E>(
    install: FInstall,
    recover: FRecover,
) -> Result<(), String>
where
    FInstall: FnOnce() -> Result<(), E>,
    FRecover: FnOnce(),
    E: std::fmt::Display,
{
    if let Err(err) = install() {
        recover();
        return Err(format!("安装更新失败：{err}"));
    }
    Ok(())
}

#[tauri::command]
async fn install_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdaterState>,
) -> Result<(), String> {
    let pending = {
        let mut guard = state.0.lock().await;
        guard.take()
    };

    let Some(pending) = pending else {
        return Err("当前没有待安装的更新包，请先检查并下载更新。".to_string());
    };
    let Some(bytes) = pending.downloaded_bytes else {
        let mut guard = state.0.lock().await;
        *guard = Some(pending);
        return Err("更新包尚未完成下载，请先下载更新。".to_string());
    };

    stop_local_daemon_for_update(&app);

    let install_err = {
        let mut captured_err: Option<String> = None;
        if let Err(err) = run_update_install_with_recovery(|| pending.update.install(&bytes), || {}) {
            captured_err = Some(err);
        }
        captured_err
    };

    if let Some(err_msg) = install_err {
        {
            let mut guard = state.0.lock().await;
            *guard = Some(PendingDesktopUpdate {
                update: pending.update,
                downloaded_bytes: Some(bytes),
            });
        }
        let app_for_recovery = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = recover_local_daemon_after_update_failure(&app_for_recovery);
        })
        .await;
        return Err(err_msg);
    }

    app.restart();
}

#[tauri::command]
fn get_daemon_url(state: tauri::State<'_, DaemonState>) -> String {
    let port = state
        .0
        .lock()
        .ok()
        .map(|g| g.active_port)
        .unwrap_or_else(daemon_port);
    format!("http://127.0.0.1:{port}")
}

/// 在读入内存前先通过 fs::metadata 校验普通文件属性与体积上限，避免超大文件导致桌面壳 OOM。
/// 作者: ding.shichen
fn read_file_base64_with_limit(path: &Path, max_bytes: u64) -> Result<(String, u64), String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("读取文件元信息失败（{}）：{e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("所选路径不是普通文件：{}", path.display()));
    }
    let size = meta.len();
    if size > max_bytes {
        let limit_mb = max_bytes / (1024 * 1024);
        return Err(format!(
            "文件「{}」体积超过 {} MB 上限，已拦截读取。",
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("未知文件"),
            limit_mb
        ));
    }
    let bytes = std::fs::read(path)
        .map_err(|e| format!("读取文件失败（{}）：{e}", path.display()))?;
    if bytes.len() as u64 > max_bytes {
        let limit_mb = max_bytes / (1024 * 1024);
        return Err(format!("文件体积超过 {} MB 上限，已拦截读取。", limit_mb));
    }
    Ok((base64::engine::general_purpose::STANDARD.encode(&bytes), bytes.len() as u64))
}

fn read_authorized_file_base64(
    state: &AuthorizedFileReadsState,
    path: &Path,
    max_bytes: u64,
) -> Result<String, String> {
    let authorized = state.consume(path)?;
    let (b64, _) = read_file_base64_with_limit(&authorized, max_bytes)?;
    Ok(b64)
}

#[tauri::command]
async fn pick_and_read_files(app: tauri::AppHandle) -> Result<Vec<PickedFilePayload>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let selected = app.dialog().file().blocking_pick_files();
        let Some(files) = selected else {
            return Ok(Vec::new());
        };
        let mut results = Vec::with_capacity(files.len());
        for fp in files {
            let path = fp
                .into_path()
                .map_err(|e| format!("无法解析所选文件路径：{e}"))?;
            let (content_base64, size_bytes) =
                read_file_base64_with_limit(&path, MAX_PICKED_FILE_BYTES)?;
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            results.push(PickedFilePayload {
                name,
                path: path.to_string_lossy().into_owned(),
                content_base64,
                size_bytes,
            });
        }
        Ok(results)
    })
    .await
    .map_err(|e| format!("文件选择任务异常：{e}"))?
}

#[tauri::command]
fn read_file_base64(
    state: tauri::State<'_, AuthorizedFileReadsState>,
    path: String,
) -> Result<String, String> {
    read_authorized_file_base64(&state, Path::new(&path), MAX_PICKED_FILE_BYTES)
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAuthSession {
    control_center_url: String,
    refresh_token: String,
}

fn auth_session_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    Ok(dir.join("control-center-session.json"))
}

/// 通过同目录唯一临时文件 + sync_all + 原子重命名写入敏感凭据文件，并在 Unix 上自创建起强制设权 0o600。
/// 作者: ding.shichen
fn write_private_file_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "无法确定敏感会话文件的父目录。".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create app data dir: {e}"))?;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("session.json");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}.{nonce}", std::process::id()));

    let write_res = (|| -> Result<(), String> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp session file: {e}"))?;
        file.write_all(content)
            .map_err(|e| format!("Failed to write temp session file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to flush temp session file: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("Failed to restrict session file permissions: {e}"))?;
        }
        drop(file);

        if let Err(rename_err) = std::fs::rename(&tmp_path, path) {
            #[cfg(target_os = "windows")]
            {
                if path.exists() {
                    let _ = std::fs::remove_file(path);
                }
                std::fs::rename(&tmp_path, path)
                    .map_err(|e| format!("Failed to atomically replace session file: {e}"))?;
                let _ = rename_err;
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err(format!("Failed to atomically replace session file: {rename_err}"));
            }
        }
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

#[tauri::command]
fn load_auth_session(app: tauri::AppHandle) -> Result<Option<PersistedAuthSession>, String> {
    let path = auth_session_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("Failed to read session: {e}"))?;
    match serde_json::from_str::<PersistedAuthSession>(&raw) {
        Ok(session) => Ok(Some(session)),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
fn save_auth_session(
    app: tauri::AppHandle,
    session: Option<PersistedAuthSession>,
) -> Result<(), String> {
    let path = auth_session_path(&app)?;
    match session {
        None => {
            if path.exists() {
                std::fs::remove_file(&path).map_err(|e| format!("Failed to clear session: {e}"))?;
            }
            Ok(())
        }
        Some(data) => {
            let raw = serde_json::to_string(&data)
                .map_err(|e| format!("Failed to serialize session: {e}"))?;
            write_private_file_atomic(&path, raw.as_bytes())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonProbeStatus {
    /// /health 返回 200 ok:true，且 /internal/status 携带当前 token 返回 200（可安全复用）
    Ready,
    /// /health 返回 200 ok:true，但 /internal/status 返回 401/403（端口残留持有旧/未知 token 的守护进程）
    Unauthorized,
    /// 端口可连通但响应并非健康的 harness-server（可能被本机其他软件占用）
    OccupiedByOther,
    /// 端口未监听或无法连接
    Unreachable,
}

fn parse_http_status_code(raw: &str) -> Option<u16> {
    let status_line = raw.lines().next()?.trim();
    let mut parts = status_line.split_whitespace();
    let proto = parts.next()?;
    if !proto.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

fn parse_health_http_response(raw: &str) -> bool {
    let mut parts = raw.splitn(2, "\r\n\r\n");
    let header_block = parts.next().unwrap_or("");
    let body_block = parts.next().unwrap_or(raw);
    if parse_http_status_code(header_block) != Some(200) {
        return false;
    }
    let compact_body: String = body_block.chars().filter(|c| !c.is_whitespace()).collect();
    compact_body.contains("\"ok\":true")
}

/// 向本地回环端口发起轻量 HTTP GET 探针；返回 Ok(Some(resp)) 表示收到响应，Ok(None) 表示端口连上但未读到响应，Err 表示 TCP 连接失败。
/// @author ding.shichen
fn send_local_http_probe(port: u16, path: &str, token: Option<&str>) -> Result<Option<String>, ()> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return Err(());
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(450)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(450)));
    let token_header = match token {
        Some(t) if !t.trim().is_empty() => format!("X-Harness-Internal-Token: {}\r\n", t.trim()),
        _ => String::new(),
    };
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{token_header}Connection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return Ok(None);
    }
    let _ = stream.flush();
    let mut buf = [0u8; 4096];
    let mut total = 0usize;
    while total < buf.len() {
        match stream.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => break,
        }
    }
    if total == 0 {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&buf[..total]).into_owned()))
}

#[cfg(test)]
fn is_daemon_healthy(port: u16) -> bool {
    matches!(
        send_local_http_probe(port, "/health", None),
        Ok(Some(raw)) if parse_health_http_response(&raw)
    )
}

/// 同时校验 /health 与受保护端点 /internal/status，避免复用更新/崩溃后残留且 token 不匹配的旧守护进程。
/// @author ding.shichen
fn probe_daemon_status(port: u16, token: Option<&str>) -> DaemonProbeStatus {
    let health_resp = match send_local_http_probe(port, "/health", None) {
        Err(()) => return DaemonProbeStatus::Unreachable,
        Ok(None) => return DaemonProbeStatus::Unreachable,
        Ok(Some(raw)) => raw,
    };
    if !parse_health_http_response(&health_resp) {
        return DaemonProbeStatus::OccupiedByOther;
    }

    match send_local_http_probe(port, "/internal/status", token) {
        Ok(Some(status_raw)) => match parse_http_status_code(&status_raw) {
            Some(200) => DaemonProbeStatus::Ready,
            Some(401 | 403) => DaemonProbeStatus::Unauthorized,
            _ => DaemonProbeStatus::Unreachable,
        },
        _ => DaemonProbeStatus::Unreachable,
    }
}

fn is_harness_daemon_command_line(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    let has_node = lower.contains("node");
    let has_daemon = lower.contains("daemon.js") || lower.contains("harness-server");
    has_node && has_daemon
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_netstat_listening_pids(output: &str, port: u16) -> Vec<u32> {
    let suffixes = [
        format!("127.0.0.1:{port}"),
        format!("0.0.0.0:{port}"),
        format!("[::1]:{port}"),
        format!("[::]:{port}"),
    ];
    let mut pids = Vec::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        if !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local_addr = cols[1];
        let foreign_addr = cols[2];
        let state = cols[3];
        let is_listening = state.eq_ignore_ascii_case("LISTENING")
            || foreign_addr == "0.0.0.0:0"
            || foreign_addr == "[::]:0";
        if !is_listening {
            continue;
        }
        if !suffixes.iter().any(|s| local_addr.eq_ignore_ascii_case(s)) {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid > 0 && pid != std::process::id() && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

fn allocate_ephemeral_local_port() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    listener.local_addr().ok().map(|addr| addr.port())
}

/// 精准查找并终止监听在指定本地端口且命令行确认为 harness-server daemon.js 的残留孤儿进程。
/// 绝不终止非 harness-server 的其他本地服务。
/// @author ding.shichen
fn reclaim_stale_unauthorized_daemon(port: u16, token: Option<&str>) -> bool {
    let mut terminated_any = false;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if let Ok(out) = Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for pid in parse_windows_netstat_listening_pids(&text, port) {
                let ps_cmd = format!(
                    "(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine"
                );
                let cmd_line = Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdin(Stdio::null())
                    .output()
                    .ok()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_default();

                if !is_harness_daemon_command_line(&cmd_line) {
                    continue;
                }

                if let Ok(mut tk) = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    let _ = tk.wait();
                    terminated_any = true;
                }
            }
        }
    }

    #[cfg(unix)]
    {
        if let Ok(out) = Command::new("lsof")
            .args([
                "-nP",
                &format!("-iTCP:{port}"),
                "-sTCP:LISTEN",
                "-t",
            ])
            .stdin(Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let Ok(pid) = line.trim().parse::<u32>() else {
                    continue;
                };
                if pid == 0 || pid == std::process::id() {
                    continue;
                }
                let cmd_line = Command::new("ps")
                    .args(["-p", &pid.to_string(), "-o", "command="])
                    .stdin(Stdio::null())
                    .output()
                    .ok()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_default();
                if !is_harness_daemon_command_line(&cmd_line) {
                    continue;
                }
                if let Ok(mut killer) = Command::new("kill")
                    .args(["-TERM", &pid.to_string()])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    let _ = killer.wait();
                    terminated_any = true;
                }
            }
        }
    }

    if !terminated_any {
        return false;
    }

    let deadline = Instant::now() + Duration::from_millis(2500);
    while Instant::now() < deadline {
        if probe_daemon_status(port, token) == DaemonProbeStatus::Unreachable {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    #[cfg(unix)]
    {
        if let Ok(out) = Command::new("lsof")
            .args([
                "-nP",
                &format!("-iTCP:{port}"),
                "-sTCP:LISTEN",
                "-t",
            ])
            .stdin(Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Ok(pid) = line.trim().parse::<u32>() {
                    if pid > 0 && pid != std::process::id() {
                        let cmd_line = Command::new("ps")
                            .args(["-p", &pid.to_string(), "-o", "command="])
                            .stdin(Stdio::null())
                            .output()
                            .ok()
                            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                            .unwrap_or_default();
                        if is_harness_daemon_command_line(&cmd_line) {
                            let _ = Command::new("kill")
                                .args(["-KILL", &pid.to_string()])
                                .status();
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    probe_daemon_status(port, token) == DaemonProbeStatus::Unreachable
}

fn resolve_daemon_script_from_roots(
    explicit_script: Option<PathBuf>,
    resource_dir: Option<PathBuf>,
    search_roots: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(p) = explicit_script {
        if p.is_file() {
            return Some(p);
        }
    }

    if let Some(res_dir) = resource_dir {
        let res_candidates = [
            res_dir.join("daemon").join("daemon.js"),
            res_dir
                .join("packages")
                .join("harness-server")
                .join("dist")
                .join("bin")
                .join("daemon.js"),
            res_dir.join("daemon.js"),
        ];
        if let Some(found) = res_candidates.into_iter().find(|p| p.is_file()) {
            return Some(found);
        }
    }

    for root in search_roots {
        for ancestor in root.ancestors().take(8) {
            let candidate = ancestor
                .join("packages")
                .join("harness-server")
                .join("dist")
                .join("bin")
                .join("daemon.js");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

fn resolve_daemon_script(app: Option<&tauri::AppHandle>) -> Option<PathBuf> {
    let explicit_script =
        non_empty_trimmed(std::env::var("HARNESS_DAEMON_SCRIPT").ok()).map(PathBuf::from);
    let resource_dir = app.and_then(|a| a.path().resource_dir().ok());
    let mut search_roots = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        search_roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            search_roots.push(parent.to_path_buf());
        }
    }
    search_roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));

    resolve_daemon_script_from_roots(explicit_script, resource_dir, &search_roots)
}

fn derive_repo_root_from_script(script_path: &Path) -> Option<PathBuf> {
    let bin_dir = script_path.parent()?;
    if bin_dir.file_name().and_then(|s| s.to_str()) != Some("bin") {
        return None;
    }
    let dist_dir = bin_dir.parent()?;
    if dist_dir.file_name().and_then(|s| s.to_str()) != Some("dist") {
        return None;
    }
    let server_dir = dist_dir.parent()?;
    if server_dir.file_name().and_then(|s| s.to_str()) != Some("harness-server") {
        return None;
    }
    let packages_dir = server_dir.parent()?;
    if packages_dir.file_name().and_then(|s| s.to_str()) != Some("packages") {
        return None;
    }
    packages_dir.parent().map(|p| p.to_path_buf())
}

fn is_desktop_shell_internal_dir(dir: &Path) -> bool {
    let name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if name.eq_ignore_ascii_case("src-tauri") {
        return true;
    }
    if name.eq_ignore_ascii_case("desktop") {
        if let Some(parent) = dir.parent() {
            if parent.file_name().and_then(|s| s.to_str()) == Some("apps") {
                return true;
            }
        }
    }
    dir.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        s.eq_ignore_ascii_case("target")
    })
}

fn resolve_workspace_root(script_path: &Path) -> Option<PathBuf> {
    if let Some(explicit) = non_empty_trimmed(std::env::var("HARNESS_WORKSPACE_ROOT").ok()) {
        return Some(PathBuf::from(explicit));
    }
    let repo_root = derive_repo_root_from_script(script_path);
    if let Ok(cwd) = std::env::current_dir() {
        if !is_desktop_shell_internal_dir(&cwd) {
            return Some(cwd);
        }
    }
    repo_root
}

fn resolve_node_candidates() -> Vec<String> {
    let mut candidates = Vec::new();
    if let Some(explicit) = non_empty_trimmed(std::env::var("HARNESS_NODE_BIN").ok()) {
        candidates.push(explicit);
    }
    candidates.push("node".to_string());

    #[cfg(target_os = "windows")]
    {
        for p in [
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Program Files (x86)\nodejs\node.exe",
        ] {
            if Path::new(p).is_file() && !candidates.iter().any(|c| c == p) {
                candidates.push(p.to_string());
            }
        }
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let p = PathBuf::from(local_app_data)
                .join("Programs")
                .join("nodejs")
                .join("node.exe");
            if p.is_file() {
                let s = p.to_string_lossy().into_owned();
                if !candidates.iter().any(|c| c == &s) {
                    candidates.push(s);
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        for p in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if Path::new(p).is_file() && !candidates.iter().any(|c| c == p) {
                candidates.push(p.to_string());
            }
        }
    }

    candidates
}

fn read_log_tail(path: Option<&PathBuf>, max_chars: usize) -> Option<String> {
    let log_path = path?;
    let raw = std::fs::read_to_string(log_path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        Some(trimmed.to_string())
    } else {
        Some(chars[chars.len() - max_chars..].iter().collect())
    }
}

fn ensure_daemon_spawned(
    app: &tauri::AppHandle,
    state: &DaemonState,
) -> Result<u16, String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "守护进程状态锁已损坏，请重启桌面端。".to_string())?;

    if let Some(ref mut proc) = guard.child {
        match proc.try_wait() {
            Ok(None) => return Ok(guard.active_port),
            Ok(Some(_)) | Err(_) => {
                guard.child = None;
            }
        }
    }

    let launch_token = guard
        .daemon_token
        .get_or_insert_with(generate_daemon_token)
        .clone();
    let mut target_port = guard.active_port;

    match probe_daemon_status(target_port, Some(&launch_token)) {
        DaemonProbeStatus::Ready => {
            guard.last_error = None;
            return Ok(target_port);
        }
        DaemonProbeStatus::Unauthorized => {
            // 端口上残留了持有旧/未知内部令牌的守护进程（如客户端更新覆盖安装或上次异常退出）：
            // 先精准回收残留 daemon.js，若无法回收则切换至本机空闲端口，确保新客户端零 401。
            let reclaimed = reclaim_stale_unauthorized_daemon(target_port, Some(&launch_token));
            if !reclaimed {
                if let Some(fallback_port) = allocate_ephemeral_local_port() {
                    target_port = fallback_port;
                    guard.active_port = fallback_port;
                }
            }
        }
        DaemonProbeStatus::OccupiedByOther => {
            // 端口被其他非 harness-server 软件占用：绝不误杀，回退至空闲回环端口
            if let Some(fallback_port) = allocate_ephemeral_local_port() {
                target_port = fallback_port;
                guard.active_port = fallback_port;
            }
        }
        DaemonProbeStatus::Unreachable => {}
    }

    let Some(script) = resolve_daemon_script(Some(app)) else {
        let msg = "未找到本地守护进程入口（packages/harness-server/dist/bin/daemon.js），请先在仓库根目录执行 pnpm build。".to_string();
        guard.last_error = Some(msg.clone());
        return Err(msg);
    };

    let app_data_dir = app.path().app_data_dir().ok();
    let log_path = app_data_dir.as_ref().map(|d| d.join("daemon.log"));
    if let Some(ref dir) = app_data_dir {
        let _ = std::fs::create_dir_all(dir);
    }

    let db_path = if non_empty_trimmed(std::env::var("HARNESS_DB_PATH").ok()).is_none() {
        app_data_dir.as_ref().map(|d| d.join("harness.db"))
    } else {
        None
    };
    let workspace_root = resolve_workspace_root(&script);

    let mut args = vec![
        script.to_string_lossy().into_owned(),
        "--port".to_string(),
        target_port.to_string(),
    ];
    if let Some(ref db) = db_path {
        args.push("--db".to_string());
        args.push(db.to_string_lossy().into_owned());
    }
    if let Some(ref ws) = workspace_root {
        args.push("--workspace".to_string());
        args.push(ws.to_string_lossy().into_owned());
    }

    let candidates = resolve_node_candidates();
    let mut last_not_found: Option<String> = None;

    for node_bin in candidates {
        let (stdout_cfg, stderr_cfg) = match log_path
            .as_ref()
            .and_then(|p| std::fs::File::create(p).ok())
        {
            Some(file) => match file.try_clone() {
                Ok(err_file) => (Stdio::from(file), Stdio::from(err_file)),
                Err(_) => (Stdio::null(), Stdio::null()),
            },
            None => (Stdio::null(), Stdio::null()),
        };

        let mut cmd = Command::new(&node_bin);
        cmd.args(&args)
            .env("HARNESS_INTERNAL_TOKEN", &launch_token)
            .env("HARNESS_PARENT_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(stdout_cfg)
            .stderr(stderr_cfg);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        match cmd.spawn() {
            Ok(child) => {
                guard.child = Some(child);
                guard.log_path = log_path;
                guard.last_error = None;
                guard.daemon_token = Some(launch_token);
                guard.active_port = target_port;
                return Ok(target_port);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                last_not_found = Some(format!("{node_bin}: {e}"));
                continue;
            }
            Err(e) => {
                let msg = format!("启动本地守护进程失败（{node_bin}）：{e}");
                guard.last_error = Some(msg.clone());
                return Err(msg);
            }
        }
    }

    let msg = format!(
        "未找到可用的 Node.js 运行时，无法启动本地守护进程（{}）",
        last_not_found.unwrap_or_else(|| "node 不在 PATH 中".to_string())
    );
    guard.last_error = Some(msg.clone());
    Err(msg)
}

/// 轮询等待已拉起的本地守护进程健康就绪；超时后主动 kill + wait 清理挂起子进程，防止后续重试复用僵死进程。
/// @author ding.shichen
fn wait_for_managed_daemon_poll<FHealth>(
    state: &DaemonState,
    port: u16,
    timeout: Duration,
    mut is_healthy: FHealth,
) -> Result<(), String>
where
    FHealth: FnMut() -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        if is_healthy() {
            if let Ok(mut guard) = state.0.lock() {
                guard.last_error = None;
            }
            return Ok(());
        }

        {
            let mut guard = state
                .0
                .lock()
                .map_err(|_| "守护进程状态锁已损坏，请重启桌面端。".to_string())?;
            if let Some(ref mut proc) = guard.child {
                match proc.try_wait() {
                    Ok(Some(status)) => {
                        guard.child = None;
                        let tail = read_log_tail(guard.log_path.as_ref(), 500);
                        let msg = match tail {
                            Some(t) => format!("本地守护进程启动后异常退出（{status}）：{t}"),
                            None => format!("本地守护进程启动后异常退出（{status}）"),
                        };
                        guard.last_error = Some(msg.clone());
                        return Err(msg);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        guard.child = None;
                        let msg = format!("检测本地守护进程状态失败：{e}");
                        guard.last_error = Some(msg.clone());
                        return Err(msg);
                    }
                }
            }
        }

        if Instant::now() >= deadline {
            terminate_managed_daemon_child(state);
            let log_tail = state
                .0
                .lock()
                .ok()
                .and_then(|g| read_log_tail(g.log_path.as_ref(), 500));
            let msg = match log_tail {
                Some(t) => format!("等待本地守护进程就绪超时（127.0.0.1:{port}）：{t}"),
                None => format!("等待本地守护进程就绪超时（127.0.0.1:{port}）"),
            };
            if let Ok(mut guard) = state.0.lock() {
                guard.last_error = Some(msg.clone());
            }
            return Err(msg);
        }

        std::thread::sleep(Duration::from_millis(150));
    }
}

fn wait_for_daemon_ready(
    app: &tauri::AppHandle,
    state: &DaemonState,
    timeout: Duration,
) -> Result<u16, String> {
    let (current_port, current_token) = state
        .0
        .lock()
        .ok()
        .map(|g| (g.active_port, g.daemon_token.clone()))
        .unwrap_or_else(|| (daemon_port(), None));

    if probe_daemon_status(current_port, current_token.as_deref()) == DaemonProbeStatus::Ready {
        return Ok(current_port);
    }

    let port = ensure_daemon_spawned(app, state)?;
    let expected_token = state
        .0
        .lock()
        .ok()
        .and_then(|g| g.daemon_token.clone());
    wait_for_managed_daemon_poll(state, port, timeout, || {
        probe_daemon_status(port, expected_token.as_deref()) == DaemonProbeStatus::Ready
    })?;
    Ok(port)
}

#[tauri::command]
async fn ensure_local_daemon(app: tauri::AppHandle) -> EnsureLocalDaemonResult {
    let app_handle = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let state = app_handle.state::<DaemonState>();
        wait_for_daemon_ready(&app_handle, &state, Duration::from_secs(15))
    })
    .await;

    let (active_port, token) = app
        .state::<DaemonState>()
        .0
        .lock()
        .ok()
        .map(|g| (g.active_port, g.daemon_token.clone()))
        .unwrap_or_else(|| (daemon_port(), None));

    match res {
        Ok(Ok(ready_port)) => EnsureLocalDaemonResult {
            ok: true,
            url: format!("http://127.0.0.1:{ready_port}"),
            token,
            error: None,
        },
        Ok(Err(err)) => EnsureLocalDaemonResult {
            ok: false,
            url: format!("http://127.0.0.1:{active_port}"),
            token,
            error: Some(err),
        },
        Err(join_err) => EnsureLocalDaemonResult {
            ok: false,
            url: format!("http://127.0.0.1:{active_port}"),
            token,
            error: Some(format!("等待本地守护进程就绪失败：{join_err}")),
        },
    }
}

/// 通过受控内部 HTTP 端点请求本地守护进程执行优雅停机（确保 SQLite WAL checkpoint 与合规临时会话清理落盘）。
/// 作者: ding.shichen
fn request_daemon_http_shutdown(port: u16, token: Option<&str>) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let body = "{\"drainTimeoutMs\":1500}";
    let token_header = match token {
        Some(t) if !t.trim().is_empty() => format!("X-Harness-Internal-Token: {}\r\n", t.trim()),
        _ => String::new(),
    };
    let req = format!(
        "POST /internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n{}",
        body.len(),
        token_header,
        body
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let _ = stream.flush();
    let mut buf = [0u8; 512];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let resp = String::from_utf8_lossy(&buf[..n]);
            resp.lines().next().unwrap_or("").contains(" 200")
        }
        _ => false,
    }
}

/// 关窗时优先触发本地守护进程优雅退出（超时后再按进程树强制回收，防止 Windows 下 PTY/Shell 孤儿进程泄漏）。
/// 作者: ding.shichen
fn shutdown_daemon_gracefully(port: u16, token: Option<&str>, child: Option<Child>) {
    let Some(mut proc) = child else {
        return;
    };
    if matches!(proc.try_wait(), Ok(Some(_))) {
        return;
    }

    let pid = proc.id();
    let http_sent = request_daemon_http_shutdown(port, token);

    #[cfg(unix)]
    if !http_sent {
        if let Ok(mut killer) = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let _ = killer.wait();
        }
    }
    #[cfg(not(unix))]
    let _ = http_sent;

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        match proc.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }

    // 超时未退出：按进程树强行回收，避免 Windows 残留孤儿 PTY/Shell 子进程
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(mut tk) = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let _ = tk.wait();
        }
    }
    let _ = proc.kill();
    let _ = proc.wait();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DaemonState(Mutex::new(DaemonManager {
            child: None,
            log_path: None,
            last_error: None,
            daemon_token: Some(generate_daemon_token()),
            active_port: daemon_port(),
        })))
        .manage(UpdaterState::default())
        .manage(SsoLoopbackState(Mutex::new(None)))
        .manage(AuthorizedFileReadsState::default())
        .manage(PreventSleepState::new())
        .setup(|app| {
            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                let state = app_handle.state::<DaemonState>();
                let _ = ensure_daemon_spawned(&app_handle, &state);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            check_app_update,
            download_app_update,
            install_app_update,
            get_daemon_url,
            get_daemon_token,
            ensure_local_daemon,
            get_control_center_url,
            get_control_center_portal_url,
            open_external_url,
            send_notification,
            set_prevent_sleep,
            start_sso_loopback,
            await_sso_loopback,
            cancel_sso_loopback,
            pick_and_read_files,
            read_file_base64,
            load_auth_session,
            save_auth_session
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let sleep_state = window.app_handle().state::<PreventSleepState>();
                let _ = sleep_state.set_active(false, None);
                let state = window.app_handle().state::<DaemonState>();
                let (child, token, port) = if let Ok(mut guard) = state.0.lock() {
                    (
                        guard.child.take(),
                        guard.daemon_token.clone(),
                        guard.active_port,
                    )
                } else {
                    (None, None, daemon_port())
                };
                shutdown_daemon_gracefully(port, token.as_deref(), child);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_daemon_script_from_src_tauri_and_target_debug() {
        let base = std::env::temp_dir().join(format!(
            "th-tauri-daemon-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);

        let daemon_path = base
            .join("packages")
            .join("harness-server")
            .join("dist")
            .join("bin")
            .join("daemon.js");
        std::fs::create_dir_all(daemon_path.parent().unwrap()).unwrap();
        std::fs::write(&daemon_path, "// test daemon").unwrap();

        let src_tauri_dir = base.join("apps").join("desktop").join("src-tauri");
        let target_debug_dir = src_tauri_dir.join("target").join("debug");
        std::fs::create_dir_all(&target_debug_dir).unwrap();

        let from_src_tauri =
            resolve_daemon_script_from_roots(None, None, &[src_tauri_dir.clone()]);
        assert_eq!(from_src_tauri.as_deref(), Some(daemon_path.as_path()));

        let from_target_debug =
            resolve_daemon_script_from_roots(None, None, &[target_debug_dir]);
        assert_eq!(from_target_debug.as_deref(), Some(daemon_path.as_path()));

        assert_eq!(
            derive_repo_root_from_script(&daemon_path).as_deref(),
            Some(base.as_path())
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_health_http_responses_correctly() {
        assert!(parse_health_http_response(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true,\"mode\":\"local\"}"
        ));
        assert!(parse_health_http_response(
            "HTTP/1.1 200 OK\r\n\r\n{ \"ok\": true }"
        ));
        assert!(!parse_health_http_response(
            "HTTP/1.1 503 Service Unavailable\r\n\r\n{\"ok\":true}"
        ));
        assert!(!parse_health_http_response(
            "HTTP/1.1 200 OK\r\n\r\n{\"ok\":false}"
        ));
        assert!(!parse_health_http_response(""));
    }

    #[test]
    fn builds_desktop_update_endpoint_safely() {
        let http_url = build_desktop_update_endpoint("http://172.31.128.29:17721/").unwrap();
        assert_eq!(
            http_url.as_str(),
            "http://172.31.128.29:17721/api/desktop/updates/latest.json"
        );

        let https_url = build_desktop_update_endpoint("https://cc.example.com").unwrap();
        assert_eq!(
            https_url.as_str(),
            "https://cc.example.com/api/desktop/updates/latest.json"
        );

        assert!(build_desktop_update_endpoint("").is_err());
        assert!(build_desktop_update_endpoint("ftp://example.com").is_err());
    }

    #[test]
    fn detects_healthy_local_tcp_health_endpoint() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let body = "{\"ok\":true,\"mode\":\"local\"}";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        assert!(is_daemon_healthy(port));
        let _ = handle.join();
    }

    fn send_local_http_get(port: u16, target: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let req = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        resp
    }

    #[test]
    fn escapes_html_special_characters_in_sso_result_page() {
        let html = render_sso_result_html(
            false,
            "Title <\"&'>",
            "<img src=x onerror=alert(1)> & 'quote' \"double\"",
        );
        assert!(!html.contains("<img"));
        assert!(!html.contains("onerror=alert(1)>"));
        assert!(html.contains("Title &lt;&quot;&amp;&#39;&gt;"));
        assert!(html.contains(
            "&lt;img src=x onerror=alert(1)&gt; &amp; &#39;quote&#39; &quot;double&quot;"
        ));
        assert!(!html.contains("<script>"));
    }

    #[test]
    fn sso_loopback_rejects_forged_error_and_wrong_state_without_aborting() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let cancelled = Arc::new(AtomicBool::new(false));
        let matched_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let matched_clone = matched_count.clone();

        let server = std::thread::spawn(move || {
            run_sso_loopback_loop(
                listener,
                cancelled,
                "expected_state_abc",
                Duration::from_secs(5),
                move || {
                    matched_clone.fetch_add(1, Ordering::SeqCst);
                },
            )
        });

        // 1. 伪造无 state 的 error + XSS payload：必须返回 400、附带安全头且不中止监听
        let resp1 = send_local_http_get(
            port,
            "/auth/callback?error=x&error_description=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E",
        );
        assert!(resp1.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert!(resp1.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(resp1.contains("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'none';"));
        assert!(!resp1.contains("<img"));

        // 2. 伪造错误 state 的 error 回调：同样返回 400 且继续监听
        let resp2 = send_local_http_get(
            port,
            "/auth/callback?error=access_denied&state=wrong_state",
        );
        assert!(resp2.starts_with("HTTP/1.1 400 Bad Request\r\n"));

        // 3. 伪造错误 state 的 code 回调：返回 400 且继续监听
        let resp3 = send_local_http_get(port, "/auth/callback?code=evil_code&state=wrong_state");
        assert!(resp3.starts_with("HTTP/1.1 400 Bad Request\r\n"));

        // 4. 合法回调到达后正常返回 200 并完成登录
        let resp4 = send_local_http_get(
            port,
            "/auth/callback?code=real_code_123&state=expected_state_abc",
        );
        assert!(resp4.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp4.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(resp4.contains("script-src 'sha256-nogiruzdLHjmSA0QuDvLTMXwIJ8us6rPxYzgAWRliFU='"));

        let callback_res = server.join().unwrap().unwrap();
        assert_eq!(callback_res.code.as_deref(), Some("real_code_123"));
        assert_eq!(callback_res.state.as_deref(), Some("expected_state_abc"));
        assert_eq!(callback_res.error, None);
        assert_eq!(matched_count.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn sso_loopback_escapes_error_description_when_state_matches() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let cancelled = Arc::new(AtomicBool::new(false));

        let server = std::thread::spawn(move || {
            run_sso_loopback_loop(
                listener,
                cancelled,
                "valid_state_xyz",
                Duration::from_secs(5),
                || {},
            )
        });

        let resp = send_local_http_get(
            port,
            "/auth/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=valid_state_xyz",
        );
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(resp.contains("script-src 'none'"));
        assert!(!resp.contains("<script>alert(1)</script>"));
        assert!(resp.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));

        let callback_res = server.join().unwrap().unwrap();
        assert_eq!(callback_res.error.as_deref(), Some("access_denied"));
        assert_eq!(
            callback_res.error_description.as_deref(),
            Some("<script>alert(1)</script>")
        );
        assert_eq!(callback_res.state.as_deref(), Some("valid_state_xyz"));
    }

    #[test]
    fn update_install_failure_invokes_recovery_and_preserves_original_error() {
        let mut recovered = false;
        let err = run_update_install_with_recovery(
            || Err::<(), &str>("UAC 权限已取消"),
            || {
                recovered = true;
            },
        )
        .unwrap_err();
        assert!(recovered);
        assert_eq!(err, "安装更新失败：UAC 权限已取消");

        let mut recovered_on_success = false;
        let ok = run_update_install_with_recovery(
            || Ok::<(), &str>(()),
            || {
                recovered_on_success = true;
            },
        );
        assert!(ok.is_ok());
        assert!(!recovered_on_success);
    }

    #[test]
    fn wait_for_daemon_poll_kills_and_clears_hung_child_on_timeout() {
        #[cfg(target_os = "windows")]
        let child = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 30"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn hung child")
        };

        #[cfg(not(target_os = "windows"))]
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn hung child");

        let state = DaemonState(Mutex::new(DaemonManager {
            child: Some(child),
            log_path: None,
            last_error: None,
            daemon_token: None,
            active_port: 14310,
        }));

        let res = wait_for_managed_daemon_poll(&state, 14310, Duration::from_millis(120), || false);
        assert!(res.is_err());
        let err_msg = res.unwrap_err();
        assert!(err_msg.contains("等待本地守护进程就绪超时"));

        let guard = state.0.lock().unwrap();
        assert!(guard.child.is_none(), "超时后必须清理挂起子进程句柄");
        assert_eq!(guard.last_error.as_deref(), Some(err_msg.as_str()));
    }

    #[test]
    fn validates_external_http_urls_strictly_673() {
        assert_eq!(
            validate_external_http_url("https://example.com/path?a=1#frag").unwrap(),
            "https://example.com/path?a=1#frag"
        );
        // 大小写不敏感 scheme（如 HTTPS://）合法
        assert_eq!(
            validate_external_http_url("HTTPS://Example.COM/docs?q=%20ok#top").unwrap(),
            "https://example.com/docs?q=%20ok#top"
        );
        // 非法协议、缺主机、控制符与内嵌空白均必须拒绝
        assert!(validate_external_http_url("file:///etc/passwd").is_err());
        assert!(validate_external_http_url("javascript:alert(1)").is_err());
        assert!(validate_external_http_url("http:///no-host").is_err());
        assert!(validate_external_http_url("https://example.com/a\nb").is_err());
        assert!(validate_external_http_url("https://example.com/a\0b").is_err());
        assert!(validate_external_http_url("https://example.com/a b").is_err());
    }

    #[test]
    fn enforces_authorization_and_size_limit_for_read_file_base64_673() {
        let base = std::env::temp_dir().join(format!(
            "th-tauri-read-sec-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let small_file = base.join("small.txt");
        std::fs::write(&small_file, b"hello-secure").unwrap();

        let big_file = base.join("big.bin");
        let f = std::fs::File::create(&big_file).unwrap();
        f.set_len(MAX_PICKED_FILE_BYTES + 1).unwrap();
        drop(f);

        let state = AuthorizedFileReadsState::default();

        // 1. 未经原生选择器授权的任意路径必须拒绝
        assert!(read_authorized_file_base64(&state, &small_file, MAX_PICKED_FILE_BYTES).is_err());

        // 2. 授权后读取合法小文件成功，且一次性令牌消费后不可重放
        state.authorize(&small_file).unwrap();
        let b64 = read_authorized_file_base64(&state, &small_file, MAX_PICKED_FILE_BYTES).unwrap();
        assert_eq!(b64, base64::engine::general_purpose::STANDARD.encode(b"hello-secure"));
        assert!(read_authorized_file_base64(&state, &small_file, MAX_PICKED_FILE_BYTES).is_err());

        // 3. 超出 100 MB 上限在 metadata 阶段即被拦截
        state.authorize(&big_file).unwrap();
        let big_err = read_authorized_file_base64(&state, &big_file, MAX_PICKED_FILE_BYTES).unwrap_err();
        assert!(big_err.contains("100 MB"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn writes_auth_session_atomically_with_private_permissions_673() {
        let base = std::env::temp_dir().join(format!(
            "th-tauri-atomic-session-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let session_file = base.join("control-center-session.json");

        write_private_file_atomic(&session_file, br#"{"refreshToken":"v1"}"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(&session_file).unwrap(),
            r#"{"refreshToken":"v1"}"#
        );

        // 二次覆盖原子替换且无 .tmp 残留
        write_private_file_atomic(&session_file, br#"{"refreshToken":"v2"}"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(&session_file).unwrap(),
            r#"{"refreshToken":"v2"}"#
        );
        let entries: Vec<_> = std::fs::read_dir(&base)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(entries.len(), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&session_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn probes_daemon_status_with_token_verification() {
        // 1. 模拟带 internalToken 鉴权的本地守护进程：/health 免鉴权，/internal/status 强校验令牌
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_token = "test-daemon-secret-token-xyz";
        let server = std::thread::spawn(move || {
            // 依次处理 3 组探测（共 6 次连接：无令牌、错误令牌、正确令牌）
            for _ in 0..6 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 2048];
                    let n = stream.read(&mut req_buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let resp = if first_line.starts_with("GET /health ") {
                        let body = "{\"ok\":true,\"mode\":\"local\"}";
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                    } else if first_line.starts_with("GET /internal/status ") {
                        let has_valid_token = req.lines().any(|line| {
                            let lower = line.to_ascii_lowercase();
                            lower
                                .strip_prefix("x-harness-internal-token:")
                                .map(|v| v.trim() == expected_token)
                                .unwrap_or(false)
                        });
                        if has_valid_token {
                            let body = "{\"ok\":true,\"mode\":\"local\",\"busy\":false}";
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            )
                        } else {
                            let body = "{\"error\":\"Unauthorized: invalid internal token\"}";
                            format!(
                                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            )
                        }
                    } else {
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_string()
                    };
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        assert_eq!(probe_daemon_status(port, None), DaemonProbeStatus::Unauthorized);
        assert_eq!(
            probe_daemon_status(port, Some("stale-old-token")),
            DaemonProbeStatus::Unauthorized
        );
        assert_eq!(
            probe_daemon_status(port, Some(expected_token)),
            DaemonProbeStatus::Ready
        );
        let _ = server.join();

        // 2. 模拟端口被非 harness-server 的其他服务占用（/health 返回 404）
        let other_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let other_port = other_listener.local_addr().unwrap().port();
        let other_server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = other_listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        assert_eq!(
            probe_daemon_status(other_port, Some(expected_token)),
            DaemonProbeStatus::OccupiedByOther
        );
        let _ = other_server.join();

        // 3. 未监听端口返回 Unreachable
        let unused_port = allocate_ephemeral_local_port().unwrap();
        assert_eq!(
            probe_daemon_status(unused_port, Some(expected_token)),
            DaemonProbeStatus::Unreachable
        );
    }

    #[test]
    fn parses_windows_netstat_listening_pids_and_matches_daemon_cmdline() {
        let sample = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:14310        0.0.0.0:0              LISTENING       41234
  TCP    127.0.0.1:14310        127.0.0.1:51234        ESTABLISHED     41234
  TCP    0.0.0.0:14310          0.0.0.0:0              LISTENING       45678
  TCP    127.0.0.1:14311        0.0.0.0:0              LISTENING       99999
  TCP    [::1]:14310            [::]:0                 LISTENING       51234
";
        let pids = parse_windows_netstat_listening_pids(sample, 14310);
        assert_eq!(pids, vec![41234, 45678, 51234]);

        assert!(is_harness_daemon_command_line(
            r#""C:\Program Files\nodejs\node.exe" "C:\Program Files\Tracking Harness\daemon\daemon.js" --port 14310"#
        ));
        assert!(is_harness_daemon_command_line(
            "/usr/local/bin/node /repo/packages/harness-server/dist/bin/daemon.js --port 14310"
        ));
        assert!(!is_harness_daemon_command_line(
            r#""C:\Program Files\nodejs\node.exe" "C:\app\node_modules\vite\bin\vite.js""#
        ));
        assert!(!is_harness_daemon_command_line(
            r#""C:\Python313\python.exe" -m http.server 14310"#
        ));
    }
}
