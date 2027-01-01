use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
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

/// 选定并预占端口：显式端口先检查占用，自动端口用临时监听取得可用端口。
fn choose_port(override_port: Option<String>) -> Result<(u16, TcpListener), String> {
  let listener = match override_port {
    Some(value) => {
      let port = value
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| "bad-port".to_string())?;
      TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|_| "port-in-use".to_string())?
    }
    None => TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| "no-port".to_string())?,
  };
  let port = listener.local_addr().map_err(|_| "no-port".to_string())?.port();
  Ok((port, listener))
}

/// 生成一次性启动握手 token（直接取操作系统 CSPRNG，不依赖 RandomState 的哈希实现）。
fn startup_token() -> String {
  let mut bytes = [0u8; 16];
  #[cfg(windows)]
  {
    #[link(name = "advapi32")]
    unsafe extern "system" {
      fn SystemFunction036(buf: *mut u8, len: u32) -> u8;
    }
    assert_eq!(unsafe { SystemFunction036(bytes.as_mut_ptr(), bytes.len() as u32) }, 1);
  }
  #[cfg(not(windows))]
  {
    File::open("/dev/urandom").expect("urandom").read_exact(&mut bytes).expect("urandom");
  }
  bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 应用层健康检查：只有回显本次启动 token 的本地网关才算就绪，拒绝第三方服务。
fn health_check(stream: &mut TcpStream, port: u16, token: &str) -> bool {
  let request = format!(
    "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-OpenPrism-Startup-Token: {token}\r\nConnection: close\r\n\r\n"
  );
  if stream.write_all(request.as_bytes()).is_err() {
    return false;
  }
  let mut response = Vec::new();
  if stream.take(64 * 1024).read_to_end(&mut response).is_err() {
    return false;
  }
  let text = String::from_utf8_lossy(&response);
  let status_line = text.lines().next().unwrap_or("");
  status_line.starts_with("HTTP/1.")
    && status_line.contains(" 200 ")
    && text.contains("\"service\":\"op-gateway\"")
    && text.contains(&format!("\"startupToken\":\"{token}\""))
}

fn wait_until_ready(
  port: u16,
  token: &str,
  child: &mut Child,
  log: &Option<File>,
  deadline: Instant,
) -> bool {
  let address: std::net::SocketAddr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
  let mut mismatch_logged = false;
  while Instant::now() < deadline {
    if let Ok(Some(status)) = child.try_wait() {
      log_line(log, &format!("[shell] gateway exited before ready: {status}"));
      return false;
    }
    if let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(300)) {
      let _ = stream.set_read_timeout(Some(Duration::from_millis(1000)));
      if health_check(&mut stream, port, token) {
        return true;
      }
      if !mismatch_logged {
        log_line(log, "[shell] health token mismatch; port may be occupied by another service");
        mismatch_logged = true;
      }
    }
    thread::sleep(Duration::from_millis(250));
  }
  false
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
  token: &str,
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
      .env("OP_STARTUP_TOKEN", token)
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

  let (port, port_guard) = choose_port(std::env::var("OPENPRISM_PORT").ok())?;
  let token = startup_token();
  // Windows 下 Rust TcpListener 不设 SO_REUSEADDR，须在拉起 Python 网关前释放，避免子进程 bind 报 WinError 10013；
  // 残余抢占窗口由 OP_STARTUP_TOKEN 握手兜底。
  drop(port_guard);
  let mut child = spawn_local_server(&root, &data_dir, port, &token, log)?;
  log_line(&log, &format!("[shell] server port: {port}"));

  if !wait_until_ready(port, &token, &mut child, &log, Instant::now() + STARTUP_TIMEOUT) {
    let _ = child.kill();
    let _ = child.wait();
    return Err("server-timeout".to_string());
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

#[cfg(test)]
mod tests {
  use super::*;
  use std::ffi::{OsStr, OsString};

  fn fake_server(response: String) -> (u16, thread::JoinHandle<()>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let handle = thread::spawn(move || {
      if let Ok((mut stream, _)) = listener.accept() {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let _ = stream.write_all(response.as_bytes());
      }
    });
    (port, handle)
  }

  #[test]
  fn health_check_accepts_only_own_gateway() {
    let token = "a1b2c3d4";
    let body = format!("{{\"ok\":true,\"service\":\"op-gateway\",\"startupToken\":\"{token}\"}}");
    let ok = format!("HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
    let (port, handle) = fake_server(ok);
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).expect("connect");
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    assert!(health_check(&mut stream, port, token));
    handle.join().expect("server thread");

    let other = "HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}".to_string();
    let (port, handle) = fake_server(other);
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).expect("connect");
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    assert!(!health_check(&mut stream, port, token));
    handle.join().expect("server thread");
  }

  #[test]
  fn choose_port_rejects_occupied_and_invalid_ports() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let port = listener.local_addr().expect("addr").port();
    assert_eq!(choose_port(Some(port.to_string())).unwrap_err(), "port-in-use");
    assert_eq!(choose_port(Some("0".to_string())).unwrap_err(), "bad-port");
    assert_eq!(choose_port(Some("abc".to_string())).unwrap_err(), "bad-port");
    let (auto, guard) = choose_port(None).expect("auto port");
    assert_ne!(auto, 0);
    assert_eq!(guard.local_addr().expect("addr").port(), auto);
  }

  /// 真实拉起 Python 网关：覆盖自动端口预占释放与 OP_STARTUP_TOKEN 握手，防止只在 fake_server 上通过。
  #[test]
  fn start_local_server_boots_real_gateway_on_auto_port() {
    let root = find_app_root().expect("app root");
    let data_dir = std::env::temp_dir().join(format!("openprism-shell-{}", startup_token()));
    let overrides: [(&str, Option<&OsStr>); 4] = [
      ("OPENPRISM_DIR", Some(root.as_os_str())),
      ("OPENPRISM_DATA_DIR", Some(data_dir.as_os_str())),
      ("OPENPRISM_PYTHON", Some(OsStr::new("python"))),
      ("OPENPRISM_PORT", None),
    ];
    let prev: Vec<(&str, Option<OsString>)> = overrides
      .iter()
      .map(|(key, _)| (*key, std::env::var_os(key)))
      .collect();
    for (key, value) in overrides {
      unsafe { set_test_env(key, value) };
    }
    let result = start_local_server(&None);
    for (key, value) in prev {
      unsafe { set_test_env(key, value.as_deref()) };
    }
    let (url, mut child) = result.expect("real python gateway should start");
    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&data_dir);
    assert!(url.as_str().starts_with("http://127.0.0.1:"));
  }

  unsafe fn set_test_env(key: &str, value: Option<&OsStr>) {
    match value {
      Some(v) => unsafe { std::env::set_var(key, v) },
      None => unsafe { std::env::remove_var(key) },
    }
  }
}
