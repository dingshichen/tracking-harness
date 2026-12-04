fn main() {
    assert!(
        matches!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("windows" | "macos")),
        "桌面端仅支持 Windows 和 macOS，请在 Linux 上使用 Web 工作台。"
    );
    tauri_build::build()
}
