use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=MAOBU_UPDATE_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=MAOBU_UPDATE_ENDPOINT");
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("manifest directory"));
    let source = manifest.join("generated/browser.json");
    println!("cargo:rerun-if-changed={}", source.display());
    println!(
        "cargo:rerun-if-changed={}",
        manifest.join("generated/VERSION.txt").display()
    );
    let windows = env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    let target = env::var("TARGET").unwrap_or_else(|_| {
        if windows {
            "x86_64-pc-windows-msvc".to_owned()
        } else {
            String::new()
        }
    });
    if !target.is_empty() {
        let suffix = if windows { ".exe" } else { "" };
        let sidecar = manifest.join(format!("binaries/aliasmode-sidecar-{target}{suffix}"));
        if sidecar.exists() {
            println!("cargo:rerun-if-changed={}", sidecar.display());
            if env::var("PROFILE").as_deref() == Ok("release") {
                const DEV_STUB_SIDECAR: &[u8] = b"MAOBU_DEV_STUB_SIDECAR";
                let is_dev_stub = fs::metadata(&sidecar)
                    .map(|meta| meta.len() == DEV_STUB_SIDECAR.len() as u64)
                    .unwrap_or(false)
                    && fs::read(&sidecar)
                        .map(|bytes| bytes.as_slice() == DEV_STUB_SIDECAR)
                        .unwrap_or(false);
                assert!(
                    !is_dev_stub,
                    "release build cannot ship the development sidecar stub at {}; run `bun run desktop:prepare` first",
                    sidecar.display()
                );
            }
        }
    }
    tauri_build::build();

    let metadata = fs::read_to_string(&source)
        .expect("generated browser metadata is missing; run `bun run desktop:prepare` first");
    let parsed: serde_json::Value =
        serde_json::from_str(&metadata).expect("valid generated browser metadata");
    // Build scripts run on the host, so the target comes from Cargo's environment.
    // Apple's linker signs arm64 programs by itself, but not x86_64 ones. Tauri signs the main
    // program before aliasmode-mcp, and codesign refuses to seal an app around unsigned code.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
    {
        println!("cargo:rustc-link-arg-bins=-Wl,-adhoc_codesign");
    }

    let firefox = parsed.get("firefox").and_then(|value| value.as_object());
    if firefox.is_none() {
        assert!(
            windows && parsed.get("firefox").is_some_and(|value| value.is_null()),
            "non-Windows bundles require verified Firefox metadata"
        );
        let out = PathBuf::from(env::var("OUT_DIR").expect("build output directory"));
        fs::write(out.join("browser.json"), metadata).expect("write embedded browser metadata");
        return;
    }
    let firefox = firefox.expect("validated Firefox metadata");
    for key in ["executable", "sha256", "archiveSha256", "version"] {
        assert!(
            firefox
                .get(key)
                .and_then(|value| value.as_str())
                .is_some_and(|value| !value.is_empty()),
            "Firefox metadata is missing {key}"
        );
    }
    assert_eq!(
        firefox.get("version").and_then(|value| value.as_str()),
        Some("156.0.1-beta.36"),
        "Firefox metadata must use the approved runtime version"
    );
    let firefox_executable = firefox
        .get("executable")
        .and_then(|value| value.as_str())
        .expect("Firefox metadata is missing executable");
    assert!(
        !firefox_executable.starts_with('/')
            && !firefox_executable.starts_with('\\')
            && !firefox_executable.contains(':')
            && firefox_executable
                .split(['/', '\\'])
                .all(|component| !component.is_empty() && component != "." && component != "..")
            && firefox_executable.split(['/', '\\']).next_back()
                == Some(if windows {
                    "aliasmode.exe"
                } else {
                    "aliasmode"
                }),
        "Firefox metadata executable path is unsafe"
    );
    for key in ["sha256", "archiveSha256"] {
        let sha256 = firefox
            .get(key)
            .and_then(|value| value.as_str())
            .expect("Firefox metadata is missing hash");
        assert!(
            sha256.len() == 64
                && sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && sha256.bytes().any(|byte| byte != b'0'),
            "Firefox metadata has an invalid {key}"
        );
    }

    let out = PathBuf::from(env::var("OUT_DIR").expect("build output directory"));
    fs::write(out.join("browser.json"), metadata).expect("write embedded browser metadata");
}
