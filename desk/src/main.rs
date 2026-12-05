//! Satoru on the Windows desktop, outside Claude: the Windows twin of notify/satoru-notify.swift.
//!
//! The mod runs it with one of these:
//!   satoru-desk launch -watch <sessions folder>   starts the desk detached and returns at once
//!   satoru-desk run -watch <sessions folder>      the desk itself (what launch starts)
//!   satoru-desk host                              prints {"app","host"} for the conversation that runs it
//!   satoru-desk front <app>                       exits 0 when that app's window is in front
//!   satoru-desk rm <file>…                        removes files, never a folder (Windows has no rm -f)
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod desk;
#[cfg(windows)]
mod host;

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let watch = || {
        args.iter()
            .position(|a| a == "-watch")
            .and_then(|i| args.get(i + 1))
            .map(std::path::PathBuf::from)
    };
    let code = match args.first().map(String::as_str) {
        Some("launch") => match watch() {
            Some(dir) => host::launch(&dir),
            None => 64,
        },
        Some("run") => match watch() {
            Some(dir) => desk::run(dir),
            None => 64,
        },
        Some("host") => host::print_host(),
        Some("front") => match args.get(1) {
            Some(app) if host::is_in_front(app) => 0,
            _ => 1,
        },
        Some("rm") => {
            for path in &args[1..] {
                let path = std::path::Path::new(path);
                if path.is_file() {
                    let _ = std::fs::remove_file(path);
                }
            }
            0
        }
        _ => 64,
    };
    std::process::exit(code);
}

#[cfg(not(windows))]
fn main() {
    eprintln!("satoru-desk es solo para Windows; en macOS está notify/satoru-notify.swift");
    std::process::exit(1);
}
