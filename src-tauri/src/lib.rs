use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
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
const DEFAULT_RTC_HTTP_URL: &str = "http://127.0.0.1:8788";

/// 服务进程句柄：只管理本壳启动的 Python 网关子进程，退出时终止并 wait 回收。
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

/// Python 网关入口存在即视为有效仓库根。
fn is_app_root(path: &Path) -> bool {
  path.join("gateway/__main__.py").is_file() && path.join("package.json").is_file()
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

fn log_tail(path: &Path) -> String {
  let Ok(mut file) = File::open(path) else {
    return String::new();
  };
  let Ok(len) = file.metadata().map(|meta| meta.len()) else {
    return String::new();
  };
  if file.seek(SeekFrom::Start(len.saturating_sub(2048))).is_err() {
    return String::new();
  }
  let mut buf = Vec::new();
  if file.read_to_end(&mut buf).is_err() {
    return String::new();
  }
  String::from_utf8_lossy(&buf).trim().chars().rev().take(500).collect::<String>().chars().rev().collect()
}

fn wait_until_ready(
  port: u16,
  deadline: Instant,
  child: &mut Child,
  log: &Option<File>,
  log_path: &Path,
) -> Result<(), String> {
  let address: std::net::SocketAddr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
  while Instant::now() < deadline {
    // #346：子进程提前退出时立即失败，不再空等满 60 秒
    match child.try_wait() {
      Ok(Some(status)) => {
        log_line(log, &format!("[shell] gateway exited early: {status}; log tail: {}", log_tail(log_path)));
        return Err("server-exited".to_string());
      }
      Ok(None) => {}
      Err(err) => return Err(format!("child-wait-failed: {err}")),
    }
    if TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok() {
      return Ok(());
    }
    thread::sleep(Duration::from_millis(250));
  }
  Err("server-timeout".to_string())
}

/// Python 解释器候选顺序：OPENPRISM_PYTHON 优先；Windows 优先 python，其余平台优先 python3。
fn python_executables() -> Vec<String> {
  if let Ok(exe) = std::env::var("OPENPRISM_PYTHON") {
    let exe = exe.trim();
    if !exe.is_empty() {
      return vec![exe.to_string()];
    }
  }
  #[cfg(windows)]
  {
    vec!["python".to_string(), "python3".to_string()]
  }
  #[cfg(not(windows))]
  {
    vec!["python3".to_string(), "python".to_string()]
  }
}

/// 单进程启动 Python 网关：python -m gateway，不产生中间进程。
fn spawn_local_server(
  root: &Path,
  data_dir: &Path,
  port: u16,
  log: &Option<File>,
) -> Result<Child, String> {
  if !root.join("gateway/__main__.py").is_file() {
    return Err("gateway-missing".to_string());
  }

  let rtc_url = std::env::var("RTC_HTTP_URL")
    .ok()
    .filter(|value| !value.trim().is_empty())
    .unwrap_or_else(|| DEFAULT_RTC_HTTP_URL.to_string());

  let mut last_error = String::new();
  for python in python_executables() {
    let mut command = Command::new(&python);
    command
      .arg("-m")
      .arg("gateway")
      .current_dir(root)
      .env("OP_PORT", port.to_string())
      .env("OP_DATA", data_dir)
      .env("OP_STATIC_DIR", root.join("web/dist"))
      .env("RTC_HTTP_URL", &rtc_url)
      .env("PYTHONUNBUFFERED", "1")
      .env_remove("OP_DB")
      .stdin(Stdio::null());

    match log {
      Some(file) => {
        let stdout = file.try_clone().map_err(|_| "log-clone-failed".to_string())?;
        let stderr = file.try_clone().map_err(|_| "log-clone-failed".to_string())?;
        command.stdout(Stdio::from(stdout)).stderr(Stdio::from(stderr));
      }
      None => {
        command.stdout(Stdio::null());
        command.stderr(Stdio::null());
      }
    }

    match command.spawn() {
      Ok(child) => {
        log_line(log, &format!("[shell] gateway command: {python} -m gateway"));
        return Ok(child);
      }
      Err(err) => last_error = format!("{python}: {err}"),
    }
  }
  log_line(log, &format!("[shell] python spawn failed: {last_error}"));
  Err("python-spawn-failed".to_string())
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

  if let Err(reason) = wait_until_ready(
    port,
    Instant::now() + STARTUP_TIMEOUT,
    &mut child,
    log,
    &base.join("desktop-server.log"),
  ) {
    let _ = child.kill();
    let _ = child.wait();
    return Err(reason);
  }

  let url = match Url::parse(&format!("http://127.0.0.1:{port}/")) {
    Ok(url) => url,
    Err(_) => {
      let _ = child.kill();
      let _ = child.wait();
      return Err("bad-local-url".to_string());
    }
  };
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
