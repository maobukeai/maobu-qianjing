use crate::credentials::{self, CredentialOrigin};
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDiagnosticProbe {
    pub platform: String,
    pub arch: String,
    pub os_name: String,
    pub os_version: Option<String>,
    pub os_build: Option<u32>,
    pub webview2_version: Option<String>,
    pub webview2_channel: Option<String>,
    pub webview2_available: bool,
    pub logical_cpus: usize,
    pub backdrop_kind: String,
    pub monitor_count: usize,
}

pub(crate) fn detect_logical_cpus() -> usize {
    std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1)
}

#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn sanitize_os_version(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'').trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return None;
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(trimmed.to_owned())
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_linux_os_release_pretty_name(content: &str) -> Option<String> {
    for line in content.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("PRETTY_NAME=") {
            if let Some(parsed) = sanitize_os_version(value) {
                return Some(parsed);
            }
        }
    }
    None
}

pub(crate) fn is_valid_webview2_version(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "0.0.0.0" || trimmed.len() > 64 {
        return false;
    }
    trimmed.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && trimmed.split('.').all(|segment| !segment.is_empty())
}

pub(crate) fn format_windows_os_name(product_name: Option<&str>, build: Option<u32>) -> String {
    match build {
        Some(b) if b >= 22000 => "Windows 11".to_owned(),
        Some(b) if b >= 10240 => "Windows 10".to_owned(),
        _ => product_name
            .map(str::trim)
            .filter(|name| !name.is_empty() && name.len() <= 96)
            .map(str::to_owned)
            .unwrap_or_else(|| "Windows".to_owned()),
    }
}

pub(crate) fn format_windows_os_version(
    display_version: Option<&str>,
    build: Option<u32>,
    ubr: Option<u32>,
) -> Option<String> {
    let release = display_version
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 32);
    let build_label = match (build, ubr) {
        (Some(b), Some(u)) => Some(format!("Build {b}.{u}")),
        (Some(b), None) => Some(format!("Build {b}")),
        (None, _) => None,
    };
    match (release, build_label) {
        (Some(rel), Some(bld)) => Some(format!("{rel} ({bld})")),
        (Some(rel), None) => Some(rel.to_owned()),
        (None, Some(bld)) => Some(bld),
        (None, None) => None,
    }
}

