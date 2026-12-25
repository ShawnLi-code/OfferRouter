//! Tray constants and pure lifecycle policy shared by tray.rs, smoke mode and
//! headless behavior tests (no Tauri/UI imports here).

use std::sync::atomic::{AtomicBool, Ordering};

pub const TRAY_ID: &str = "offerrouter-tray";
pub const MENU_SHOW_ID: &str = "offerrouter-tray-show";
pub const MENU_TOGGLE_MONITOR_ID: &str = "offerrouter-tray-toggle-monitor";
pub const MENU_QUIT_ID: &str = "offerrouter-tray-quit";

pub const TOOLTIP: &str = "OfferRouter";
pub const MENU_TEXT_SHOW: &str = "显示主窗口";
pub const MENU_TEXT_PAUSE: &str = "暂停监控";
pub const MENU_TEXT_RESUME: &str = "恢复监控";
pub const MENU_TEXT_QUIT: &str = "退出 OfferRouter";
pub const MAIN_WINDOW_LABEL: &str = "main";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayGesture {
    LeftDoubleClick,
    RightClick,
}

pub fn toggle_menu_text(paused: bool) -> &'static str {
    if paused {
        MENU_TEXT_RESUME
    } else {
        MENU_TEXT_PAUSE
    }
}

#[derive(Default)]
pub struct TrayPolicy {
    tray_ready: AtomicBool,
    quitting: AtomicBool,
}

impl TrayPolicy {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn tray_ready(&self) -> bool {
        self.tray_ready.load(Ordering::SeqCst)
    }

    pub fn set_tray_ready(&self, ready: bool) {
        self.tray_ready.store(ready, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    /// Returns true only for the first caller that starts the quit sequence.
    pub fn mark_quitting(&self) -> bool {
        !self.quitting.swap(true, Ordering::SeqCst)
    }
}

/// Close requests only hide the window when a tray icon exists and the app is
/// not explicitly quitting. Tray creation failure or update/restart exit paths
/// therefore behave like a normal window close.
pub fn should_hide_on_close(policy: &TrayPolicy) -> bool {
    policy.tray_ready() && !policy.is_quitting()
}
