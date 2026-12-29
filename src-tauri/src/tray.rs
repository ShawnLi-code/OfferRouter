//! Windows system tray integration and shared tray/close behavior.
//!
//! Production and the isolated `--tray-smoke` mode both use the same functions
//! in this module so the smoke mode exercises real hide/show/pause/quit paths.

use std::sync::{Arc, Mutex};

use serde_json::json;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, Window, WindowEvent, Wry};

use crate::api::AppState;
use crate::tray_policy::{
    should_hide_on_close as policy_should_hide_on_close, toggle_menu_text, TrayPolicy,
};

pub use crate::tray_policy::{
    TrayGesture, MAIN_WINDOW_LABEL, MENU_QUIT_ID, MENU_SHOW_ID, MENU_TEXT_PAUSE, MENU_TEXT_RESUME,
    MENU_TEXT_QUIT, MENU_TEXT_SHOW, MENU_TOGGLE_MONITOR_ID, TOOLTIP, TRAY_ID,
};

pub struct TraySession {
    policy: TrayPolicy,
    toggle_item: Mutex<Option<MenuItem<Wry>>>,
}

impl Default for TraySession {
    fn default() -> Self {
        Self::new()
    }
}

impl TraySession {
    pub fn new() -> Self {
        Self {
            policy: TrayPolicy::new(),
            toggle_item: Mutex::new(None),
        }
    }

    pub fn tray_ready(&self) -> bool {
        self.policy.tray_ready()
    }

    pub fn set_tray_ready(&self, ready: bool) {
        self.policy.set_tray_ready(ready);
    }

    pub fn is_quitting(&self) -> bool {
        self.policy.is_quitting()
    }

    pub fn mark_quitting(&self) -> bool {
        self.policy.mark_quitting()
    }

    pub fn set_toggle_item(&self, item: MenuItem<Wry>) {
        if let Ok(mut guard) = self.toggle_item.lock() {
            *guard = Some(item);
        }
    }

    pub fn sync_toggle_text(&self) -> bool {
        let guard = match self.toggle_item.lock() {
            Ok(guard) => guard,
            Err(_) => return false,
        };
        match guard.as_ref() {
            Some(item) => item.set_text(toggle_menu_text(crate::monitor::is_paused())).is_ok(),
            None => false,
        }
    }

    /// Reads the actual native menu item text when available.
    pub fn toggle_text(&self) -> Option<String> {
        let guard = self.toggle_item.lock().ok()?;
        let item = guard.as_ref()?;
        item.text().ok()
    }
}

/// Close requests only hide the window when a tray icon exists and the app is
/// not explicitly quitting. Tray creation failure or update/restart exit paths
/// therefore behave like a normal window close.
pub fn should_hide_on_close(session: &TraySession) -> bool {
    policy_should_hide_on_close(&session.policy)
}

pub fn handle_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent, session: &TraySession) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() != MAIN_WINDOW_LABEL || !should_hide_on_close(session) {
            return;
        }
        api.prevent_close();
        if window.hide().is_err() {
            // Do not trap the user with an invisible/undeletable window if hiding fails.
            session.set_tray_ready(false);
            let _ = window.close();
        }
    }
}

pub fn reveal_main_window(app: &AppHandle<Wry>, session: &TraySession) {
    if session.is_quitting() {
        return;
    }
    show_main_window(app);
}

/// Shows, restores and focuses the main window. Used by tray activation and by
/// the single-instance wake-up path.
pub fn show_main_window(app: &AppHandle<Wry>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn fallback_icon() -> Image<'static> {
    let size = 16u32;
    let mut rgba = vec![0u8; (size * size * 4) as usize];
    for y in 0..size {
        for x in 0..size {
            let idx = ((y * size + x) * 4) as usize;
            if x >= 1 && x < size - 1 && y >= 1 && y < size - 1 {
                rgba[idx] = 0x2f;
                rgba[idx + 1] = 0x6f;
                rgba[idx + 2] = 0xed;
                rgba[idx + 3] = 0xff;
            }
        }
    }
    Image::new_owned(rgba, size, size)
}

