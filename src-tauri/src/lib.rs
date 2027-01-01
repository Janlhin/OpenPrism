use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, Runtime, Webview, WebviewUrl, plugin::Plugin};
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
  allowed: Option<Url>,
}

/// 导航白名单插件：只允许内置页面与启动时确定的 HTTP(S) 来源，阻断任意 scheme/域名跳转。
struct NavigationPolicy {
  allowed: Option<Url>,
}

impl<R: Runtime> Plugin<R> for NavigationPolicy {
  fn name(&self) -> &'static str {
    "openprism-navigation-policy"
  }

  fn on_navigation(&self, _webview: &Webview<R>, url: &Url) -> bool {
    is_allowed_navigation(url, &self.allowed)
  }
}

fn is_local_app_url(url: &Url) -> bool {
  (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
    || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"))
}

fn is_allowed_navigation(url: &Url, allowed: &Option<Url>) -> bool {
  url.as_str() == "about:blank"
    || is_local_app_url(url)
    || allowed.as_ref().is_some_and(|origin| url.origin() == origin.origin())
}

/// 远程模式仅接受带主机的 http/https URL，避免 file/javascript 等 scheme 进入 WebView2。
fn remote_url(raw: &str) -> Result<Url, String> {
  let url = Url::parse(raw).map_err(|_| "bad-remote-url".to_string())?;
  if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
    return Err("bad-remote-url".to_string());
  }
  Ok(url)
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

  if !wait_until_ready(port, Instant::now() + STARTUP_TIMEOUT) {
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
    return match remote_url(&remote) {
      Ok(url) => Startup {
        url: WebviewUrl::External(url.clone()),
        guard: None,
        allowed: Some(url),
      },
      Err(reason) => {
        log_line(&log, &format!("[shell] invalid remote url: {remote}"));
        Startup {
          url: error_url(&reason),
          guard: None,
          allowed: None,
        }
      }
    };
  }

  match start_local_server(&log) {
    Ok((url, child)) => Startup {
      url: WebviewUrl::External(url.clone()),
      guard: Some(ServerGuard {
        child: Mutex::new(Some(child)),
      }),
      allowed: Some(url),
    },
    Err(reason) => {
      log_line(&log, &format!("[shell] startup failed: {reason}"));
      Startup {
        url: error_url(&reason),
        guard: None,
        allowed: None,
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
  builder = builder.plugin(NavigationPolicy {
    allowed: startup.allowed,
  });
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

  #[test]
  fn remote_url_only_accepts_http_and_https() {
    assert!(remote_url("http://127.0.0.1:8787/").is_ok());
    assert!(remote_url("https://openprism.example.com/app").is_ok());
    for bad in [
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com",
      "not-a-url",
    ] {
      assert_eq!(remote_url(bad), Err("bad-remote-url".to_string()));
    }
  }

  #[test]
  fn navigation_policy_allows_only_trusted_origins() {
    let allowed = Some(Url::parse("http://127.0.0.1:8787/").unwrap());
    assert!(is_allowed_navigation(&Url::parse("http://127.0.0.1:8787/app").unwrap(), &allowed));
    assert!(is_allowed_navigation(&Url::parse("tauri://localhost/error.html").unwrap(), &allowed));
    assert!(is_allowed_navigation(&Url::parse("about:blank").unwrap(), &allowed));
    assert!(!is_allowed_navigation(&Url::parse("https://example.com/").unwrap(), &allowed));
    assert!(!is_allowed_navigation(&Url::parse("file:///C:/Windows/win.ini").unwrap(), &allowed));
    assert!(!is_allowed_navigation(&Url::parse("javascript:alert(1)").unwrap(), &allowed));
    assert!(!is_allowed_navigation(&Url::parse("http://127.0.0.1:8788/").unwrap(), &allowed));
    assert!(!is_allowed_navigation(&Url::parse("https://example.com/").unwrap(), &None));
  }
}
