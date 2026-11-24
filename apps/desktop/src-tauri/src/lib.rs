use base64::Engine as _;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::Manager;

struct DaemonState(Mutex<Option<Child>>);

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
}

fn non_empty_trimmed(val: Option<String>) -> Option<String> {
    val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn read_control_center_url_arg() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if let Some(val) = arg.strip_prefix("--control-center-url=") {
            if let Some(clean) = non_empty_trimmed(Some(val.to_string())) {
                return Some(clean);
            }
        } else if arg == "--control-center-url" {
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

#[tauri::command]
fn get_control_center_url(app: tauri::AppHandle) -> Option<String> {
    if let Some(from_arg) = read_control_center_url_arg() {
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

fn spawn_local_daemon_if_needed() -> Option<Child> {
    let port = daemon_port();
    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
        return None;
    }

    let candidates = [
        PathBuf::from("../../packages/harness-server/dist/bin/daemon.js"),
        PathBuf::from("../packages/harness-server/dist/bin/daemon.js"),
        PathBuf::from("packages/harness-server/dist/bin/daemon.js")
    ];

    let script = candidates.into_iter().find(|p| p.exists())?;
    Command::new("node")
        .arg(script)
        .arg("--port")
        .arg(port.to_string())
        .spawn()
        .ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let child = spawn_local_daemon_if_needed();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DaemonState(Mutex::new(child)))
        .invoke_handler(tauri::generate_handler![
            get_daemon_url,
            get_control_center_url,
            read_file_base64,
            load_auth_session,
            save_auth_session
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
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
