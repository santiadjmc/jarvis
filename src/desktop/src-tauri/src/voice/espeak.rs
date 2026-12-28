use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const SHARED_DIR: &str = ".espeak-ng-data";
const MODEL_DIR: &str = "espeak-ng-data";

pub fn shared_path(root: &Path) -> PathBuf {
    root.join(SHARED_DIR)
}

pub fn shared(root: &Path, model: &Path) -> Result<PathBuf, String> {
    let source = model.join(MODEL_DIR);
    let target = shared_path(root);
    if source.is_dir() {
        merge(&source, &target)
            .map_err(|error| format!("could not prepare the pronunciation data: {error}"))?;
    }
    if target.is_dir() {
        Ok(target)
    } else {
        Err("the voice is missing its pronunciation data".into())
    }
}

fn merge(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let to = target.join(entry.file_name());
        if kind.is_dir() {
            merge(&entry.path(), &to)?;
        } else if kind.is_file() && !to.exists() {
            let partial = to.with_extension("partial");
            fs::copy(entry.path(), &partial)?;
            fs::rename(&partial, &to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-espeak-{name}-{}-{}",
            std::process::id(),
            fastrand::u32(..)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn model(root: &Path, id: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = root.join(id);
        for (name, body) in files {
            let path = dir.join(MODEL_DIR).join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
        dir
    }

    #[test]
    fn every_model_gets_the_same_data_folder_outside_its_own_directory() {
        let root = temp("same");
        let first = model(&root, "kokoro-en-fp32", &[("en_dict", "en")]);
        let second = model(
            &root,
            "kokoro-multi-fp32",
            &[("en_dict", "en"), ("es_dict", "es")],
        );
        let one = shared(&root, &first).unwrap();
        let two = shared(&root, &second).unwrap();
        assert_eq!(one, two);
        assert_eq!(one, shared_path(&root));
        assert!(!one.starts_with(&first) && !one.starts_with(&second));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn the_data_of_every_model_is_merged_without_overwriting() {
        let root = temp("merge");
        let first = model(&root, "a", &[("en_dict", "from a"), ("voices/en", "v")]);
        let second = model(&root, "b", &[("en_dict", "from b"), ("es_dict", "es")]);
        let data = shared(&root, &first).unwrap();
        shared(&root, &second).unwrap();
        assert_eq!(fs::read_to_string(data.join("en_dict")).unwrap(), "from a");
        assert_eq!(fs::read_to_string(data.join("es_dict")).unwrap(), "es");
        assert!(data.join("voices/en").is_file());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn removing_a_model_does_not_break_the_data_an_engine_already_uses() {
        let root = temp("remove");
        let old = model(&root, "kokoro-en-fp32", &[("en_dict", "en")]);
        let data = shared(&root, &old).unwrap();
        let store = crate::voice::models::ModelStore::new(root.clone(), reqwest::Client::new());
        fs::write(old.join(".ready"), "").unwrap();
        store.remove("kokoro-en-fp32").unwrap();
        assert!(!old.exists());
        assert_eq!(fs::read_to_string(data.join("en_dict")).unwrap(), "en");
        let next = model(&root, "kokoro-multi-fp32", &[("es_dict", "es")]);
        assert_eq!(shared(&root, &next).unwrap(), data);
        assert!(data.join("en_dict").is_file() && data.join("es_dict").is_file());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_model_without_pronunciation_data_is_reported() {
        let root = temp("none");
        let bare = root.join("bare");
        fs::create_dir_all(&bare).unwrap();
        assert!(shared(&root, &bare).is_err());
        let loaded = model(&root, "loaded", &[("x", "1")]);
        shared(&root, &loaded).unwrap();
        assert!(shared(&root, &bare).is_ok());
        fs::remove_dir_all(root).ok();
    }
}