#[cfg(windows)]
mod win32 {
    use super::{
        format_windows_os_name, format_windows_os_version, is_valid_webview2_version,
        SystemDiagnosticProbe,
    };
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{
                RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
                HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, REG_DWORD, REG_SZ, REG_VALUE_TYPE,
            },
        },
    };

    const MAX_REG_SZ_BYTES: u32 = 512;

    fn read_reg_sz(root: HKEY, subkey: PCWSTR, value_name: PCWSTR) -> Option<String> {
        let mut key = HKEY::default();
        let opened = unsafe { RegOpenKeyExW(root, subkey, None, KEY_QUERY_VALUE, &mut key) };
        if opened != ERROR_SUCCESS {
            return None;
        }
        let mut kind = REG_VALUE_TYPE(0);
        let mut size = 0u32;
        let query_len = unsafe {
            RegQueryValueExW(
                key,
                value_name,
                None,
                Some(&mut kind),
                None,
                Some(&mut size),
            )
        };
        if query_len != ERROR_SUCCESS || kind != REG_SZ || size == 0 || size > MAX_REG_SZ_BYTES {
            unsafe {
                let _ = RegCloseKey(key);
            }
            return None;
        }
        let mut bytes = vec![0u8; size as usize];
        let query = unsafe {
            RegQueryValueExW(
                key,
                value_name,
                None,
                Some(&mut kind),
                Some(bytes.as_mut_ptr()),
                Some(&mut size),
            )
        };
        unsafe {
            let _ = RegCloseKey(key);
        }
        if query != ERROR_SUCCESS || kind != REG_SZ {
            return None;
        }
        let units: Vec<u16> = bytes[..size as usize]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .take_while(|&unit| unit != 0)
            .collect();
        String::from_utf16(&units)
            .ok()
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty())
    }

    fn read_reg_dword(root: HKEY, subkey: PCWSTR, value_name: PCWSTR) -> Option<u32> {
        let mut key = HKEY::default();
        let opened = unsafe { RegOpenKeyExW(root, subkey, None, KEY_QUERY_VALUE, &mut key) };
        if opened != ERROR_SUCCESS {
            return None;
        }
        let mut kind = REG_VALUE_TYPE(0);
        let mut data = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let query = unsafe {
            RegQueryValueExW(
                key,
                value_name,
                None,
                Some(&mut kind),
                Some(&mut data as *mut u32 as *mut u8),
                Some(&mut size),
            )
        };
        unsafe {
            let _ = RegCloseKey(key);
        }
        if query == ERROR_SUCCESS && kind == REG_DWORD {
            Some(data)
        } else {
            None
        }
    }

    fn read_webview2_version() -> Option<(String, &'static str)> {
        let candidates: [(HKEY, PCWSTR, &'static str); 3] = [
            (
                HKEY_LOCAL_MACHINE,
                w!(
                    r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
                ),
                "machine-wow64",
            ),
            (
                HKEY_LOCAL_MACHINE,
                w!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
                "machine",
            ),
            (
                HKEY_CURRENT_USER,
                w!(r"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
                "user",
            ),
        ];
        for (root, subkey, channel) in candidates {
            if let Some(version) = read_reg_sz(root, subkey, w!("pv")) {
                if is_valid_webview2_version(&version) {
                    return Some((version, channel));
                }
            }
        }
        None
    }

    pub(crate) fn detect_monitor_count() -> usize {
        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CMONITORS};
        let count = unsafe { GetSystemMetrics(SM_CMONITORS) };
        usize::try_from(count).ok().filter(|&n| n > 0).unwrap_or(1)
    }

    pub(crate) fn collect(backdrop_kind: String, monitor_count: usize) -> SystemDiagnosticProbe {
        let nt_key = w!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
        let product_name = read_reg_sz(HKEY_LOCAL_MACHINE, nt_key, w!("ProductName"));
        let display_version = read_reg_sz(HKEY_LOCAL_MACHINE, nt_key, w!("DisplayVersion"))
            .or_else(|| read_reg_sz(HKEY_LOCAL_MACHINE, nt_key, w!("ReleaseId")));
        let os_build = read_reg_sz(HKEY_LOCAL_MACHINE, nt_key, w!("CurrentBuildNumber"))
            .and_then(|raw| raw.parse::<u32>().ok());
        let ubr = read_reg_dword(HKEY_LOCAL_MACHINE, nt_key, w!("UBR"));

        let os_name = format_windows_os_name(product_name.as_deref(), os_build);
        let os_version = format_windows_os_version(display_version.as_deref(), os_build, ubr);
        let webview2 = read_webview2_version();

        SystemDiagnosticProbe {
            platform: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            os_name,
            os_version,
            os_build,
            webview2_available: webview2.is_some(),
            webview2_version: webview2.as_ref().map(|(v, _)| v.clone()),
            webview2_channel: webview2.map(|(_, ch)| ch.to_owned()),
            logical_cpus: super::detect_logical_cpus(),
            backdrop_kind,
            monitor_count: monitor_count.max(1),
        }
    }
}

