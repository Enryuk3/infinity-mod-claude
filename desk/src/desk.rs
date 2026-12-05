//! The desk: Satoru floating over the desktop, the band of the most relevant open conversation.
//!
//! It reads the state the mod writes for each conversation (`<id>.json`, its band beside it as `<id>.svg`) once a
//! second and shows: an unseen finish, else one working, else the latest. It hides while the window of any open
//! conversation is in front, says the finish line in a balloon, and a click brings that conversation back.
//! Hidden by you (right click), he waits as an ∞ in the tray.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Window, WindowBuilder};
use tray_icon::menu::{ContextMenu, Menu, MenuEvent, MenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GWL_EXSTYLE, GetWindowLongPtrW, SW_HIDE, SW_SHOWNOACTIVATE, SetWindowLongPtrW, ShowWindow, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW,
};
use wry::{WebView, WebViewBuilder};

use crate::host;

// A state file older than this belongs to a closed conversation
const STALE: Duration = Duration::from_secs(12);
// Quits after this long with no open conversation
const ALONE: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_secs(1);
// How often the window in front is checked, between polls too
const TICK: Duration = Duration::from_millis(250);
// The band is 66 × 30 pixels of 4 px plus a 24 px word line
const DESK_ZOOM: f64 = 0.75;
const DESK_W: f64 = 66.0 * 4.0 * DESK_ZOOM;
const DESK_H: f64 = (30.0 * 4.0 + 24.0) * DESK_ZOOM;
const HEAD_X: f64 = 16.0 * 4.0 * DESK_ZOOM;
const BUBBLE_TAIL_X: f64 = 18.0;
const BUBBLE_TAIL_MARGIN: f64 = 16.0;
const STATES: [&str; 3] = ["working", "done", "idle"];

#[derive(Clone)]
struct Session {
    id: String,
    state: String,
    host: Option<String>,
    // The window the conversation runs in, "hwnd:<n>"; none where the mod could not tell
    app: Option<String>,
    line: Option<String>,
    band: PathBuf,
    band_modified: SystemTime,
}

enum UserEvent {
    Tick,
    Desk(String),
    Balloon(String),
}

/// Where he stands and whether you hid him, kept across launches.
#[derive(Default)]
struct Prefs {
    x: Option<i32>,
    y: Option<i32>,
    hidden: bool,
}

fn prefs_path() -> Option<PathBuf> {
    let base = std::env::var_os("APPDATA")?;
    Some(Path::new(&base).join("infinity-satoru").join("desk.json"))
}

impl Prefs {
    fn load() -> Self {
        let Some(text) = prefs_path().and_then(|p| std::fs::read_to_string(p).ok()) else { return Self::default() };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { return Self::default() };
        Self {
            x: json["x"].as_i64().map(|v| v as i32),
            y: json["y"].as_i64().map(|v| v as i32),
            hidden: json["hidden"].as_bool().unwrap_or(false),
        }
    }

    fn save(&self) {
        let Some(path) = prefs_path() else { return };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let json = serde_json::json!({ "x": self.x, "y": self.y, "hidden": self.hidden });
        let _ = std::fs::write(path, json.to_string());
    }
}

const DESK_HTML: &str = r#"<!doctype html><html><head><style>
html,body{margin:0;overflow:hidden;background:transparent;user-select:none;cursor:default}
#band{zoom:ZOOM}
body.drag::after{content:"";position:fixed;inset:1px;border:1.5px dashed rgba(143,84,245,.85);border-radius:10px;pointer-events:none}
</style></head><body><div id="band"></div><script>
let down=null,dragging=false;
const post=m=>window.ipc.postMessage(m);
function reset(){down=null;dragging=false;document.body.classList.remove('drag')}
function draw(svg){document.getElementById('band').innerHTML=svg}
addEventListener('mousedown',e=>{if(e.button!==0)return;down={x:e.screenX,y:e.screenY};dragging=false;document.body.classList.add('drag')});
addEventListener('mousemove',e=>{if(!down||dragging)return;if(Math.hypot(e.screenX-down.x,e.screenY-down.y)>=3){dragging=true;post('drag')}});
addEventListener('mouseup',e=>{if(e.button!==0||!down)return;const was=dragging;reset();post(was?'moved':'click')});
addEventListener('contextmenu',e=>{e.preventDefault();reset();post('menu')});
post('ready');
</script></body></html>"#;

