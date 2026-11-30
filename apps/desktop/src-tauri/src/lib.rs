use base64::Engine as _;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

struct DaemonState(Mutex<Option<Child>>);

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
            let _ = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
                .env("TH_NOTIF_TITLE", &clean_title)
                .env("TH_NOTIF_BODY", &clean_body)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
        }
        #[cfg(target_os = "macos")]
        {
            let _ = Command::new("osascript")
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
                .spawn();
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let _ = Command::new("notify-send")
                .args(["--app-name=Tracking Harness", &clean_title, &clean_body])
                .spawn();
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

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("仅允许通过外部浏览器打开 http:// 或 https:// 链接。".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .spawn()
            .map_err(|e| format!("在 Windows 上打开浏览器失败：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("在 macOS 上打开浏览器失败：{e}"))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("在 Linux 上打开浏览器失败：{e}"))?;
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

fn write_http_response(stream: &mut TcpStream, status_line: &str, content_type: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn render_sso_result_html(success: bool, title: &str, detail: &str) -> String {
    let badge = if success { "✓" } else { "!" };
    let color = if success { "#15803d" } else { "#b91c1c" };
    let auto_close = if success {
        "<script>setTimeout(function(){try{window.close();}catch(e){}}, 900);</script>"
    } else {
        ""
    };
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><title>{title}</title><style>body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7f5f0;color:#1c1b19}}.card{{max-width:420px;padding:32px;border-radius:16px;background:#fff;border:1px solid #e5e0d5;box-shadow:0 12px 32px rgba(0,0,0,.08);text-align:center}}.badge{{width:44px;height:44px;margin:0 auto 14px;border-radius:999px;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:700;color:#fff;background:{color}}}h1{{margin:0 0 8px;font-size:18px}}p{{margin:0;font-size:13px;line-height:1.6;color:#5c5852}}</style></head><body><div class=\"card\"><div class=\"badge\">{badge}</div><h1>{title}</h1><p>{detail}</p></div>{auto_close}</body></html>"
    )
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
                        write_http_response(&mut stream, "204 No Content", "text/plain", "");
                        continue;
                    }
                    if path_part != "/auth/callback" {
                        let html = render_sso_result_html(
                            false,
                            "无效的回调路径",
                            "请关闭此页面并在 Tracking Harness 中重新发起登录。",
                        );
                        write_http_response(&mut stream, "404 Not Found", "text/html; charset=utf-8", &html);
                        continue;
                    }

                    let params = parse_query_params(query_part);
                    let code = params.get("code").cloned();
                    let cb_state = params.get("state").cloned();
                    let err = params.get("error").cloned();
                    let err_desc = params.get("error_description").cloned();

                    if err.is_none() && cb_state.as_deref() != Some(expected_state.as_str()) {
                        let html = render_sso_result_html(
                            false,
                            "登录状态校验失败",
                            "state 参数不匹配，请回到客户端重新发起登录。",
                        );
                        write_http_response(
                            &mut stream,
                            "400 Bad Request",
                            "text/html; charset=utf-8",
                            &html,
                        );
                        return Ok(SsoLoopbackCallbackResult {
                            code: None,
                            state: cb_state,
                            error: Some("state_mismatch".to_string()),
                            error_description: Some("SSO 状态校验参数（state）不匹配。".to_string()),
                        });
                    }

                    if let Some(ref e_code) = err {
                        let html = render_sso_result_html(
                            false,
                            "授权未完成",
                            err_desc.as_deref().unwrap_or(e_code.as_str()),
                        );
                        write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", &html);
                    } else {
                        let html = render_sso_result_html(
                            true,
                            "登录成功",
                            "您已成功授权 Tracking Harness 客户端，正在返回应用（可关闭此浏览器标签页）。",
                        );
                        write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", &html);
                    }

                    if let Some(w) = app_handle.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.set_focus();
                    }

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
    })
    .await
    .map_err(|e| format!("SSO loopback task failed: {e}"))?;

    if let Ok(mut guard) = state.0.lock() {
        *guard = None;
    }
    result
}

#[tauri::command]
fn get_daemon_url() -> String {
    format!("http://127.0.0.1:{}", daemon_port())
}

#[tauri::command]
fn read_file_base64(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read {path}: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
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
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create app data dir: {e}"))?;
            }
            let raw = serde_json::to_string(&data)
                .map_err(|e| format!("Failed to serialize session: {e}"))?;
            std::fs::write(&path, raw).map_err(|e| format!("Failed to write session: {e}"))?;
            Ok(())
        }
    }
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn find_local_daemon_script() -> Option<(PathBuf, Option<PathBuf>)> {
    let rel = PathBuf::from("packages/harness-server/dist/bin/daemon.js");
    let mut candidates: Vec<PathBuf> = vec![
        PathBuf::from("../../../packages/harness-server/dist/bin/daemon.js"),
        PathBuf::from("../../packages/harness-server/dist/bin/daemon.js"),
        PathBuf::from("../packages/harness-server/dist/bin/daemon.js"),
        rel.clone(),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../packages/harness-server/dist/bin/daemon.js"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        let mut dir_opt = exe.parent();
        for _ in 0..8 {
            if let Some(dir) = dir_opt {
                candidates.push(dir.join(&rel));
                dir_opt = dir.parent();
            } else {
                break;
            }
        }
    }

    let script = candidates.into_iter().find(|p| p.exists())?;
    let canonical = strip_windows_verbatim_prefix(std::fs::canonicalize(&script).unwrap_or(script));
    let repo_root = canonical
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(PathBuf::from)
        .filter(|root| root.join("package.json").exists());
    Some((canonical, repo_root))
}

fn spawn_local_daemon_if_needed() -> Option<Child> {
    let port = daemon_port();
    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
        return None;
    }

    let (script, repo_root) = find_local_daemon_script()?;
    let mut cmd = Command::new("node");
    cmd.arg(script)
        .arg("--port")
        .arg(port.to_string())
        .stdin(Stdio::null());
    if let Some(root) = repo_root {
        cmd.current_dir(root);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + Duration::from_millis(2000);
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Some(child)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let child = spawn_local_daemon_if_needed();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DaemonState(Mutex::new(child)))
        .manage(SsoLoopbackState(Mutex::new(None)))
        .manage(PreventSleepState::new())
        .invoke_handler(tauri::generate_handler![
            get_daemon_url,
            get_control_center_url,
            get_control_center_portal_url,
            open_external_url,
            send_notification,
            set_prevent_sleep,
            start_sso_loopback,
            await_sso_loopback,
            cancel_sso_loopback,
            read_file_base64,
            load_auth_session,
            save_auth_session
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let sleep_state = window.app_handle().state::<PreventSleepState>();
                let _ = sleep_state.set_active(false, None);
                let state = window.app_handle().state::<DaemonState>();
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut proc) = guard.take() {
                        let _ = proc.kill();
                    }
                };
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
