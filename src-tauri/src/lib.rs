use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use tauri::{
  AppHandle, Manager, RunEvent, State, WebviewUrl, WindowEvent,
  menu::{Menu, MenuItem},
  tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
};
use url::Url;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const IDENTIFIER: &str = "com.janlhin.openprism.desktop";
const DEFAULT_RTC_HTTP_URL: &str = "http://127.0.0.1:8788";
const SETTINGS_FILE: &str = "desktop-settings.json";
static SETTINGS_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 本地前端页 origin（Tauri 资产协议），网关停止页靠它回到壳自带页面。
#[cfg(windows)]
const APP_ORIGIN: &str = "http://tauri.localhost/";
#[cfg(not(windows))]
const APP_ORIGIN: &str = "tauri://localhost/";

/// 桌面壳设置：与网关 <data_dir>/desktop-settings.json 共用同一份文件。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DesktopSettings {
  tray_icon: bool,
  minimize_to_tray: bool,
  keep_gateway_on_close: bool,
}

impl Default for DesktopSettings {
  fn default() -> Self {
    Self {
      tray_icon: true,
      minimize_to_tray: false,
      keep_gateway_on_close: false,
    }
  }
}

impl DesktopSettings {
  fn load(path: &Path) -> Self {
    let Ok(raw) = fs::read_to_string(path) else {
      return Self::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
      return Self::default();
    };
    let bool_field = |key: &str, fallback: bool| value.get(key).and_then(serde_json::Value::as_bool).unwrap_or(fallback);
    Self {
      tray_icon: bool_field("trayIcon", true),
      minimize_to_tray: bool_field("minimizeToTray", false),
      keep_gateway_on_close: bool_field("keepGatewayOnClose", false),
    }
  }

  fn ensure_file(path: &Path) {
    if path.is_file() {
      return;
    }
    if let Some(parent) = path.parent() {
      let _ = fs::create_dir_all(parent);
    }
    let json = serde_json::json!({
      "trayIcon": true,
      "minimizeToTray": false,
      "keepGatewayOnClose": false,
    });
    // 唯一临时文件 + 原子替换，避免与网关并发写互相覆盖或产生半文件
    let nonce = SystemTime::now()
      .duration_since(SystemTime::UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    let seq = SETTINGS_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = path.with_file_name(format!(
      ".{SETTINGS_FILE}.{}.{nonce}.{seq}.tmp",
      std::process::id()
    ));
    if fs::write(&temp, serde_json::to_string_pretty(&json).unwrap_or_default()).is_ok() {
      let _ = fs::rename(&temp, path);
    }
    let _ = fs::remove_file(&temp);
  }
}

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

  fn is_running(&self) -> bool {
    if let Ok(mut holder) = self.child.lock() {
      if let Some(child) = holder.as_mut() {
        return matches!(child.try_wait(), Ok(None));
      }
    }
    false
  }

  /// 返回 true 表示本壳 spawn 的子进程已经退出（由 watcher 接管，避免与主动 stop 冲突）。
  fn reap_if_exited(&self) -> bool {
    if let Ok(mut holder) = self.child.lock() {
      if let Some(child) = holder.as_mut() {
        if matches!(child.try_wait(), Ok(Some(_))) {
          *holder = None;
          return true;
        }
      }
    }
    false
  }
}

impl Drop for ServerGuard {
  fn drop(&mut self) {
    self.stop();
  }
}

struct ShellState {
  base: PathBuf,
  root: Option<PathBuf>,
  log: Option<File>,
  guard: ServerGuard,
  settings: Mutex<DesktopSettings>,
  settings_mtime: Mutex<Option<SystemTime>>,
  gateway_url: Mutex<Url>,
  exiting: AtomicBool,
}

impl ShellState {
  fn settings_path(&self) -> PathBuf {
    self.base.join("data").join(SETTINGS_FILE)
  }

  fn current_settings(&self) -> DesktopSettings {
    *self.settings.lock().unwrap_or_else(|e| e.into_inner())
  }