const BALLOON_HTML: &str = r#"<!doctype html><html><head><style>
html,body{margin:0;overflow:hidden;background:transparent;user-select:none;cursor:pointer;font:500 12px "Segoe UI",system-ui,sans-serif}
#b{position:absolute;left:1px;top:1px;box-sizing:border-box;max-width:WIDTHpx;min-width:80px;padding:8px 12px;background:#fff;color:#0a0a0f;border:2px solid #0a0a0f;border-radius:10px;
display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;width:max-content}
#t{position:absolute;width:0;height:0;border-left:7px solid transparent;border-right:7px solid transparent;border-top:11px solid #0a0a0f}
#t::after{content:"";position:absolute;left:-5px;top:-13px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:9px solid #fff}
</style></head><body><div id="b"></div><div id="t"></div><script>
const post=m=>window.ipc.postMessage(m);
function say(text,tail){const b=document.getElementById('b');b.textContent=text;const r=b.getBoundingClientRect();
const t=document.getElementById('t');t.style.top=(r.bottom-2)+'px';t.style.left=(tail-7)+'px';
post('size:'+Math.ceil(r.width+2)+','+Math.ceil(r.height+14))}
function tail(x){document.getElementById('t').style.left=(x-7)+'px'}
addEventListener('mouseup',e=>{if(e.button===0)post('click')});
post('ready');
</script></body></html>"#;

struct Desk {
    dir: PathBuf,
    window: Window,
    web: WebView,
    is_web_ready: bool,
    balloon: Window,
    balloon_web: WebView,
    is_balloon_ready: bool,
    balloon_size: (f64, f64),
    bubble_for: Option<String>,
    pending_line: Option<String>,
    is_balloon_shown: bool,
    sessions: Vec<Session>,
    shown: Option<Session>,
    latest_done: Option<Session>,
    last_seen: Instant,
    last_poll: Option<Instant>,
    done_now: HashSet<String>,
    done_seen: HashSet<String>,
    done_since: HashMap<String, SystemTime>,
    prefs: Prefs,
    is_moved: bool,
    is_visible: bool,
    tray: Option<TrayIcon>,
    tray_done: bool,
    menu: Menu,
    hide_item: MenuItem,
}

pub fn run(dir: PathBuf) -> i32 {
    let _ = std::fs::create_dir_all(&dir);
    // Only one instance runs; later launches find the lock taken and leave
    let Some(_lock) = hold_lock(&dir) else { return 0 };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let ticker = proxy.clone();
    std::thread::spawn(move || {
        while ticker.send_event(UserEvent::Tick).is_ok() {
            std::thread::sleep(TICK);
        }
    });

    let prefs = Prefs::load();
    let window = floating(&event_loop, LogicalSize::new(DESK_W, DESK_H));
    let web = webview(&window, &DESK_HTML.replace("ZOOM", &DESK_ZOOM.to_string()), &proxy, UserEvent::Desk);
    let balloon = floating(&event_loop, LogicalSize::new(DESK_W, 60.0));
    let balloon_web = webview(&balloon, &BALLOON_HTML.replace("WIDTH", &(DESK_W - 2.0).to_string()), &proxy, UserEvent::Balloon);
    let menu = Menu::new();
    let hide_item = MenuItem::new("Ocultar a Satoru", true, None);
    let _ = menu.append(&hide_item);

    let mut desk = Desk {
        dir,
        window,
        web,
        is_web_ready: false,
        balloon,
        balloon_web,
        is_balloon_ready: false,
        balloon_size: (DESK_W, 60.0),
        bubble_for: None,
        pending_line: None,
        is_balloon_shown: false,
        sessions: Vec::new(),
        shown: None,
        latest_done: None,
        last_seen: Instant::now(),
        last_poll: None,
        done_now: HashSet::new(),
        done_seen: HashSet::new(),
        done_since: HashMap::new(),
        prefs,
        is_moved: false,
        is_visible: false,
        tray: None,
        tray_done: false,
        menu,
        hide_item,
    };
    desk.place_desk();

    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => desk.tick(),
            Event::UserEvent(UserEvent::Tick) => {
                desk.handle_menus();
                if desk.tick_should_quit() {
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(UserEvent::Desk(message)) => desk.on_desk(&message, target),
            Event::UserEvent(UserEvent::Balloon(message)) => desk.on_balloon(&message),
            Event::WindowEvent { window_id, event: WindowEvent::Moved(_), .. } if window_id == desk.window.id() => {
                desk.is_moved = true;
                desk.place_balloon();
            }
            _ => {}
        }
    });
}

