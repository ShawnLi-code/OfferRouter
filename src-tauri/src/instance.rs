//! Single-instance guard for the desktop app.
//!
//! A named mutex prevents a second OfferRouter process from creating another
//! window/tray icon/scheduler set. A second launch signals a named event so the
//! primary instance restores and focuses its (possibly hidden) main window.

#[cfg(windows)]
mod platform {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
        INFINITE,
    };

    const MUTEX_NAME: &str = "Local\\OfferRouter.Desktop.SingleInstance.v1";
    const SHOW_EVENT_NAME: &str = "Local\\OfferRouter.Desktop.ShowWindow.v1";

    pub struct PrimaryInstance {
        _mutex: HANDLE,
        show_event: HANDLE,
    }

    // Raw kernel handles are process-owned and only used through Win32 calls.
    unsafe impl Send for PrimaryInstance {}
    unsafe impl Sync for PrimaryInstance {}

    pub enum Acquired {
        Primary(PrimaryInstance),
        AlreadyRunning,
    }

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value).encode_wide().chain(std::iter::once(0)).collect()
    }

    unsafe fn create_event() -> HANDLE {
        let event_name = wide(SHOW_EVENT_NAME);
        CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr())
    }

    pub fn acquire_or_signal() -> Acquired {
        unsafe {
            let mutex_name = wide(MUTEX_NAME);
            let mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            if mutex.is_null() {
                // If the guard itself cannot be created, fail open and let the
                // normal app path run instead of blocking startup.
                return Acquired::Primary(PrimaryInstance {
                    _mutex: mutex,
                    show_event: std::ptr::null_mut(),
                });
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(mutex);
                let event_name = wide(SHOW_EVENT_NAME);
                let event = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
                if !event.is_null() {
                    SetEvent(event);
                    CloseHandle(event);
                }
                // A duplicate launch exits shortly, but an update/restart can
                // launch the replacement while the old process is still
                // releasing the mutex. Give a quitting primary time to release
                // it, then take over instead of being blocked by the guard.
                for _ in 0..20 {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    let retry_name = wide(MUTEX_NAME);
                    let retry = CreateMutexW(std::ptr::null(), 0, retry_name.as_ptr());
                    if retry.is_null() {
                        return Acquired::Primary(PrimaryInstance {
                            _mutex: retry,
                            show_event: std::ptr::null_mut(),
                        });
                    }
                    if GetLastError() != ERROR_ALREADY_EXISTS {
                        let show_event = create_event();
                        return Acquired::Primary(PrimaryInstance {
                            _mutex: retry,
                            show_event,
                        });
                    }
                    CloseHandle(retry);
                }
                return Acquired::AlreadyRunning;
            }
            let show_event = create_event();
            Acquired::Primary(PrimaryInstance {
                _mutex: mutex,
                show_event,
            })
        }
    }

    pub fn spawn_show_listener(instance: &PrimaryInstance, mut on_show: impl FnMut() + Send + 'static) {
        let show_event = instance.show_event;
        if show_event.is_null() {
            return;
        }
        let show_event = show_event as usize;
        let _ = std::thread::Builder::new()
            .name("offerrouter-single-instance-show".to_string())
            .spawn(move || loop {
                let waited = unsafe { WaitForSingleObject(show_event as HANDLE, INFINITE) };
                if waited == WAIT_OBJECT_0 {
                    on_show();
                }
            });
    }
}

#[cfg(not(windows))]
mod platform {
    pub struct PrimaryInstance;

    pub enum Acquired {
        Primary(PrimaryInstance),
        AlreadyRunning,
    }

    pub fn acquire_or_signal() -> Acquired {
        Acquired::Primary(PrimaryInstance)
    }

    pub fn spawn_show_listener(_instance: &PrimaryInstance, _on_show: impl FnMut() + Send + 'static) {}
}

pub use platform::{acquire_or_signal, spawn_show_listener, Acquired, PrimaryInstance};
