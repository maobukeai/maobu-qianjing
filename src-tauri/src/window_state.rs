use crate::{
    credentials::{self, CredentialOrigin},
    tray::TrayState,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{Monitor, WebviewWindow, WindowEvent};

pub const WINDOW_STATE_VERSION: u32 = 1;
pub const WINDOW_STATE_FILE: &str = "window-state.json";
pub const MAX_WINDOW_STATE_BYTES: u64 = 16 * 1024;

pub const DEFAULT_WIDTH: f64 = 1280.0;
pub const DEFAULT_HEIGHT: f64 = 800.0;
pub const MIN_WIDTH: f64 = 960.0;
pub const MAX_WIDTH: f64 = 7680.0;
pub const MIN_HEIGHT: f64 = 640.0;
pub const MAX_HEIGHT: f64 = 4320.0;
pub const MIN_VISIBLE_OVERLAP_WIDTH: i64 = 160;
pub const MIN_VISIBLE_OVERLAP_HEIGHT: i64 = 120;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWindowState {
    pub version: u32,
    pub width: f64,
    pub height: f64,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
    #[serde(alias = "always_on_top")]
    pub always_on_top: bool,
    #[serde(alias = "close_to_tray")]
    pub close_to_tray: bool,
}

impl Default for PersistedWindowState {
    fn default() -> Self {
        Self {
            version: WINDOW_STATE_VERSION,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: None,
            y: None,
            maximized: false,
            always_on_top: false,
            close_to_tray: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindowPrefs {
    pub always_on_top: bool,
    pub close_to_tray: bool,
    pub maximized: bool,
    pub tray_available: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

impl MonitorWorkArea {
    pub fn from_tauri_monitor(monitor: &Monitor) -> Self {
        let area = monitor.work_area();
        Self {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
            scale_factor: monitor.scale_factor(),
        }
    }
}

pub(crate) fn sanitize_dimension(value: f64, fallback: f64, min: f64, max: f64) -> f64 {
    if !value.is_finite() {
        return fallback;
    }
    value.clamp(min, max)
}

pub(crate) fn position_intersects_monitors(
    x: i32,
    y: i32,
    logical_width: f64,
    logical_height: f64,
    monitors: &[MonitorWorkArea],
) -> bool {
    let wx0 = i64::from(x);
    let wy0 = i64::from(y);
    for monitor in monitors {
        if monitor.width == 0 || monitor.height == 0 {
            continue;
        }
        let scale = if monitor.scale_factor.is_finite() && monitor.scale_factor > 0.0 {
            monitor.scale_factor
        } else {
            1.0
        };
        let win_w = (logical_width * scale).round().clamp(1.0, i32::MAX as f64) as i64;
        let win_h = (logical_height * scale).round().clamp(1.0, i32::MAX as f64) as i64;
        let wx1 = wx0.saturating_add(win_w);
        let wy1 = wy0.saturating_add(win_h);
        let mx0 = i64::from(monitor.x);
        let my0 = i64::from(monitor.y);
        let mx1 = mx0.saturating_add(i64::from(monitor.width));
        let my1 = my0.saturating_add(i64::from(monitor.height));
        let overlap_w = wx1.min(mx1) - wx0.max(mx0);
        let overlap_h = wy1.min(my1) - wy0.max(my0);
        if overlap_w >= MIN_VISIBLE_OVERLAP_WIDTH && overlap_h >= MIN_VISIBLE_OVERLAP_HEIGHT {
            return true;
        }
    }
    false
}

pub(crate) fn sanitize_window_state(
    mut state: PersistedWindowState,
    monitors: &[MonitorWorkArea],
) -> PersistedWindowState {
    if state.version != WINDOW_STATE_VERSION {
        return PersistedWindowState::default();
    }
    state.width = sanitize_dimension(state.width, DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH);
    state.height = sanitize_dimension(state.height, DEFAULT_HEIGHT, MIN_HEIGHT, MAX_HEIGHT);
    match (state.x, state.y) {
        (Some(x), Some(y))
            if position_intersects_monitors(x, y, state.width, state.height, monitors) => {}
        _ => {
            state.x = None;
            state.y = None;
        }
    }
    state
}

fn is_reparse_or_symlink(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    false
}

pub(crate) fn read_window_state_file(
    workspace_home: &Path,
) -> Result<Option<PersistedWindowState>, String> {
    if is_reparse_or_symlink(workspace_home) {
        return Err("workspace home cannot be a symlink or reparse point".to_owned());
    }
    let path = workspace_home.join(WINDOW_STATE_FILE);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("could not inspect window state file: {error}")),
    };
    if is_reparse_or_symlink(&path) {
        return Err("window state file cannot be a symlink or reparse point".to_owned());
    }
    if !metadata.is_file() {
        return Err("window state path is not a regular file".to_owned());
    }
    if metadata.len() > MAX_WINDOW_STATE_BYTES {
        return Err("window state file exceeds 16 KiB limit".to_owned());
    }
    let file =
        fs::File::open(&path).map_err(|error| format!("could not open window state: {error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_WINDOW_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("could not read window state: {error}"))?;
    if bytes.len() as u64 > MAX_WINDOW_STATE_BYTES {
        return Err("window state file exceeds 16 KiB limit".to_owned());
    }
    let parsed: PersistedWindowState = serde_json::from_slice(&bytes)
        .map_err(|error| format!("invalid window state JSON: {error}"))?;
    if parsed.version != WINDOW_STATE_VERSION {
        return Err(format!(
            "unsupported window state version: {}",
            parsed.version
        ));
    }
    Ok(Some(parsed))
}

pub(crate) fn write_window_state_file(
    workspace_home: &Path,
    state: &PersistedWindowState,
) -> Result<(), String> {
    if is_reparse_or_symlink(workspace_home) {
        return Err("workspace home cannot be a symlink or reparse point".to_owned());
    }
    fs::create_dir_all(workspace_home)
        .map_err(|error| format!("could not create workspace home: {error}"))?;
    if is_reparse_or_symlink(workspace_home) {
        return Err("workspace home cannot be a symlink or reparse point".to_owned());
    }
    let target = workspace_home.join(WINDOW_STATE_FILE);
    if is_reparse_or_symlink(&target) {
        return Err("window state file cannot be a symlink or reparse point".to_owned());
    }
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|error| format!("could not serialize window state: {error}"))?;
    if bytes.len() as u64 > MAX_WINDOW_STATE_BYTES {
        return Err("serialized window state exceeds 16 KiB limit".to_owned());
    }
    let tmp = workspace_home.join(format!(
        "window-state.{}.{}.tmp",
        std::process::id(),
        hex::encode(rand::random::<[u8; 4]>())
    ));
    if is_reparse_or_symlink(&tmp) {
        return Err("temporary window state file cannot be a symlink".to_owned());
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|error| format!("could not create temp window state file: {error}"))?;
    let write_result = (|| -> Result<(), String> {
        file.write_all(&bytes)
            .map_err(|error| format!("could not write temp window state: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("could not sync temp window state: {error}"))?;
        Ok(())
    })();
    if let Err(error) = write_result {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    drop(file);
    if is_reparse_or_symlink(&target) {
        let _ = fs::remove_file(&tmp);
        return Err("window state file cannot be a symlink or reparse point".to_owned());
    }
    fs::rename(&tmp, &target).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        format!("could not commit window state file: {error}")
    })
}

struct WindowStateInner {
    state: PersistedWindowState,
    dirty: bool,
}

pub struct WindowStateManager {
    workspace_home: Option<PathBuf>,
    inner: Mutex<WindowStateInner>,
}

impl WindowStateManager {
    pub fn load(
        workspace_home: &Path,
        isolated_acceptance: bool,
        monitors: &[MonitorWorkArea],
    ) -> Self {
        if isolated_acceptance {
            return Self {
                workspace_home: None,
                inner: Mutex::new(WindowStateInner {
                    state: PersistedWindowState::default(),
                    dirty: false,
                }),
            };
        }
        let initial = match read_window_state_file(workspace_home) {
            Ok(Some(saved)) => sanitize_window_state(saved, monitors),
            Ok(None) => PersistedWindowState::default(),
            Err(error) => {
                eprintln!("[maobu-desktop] ignoring unreadable window state: {error}");
                PersistedWindowState::default()
            }
        };
        Self {
            workspace_home: Some(workspace_home.to_path_buf()),
            inner: Mutex::new(WindowStateInner {
                state: initial,
                dirty: false,
            }),
        }
    }

    pub fn snapshot(&self) -> PersistedWindowState {
        self.inner
            .lock()
            .map(|guard| guard.state.clone())
            .unwrap_or_default()
    }

    pub fn close_to_tray(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.state.close_to_tray)
            .unwrap_or(false)
    }

    pub fn record_resized(
        &self,
        logical_width: f64,
        logical_height: f64,
        minimized: bool,
        maximized: bool,
    ) {
        if minimized
            || !logical_width.is_finite()
            || !logical_height.is_finite()
            || logical_width <= 0.0
            || logical_height <= 0.0
        {
            return;
        }
        if let Ok(mut guard) = self.inner.lock() {
            if guard.state.maximized != maximized {
                guard.state.maximized = maximized;
                guard.dirty = true;
            }
            if !maximized {
                let width = sanitize_dimension(logical_width, DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH);
                let height =
                    sanitize_dimension(logical_height, DEFAULT_HEIGHT, MIN_HEIGHT, MAX_HEIGHT);
                if (guard.state.width - width).abs() > f64::EPSILON
                    || (guard.state.height - height).abs() > f64::EPSILON
                {
                    guard.state.width = width;
                    guard.state.height = height;
                    guard.dirty = true;
                }
            }
        }
    }

    pub fn record_moved(&self, x: i32, y: i32, minimized: bool, maximized: bool) {
        if minimized {
            return;
        }
        if let Ok(mut guard) = self.inner.lock() {
            if guard.state.maximized != maximized {
                guard.state.maximized = maximized;
                guard.dirty = true;
            }
            if !maximized && (guard.state.x != Some(x) || guard.state.y != Some(y)) {
                guard.state.x = Some(x);
                guard.state.y = Some(y);
                guard.dirty = true;
            }
        }
    }

    pub fn set_always_on_top(&self, always_on_top: bool) -> PersistedWindowState {
        let state = {
            let Ok(mut guard) = self.inner.lock() else {
                return PersistedWindowState::default();
            };
            guard.state.always_on_top = always_on_top;
            guard.dirty = true;
            guard.state.clone()
        };
        self.flush();
        state
    }

    pub fn set_close_to_tray(&self, close_to_tray: bool) -> PersistedWindowState {
        let state = {
            let Ok(mut guard) = self.inner.lock() else {
                return PersistedWindowState::default();
            };
            guard.state.close_to_tray = close_to_tray;
            guard.dirty = true;
            guard.state.clone()
        };
        self.flush();
        state
    }

    pub fn flush(&self) {
        let Some(workspace_home) = &self.workspace_home else {
            return;
        };
        let to_write = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if !guard.dirty {
                return;
            }
            guard.dirty = false;
            guard.state.clone()
        };
        if let Err(error) = write_window_state_file(workspace_home, &to_write) {
            eprintln!("[maobu-desktop] failed to persist window state: {error}");
            if let Ok(mut guard) = self.inner.lock() {
                guard.dirty = true;
            }
        }
    }
}

pub fn install_geometry_tracker(window: &WebviewWindow, manager: Arc<WindowStateManager>) {
    let tracked_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(size) => {
            if size.width == 0 || size.height == 0 {
                return;
            }
            let minimized = tracked_window.is_minimized().unwrap_or(false);
            let maximized = tracked_window.is_maximized().unwrap_or(false);
            let scale = tracked_window
                .scale_factor()
                .ok()
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or(1.0);
            manager.record_resized(
                f64::from(size.width) / scale,
                f64::from(size.height) / scale,
                minimized,
                maximized,
            );
        }
        WindowEvent::Moved(pos) => {
            let minimized = tracked_window.is_minimized().unwrap_or(false);
            let maximized = tracked_window.is_maximized().unwrap_or(false);
            manager.record_moved(pos.x, pos.y, minimized, maximized);
        }
        _ => {}
    });
}

fn build_prefs(
    window: &WebviewWindow,
    state: &PersistedWindowState,
    tray: &TrayState,
) -> DesktopWindowPrefs {
    DesktopWindowPrefs {
        always_on_top: state.always_on_top,
        close_to_tray: state.close_to_tray,
        maximized: window.is_maximized().unwrap_or(state.maximized),
        tray_available: tray.is_available(),
    }
}

#[tauri::command]
pub fn get_desktop_window_prefs(
    window: WebviewWindow,
    origin: tauri::State<'_, CredentialOrigin>,
    window_state: tauri::State<'_, Arc<WindowStateManager>>,
    tray: tauri::State<'_, Arc<TrayState>>,
) -> Result<DesktopWindowPrefs, String> {
    credentials::authorize(&window, &origin)?;
    let state = window_state.snapshot();
    Ok(build_prefs(&window, &state, tray.inner()))
}

#[tauri::command]
pub fn set_window_always_on_top(
    window: WebviewWindow,
    origin: tauri::State<'_, CredentialOrigin>,
    window_state: tauri::State<'_, Arc<WindowStateManager>>,
    tray: tauri::State<'_, Arc<TrayState>>,
    always_on_top: bool,
) -> Result<DesktopWindowPrefs, String> {
    credentials::authorize(&window, &origin)?;
    window
        .set_always_on_top(always_on_top)
        .map_err(|error| format!("could not update always-on-top state: {error}"))?;
    let state = window_state.set_always_on_top(always_on_top);
    Ok(build_prefs(&window, &state, tray.inner()))
}

#[tauri::command]
pub fn set_close_to_tray(
    window: WebviewWindow,
    origin: tauri::State<'_, CredentialOrigin>,
    window_state: tauri::State<'_, Arc<WindowStateManager>>,
    tray: tauri::State<'_, Arc<TrayState>>,
    close_to_tray: bool,
) -> Result<DesktopWindowPrefs, String> {
    credentials::authorize(&window, &origin)?;
    let state = window_state.set_close_to_tray(close_to_tray);
    Ok(build_prefs(&window, &state, tray.inner()))
}

#[cfg(test)]
mod tests {
    use super::{
        position_intersects_monitors, read_window_state_file, sanitize_window_state,
        write_window_state_file, DesktopWindowPrefs, MonitorWorkArea, PersistedWindowState,
        WindowStateManager, DEFAULT_HEIGHT, DEFAULT_WIDTH, MAX_HEIGHT, MAX_WIDTH,
        MAX_WINDOW_STATE_BYTES, MIN_HEIGHT, MIN_WIDTH, WINDOW_STATE_FILE, WINDOW_STATE_VERSION,
    };
    use std::fs;

    fn primary_1080p() -> MonitorWorkArea {
        MonitorWorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
        }
    }

    #[test]
    fn clamps_dimensions_and_recovers_non_finite_values() {
        let monitors = [primary_1080p()];
        let tiny = sanitize_window_state(
            PersistedWindowState {
                width: 300.0,
                height: 200.0,
                ..PersistedWindowState::default()
            },
            &monitors,
        );
        assert_eq!(tiny.width, MIN_WIDTH);
        assert_eq!(tiny.height, MIN_HEIGHT);

        let huge = sanitize_window_state(
            PersistedWindowState {
                width: 99_999.0,
                height: 99_999.0,
                ..PersistedWindowState::default()
            },
            &monitors,
        );
        assert_eq!(huge.width, MAX_WIDTH);
        assert_eq!(huge.height, MAX_HEIGHT);

        let nan = sanitize_window_state(
            PersistedWindowState {
                width: f64::NAN,
                height: f64::INFINITY,
                ..PersistedWindowState::default()
            },
            &monitors,
        );
        assert_eq!(nan.width, DEFAULT_WIDTH);
        assert_eq!(nan.height, DEFAULT_HEIGHT);
    }

    #[test]
    fn recovers_off_screen_coordinates_when_secondary_monitor_unplugged() {
        let primary = primary_1080p();
        let secondary = MonitorWorkArea {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1400,
            scale_factor: 1.25,
        };
        let saved_on_secondary = PersistedWindowState {
            version: WINDOW_STATE_VERSION,
            width: 1400.0,
            height: 900.0,
            x: Some(2100),
            y: Some(120),
            maximized: true,
            always_on_top: true,
            close_to_tray: true,
        };

        // With both monitors present, coordinates are preserved.
        let dual = sanitize_window_state(saved_on_secondary.clone(), &[primary, secondary]);
        assert_eq!(dual.x, Some(2100));
        assert_eq!(dual.y, Some(120));
        assert!(dual.maximized);
        assert!(dual.always_on_top);
        assert!(dual.close_to_tray);

        // After unplugging the secondary monitor, coordinates reset to centered (None)
        // while keeping dimensions and preferences intact.
        let single = sanitize_window_state(saved_on_secondary, &[primary]);
        assert_eq!(single.x, None);
        assert_eq!(single.y, None);
        assert_eq!(single.width, 1400.0);
        assert_eq!(single.height, 900.0);
        assert!(single.maximized);
        assert!(single.always_on_top);
        assert!(single.close_to_tray);
    }

    #[test]
    fn enforces_minimum_visible_overlap_threshold() {
        let monitors = [primary_1080p()];
        // Exactly 160x120 overlap at bottom-right corner passes.
        assert!(position_intersects_monitors(
            1920 - 160,
            1040 - 120,
            1280.0,
            800.0,
            &monitors
        ));
        // 159px horizontal overlap fails.
        assert!(!position_intersects_monitors(
            1920 - 159,
            1040 - 120,
            1280.0,
            800.0,
            &monitors
        ));
        // 119px vertical overlap fails.
        assert!(!position_intersects_monitors(
            1920 - 160,
            1040 - 119,
            1280.0,
            800.0,
            &monitors
        ));
        // Empty monitor list safely rejects coordinates.
        assert!(!position_intersects_monitors(100, 100, 1280.0, 800.0, &[]));
    }

    #[test]
    fn atomic_write_and_read_roundtrip_and_size_cap() {
        let dir = tempfile::tempdir().unwrap();
        let state = PersistedWindowState {
            version: WINDOW_STATE_VERSION,
            width: 1440.0,
            height: 920.0,
            x: Some(120),
            y: Some(80),
            maximized: false,
            always_on_top: true,
            close_to_tray: true,
        };
        write_window_state_file(dir.path(), &state).unwrap();
        let loaded = read_window_state_file(dir.path()).unwrap().unwrap();
        assert_eq!(loaded, state);

        // Oversized files (> 16 KiB) are rejected.
        let oversized = vec![b' '; (MAX_WINDOW_STATE_BYTES + 64) as usize];
        fs::write(dir.path().join(WINDOW_STATE_FILE), oversized).unwrap();
        assert!(read_window_state_file(dir.path()).is_err());
    }

    #[test]
    fn isolated_acceptance_bypasses_reading_and_writing() {
        let dir = tempfile::tempdir().unwrap();
        let saved = PersistedWindowState {
            version: WINDOW_STATE_VERSION,
            width: 1600.0,
            height: 950.0,
            x: Some(40),
            y: Some(40),
            maximized: true,
            always_on_top: true,
            close_to_tray: true,
        };
        write_window_state_file(dir.path(), &saved).unwrap();

        let manager = WindowStateManager::load(dir.path(), true, &[primary_1080p()]);
        assert_eq!(manager.snapshot(), PersistedWindowState::default());

        manager.set_always_on_top(true);
        manager.set_close_to_tray(true);
        manager.record_resized(1500.0, 900.0, false, false);
        manager.flush();

        // Disk file must remain untouched by isolated acceptance.
        let on_disk = read_window_state_file(dir.path()).unwrap().unwrap();
        assert_eq!(on_disk, saved);
    }

    #[test]
    fn preserves_unmaximized_geometry_when_maximized_or_minimized() {
        let dir = tempfile::tempdir().unwrap();
        let manager = WindowStateManager::load(dir.path(), false, &[primary_1080p()]);
        manager.record_resized(1440.0, 900.0, false, false);
        manager.record_moved(100, 120, false, false);
        // Maximizing updates flag without clobbering saved normal rect.
        manager.record_resized(1920.0, 1040.0, false, true);
        manager.record_moved(0, 0, false, true);
        // Minimizing (-32000, -32000) is ignored completely.
        manager.record_moved(-32000, -32000, true, false);
        manager.record_resized(160.0, 28.0, true, false);

        let snap = manager.snapshot();
        assert_eq!(snap.width, 1440.0);
        assert_eq!(snap.height, 900.0);
        assert_eq!(snap.x, Some(100));
        assert_eq!(snap.y, Some(120));
        assert!(snap.maximized);
    }

    #[test]
    fn rejects_symlink_or_directory_at_window_state_path() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("outside.json");
        fs::write(&target, "{}").unwrap();
        let link_path = dir.path().join(WINDOW_STATE_FILE);

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, &link_path).unwrap();
            assert!(read_window_state_file(dir.path()).is_err());
            assert!(write_window_state_file(dir.path(), &PersistedWindowState::default()).is_err());
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(&target, &link_path).is_ok() {
                assert!(read_window_state_file(dir.path()).is_err());
                assert!(
                    write_window_state_file(dir.path(), &PersistedWindowState::default()).is_err()
                );
            } else {
                // Without SeCreateSymbolicLinkPrivilege, verify directory target rejection too.
                fs::create_dir(&link_path).unwrap();
                assert!(read_window_state_file(dir.path()).is_err());
            }
        }
    }

    #[test]
    fn prefs_serialize_with_exact_camel_case_keys() {
        let prefs = DesktopWindowPrefs {
            always_on_top: true,
            close_to_tray: false,
            maximized: true,
            tray_available: true,
        };
        let json = serde_json::to_value(prefs).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "alwaysOnTop": true,
                "closeToTray": false,
                "maximized": true,
                "trayAvailable": true,
            })
        );
    }
}