  fn read_settings_if_changed(&self) -> Option<DesktopSettings> {
    let path = self.settings_path();
    let mtime = fs::metadata(&path).ok().and_then(|m| m.modified().ok());
    let mut last = self.settings_mtime.lock().unwrap_or_else(|e| e.into_inner());
    if mtime == *last {
      return None;
    }
    *last = mtime;
    let loaded = DesktopSettings::load(&path);
    *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = loaded;
    Some(loaded)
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
      .env("OP_DESKTOP_SHELL", "1")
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

fn start_local_server(
  root: &Path,
  data_dir: &Path,
  log: &Option<File>,
) -> Result<(Url, Child), String> {
  let port = choose_port().ok_or_else(|| "no-port".to_string())?;
  let mut child = spawn_local_server(root, data_dir, port, log)?;
  log_line(log, &format!("[shell] server port: {port}"));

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
  log_line(log, "[shell] server ready");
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

  match find_app_root() {
    None => {
      log_line(&log, "[shell] startup failed: missing-app");
      Startup {
        url: error_url("missing-app"),
        guard: None,
      }
    }
    Some(root) => {
      log_line(&log, &format!("[shell] app root: {}", root.display()));
      let data_dir = base.join("data");
      if let Err(err) = fs::create_dir_all(&data_dir) {
        log_line(&log, &format!("[shell] data-dir-failed: {err}"));
        return Startup {
          url: error_url("data-dir-failed"),
          guard: None,
        };
      }
      DesktopSettings::ensure_file(&data_dir.join(SETTINGS_FILE));
      match start_local_server(&root, &data_dir, &log) {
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
  }
}

fn error_url(reason: &str) -> WebviewUrl {
  WebviewUrl::App(PathBuf::from(format!("error.html?reason={reason}")))
}

/// 网关停止页「启动网关」按钮：重新拉起网关并返回新 URL。
#[tauri::command]
fn start_gateway(state: State<'_, Arc<ShellState>>) -> Result<String, String> {
  if state.guard.is_running() {
    return Ok(state.gateway_url.lock().unwrap_or_else(|e| e.into_inner()).to_string());
  }
  let root = state.root.clone().ok_or_else(|| "missing-app".to_string())?;
  let (url, child) = start_local_server(&root, &state.base.join("data"), &state.log)?;
  *state.guard.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
  *state.gateway_url.lock().unwrap_or_else(|e| e.into_inner()) = url.clone();
  log_line(&state.log, &format!("[shell] gateway restarted at {url}"));
  Ok(url.to_string())
}

fn show_main_window(app: &AppHandle) {
  if let Some(window) = app.get_webview_window("main") {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
  }
}

fn spawn_settings_watcher(state: Arc<ShellState>, tray: TrayIcon) {
  thread::spawn(move || {
    while !state.exiting.load(Ordering::Relaxed) {
      thread::sleep(Duration::from_millis(250));
      if let Some(loaded) = state.read_settings_if_changed() {
        log_line(
          &state.log,
          &format!(
            "[shell] settings changed: trayIcon={} minimizeToTray={} keepGatewayOnClose={}",
            loaded.tray_icon, loaded.minimize_to_tray, loaded.keep_gateway_on_close
          ),
        );
        let _ = tray.set_visible(loaded.tray_icon);
      }
    }
  });
}

fn spawn_gateway_watcher(app: &AppHandle, state: Arc<ShellState>) {
  let handle = app.clone();
  thread::spawn(move || {
    while !state.exiting.load(Ordering::Relaxed) {
      thread::sleep(Duration::from_millis(300));
      if state.guard.reap_if_exited() {
        log_line(&state.log, "[shell] gateway exited, showing stopped page");
        if let Some(window) = handle.get_webview_window("main") {
          if let Ok(url) = Url::parse(&format!("{APP_ORIGIN}gateway-stopped.html")) {
            let _ = window.navigate(url);
          }
        }
      }
    }
  });
}

pub fn run() {
  let startup = prepare();
  let base = app_data_root();
  let data_dir = base.join("data");
  let log = fs::create_dir_all(&base)
    .ok()
    .and_then(|_| OpenOptions::new().create(true).append(true).open(base.join("desktop-server.log")).ok());
  let root = find_app_root();
  let initial_url = match &startup.url {
    WebviewUrl::External(url) => url.clone(),
    _ => Url::parse("http://127.0.0.1:1/").unwrap(),
  };
  let settings_path = data_dir.join(SETTINGS_FILE);
  DesktopSettings::ensure_file(&settings_path);
  let initial_settings = DesktopSettings::load(&settings_path);
  let initial_mtime = fs::metadata(&settings_path).ok().and_then(|m| m.modified().ok());
  let state = Arc::new(ShellState {
    base,
    root,
    log,
    guard: ServerGuard {
      child: Mutex::new(startup.guard.map(|g| g.child.lock().unwrap().take()).unwrap_or(None)),
    },
    settings: Mutex::new(initial_settings),
    settings_mtime: Mutex::new(initial_mtime),
    gateway_url: Mutex::new(initial_url),
    exiting: AtomicBool::new(false),
  });
  let initial_tray_visible = initial_settings.tray_icon;

  let builder = tauri::Builder::default()
    .runtime(tauri_runtime_wry::Wry::default())
    .manage(Arc::clone(&state))
    .invoke_handler(tauri::generate_handler![start_gateway])
    .on_window_event(|window, event| {
      let state = window.state::<Arc<ShellState>>();
      let settings = state.current_settings();
      match event {
        WindowEvent::CloseRequested { api, .. } if settings.keep_gateway_on_close && settings.tray_icon => {
          api.prevent_close();
          let _ = window.hide();
        }
        WindowEvent::Resized(_) if settings.minimize_to_tray && settings.tray_icon => {
          if let Ok(true) = window.is_minimized() {
            let _ = window.unminimize();
            let _ = window.hide();
          }
        }
        _ => {}
      }
    })
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        show_main_window(tray.app_handle());
      }
    });

  let mut context = tauri::generate_context!();
  if let Some(window) = context.config_mut().app.windows.first_mut() {
    window.url = startup.url;
  }

  let app = builder
    .build(context)
    .expect("error while building OpenPrism desktop shell");

  let show_item = MenuItem::with_id(&app, "tray-show", "显示主窗口", true, None::<&str>)
    .expect("failed to build tray show menu item");
  let quit_item = MenuItem::with_id(&app, "tray-quit", "退出 OpenPrism", true, None::<&str>)
    .expect("failed to build tray quit menu item");
  let menu = Menu::with_items(&app, &[&show_item, &quit_item]).expect("failed to build tray menu");

  let tray = TrayIconBuilder::with_id("main-tray")
    .icon(tauri::include_image!("icons/icon.png"))
    .tooltip("OpenPrism")
    .menu(&menu)
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| match event.id().as_ref() {
      "tray-show" => show_main_window(app),
      "tray-quit" => app.exit(0),
      _ => {}
    })
    .build(&app)
    .expect("failed to build tray icon");
  let _ = tray.set_visible(initial_tray_visible);

  let watcher_state = Arc::clone(&state);
  let gateway_state = Arc::clone(&state);
  app.run(move |app_handle, event| {
    if let RunEvent::Ready = event {
      spawn_settings_watcher(Arc::clone(&watcher_state), tray.clone());
      spawn_gateway_watcher(app_handle, Arc::clone(&gateway_state));
    }
    if let RunEvent::Exit = event {
      state.exiting.store(true, Ordering::Relaxed);
      state.guard.stop();
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn desktop_settings_defaults_and_roundtrip() {
    let dir = std::env::temp_dir().join(format!("openprism-settings-test-{}", std::process::id()));
    let path = dir.join(SETTINGS_FILE);
    let _ = fs::remove_dir_all(&dir);
    DesktopSettings::ensure_file(&path);
    assert_eq!(DesktopSettings::load(&path), DesktopSettings::default());

    let json = serde_json::json!({
      "trayIcon": false,
      "minimizeToTray": true,
      "keepGatewayOnClose": true,
    });
    fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();
    assert_eq!(
      DesktopSettings::load(&path),
      DesktopSettings {
        tray_icon: false,
        minimize_to_tray: true,
        keep_gateway_on_close: true,
      }
    );
    fs::remove_dir_all(&dir).unwrap();
  }
}
