fn main() {
  tauri_build::try_build(
    tauri_build::Attributes::default()
      .app_manifest(tauri_build::AppManifest::new().commands(&["start_gateway"])),
  )
  .expect("failed to run tauri build script");
}
