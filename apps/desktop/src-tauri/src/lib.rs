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

#[tauri::command]
fn get_daemon_url() -> String {
    format!("http://127.0.0.1:{}", daemon_port())
}

#[tauri::command]
fn read_file_base64(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read {path}: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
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
        .invoke_handler(tauri::generate_handler![get_daemon_url, read_file_base64])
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
