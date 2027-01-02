fn main() {
  tauri_build::try_build(
    tauri_build::Attributes::default()
      .app_manifest(tauri_build::AppManifest::new().commands(&["retry_startup"])),
  )
  .expect("failed to run tauri build script");
}
