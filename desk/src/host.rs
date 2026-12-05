//! Which window a conversation runs in, whether it is in front, and bringing it back.
//!
//! macOS names the app in __CFBundleIdentifier; Windows has nothing like it, so the app is the window itself,
//! written as "hwnd:<number>". A CLI conversation's is its console's: the classic console window, or the Windows
//! Terminal window that owns the hidden pseudo console. Without a console (the Claude app), it is the window of the
//! nearest process above this one that has one.

use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};

use windows_sys::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, HWND, LPARAM, SetHandleInformation};
use windows_sys::Win32::System::Console::{
    ATTACH_PARENT_PROCESS, AttachConsole, FreeConsole, GetConsoleWindow, GetStdHandle, STD_ERROR_HANDLE,
    STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS, GetCurrentProcessId,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_ROOTOWNER, GW_OWNER, GetAncestor, GetForegroundWindow, GetWindow, GetWindowTextLengthW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SW_RESTORE, SW_SHOWNORMAL, SetForegroundWindow,
    ShowWindow,
};

const PREFIX: &str = "hwnd:";

/// The Claude app opens one conversation by its own id (local_…), which it hands the session in this variable.
fn host_session() -> Option<String> {
    let id = std::env::var("CLAUDE_CODE_HOST_SESSION_ID").ok()?;
    let rest = id.strip_prefix("local_")?;
    let valid = !rest.is_empty()
        && rest.len() <= 64
        && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    valid.then_some(id)
}

pub fn print_host() -> i32 {
    let app = host_window().map(|hwnd| format!("{PREFIX}{}", hwnd as usize));
    println!("{}", serde_json::json!({ "app": app, "host": host_session() }));
    0
}

fn host_window() -> Option<HWND> {
    // Launched from WSL, this process's real Windows parent is WSL's own plumbing, not the terminal: neither finds
    // anything there. The window in front right now, at the moment the conversation starts, stands in for it.
    console_window().or_else(ancestor_window).or_else(front_window)
}

/// The window of the console this process shares with the conversation, if it is a real one.
fn console_window() -> Option<HWND> {
    // A windows-subsystem program has no console of its own: borrow the parent's just to read its window
    unsafe {
        if AttachConsole(ATTACH_PARENT_PROCESS) == 0 {
            return None;
        }
        let console = GetConsoleWindow();
        FreeConsole();
        if console.is_null() {
            return None;
        }
        if IsWindowVisible(console) != 0 {
            return Some(console);
        }
        // Windows Terminal's pseudo console is hidden and owned by the terminal's own window
        let owner = GetAncestor(console, GA_ROOTOWNER);
        (!owner.is_null() && owner != console && IsWindowVisible(owner) != 0).then_some(owner)
    }
}

/// The first process above this one with a window of its own: the Claude app, or a terminal without a console.
fn ancestor_window() -> Option<HWND> {
    let processes = processes();
    let mut pid = processes.get(&unsafe { GetCurrentProcessId() })?.0;
    for _ in 0..16 {
        let (parent, exe) = processes.get(&pid)?;
        // Explorer has windows of its own, the desktop and the taskbar: past it there is no terminal
        if exe.eq_ignore_ascii_case("explorer.exe") {
            return None;
        }
        if let Some(hwnd) = main_window(pid) {
            return Some(hwnd);
        }
        if *parent == 0 || *parent == pid {
            return None;
        }
        pid = *parent;
    }
    None
}

/// Each process: its parent and its executable's name.
fn processes() -> HashMap<u32, (u32, String)> {
    let mut map = HashMap::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot.is_null() || snapshot as isize == -1 {
            return map;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        while ok != 0 {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let exe = String::from_utf16_lossy(&entry.szExeFile[..len]);
            map.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe));
            ok = Process32NextW(snapshot, &mut entry);
        }
        windows_sys::Win32::Foundation::CloseHandle(snapshot);
    }
    map
}

/// A visible, titled, unowned top-level window of `pid`.
fn main_window(pid: u32) -> Option<HWND> {
    struct Search {
        pid: u32,
        found: HWND,
    }
    unsafe extern "system" fn each(hwnd: HWND, data: LPARAM) -> i32 {
        let search = unsafe { &mut *(data as *mut Search) };
        let mut owner_pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut owner_pid) };
        let is_main = owner_pid == search.pid
            && unsafe { IsWindowVisible(hwnd) } != 0
            && unsafe { GetWindow(hwnd, GW_OWNER) }.is_null()
            && unsafe { GetWindowTextLengthW(hwnd) } > 0;
        if is_main {
            search.found = hwnd;
            return 0;
        }
        1
    }
    let mut search = Search { pid, found: std::ptr::null_mut() };
    unsafe { EnumWindows(Some(each), &mut search as *mut Search as LPARAM) };
    (!search.found.is_null()).then_some(search.found)
}

pub fn window_of(app: &str) -> Option<HWND> {
    let n: usize = app.strip_prefix(PREFIX)?.parse().ok()?;
    let hwnd = n as HWND;
    (unsafe { IsWindow(hwnd) } != 0).then_some(hwnd)
}

/// The window in front, as the root of whatever has the focus (a dialog counts as its window).
pub fn front_window() -> Option<HWND> {
    let front = unsafe { GetForegroundWindow() };
    if front.is_null() {
        return None;
    }
    let root = unsafe { GetAncestor(front, GA_ROOTOWNER) };
    Some(if root.is_null() { front } else { root })
}

pub fn is_front(app: &str, front: Option<HWND>) -> bool {
    match (window_of(app), front) {
        (Some(window), Some(front)) => window == front,
        _ => false,
    }
}

pub fn is_in_front(app: &str) -> bool {
    is_front(app, front_window())
}

/// Brings a conversation's window back. Allowed: the click on the desk was the last input.
pub fn bring(app: &str) -> bool {
    let Some(hwnd) = window_of(app) else { return false };
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd);
    }
    true
}

pub fn open_url(url: &str) {
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, target) = (wide("open"), wide(url));
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

/// Starts the desk on its own and returns at once: the mod waits for this process's output to end, so the desk
/// must not keep a copy of its pipes, and must outlive the conversation that started it.
pub fn launch(dir: &Path) -> i32 {
    for std in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        let handle: HANDLE = unsafe { GetStdHandle(std) };
        if !handle.is_null() && handle as isize != -1 {
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
    }
    let Ok(exe) = std::env::current_exe() else { return 1 };
    let start = |flags: u32| {
        Command::new(&exe)
            .arg("run")
            .arg("-watch")
            .arg(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags)
            .spawn()
    };
    let detached = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    // Out of the session's job where it allows that, so closing the session doesn't take the desk with it
    match start(detached | CREATE_BREAKAWAY_FROM_JOB).or_else(|_| start(detached)) {
        Ok(_) => 0,
        Err(_) => 1,
    }
}
