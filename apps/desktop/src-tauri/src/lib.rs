#[cfg(not(debug_assertions))]
use std::io::{Read, Write};
#[cfg(not(debug_assertions))]
use std::net::{SocketAddr, TcpStream};
#[cfg(not(debug_assertions))]
use std::path::PathBuf;
#[cfg(not(debug_assertions))]
use std::process::{Child, Command};
#[cfg(not(debug_assertions))]
use std::sync::Mutex;
#[cfg(not(debug_assertions))]
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(debug_assertions))]
use tauri::Manager;
use tauri::RunEvent;

#[cfg(not(debug_assertions))]
struct BackendSupervisor { child: Mutex<Option<Child>>, token: String }

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .setup(|_app| {
            #[cfg(not(debug_assertions))]
            {
                let token = shutdown_token();
                let child = start_backend(_app.handle(), &token)?;
                _app.manage(BackendSupervisor { child: Mutex::new(child), token });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build DualForge desktop shell");

    app.run(|_handle, event| {
        if let RunEvent::Exit = event {
            #[cfg(not(debug_assertions))]
            if let Some(supervisor) = _handle.try_state::<BackendSupervisor>() {
                shutdown_backend(&supervisor);
            }
        }
    });
}

#[cfg(not(debug_assertions))]
fn start_backend(app: &tauri::AppHandle, token: &str) -> Result<Option<Child>, Box<dyn std::error::Error>> {
    if backend_ready() { return Ok(None); }
    let runtime = normalise_path(app.path().resolve("resources/node.exe", tauri::path::BaseDirectory::Resource)?);
    let entry = normalise_path(app.path().resolve("resources/backend.mjs", tauri::path::BaseDirectory::Resource)?);
    let data = normalise_path(app.path().app_data_dir()?);
    std::fs::create_dir_all(&data)?;
    let mut child = Command::new(runtime)
        .arg(entry)
        .current_dir(&data)
        .env("HOST", "127.0.0.1")
        .env("PORT", "4317")
        .env("DUALFORGE_DATA_DIR", data)
        .env("DUALFORGE_DESKTOP_SHUTDOWN_TOKEN", token)
        .env("DUALFORGE_RUNTIME_RESOURCES", normalise_path(app.path().resolve("resources", tauri::path::BaseDirectory::Resource)?))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if backend_ready() { return Ok(Some(child)); }
        if child.try_wait()?.is_some() { return Err("DualForge backend exited during startup".into()); }
        std::thread::sleep(Duration::from_millis(150));
    }
    let _ = child.kill();
    Err("DualForge backend did not become ready within 20 seconds".into())
}

#[cfg(not(debug_assertions))]
fn normalise_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(stripped) if !stripped.is_empty() => PathBuf::from(stripped),
        _ => path,
    }
}

#[cfg(not(debug_assertions))]
fn backend_ready() -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], 4317));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(200)) else { return false; };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    let mut response = [0_u8; 128];
    let Ok(size) = stream.read(&mut response) else { return false; };
    String::from_utf8_lossy(&response[..size]).starts_with("HTTP/1.1 200")
}

#[cfg(not(debug_assertions))]
fn shutdown_token() -> String {
    use std::hash::{BuildHasher, Hash, Hasher};
    let state = std::collections::hash_map::RandomState::new();
    let mut hasher = state.build_hasher();
    std::process::id().hash(&mut hasher);
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[cfg(not(debug_assertions))]
fn shutdown_backend(supervisor: &BackendSupervisor) {
    let Ok(mut guard) = supervisor.child.lock() else { return; };
    let Some(mut child) = guard.take() else { return; };
    if let Ok(mut stream) = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], 4317)), Duration::from_secs(1)) {
        let request = format!("POST /api/desktop/shutdown HTTP/1.1\r\nHost: 127.0.0.1\r\nX-DualForge-Shutdown: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", supervisor.token);
        let _ = stream.write_all(request.as_bytes());
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() { return; }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}
