//! The Tauri app's configuration, read as the build reads it: what each window may call, what the
//! page can reach, the bridge scripts' globals and the packages the build produces.

use std::collections::BTreeSet;
use std::path::PathBuf;

use monster_realm_desktop::{COMMANDS, GAME_LABEL, LAUNCHER_LABEL};
use serde_json::{json, Value};

fn crate_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn read(relative: &str) -> String {
    let path = crate_dir().join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

fn read_json(relative: &str) -> Value {
    serde_json::from_str(&read(relative)).unwrap_or_else(|e| panic!("{relative} is not JSON: {e}"))
}

/// The permission an app command is granted by: `a_b` is `allow-a-b`.
fn permission_of(command: &str) -> String {
    format!("allow-{}", command.replace('_', "-"))
}

/// A capability's permissions, each a plain string.
fn permissions(capability: &Value, file: &str) -> Vec<String> {
    capability["permissions"]
        .as_array()
        .unwrap_or_else(|| panic!("{file} has no permissions array"))
        .iter()
        .map(|p| {
            p.as_str()
                .unwrap_or_else(|| {
                    panic!("{file} has a permission that is not a plain string: {p}")
                })
                .to_owned()
        })
        .collect()
}

/// A capability that names neither a remote origin, a webview nor a platform, and stays local.
fn assert_local_only(capability: &Value, file: &str) {
    for key in ["remote", "webviews", "platforms"] {
        assert!(capability.get(key).is_none(), "{file} has a {key:?} key");
    }
    assert_ne!(
        capability.get("local"),
        Some(&Value::Bool(false)),
        "{file} sets local to false"
    );
}

/// The value of `export const NAME = '…';` in a TypeScript file.
fn ts_const(relative: &str, name: &str) -> String {
    let prefix = format!("export const {name} = '");
    read(relative)
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix(prefix.as_str())?
                .strip_suffix("';")
        })
        .map(str::to_owned)
        .unwrap_or_else(|| panic!("{relative} has no line `export const {name} = '…';`"))
}

