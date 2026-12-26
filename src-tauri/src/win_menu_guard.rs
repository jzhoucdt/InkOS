#[cfg(target_os = "windows")]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{WM_NCDESTROY, WM_SYSCOMMAND},
    },
};

#[cfg(any(target_os = "windows", test))]
const SC_KEYMENU: usize = 0xF100;
#[cfg(any(target_os = "windows", test))]
const SYSCOMMAND_MASK: usize = 0xFFF0;
#[cfg(target_os = "windows")]
const SUBCLASS_ID: usize = 1;

#[cfg(any(target_os = "windows", test))]
pub(crate) fn should_suppress_syscommand(wparam: usize, lparam: isize) -> bool {
    (wparam & SYSCOMMAND_MASK) == SC_KEYMENU && lparam == 0
}

#[cfg(target_os = "windows")]
pub(crate) fn install(window: &tauri::Window) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };

    // Tauri setup runs on the thread that owns the window.
    let _ = unsafe { SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0) };
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uidsubclass: usize,
    _dwrefdata: usize,
) -> LRESULT {
    if msg == WM_SYSCOMMAND && should_suppress_syscommand(wparam.0, lparam.0) {
        return LRESULT(0);
    }
    if msg == WM_NCDESTROY {
        let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass_proc), uidsubclass) };
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

#[cfg(test)]
mod tests {
    use super::{should_suppress_syscommand, SC_KEYMENU};

    #[test]
    fn suppresses_single_alt_with_any_low_bits() {
        for flags in 0..=0xF {
            assert!(should_suppress_syscommand(SC_KEYMENU | flags, 0));
        }
    }

    #[test]
    fn forwards_keymenu_with_nonzero_lparam() {
        for flags in 0..=0xF {
            for lparam in [' ' as isize, 'f' as isize, -1] {
                assert!(!should_suppress_syscommand(SC_KEYMENU | flags, lparam));
            }
        }
    }

    #[test]
    fn forwards_other_system_commands() {
        let commands = [
            0xF060, // SC_CLOSE (Alt+F4)
            0xF020, // SC_MINIMIZE
            0xF030, // SC_MAXIMIZE
            0xF120, // SC_RESTORE
            0xF010, // SC_MOVE
            0xF000, // SC_SIZE
            0,
        ];
        for command in commands {
            assert!(!should_suppress_syscommand(command, 0));
        }
    }
}