fn hold_lock(dir: &Path) -> Option<File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .share_mode(0)
        .open(dir.join(".desk.lock"))
        .ok()
}

/// Borderless, transparent, always on top, off the taskbar, and never taking the focus from what you are doing.
fn floating(target: &EventLoopWindowTarget<UserEvent>, size: LogicalSize<f64>) -> Window {
    let window = WindowBuilder::new()
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_resizable(false)
        .with_focused(false)
        .with_visible(false)
        .with_skip_taskbar(true)
        .with_undecorated_shadow(false)
        .with_inner_size(size)
        .build(target)
        .expect("window");
    let hwnd = hwnd_of(&window);
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize);
    }
    window
}

fn webview(window: &Window, html: &str, proxy: &EventLoopProxy<UserEvent>, wrap: fn(String) -> UserEvent) -> WebView {
    let proxy = proxy.clone();
    WebViewBuilder::new()
        .with_transparent(true)
        .with_html(html)
        .with_ipc_handler(move |request| {
            let _ = proxy.send_event(wrap(request.body().clone()));
        })
        .build(window)
        .expect("webview")
}

fn hwnd_of(window: &Window) -> HWND {
    window.hwnd() as HWND
}

/// Shows without activating: ShowWindow's plain show would take the focus.
fn set_shown(window: &Window, shown: bool) {
    unsafe { ShowWindow(hwnd_of(window), if shown { SW_SHOWNOACTIVATE } else { SW_HIDE }) };
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn js_string(text: &str) -> String {
    serde_json::Value::String(text.to_string()).to_string()
}

impl Desk {
    fn tick(&mut self) {
        let _ = self.tick_should_quit();
    }

    /// Polls the files once a second and follows the window in front at every tick; true once alone long enough.
    fn tick_should_quit(&mut self) -> bool {
        let now = Instant::now();
        if self.last_poll.is_none_or(|last| now.duration_since(last) >= POLL) {
            self.last_poll = Some(now);
            if self.poll() {
                return true;
            }
        }
        self.show();
        if self.is_moved {
            self.is_moved = false;
            self.keep_origin();
        }
        false
    }

    fn read_sessions(&self) -> Vec<Session> {
        let now = SystemTime::now();
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return Vec::new() };
        entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if path.extension()? != "json" {
                    return None;
                }
                let written = modified(&path)?;
                if now.duration_since(written).unwrap_or_default() >= STALE {
                    return None;
                }
                let band = path.with_extension("svg");
                let band_modified = modified(&band)?;
                let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).ok()?).ok()?;
                let state = json["state"].as_str()?;
                if !STATES.contains(&state) {
                    return None;
                }
                let text = |key: &str| json[key].as_str().map(String::from);
                Some(Session {
                    id: path.file_name()?.to_string_lossy().into_owned(),
                    state: state.to_string(),
                    host: text("host"),
                    app: text("app"),
                    line: text("line"),
                    band,
                    band_modified,
                })
            })
            .collect()
    }

    /// True once no conversation has been open for a while.
    fn poll(&mut self) -> bool {
        self.sessions = self.read_sessions();
        if self.sessions.is_empty() {
            return self.last_seen.elapsed() > ALONE;
        }
        self.last_seen = Instant::now();

        let now = SystemTime::now();
        let finished: Vec<Session> = self.sessions.iter().filter(|s| s.state == "done").cloned().collect();
        self.done_now = finished.iter().map(|s| s.id.clone()).collect();
        // A finish you watched happen is already seen
        self.done_seen.retain(|id| self.done_now.contains(id));
        self.done_since.retain(|id, _| self.done_now.contains(id));
        for session in &finished {
            self.done_since.entry(session.id.clone()).or_insert(now);
        }
        self.mark_seen(host::front_window());
        self.latest_done = finished
            .iter()
            .filter(|s| !self.done_seen.contains(&s.id))
            .max_by_key(|s| self.done_since[&s.id])
            .cloned();

        let newest = |a: &&Session, b: &&Session| a.band_modified.cmp(&b.band_modified);
        let next = self
            .latest_done
            .clone()
            .or_else(|| self.sessions.iter().filter(|s| s.state == "working").max_by(newest).cloned())
            .or_else(|| self.sessions.iter().max_by(newest).cloned());
        if let Some(next) = next {
            let changed = self
                .shown
                .as_ref()
                .is_none_or(|s| s.id != next.id || s.band_modified != next.band_modified);
            if changed {
                self.draw(next);
            }
        }

        if self.prefs.hidden {
            self.wait_in_tray(true);
        } else if let Some((id, line)) = self.latest_done.as_ref().and_then(|d| Some((d.id.clone(), d.line.clone()?))) {
            if self.bubble_for.as_deref() != Some(id.as_str()) {
                self.say(&line, &id);
            }
        } else {
            self.hide_bubble();
        }
        false
    }

    /// A finish is seen once the window it ran in has been in front.
    fn mark_seen(&mut self, front: Option<HWND>) {
        let seen: Vec<String> = self
            .sessions
            .iter()
            .filter(|s| self.done_now.contains(&s.id) && s.app.as_deref().is_some_and(|app| host::is_front(app, front)))
            .map(|s| s.id.clone())
            .collect();
        self.done_seen.extend(seen);
    }

    fn is_host_in_front(&self, front: Option<HWND>) -> bool {
        self.sessions.iter().any(|s| s.app.as_deref().is_some_and(|app| host::is_front(app, front)))
    }

    /// Hidden while a conversation's window is in front, or while you hid him.
    fn show(&mut self) {
        let front = host::front_window();
        self.mark_seen(front);
        let visible = !self.prefs.hidden && !self.sessions.is_empty() && !self.is_host_in_front(front);
        if visible != self.is_visible {
            self.is_visible = visible;
            set_shown(&self.window, visible);
        }
        let balloon = visible && self.bubble_for.is_some();
        if balloon != self.is_balloon_shown {
            self.is_balloon_shown = balloon;
            set_shown(&self.balloon, balloon);
        }
        self.wait_in_tray(self.prefs.hidden);
    }

    fn draw(&mut self, session: Session) {
        self.shown = Some(session);
        self.redraw();
    }

    // A band set before the page loads is lost
    fn redraw(&self) {
        let Some(session) = &self.shown else { return };
        if !self.is_web_ready {
            return;
        }
        let Ok(svg) = std::fs::read_to_string(&session.band) else { return };
        let _ = self.web.evaluate_script(&format!("draw({})", js_string(&svg)));
    }

    fn say(&mut self, text: &str, id: &str) {
        self.bubble_for = Some(id.to_string());
        self.pending_line = Some(text.to_string());
        self.send_line();
    }

    fn send_line(&mut self) {
        if !self.is_balloon_ready {
            return;
        }
        let Some(text) = self.pending_line.take() else { return };
        let _ = self.balloon_web.evaluate_script(&format!("say({}, {})", js_string(&text), BUBBLE_TAIL_X));
    }

    fn hide_bubble(&mut self) {
        self.bubble_for = None;
        self.pending_line = None;
        if self.is_balloon_shown {
            self.is_balloon_shown = false;
            set_shown(&self.balloon, false);
        }
    }

    /// Keeps the balloon on screen above him, its tail still pointing at his head.
    fn place_balloon(&self) {
        let scale = self.window.scale_factor();
        let Ok(desk) = self.window.outer_position() else { return };
        let (w, h) = self.balloon_size;
        let (w_px, h_px) = (w * scale, h * scale);
        let head = desk.x as f64 + HEAD_X * scale;
        let mut x = head - BUBBLE_TAIL_X * scale;
        let mut y = desk.y as f64 - h_px;
        if let Some(monitor) = self.window.current_monitor() {
            let (left, top) = (monitor.position().x as f64, monitor.position().y as f64);
            let right = left + monitor.size().width as f64;
            x = x.clamp(left, (right - w_px).max(left));
            y = y.max(top);
        }
        let tail = ((head - x) / scale).clamp(BUBBLE_TAIL_MARGIN, (w - BUBBLE_TAIL_MARGIN).max(BUBBLE_TAIL_MARGIN));
        self.balloon.set_outer_position(PhysicalPosition::new(x.round() as i32, y.round() as i32));
        let _ = self.balloon_web.evaluate_script(&format!("tail({tail})"));
    }

    /// The saved position if still on a screen, else bottom right.
    fn place_desk(&self) {
        let scale = self.window.scale_factor();
        let (w, h) = (DESK_W * scale, DESK_H * scale);
        if let (Some(x), Some(y)) = (self.prefs.x, self.prefs.y) {
            let (cx, cy) = (x as f64 + w / 2.0, y as f64 + h / 2.0);
            let on_screen = self.window.available_monitors().any(|m| {
                let (p, s) = (m.position(), m.size());
                cx >= p.x as f64 && cx < (p.x + s.width as i32) as f64 && cy >= p.y as f64 && cy < (p.y + s.height as i32) as f64
            });
            if on_screen {
                self.window.set_outer_position(PhysicalPosition::new(x, y));
                return;
            }
        }
        let Some(monitor) = self.window.primary_monitor().or_else(|| self.window.current_monitor()) else { return };
        let (p, s): (PhysicalPosition<i32>, PhysicalSize<u32>) = (monitor.position(), monitor.size());
        // Above the taskbar, which tao doesn't measure: leave room for it
        let margin = 24.0 * scale;
        let taskbar = 48.0 * scale;
        let x = p.x as f64 + s.width as f64 - w - margin;
        let y = p.y as f64 + s.height as f64 - h - margin - taskbar;
        self.window.set_outer_position(PhysicalPosition::new(x.round() as i32, y.round() as i32));
    }

    fn keep_origin(&mut self) {
        if let Ok(position) = self.window.outer_position() {
            self.prefs.x = Some(position.x);
            self.prefs.y = Some(position.y);
            self.prefs.save();
        }
    }

    /// Opens the latest finished conversation, else the shown one: the Claude app's by its link, a terminal's by
    /// bringing its window back.
    fn open(&mut self) {
        let Some(target) = self.latest_done.clone().or_else(|| self.shown.clone()) else { return };
        let brought = target.app.as_deref().is_some_and(host::bring);
        if !brought {
            if let Some(id) = &target.host {
                host::open_url(&format!("claude://code/continue?session={id}"));
            }
        }
    }

    fn set_hidden(&mut self, hidden: bool) {
        self.prefs.hidden = hidden;
        self.prefs.save();
        self.show();
    }

    /// ∞ in the tray while hidden, with a check after a finish.
    fn wait_in_tray(&mut self, waiting: bool) {
        if !waiting {
            self.tray = None;
            return;
        }
        let done = self.latest_done.is_some();
        if self.tray.is_some() && self.tray_done == done {
            return;
        }
        self.tray_done = done;
        let tooltip = if done { "Satoru ∞✓ — terminó. Clic para mostrarlo" } else { "Satoru ∞ — clic para mostrarlo" };
        if let Some(tray) = &self.tray {
            let _ = tray.set_tooltip(Some(tooltip));
            let _ = tray.set_icon(Some(tray_icon(done)));
            return;
        }
        self.tray = TrayIconBuilder::new().with_icon(tray_icon(done)).with_tooltip(tooltip).build().ok();
    }

    fn handle_menus(&mut self) {
        while let Ok(event) = MenuEvent::receiver().try_recv() {
            if event.id == *self.hide_item.id() {
                self.set_hidden(true);
            }
        }
        while let Ok(event) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                self.set_hidden(false);
            }
        }
    }

    fn on_desk(&mut self, message: &str, _target: &EventLoopWindowTarget<UserEvent>) {
        match message {
            "ready" => {
                self.is_web_ready = true;
                self.redraw();
            }
            "drag" => {
                let _ = self.window.drag_window();
                // The native move swallows the mouseup: the page never hears the drag end
                let _ = self.web.evaluate_script("reset()");
                self.is_moved = true;
            }
            "moved" => self.is_moved = true,
            "click" => self.open(),
            "menu" => unsafe {
                self.menu.show_context_menu_for_hwnd(self.window.hwnd() as _, None);
            },
            _ => {}
        }
    }

    fn on_balloon(&mut self, message: &str) {
        if message == "ready" {
            self.is_balloon_ready = true;
            self.send_line();
        } else if message == "click" {
            self.open();
        } else if let Some(size) = message.strip_prefix("size:") {
            let mut parts = size.split(',').filter_map(|n| n.parse::<f64>().ok());
            if let (Some(w), Some(h)) = (parts.next(), parts.next()) {
                self.balloon_size = (w, h);
                self.balloon.set_inner_size(LogicalSize::new(w, h));
                self.place_balloon();
            }
        }
    }
}

/// The tray's ∞: a purple ring, filled when he has a finish to tell.
fn tray_icon(done: bool) -> Icon {
    const SIZE: u32 = 32;
    let mut rgba = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    let c = SIZE as f32 / 2.0 - 0.5;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 - c).powi(2) + (y as f32 - c).powi(2)).sqrt();
            let on = if done { d <= 13.0 } else { (9.5..=13.0).contains(&d) };
            rgba.extend_from_slice(if on { &[143, 84, 245, 255] } else { &[0, 0, 0, 0] });
        }
    }
    Icon::from_rgba(rgba, SIZE, SIZE).expect("icon")
}