#[cfg(not(windows))]
fn read_non_windows_os_version() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let raw = String::from_utf8(output.stdout).ok()?;
        return sanitize_os_version(&raw);
    }
    #[cfg(target_os = "linux")]
    {
        use std::io::Read;
        let file = std::fs::File::open("/etc/os-release").ok()?;
        let mut content = String::new();
        file.take(16 * 1024).read_to_string(&mut content).ok()?;
        return parse_linux_os_release_pretty_name(&content);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

fn detect_monitor_count() -> usize {
    #[cfg(windows)]
    {
        win32::detect_monitor_count()
    }
    #[cfg(not(windows))]
    {
        1
    }
}

pub(crate) fn collect_system_diagnostic_probe_with_context(
    backdrop_kind: String,
    monitor_count: usize,
) -> SystemDiagnosticProbe {
    #[cfg(windows)]
    {
        win32::collect(backdrop_kind, monitor_count)
    }
    #[cfg(not(windows))]
    {
        let os_name = match std::env::consts::OS {
            "macos" => "macOS",
            "linux" => "Linux",
            other => other,
        };
        SystemDiagnosticProbe {
            platform: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            os_name: os_name.to_owned(),
            os_version: read_non_windows_os_version(),
            os_build: None,
            webview2_version: None,
            webview2_channel: None,
            webview2_available: false,
            logical_cpus: detect_logical_cpus(),
            backdrop_kind,
            monitor_count: monitor_count.max(1),
        }
    }
}

#[cfg(test)]
pub(crate) fn collect_system_diagnostic_probe() -> SystemDiagnosticProbe {
    let backdrop_kind = crate::window_backdrop::probe_windows_backdrop(false)
        .as_str()
        .to_owned();
    let monitor_count = detect_monitor_count();
    collect_system_diagnostic_probe_with_context(backdrop_kind, monitor_count)
}

#[tauri::command]
pub fn system_diagnostic_probe(
    window: tauri::WebviewWindow,
    origin: tauri::State<'_, CredentialOrigin>,
) -> Result<SystemDiagnosticProbe, String> {
    use tauri::Manager;
    credentials::authorize(&window, &origin)?;
    let backdrop_kind = window
        .app_handle()
        .try_state::<crate::window_backdrop::BackdropKind>()
        .map(|kind| kind.as_str().to_owned())
        .unwrap_or_else(|| {
            crate::window_backdrop::probe_windows_backdrop(false)
                .as_str()
                .to_owned()
        });
    let monitor_count = window
        .available_monitors()
        .map(|monitors| monitors.len())
        .ok()
        .filter(|&count| count > 0)
        .unwrap_or_else(detect_monitor_count);
    Ok(collect_system_diagnostic_probe_with_context(
        backdrop_kind,
        monitor_count,
    ))
}

#[cfg(test)]
mod tests {
    use super::{
        collect_system_diagnostic_probe, collect_system_diagnostic_probe_with_context,
        format_windows_os_name, format_windows_os_version, is_valid_webview2_version,
        parse_linux_os_release_pretty_name, sanitize_os_version,
    };

    #[test]
    fn validates_webview2_pv_versions() {
        assert!(is_valid_webview2_version("130.0.2849.68"));
        assert!(is_valid_webview2_version("128.0.2739.79"));
        assert!(!is_valid_webview2_version(""));
        assert!(!is_valid_webview2_version("0.0.0.0"));
        assert!(!is_valid_webview2_version("130.0..1"));
        assert!(!is_valid_webview2_version("130.0.0.1-evil"));
    }

    #[test]
    fn formats_windows_os_name_and_version_cleanly() {
        assert_eq!(
            format_windows_os_name(Some("Windows 10 Pro"), Some(22631)),
            "Windows 11"
        );
        assert_eq!(
            format_windows_os_name(Some("Windows 10 Pro"), Some(19045)),
            "Windows 10"
        );
        assert_eq!(
            format_windows_os_name(Some("Windows Server"), Some(9600)),
            "Windows Server"
        );
        assert_eq!(
            format_windows_os_version(Some("23H2"), Some(22631), Some(4317)),
            Some("23H2 (Build 22631.4317)".to_owned())
        );
        assert_eq!(
            format_windows_os_version(None, Some(19045), None),
            Some("Build 19045".to_owned())
        );
    }

    #[test]
    fn parses_non_windows_os_version_strings_safely() {
        assert_eq!(sanitize_os_version("15.3.1\n"), Some("15.3.1".to_owned()));
        assert_eq!(sanitize_os_version(""), None);
        assert_eq!(sanitize_os_version("bad\u{0000}value"), None);

        let os_release =
            "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.2 LTS\"\nVERSION_ID=\"24.04\"\n";
        assert_eq!(
            parse_linux_os_release_pretty_name(os_release),
            Some("Ubuntu 24.04.2 LTS".to_owned())
        );
        assert_eq!(parse_linux_os_release_pretty_name("NAME=Alpine\n"), None);
    }

    #[test]
    fn probe_collects_host_metadata_and_serializes_expected_camel_case_fields() {
        let probe = collect_system_diagnostic_probe();
        assert_eq!(probe.platform, std::env::consts::OS);
        assert_eq!(probe.arch, std::env::consts::ARCH);
        assert!(!probe.os_name.is_empty());
        assert!(probe.logical_cpus >= 1);
        assert!(probe.monitor_count >= 1);
        assert!(matches!(
            probe.backdrop_kind.as_str(),
            "mica-alt" | "mica" | "none"
        ));

        let custom = collect_system_diagnostic_probe_with_context("mica-alt".to_owned(), 2);
        let value = serde_json::to_value(&custom).unwrap();
        assert_eq!(
            value.get("logicalCpus").and_then(|v| v.as_u64()),
            Some(custom.logical_cpus as u64)
        );
        assert_eq!(
            value.get("backdropKind").and_then(|v| v.as_str()),
            Some("mica-alt")
        );
        assert_eq!(value.get("monitorCount").and_then(|v| v.as_u64()), Some(2));
        assert!(value.get("platform").is_some());
        assert!(value.get("arch").is_some());
        assert!(value.get("osName").is_some());
        assert!(value.get("webview2Available").is_some());
    }
}
