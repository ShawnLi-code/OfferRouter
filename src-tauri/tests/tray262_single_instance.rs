#![cfg(windows)]

use boss_ai_router_lib::instance::{acquire_or_signal, spawn_show_listener, Acquired};
use std::sync::mpsc;
use std::time::Duration;

// Dedicated process for the named-mutex single-instance behavior check.
// It does not start the app, open a DB, or touch any running instance.
#[test]
fn tray262_second_launch_is_rejected_and_signals_primary_to_show() {
    let primary = match acquire_or_signal() {
        Acquired::Primary(instance) => instance,
        Acquired::AlreadyRunning => {
            // A real desktop OfferRouter process on this machine already owns
            // the named mutex; do not disturb it and skip this isolated probe.
            eprintln!("skipping isolated single-instance check: external OfferRouter instance is running");
            return;
        }
    };
    let (tx, rx) = mpsc::channel();
    spawn_show_listener(&primary, move || {
        let _ = tx.send(());
    });
    match acquire_or_signal() {
        Acquired::AlreadyRunning => {}
        Acquired::Primary(_) => panic!("second acquire must report AlreadyRunning"),
    }
    assert!(
        rx.recv_timeout(Duration::from_secs(3)).is_ok(),
        "second launch must signal the primary instance to restore its window"
    );
}
