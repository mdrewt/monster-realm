/// The commands the app defines. `build.rs` lists exactly these in its `AppManifest`, which is
/// what makes a command callable only from a window whose capability grants it; the invoke
/// handler registers exactly these.
pub const COMMANDS: &[&str] = &["open_world", "open_external", "save_file", "open_overlay"];
