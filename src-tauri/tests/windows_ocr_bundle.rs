#![cfg(feature = "desktop")]

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri_utils::resources::ResourcePaths;

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn windows_ocr_resource_mapping_preserves_engine_and_model_paths() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
    let configured = config["bundle"]["resources"].as_object().unwrap();
    let (source, destination) = configured
        .iter()
        .find(|(source, _)| source.starts_with("binaries/windows-ocr"))
        .expect("Windows OCR 目录必须进入随包资源");
    assert_eq!(
        destination.as_str().unwrap().trim_end_matches('/'),
        "windows-ocr"
    );

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let fixture = Fixture(std::env::temp_dir().join(format!(
        "lexhalo-ocr-bundle-{}-{unique}",
        std::process::id()
    )));
    let engine = fixture.0.join("binaries/windows-ocr");
    fs::create_dir_all(engine.join("tessdata")).unwrap();
    for file in [
        "tesseract.exe",
        "libtesseract.dll",
        "tessdata/eng.traineddata",
    ] {
        fs::write(engine.join(file), b"resource fixture").unwrap();
    }

    let mapping = HashMap::from([(
        format!(
            "{}{}",
            engine.display(),
            source.strip_prefix("binaries/windows-ocr").unwrap()
        ),
        destination.as_str().unwrap().to_string(),
    )]);
    let targets: BTreeSet<PathBuf> = ResourcePaths::from_map(&mapping, true)
        .iter()
        .map(|resource| resource.unwrap().target().to_path_buf())
        .collect();
    let expected = BTreeSet::from([
        PathBuf::from("windows-ocr/tesseract.exe"),
        PathBuf::from("windows-ocr/libtesseract.dll"),
        PathBuf::from("windows-ocr/tessdata/eng.traineddata"),
    ]);
    assert_eq!(targets, expected);
}
