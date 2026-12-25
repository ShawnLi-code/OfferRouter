//! Process-wide automatic monitoring switch controlled by the Windows tray menu.
//!
//! When paused, background schedulers (daily patrol, automatic reply sync and
//! email notification scheduler) skip their automatic work. Manual actions are
//! deliberately not gated here.

use std::sync::atomic::{AtomicBool, Ordering};

static MONITOR_PAUSED: AtomicBool = AtomicBool::new(false);

pub fn is_paused() -> bool {
    MONITOR_PAUSED.load(Ordering::SeqCst)
}

pub fn set_paused(paused: bool) -> bool {
    MONITOR_PAUSED.store(paused, Ordering::SeqCst);
    paused
}

pub fn toggle() -> bool {
    let next = !is_paused();
    set_paused(next)
}

/// True when automatic background checks (patrol/reply/email scheduler) may run.
pub fn automatic_checks_allowed() -> bool {
    !is_paused()
}
