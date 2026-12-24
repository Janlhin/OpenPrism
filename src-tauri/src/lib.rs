use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl};
use url::Url;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const IDENTIFIER: &str = "com.janlhin.openprism.desktop";

/// 服务进程句柄：正常退出由 RunEvent::Exit 调用 stop（tao 随后直接 process::exit，不会执行 Drop）；
/// Drop 只覆盖窗口创建失败等展开路径。
struct ServerGuard {
  child: Mutex<Option<Child>>,
}

impl ServerGuard {
  fn stop(&self) {
    if let Ok(mut holder) = self.child.lock() {
      if let Some(child) = holder.as_mut() {
        let _ = child.kill();
        let _ = child.wait();
      }
      *holder = None;
    }
  }
}

impl Drop for ServerGuard {
  fn drop(&mut self) {
    self.stop();
  }
}

struct Startup {
  url: WebviewUrl,
  guard: Option<ServerGuard>,
}

fn app_data_root() -> PathBuf {
  if let Ok(path) = std::env::var("OPENPRISM_DATA_DIR") {
    return PathBuf::from(path);
  }
  #[cfg(windows)]
  if let Ok(local) = std::env::var("LOCALAPPDATA") {
    return PathBuf::from(local).join(IDENTIFIER);
  }
  #[cfg(target_os = "macos")]
  if let Ok(home) = std::env::var("HOME") {
    return PathBuf::from(home).join("Library/Application Support").join(IDENTIFIER);
  }
  #[cfg(not(any(windows, target_os = "macos")))]
  if let Ok(home) = std::env::var("HOME") {
    return PathBuf::from(home).join(".local/share").join(IDENTIFIER);
  }
  PathBuf::from(".").join(".openprism-desktop")
}

fn log_line(log: &Option<File>, line: &str) {
  if let Some(file) = log {
    if let Ok(mut clone) = file.try_clone() {
      let _ = writeln!(clone, "{line}");
    }
  }
}

fn is_app_root(path: &Path) -> bool {
  path.join("src/app/main.ts").is_file() && path.join("package.json").is_file()
}

/// 源码定位顺序：环境变量 > 可执行文件同级 > 工作目录向上。
fn find_app_root() -> Option<PathBuf> {
  if let Ok(value) = std::env::var("OPENPRISM_DIR") {
    let path = PathBuf::from(value);
    if is_app_root(&path) {
      return Some(path);
    }
  }

  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      let path = parent.join("resources/openprism");
      if is_app_root(&path) {
        return Some(path);
      }
    }
  }

  let cwd = std::env::current_dir().ok()?;
  let mut current = Some(cwd.as_path());
  while let Some(dir) = current {
    if is_app_root(dir) {
      return Some(dir.to_path_buf());
    }
    current = dir.parent();
  }
  None
}

fn choose_port() -> Option<u16> {
  if let Ok(value) = std::env::var("OPENPRISM_PORT") {
    return value.parse::<u16>().ok().filter(|port| *port > 0);
  }
  let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok()?;
  let port = listener.local_addr().ok()?.port();
  drop(listener);
  Some(port)
}

fn wait_until_ready(port: u16, deadline: Instant) -> bool {
  let address: std::net::SocketAddr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
  while Instant::now() < deadline {
    if TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok() {
      return true;
    }
    thread::sleep(Duration::from_millis(250));
  }
  false
}

fn spawn_local_server(
  root: &Path,
  data_dir: &Path,
  port: u16,
  log: &Option<File>,
) -> Result<Child, String> {
  let node = std::env::var("OPENPRISM_NODE").unwrap_or_else(|_| "node".to_string());
  let tsx_cli = root.join("node_modules/tsx/dist/cli.mjs");
  if !tsx_cli.is_file() {
    return Err("dependencies-not-installed".to_string());
  }

  let mut command = Command::new(node);
  command
    .arg(tsx_cli)
    .arg(root.join("src/app/main.ts"))
    .current_dir(root)
    .env("OP_PORT", port.to_string())
    .env("OP_DATA", data_dir)
    .env_remove("OP_DB")
    .stdin(Stdio::null());

  match log {
    Some(file) => {
      command.stdout(Stdio::from(
        file.try_clone().map_err(|_| "log-clone-failed".to_string())?,
      ));
      command.stderr(Stdio::from(
        file.try_clone().map_err(|_| "log-clone-failed".to_string())?,
      ));
    }
    None => {
      command.stdout(Stdio::null());
      command.stderr(Stdio::null());
    }
  }

  command.spawn().map_err(|_| "node-spawn-failed".to_string())
}

fn start_local_server(log: &Option<File>) -> Result<(Url, Child), String> {
  let root = find_app_root().ok_or_else(|| "missing-app".to_string())?;
  log_line(&log, &format!("[shell] app root: {}", root.display()));

  let base = app_data_root();
  let data_dir = base.join("data");
  fs::create_dir_all(&data_dir).map_err(|_| "data-dir-failed".to_string())?;

  let port = choose_port().ok_or_else(|| "no-port".to_string())?;
  let mut child = spawn_local_server(&root, &data_dir, port, log)?;
  log_line(&log, &format!("[shell] server port: {port}"));

  if !wait_until_ready(port, Instant::now() + STARTUP_TIMEOUT) {
    let _ = child.kill();
    return Err("server-timeout".to_string());
  }

  let url = Url::parse(&format!("http://127.0.0.1:{port}/")).map_err(|_| "bad-local-url".to_string())?;
  log_line(&log, "[shell] server ready");
  Ok((url, child))
}

fn prepare() -> Startup {
  let base = app_data_root();
  let log = fs::create_dir_all(&base)
    .ok()
    .and_then(|_| OpenOptions::new().create(true).append(true).open(base.join("desktop-server.log")).ok());
  log_line(&log, "[shell] desktop shell starting");

  if let Ok(remote) = std::env::var("OPENPRISM_REMOTE_URL") {
    return match Url::parse(&remote) {
      Ok(url) => Startup {
        url: WebviewUrl::External(url),
        guard: None,
      },
      Err(_) => Startup {
        url: error_url("bad-remote-url"),
        guard: None,
      },
    };
  }

  match start_local_server(&log) {
    Ok((url, child)) => Startup {
      url: WebviewUrl::External(url),
      guard: Some(ServerGuard {
        child: Mutex::new(Some(child)),
      }),
    },
    Err(reason) => {
      log_line(&log, &format!("[shell] startup failed: {reason}"));
      Startup {
        url: error_url(&reason),
        guard: None,
      }
    }
  }
}

fn error_url(reason: &str) -> WebviewUrl {
  WebviewUrl::App(PathBuf::from(format!("error.html?reason={reason}")))
}

pub fn run() {
  let startup = prepare();

  let mut builder = tauri::Builder::default().runtime(tauri_runtime_wry::Wry::default());
  if let Some(guard) = startup.guard {
    builder = builder.manage(guard);
  }

  let mut context = tauri::generate_context!();
  if let Some(window) = context.config_mut().app.windows.first_mut() {
    window.url = startup.url;
  }

  builder
    .build(context)
    .expect("error while building OpenPrism desktop shell")
    .run(|app, event| {
      if let RunEvent::Exit = event {
        if let Some(guard) = app.try_state::<ServerGuard>() {
          guard.stop();
        }
      }
    });
}
