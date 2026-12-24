use std::collections::HashMap;
use std::process::Command;

const APPIMAGE_VARS: [&str; 4] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];
const SEPARATED: [&str; 12] = [
    "PATH",
    "LD_LIBRARY_PATH",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "PYTHONPATH",
    "PYTHONHOME",
    "GST_PLUGIN_PATH",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_SCANNER",
    "GTK_PATH",
    "GIO_EXTRA_MODULES",
    "QT_PLUGIN_PATH",
];

#[derive(Debug, Default, PartialEq)]
pub struct EnvPatch {
    pub set: Vec<(String, String)>,
    pub remove: Vec<String>,
}

fn under(value: &str, appdir: &str) -> bool {
    let root = appdir.trim_end_matches('/');
    !root.is_empty()
        && (value == root
            || value
                .strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/')))
}

pub fn patch_for(vars: &HashMap<String, String>) -> EnvPatch {
    let mut patch = EnvPatch::default();
    let appdir = vars.get("APPDIR").filter(|v| !v.is_empty());
    let in_appimage = appdir.is_some() || vars.contains_key("APPIMAGE");
    if !in_appimage {
        return patch;
    }
    let mut names: Vec<&String> = vars.keys().collect();
    names.sort();
    for name in names {
        if name.ends_with("_ORIG") || APPIMAGE_VARS.contains(&name.as_str()) {
            continue;
        }
        let original = vars.get(&format!("{name}_ORIG"));
        if let Some(original) = original {
            if original.is_empty() {
                patch.remove.push(name.clone());
            } else {
                patch.set.push((name.clone(), original.clone()));
            }
            continue;
        }
        let Some(appdir) = appdir else {
            continue;
        };
        let value = &vars[name];
        if SEPARATED.contains(&name.as_str()) || value.contains(':') {
            let parts: Vec<&str> = value.split(':').collect();
            let kept: Vec<&str> = parts
                .iter()
                .copied()
                .filter(|part| !under(part, appdir))
                .collect();
            if kept.len() == parts.len() {
                continue;
            }
            if kept.is_empty() {
                patch.remove.push(name.clone());
            } else {
                patch.set.push((name.clone(), kept.join(":")));
            }
        } else if under(value, appdir) {
            patch.remove.push(name.clone());
        }
    }
    for name in APPIMAGE_VARS {
        if vars.contains_key(name) {
            patch.remove.push(name.to_string());
        }
    }
    patch
}

pub fn current_patch() -> EnvPatch {
    let vars: HashMap<String, String> = std::env::vars().collect();
    patch_for(&vars)
}

pub fn apply(command: &mut Command) {
    let patch = current_patch();
    for name in &patch.remove {
        command.env_remove(name);
    }
    for (name, value) in &patch.set {
        command.env(name, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(items: &[(&str, &str)]) -> HashMap<String, String> {
        items
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn leaves_a_normal_session_alone() {
        let patch = patch_for(&vars(&[
            ("LD_LIBRARY_PATH", "/opt/lib"),
            ("PATH", "/usr/bin"),
        ]));
        assert_eq!(patch, EnvPatch::default());
    }

    #[test]
    fn strips_appimage_entries_from_path_lists() {
        let patch = patch_for(&vars(&[
            ("APPDIR", "/tmp/.mount_Jarvis1"),
            ("APPIMAGE", "/home/me/Jarvis.AppImage"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_Jarvis1/usr/lib:/tmp/.mount_Jarvis1/usr/lib64:/opt/lib",
            ),
            (
                "XDG_DATA_DIRS",
                "/tmp/.mount_Jarvis1/usr/share:/usr/local/share:/usr/share",
            ),
            ("PATH", "/tmp/.mount_Jarvis1/usr/bin:/usr/bin"),
        ]));
        assert!(patch
            .set
            .contains(&("LD_LIBRARY_PATH".to_string(), "/opt/lib".to_string())));
        assert!(patch.set.contains(&(
            "XDG_DATA_DIRS".to_string(),
            "/usr/local/share:/usr/share".to_string()
        )));
        assert!(patch
            .set
            .contains(&("PATH".to_string(), "/usr/bin".to_string())));
    }

    #[test]
    fn drops_variables_that_only_point_into_the_image() {
        let patch = patch_for(&vars(&[
            ("APPDIR", "/tmp/.mount_Jarvis1"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_Jarvis1/usr/lib"),
            ("GTK_EXE_PREFIX", "/tmp/.mount_Jarvis1/usr"),
            (
                "GIO_EXTRA_MODULES",
                "/tmp/.mount_Jarvis1/usr/lib/gio/modules",
            ),
            (
                "GDK_PIXBUF_MODULE_FILE",
                "/tmp/.mount_Jarvis1/usr/lib/loaders.cache",
            ),
            ("PYTHONPATH", "/tmp/.mount_Jarvis1/usr/lib/python3"),
            (
                "GST_PLUGIN_SCANNER",
                "/tmp/.mount_Jarvis1/usr/libexec/scanner",
            ),
            ("HOME", "/home/me"),
            ("LANG", "en_US.UTF-8"),
        ]));
        for name in [
            "LD_LIBRARY_PATH",
            "GTK_EXE_PREFIX",
            "GIO_EXTRA_MODULES",
            "GDK_PIXBUF_MODULE_FILE",
            "PYTHONPATH",
            "GST_PLUGIN_SCANNER",
            "APPDIR",
        ] {
            assert!(patch.remove.contains(&name.to_string()), "{name}");
        }
        assert!(!patch.remove.contains(&"HOME".to_string()));
        assert!(patch.set.is_empty());
    }

    #[test]
    fn restores_values_the_runtime_saved() {
        let patch = patch_for(&vars(&[
            ("APPDIR", "/tmp/.mount_Jarvis1"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_Jarvis1/usr/lib:/opt/lib"),
            ("LD_LIBRARY_PATH_ORIG", "/opt/lib"),
            ("GST_PLUGIN_PATH", "/tmp/.mount_Jarvis1/usr/lib/gst"),
            ("GST_PLUGIN_PATH_ORIG", ""),
        ]));
        assert!(patch
            .set
            .contains(&("LD_LIBRARY_PATH".to_string(), "/opt/lib".to_string())));
        assert!(patch.remove.contains(&"GST_PLUGIN_PATH".to_string()));
    }

    #[test]
    fn does_not_confuse_sibling_directories() {
        let patch = patch_for(&vars(&[
            ("APPDIR", "/tmp/.mount_Jarvis1"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_Jarvis10/usr/lib"),
        ]));
        assert!(!patch.remove.contains(&"LD_LIBRARY_PATH".to_string()));
        assert!(patch.set.is_empty());
    }

    #[test]
    fn apply_updates_the_command_environment() {
        let mut command = Command::new("true");
        command.env("KEEP", "1");
        apply(&mut command);
        assert!(command.get_envs().any(|(k, v)| k == "KEEP" && v.is_some()));
    }
}