pub fn attach_tray(app: &AppHandle<Wry>, session: &Arc<TraySession>) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, MENU_TEXT_SHOW, true, None::<&str>)?;
    let toggle_item = MenuItem::with_id(
        app,
        MENU_TOGGLE_MONITOR_ID,
        toggle_menu_text(crate::monitor::is_paused()),
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, MENU_TEXT_QUIT, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &toggle_item, &separator, &quit_item])?;

    let tray_session = session.clone();
    let menu_session = session.clone();
    let builder: TrayIconBuilder<Wry> = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(TOOLTIP)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(move |tray, event| {
            handle_tray_icon_event(tray.app_handle(), &tray_session, &event);
        })
        .on_menu_event(move |app, event| {
            handle_menu_id(app, &menu_session, event.id().as_ref());
        });
    let builder = match app.default_window_icon().cloned() {
        Some(icon) => builder.icon(icon),
        None => builder.icon(fallback_icon()),
    };
    let _tray = builder.build(app)?;
    session.set_toggle_item(toggle_item);
    session.sync_toggle_text();
    session.set_tray_ready(true);
    Ok(())
}

fn handle_tray_icon_event(app: &AppHandle<Wry>, session: &TraySession, event: &TrayIconEvent) {
    // Right-click is reserved for the native context menu only. It must not
    // reveal, unminimize or focus the main window.
    if let TrayIconEvent::DoubleClick {
        button: MouseButton::Left,
        ..
    } = event
    {
        handle_tray_gesture(app, session, TrayGesture::LeftDoubleClick);
    }
}

pub fn handle_tray_gesture(app: &AppHandle<Wry>, session: &TraySession, gesture: TrayGesture) {
    match gesture {
        TrayGesture::LeftDoubleClick => reveal_main_window(app, session),
        TrayGesture::RightClick => {}
    }
}

pub fn toggle_monitor_from_menu(app: &AppHandle<Wry>, session: &TraySession) -> bool {
    let paused = crate::monitor::toggle();
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        if state.db.set_setting("monitor_paused", &paused.to_string()).is_err() {
            crate::monitor::set_paused(!paused);
            return !paused;
        }
    }
    let _ = session.sync_toggle_text();
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        state.log_event(
            if paused {
                "已暂停后台自动监控（自动巡检/回复同步/邮件定时检查；手动操作不受影响）"
            } else {
                "已恢复后台自动监控"
            },
            "info",
        );
    }
    let _ = app.emit(
        "offerrouter-event",
        json!({
            "kind": "monitor-state",
            "payload": {
                "paused": paused,
                "menuLabel": toggle_menu_text(paused),
            },
        }),
    );
    paused
}

pub fn handle_menu_id(app: &AppHandle<Wry>, session: &TraySession, id: &str) {
    match id {
        MENU_SHOW_ID => reveal_main_window(app, session),
        MENU_TOGGLE_MONITOR_ID => {
            let _ = toggle_monitor_from_menu(app, session);
        }
        MENU_QUIT_ID => request_quit(app, session),
        _ => {}
    }
}

pub fn request_quit(app: &AppHandle<Wry>, session: &TraySession) {
    if !session.mark_quitting() {
        return;
    }
    let _ = app.emit(
        "offerrouter-event",
        json!({
            "kind": "monitor-state",
            "payload": {
                "paused": crate::monitor::is_paused(),
                "quitting": true,
            },
        }),
    );
    app.exit(0);
}

pub fn cleanup_for_exit(app: &AppHandle<Wry>, session: &TraySession) {
    session.mark_quitting();
    session.set_tray_ready(false);
    let _ = app.remove_tray_by_id(TRAY_ID);
}
