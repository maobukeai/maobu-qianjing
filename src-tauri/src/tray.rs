use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

pub const TRAY_ICON_ID: &str = "maobu-tray";
pub const TRAY_ACTION_EVENT: &str = "maobu://tray-action";
pub const TRAY_ACTION_OPEN_WINDOW_SYNC: &str = "open-window-sync";

pub const TRAY_SHOW_ID: &str = "tray_show";
pub const TRAY_SYNC_ID: &str = "tray_sync";
pub const TRAY_STOP_SYNC_ID: &str = "tray_stop_sync";
pub const TRAY_QUIT_ID: &str = "tray_quit";

pub const TRAY_SHOW_LABEL: &str = "显示猫步·千境";
pub const TRAY_SYNC_LABEL: &str = "窗口排布与同步器";
pub const TRAY_STOP_SYNC_LABEL: &str = "紧急停止窗口同步";
pub const TRAY_QUIT_LABEL: &str = "退出猫步·千境";

#[derive(Default)]
pub struct TrayState {
    available: AtomicBool,
    explicit_quit: AtomicBool,
}

impl TrayState {
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }

    pub fn mark_available(&self, available: bool) {
        self.available.store(available, Ordering::Release);
    }

    pub fn request_explicit_quit(&self) {
        self.explicit_quit.store(true, Ordering::Release);
    }

    pub fn clear_explicit_quit(&self) {
        self.explicit_quit.store(false, Ordering::Release);
    }

    pub fn is_explicit_quit_requested(&self) -> bool {
        self.explicit_quit.load(Ordering::Acquire)
    }
}

pub(crate) fn should_hide_to_tray(
    close_to_tray: bool,
    tray_available: bool,
    explicit_quit: bool,
    updating: bool,
) -> bool {
    close_to_tray && tray_available && !explicit_quit && !updating
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TrayMenuAction {
    ShowMain,
    OpenWindowSync,
    EmergencyStopSync,
    ExplicitQuit,
}

pub(crate) fn parse_tray_menu_action(id: &str) -> Option<TrayMenuAction> {
    match id {
        TRAY_SHOW_ID => Some(TrayMenuAction::ShowMain),
        TRAY_SYNC_ID => Some(TrayMenuAction::OpenWindowSync),
        TRAY_STOP_SYNC_ID => Some(TrayMenuAction::EmergencyStopSync),
        TRAY_QUIT_ID => Some(TrayMenuAction::ExplicitQuit),
        _ => None,
    }
}

pub(crate) fn restore_main_window(app: &AppHandle) {
    if let Some(reveal) = app.try_state::<crate::RevealRequested>() {
        reveal.0.store(true, Ordering::Release);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match parse_tray_menu_action(id) {
        Some(TrayMenuAction::ShowMain) => {
            restore_main_window(app);
        }
        Some(TrayMenuAction::OpenWindowSync) => {
            restore_main_window(app);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.emit_to("main", TRAY_ACTION_EVENT, TRAY_ACTION_OPEN_WINDOW_SYNC);
            }
        }
        Some(TrayMenuAction::EmergencyStopSync) => {
            if let Some(sync) = app.try_state::<Arc<crate::win32_sync::SyncController>>() {
                let _ = sync.emergency_stop("tray_menu");
            }
        }
        Some(TrayMenuAction::ExplicitQuit) => {
            if let Some(tray) = app.try_state::<Arc<TrayState>>() {
                tray.request_explicit_quit();
            }
            restore_main_window(app);
            crate::shutdown::trigger_graceful_close(app);
        }
        None => {}
    }
}

pub fn setup_tray(app: &AppHandle, isolated_acceptance: bool) -> Result<(), String> {
    if isolated_acceptance {
        return Ok(());
    }
    let show_item = MenuItem::with_id(app, TRAY_SHOW_ID, TRAY_SHOW_LABEL, true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let sync_item = MenuItem::with_id(app, TRAY_SYNC_ID, TRAY_SYNC_LABEL, true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let stop_sync_item = MenuItem::with_id(
        app,
        TRAY_STOP_SYNC_ID,
        TRAY_STOP_SYNC_LABEL,
        true,
        None::<&str>,
    )
    .map_err(|error| error.to_string())?;
    let separator = PredefinedMenuItem::separator(app).map_err(|error| error.to_string())?;
    let quit_item = MenuItem::with_id(app, TRAY_QUIT_ID, TRAY_QUIT_LABEL, true, None::<&str>)
        .map_err(|error| error.to_string())?;

    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &sync_item,
            &stop_sync_item,
            &separator,
            &quit_item,
        ],
    )
    .map_err(|error| error.to_string())?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
        .tooltip("猫步·千境")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app).map_err(|error| error.to_string())?;

    if let Some(tray) = app.try_state::<Arc<TrayState>>() {
        tray.mark_available(true);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        parse_tray_menu_action, should_hide_to_tray, TrayMenuAction, TrayState, TRAY_QUIT_ID,
        TRAY_SHOW_ID, TRAY_STOP_SYNC_ID, TRAY_SYNC_ID,
    };

    #[test]
    fn hides_to_tray_only_when_enabled_available_not_quitting_and_not_updating() {
        assert!(should_hide_to_tray(true, true, false, false));
        // Default close_to_tray == false must proceed to normal close flow.
        assert!(!should_hide_to_tray(false, true, false, false));
        // Without initialized tray (e.g. isolated acceptance or init failure), never hide.
        assert!(!should_hide_to_tray(true, false, false, false));
        // Explicit quit from tray menu bypasses hide-to-tray.
        assert!(!should_hide_to_tray(true, true, true, false));
        // Signed update in progress must not silently hide; show update guard dialog.
        assert!(!should_hide_to_tray(true, true, false, true));
    }

    #[test]
    fn tray_state_tracks_availability_and_explicit_quit_flags() {
        let state = TrayState::default();
        assert!(!state.is_available());
        assert!(!state.is_explicit_quit_requested());

        state.mark_available(true);
        assert!(state.is_available());

        state.request_explicit_quit();
        assert!(state.is_explicit_quit_requested());

        state.clear_explicit_quit();
        assert!(!state.is_explicit_quit_requested());
    }

    #[test]
    fn maps_expected_tray_menu_ids() {
        assert_eq!(
            parse_tray_menu_action(TRAY_SHOW_ID),
            Some(TrayMenuAction::ShowMain)
        );
        assert_eq!(
            parse_tray_menu_action(TRAY_SYNC_ID),
            Some(TrayMenuAction::OpenWindowSync)
        );
        assert_eq!(
            parse_tray_menu_action(TRAY_STOP_SYNC_ID),
            Some(TrayMenuAction::EmergencyStopSync)
        );
        assert_eq!(
            parse_tray_menu_action(TRAY_QUIT_ID),
            Some(TrayMenuAction::ExplicitQuit)
        );
        assert_eq!(parse_tray_menu_action("unknown_item"), None);
    }
}