/// Every identifier in `text` that starts with `__MR_`.
fn mr_names(text: &str) -> BTreeSet<String> {
    text.match_indices("__MR_")
        .map(|(at, _)| {
            text[at..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect::<String>()
        })
        .collect()
}

#[test]
fn lpw_45_2_capabilities_are_the_two_window_files() {
    let dir = crate_dir().join("capabilities");
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("cannot list {}: {e}", dir.display()))
        .map(|entry| {
            entry
                .expect("a capabilities entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    assert_eq!(names, vec!["game.json", "launcher.json"]);
}

/// The game window may call openExternal and saveFile, and nothing else.
#[test]
fn lpw_45_2_game_capability_grants_its_two_commands() {
    let file = "capabilities/game.json";
    let capability = read_json(file);
    assert_eq!(GAME_LABEL, "game");
    assert_eq!(capability["windows"], json!([GAME_LABEL]), "{file} windows");
    assert_eq!(
        permissions(&capability, file),
        vec!["allow-open-external", "allow-save-file"],
        "{file} permissions"
    );
    assert_local_only(&capability, file);
}

/// The launcher window may call openWorld, and nothing else.
#[test]
fn lpw_45_2_launcher_capability_grants_open_world_only() {
    let file = "capabilities/launcher.json";
    let capability = read_json(file);
    assert_eq!(LAUNCHER_LABEL, "launcher");
    assert_eq!(
        capability["windows"],
        json!([LAUNCHER_LABEL]),
        "{file} windows"
    );
    assert_eq!(
        permissions(&capability, file),
        vec!["allow-open-world"],
        "{file} permissions"
    );
    assert_local_only(&capability, file);
}

/// Each command is granted to exactly one window, and no permission reaches past the commands.
#[test]
fn lpw_45_2_capabilities_grant_only_the_commands() {
    let files = ["capabilities/game.json", "capabilities/launcher.json"];
    let granted: Vec<Vec<String>> = files
        .iter()
        .map(|file| permissions(&read_json(file), file))
        .collect();
    for command in COMMANDS {
        let permission = permission_of(command);
        let holders = granted.iter().filter(|g| g.contains(&permission)).count();
        assert_eq!(
            holders, 1,
            "{permission} is granted by {holders} capability file(s)"
        );
    }
    let allowed: BTreeSet<String> = COMMANDS.iter().map(|c| permission_of(c)).collect();
    for (file, list) in files.iter().zip(&granted) {
        for permission in list {
            assert!(
                allowed.contains(permission),
                "{file} grants {permission}, which is no app command"
            );
        }
    }
}

/// The page gets no Tauri global, no window from the config, no asset directory and no plugin.
#[test]
fn lpw_45_2_tauri_conf_exposes_nothing_but_the_capabilities() {
    let conf = read_json("tauri.conf.json");
    assert_eq!(
        conf["app"]["withGlobalTauri"],
        Value::Bool(false),
        "app.withGlobalTauri"
    );
    assert_eq!(conf["app"]["windows"], json!([]), "app.windows");
    assert_eq!(
        conf["app"]["security"]["capabilities"],
        json!(["game", "launcher"]),
        "app.security.capabilities"
    );
    let plugins_empty = match conf.get("plugins") {
        None | Some(Value::Null) => true,
        Some(Value::Object(map)) => map.is_empty(),
        Some(_) => false,
    };
    assert!(plugins_empty, "plugins has content: {}", conf["plugins"]);
    for key in ["frontendDist", "devUrl"] {
        assert!(conf["build"].get(key).is_none(), "build.{key} is set");
    }
}

/// build.rs declares the commands in its AppManifest.
#[test]
fn lpw_45_2_build_script_declares_the_commands() {
    let build = read("build.rs");
    assert!(
        build.contains("AppManifest"),
        "build.rs names no AppManifest"
    );
    assert!(build.contains("COMMANDS"), "build.rs does not use COMMANDS");
}

/// The invoke handler registers exactly the commands.
#[test]
fn lpw_45_2_invoke_handler_registers_exactly_the_commands() {
    let main = read("src/main.rs");
    let start = main
        .find("generate_handler![")
        .expect("src/main.rs has no generate_handler![")
        + "generate_handler![".len();
    let end = main[start..]
        .find(']')
        .expect("generate_handler![ is not closed")
        + start;
    let mut registered: Vec<&str> = main[start..end]
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.rsplit("::").next().unwrap_or(name).trim())
        .collect();
    registered.sort_unstable();
    let mut expected: Vec<&str> = COMMANDS.to_vec();
    expected.sort_unstable();
    assert_eq!(registered, expected);
}

/// The game bridge script defines the client's shell host global.
#[test]
fn lpw_45_1_game_script_names_the_shell_host_global() {
    let global = ts_const(
        "../../../client/src/platform/shellHost.ts",
        "SHELL_HOST_GLOBAL",
    );
    let script = read("scripts/game.js");
    assert!(
        script.contains(&global),
        "scripts/game.js does not name {global}"
    );
}

/// The launcher bridge script defines the launcher's bridge global.
#[test]
fn lpw_45_1_launcher_script_names_the_launcher_bridge_global() {
    let global = ts_const("../../launcher/src/bridge.ts", "LAUNCHER_BRIDGE_GLOBAL");
    let script = read("scripts/launcher.js");
    assert!(
        script.contains(&global),
        "scripts/launcher.js does not name {global}"
    );
}

/// The document script defines the global the client reads the shell document from.
#[test]
fn lpw_45_1_document_script_names_the_shell_config_global() {
    let global = ts_const(
        "../../../client/src/net/shellDocument.ts",
        "SHELL_CONFIG_GLOBAL",
    );
    let script = shell_core::document_script("{}");
    assert!(
        script.contains(&global),
        "the document script does not name {global}"
    );
}

/// The bridge scripts reach Tauri only through __TAURI_INTERNALS__.
#[test]
fn lpw_45_1_bridge_scripts_use_only_tauri_internals() {
    for file in ["scripts/game.js", "scripts/launcher.js"] {
        let script = read(file);
        for (at, _) in script.match_indices("__TAURI") {
            assert!(
                script[at..].starts_with("__TAURI_INTERNALS__"),
                "{file} names {:?}",
                script[at..].chars().take(24).collect::<String>()
            );
        }
    }
}

/// The game bridge script names no __MR_ global but the shell host's.
#[test]
fn lpw_45_1_game_script_names_no_other_mr_global() {
    let global = ts_const(
        "../../../client/src/platform/shellHost.ts",
        "SHELL_HOST_GLOBAL",
    );
    let names = mr_names(&read("scripts/game.js"));
    let expected: BTreeSet<String> = std::iter::once(global).collect();
    assert_eq!(names, expected, "scripts/game.js");
}

/// The build makes a Linux, a Windows and a macOS package, with every icon it names.
#[test]
fn lpw_45_3_bundle_builds_a_package_per_platform() {
    let conf = read_json("tauri.conf.json");
    assert_eq!(conf["bundle"]["active"], Value::Bool(true), "bundle.active");
    let targets = conf["bundle"]["targets"].as_array().unwrap_or_else(|| {
        panic!(
            "bundle.targets is not an array: {}",
            conf["bundle"]["targets"]
        )
    });
    for target in ["deb", "nsis", "dmg"] {
        assert!(
            targets.contains(&json!(target)),
            "bundle.targets {targets:?} lacks {target}"
        );
    }
    let identifier = conf["identifier"].as_str().unwrap_or_default();
    assert!(!identifier.is_empty(), "identifier is missing or empty");
    let icons = conf["bundle"]["icon"]
        .as_array()
        .unwrap_or_else(|| panic!("bundle.icon is not an array: {}", conf["bundle"]["icon"]));
    for icon in icons {
        let path = icon
            .as_str()
            .unwrap_or_else(|| panic!("bundle.icon entry {icon} is not text"));
        assert!(
            crate_dir().join(path).is_file(),
            "icon {path} does not exist"
        );
    }
}

/// Whether a workflow line starts another job: two spaces, then a key ending in `:`.
fn starts_a_job(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("  ") else {
        return false;
    };
    let first = rest.chars().next();
    first.is_some_and(|c| c != ' ' && c != '#') && line.trim_end().ends_with(':')
}

/// CI packages the app on Linux, Windows and macOS.
#[test]
fn lpw_45_3_ci_packages_on_three_platforms() {
    let workflow = read("../../../.github/workflows/ci.yml");
    let lines: Vec<&str> = workflow.lines().collect();
    let start = lines
        .iter()
        .position(|line| line.trim_end() == "  tauri-package:")
        .expect("ci.yml has no tauri-package job");
    let end = lines[start + 1..]
        .iter()
        .position(|line| starts_a_job(line))
        .map_or(lines.len(), |i| start + 1 + i);
    let job = lines[start..end].join("\n");
    for needed in [
        "ubuntu-latest",
        "windows-latest",
        "macos-latest",
        "tauri build",
    ] {
        assert!(
            job.contains(needed),
            "the tauri-package job lacks {needed:?}:\n{job}"
        );
    }
}
