fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_SIGNING_PRIVATE_KEY");
    println!("cargo:rustc-check-cfg=cfg(jarvis_updater)");
    let signing = std::env::var("TAURI_SIGNING_PRIVATE_KEY").unwrap_or_default();
    if !signing.trim().is_empty() {
        println!("cargo:rustc-cfg=jarvis_updater");
    }
    tauri_build::build()
}
