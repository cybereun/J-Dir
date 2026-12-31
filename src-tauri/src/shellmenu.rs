//! The real Windows right-click menu (IContextMenu) for files, folders, or a folder background.
//!
//! The menu runs on one long-lived STA thread that owns a tiny hidden window. That window is the
//! popup's owner and forwards the owner-draw / submenu messages to IContextMenu2/3, so "Send to",
//! "Open with" and "New" fill in like they do in Explorer. Some shell verbs keep working after
//! InvokeCommand returns, so the thread keeps pumping messages for the life of the app.

use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ShellMenuResult {
    /// Canonical verb of the chosen command ("open", "delete", "rename", "properties", ...), when
    /// the handler reports one. Empty when the menu was dismissed.
    pub verb: String,
    /// True when a command was chosen.
    pub chosen: bool,
    /// True when J-Dir should do the command itself instead (rename: in-place edit in the pane).
    pub handled_by_app: bool,
}

#[cfg(not(windows))]
pub fn show(_owner: isize, _paths: Vec<String>, _folder: Option<String>, _extended: bool) -> Result<ShellMenuResult, String> {
    Err("Windows에서만 쓸 수 있습니다.".into())
}

#[cfg(windows)]
pub use imp::show;

#[cfg(windows)]
mod imp {
    use super::ShellMenuResult;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use windows::core::{Interface as _, PCSTR, PCWSTR, PSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Ole::OleInitialize;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_SHIFT};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        IContextMenu, IContextMenu2, IContextMenu3, IShellFolder, ILFindLastID, SHBindToObject,
        SHBindToParent, SHParseDisplayName, CMF_CANRENAME, CMF_EXPLORE, CMF_EXTENDEDVERBS,
        CMF_NORMAL, CMINVOKECOMMANDINFO, CMINVOKECOMMANDINFOEX, GCS_VERBW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DispatchMessageW,
        GetCursorPos, GetMessageW, PostMessageW, RegisterClassW, SetForegroundWindow,
        TrackPopupMenuEx, TranslateMessage, HMENU, MSG, SW_SHOWNORMAL, TPM_RETURNCMD,
        TPM_RIGHTBUTTON, WM_APP, WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM,
        WM_MENUCHAR, WM_NULL, WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
    };

    const ID_FIRST: u32 = 1;
    const ID_LAST: u32 = 0x7FFF;
    const WM_JDIR_REQUEST: u32 = WM_APP + 0x31;
    const CMIC_MASK_UNICODE: u32 = 0x0000_4000;
    const CMIC_MASK_PTINVOKE: u32 = 0x2000_0000;
    const CMIC_MASK_SHIFT_DOWN: u32 = 0x1000_0000;
    const CMIC_MASK_CONTROL_DOWN: u32 = 0x4000_0000;

    struct Request {
        owner: isize,
        paths: Vec<String>,
        folder: Option<String>,
        extended: bool,
        reply: Sender<Result<ShellMenuResult, String>>,
    }

    static QUEUE: OnceLock<Mutex<Sender<Request>>> = OnceLock::new();
    static HELPER: AtomicIsize = AtomicIsize::new(0);

    thread_local! {
        static ACTIVE: RefCell<Option<IContextMenu>> = const { RefCell::new(None) };
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn show(owner: isize, paths: Vec<String>, folder: Option<String>, extended: bool) -> Result<ShellMenuResult, String> {
        let tx = QUEUE
            .get_or_init(|| {
                let (tx, rx) = channel::<Request>();
                std::thread::Builder::new()
                    .name("jdir-shell-menu".into())
                    .spawn(move || menu_thread(rx))
                    .expect("spawn shell menu thread");
                Mutex::new(tx)
            })
            .lock()
            .map_err(|_| "메뉴 스레드 오류".to_string())?
            .clone();
        let (reply, wait) = channel();
        tx.send(Request { owner, paths, folder, extended, reply })
            .map_err(|_| "메뉴 스레드가 멈췄습니다.".to_string())?;
        // Wake the thread: its window may not exist for a moment on the very first call.
        for _ in 0..100 {
            let h = HELPER.load(Ordering::SeqCst);
            if h != 0 {
                unsafe {
                    let _ = PostMessageW(Some(HWND(h as *mut c_void)), WM_JDIR_REQUEST, WPARAM(0), LPARAM(0));
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        wait.recv().map_err(|_| "메뉴 스레드가 응답하지 않습니다.".to_string())?
    }

    fn menu_thread(rx: Receiver<Request>) {
        unsafe {
            let _ = OleInitialize(None);
            let hinst = GetModuleHandleW(None).unwrap_or_default();
            let class = wide("JDirShellMenuHost");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(host_proc),
                hInstance: hinst.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                ..Default::default()
            };
            RegisterClassW(&wc);
            let hwnd = match CreateWindowExW(
                WS_EX_TOOLWINDOW,
                PCWSTR(class.as_ptr()),
                PCWSTR(class.as_ptr()),
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None,
                Some(hinst.into()),
                None,
            ) {
                Ok(h) => h,
                Err(e) => {
                    // Fail every request so callers do not hang.
                    while let Ok(r) = rx.recv() {
                        let _ = r.reply.send(Err(format!("메뉴 창을 만들지 못했습니다: {e}")));
                    }
                    return;
                }
            };
            HELPER.store(hwnd.0 as isize, Ordering::SeqCst);
            RX.with(|cell| *cell.borrow_mut() = Some(rx));

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                if msg.message == WM_JDIR_REQUEST {
                    drain_requests(hwnd);
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    thread_local! {
        static RX: RefCell<Option<Receiver<Request>>> = const { RefCell::new(None) };
    }

    fn drain_requests(host: HWND) {
        loop {
            let req = RX.with(|cell| cell.borrow().as_ref().and_then(|rx| rx.try_recv().ok()));
            let Some(req) = req else { break };
            let result = unsafe { run_menu(host, &req) };
            let _ = req.reply.send(result);
        }
    }

    unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
            let handled = ACTIVE.with(|cell| {
                let menu = cell.borrow();
                let menu = menu.as_ref()?;
                if let Ok(cm3) = menu.cast::<IContextMenu3>() {
                    let mut res = LRESULT(0);
                    if unsafe { cm3.HandleMenuMsg2(msg, wp, lp, Some(&mut res)) }.is_ok() {
                        return Some(res);
                    }
                } else if let Ok(cm2) = menu.cast::<IContextMenu2>() {
                    if unsafe { cm2.HandleMenuMsg(msg, wp, lp) }.is_ok() {
                        return Some(LRESULT(0));
                    }
                }
                None
            });
            if let Some(r) = handled {
                return r;
            }
        }
        unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
    }

    struct Pidl(*mut ITEMIDLIST);
    impl Drop for Pidl {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0 as *const c_void)) };
            }
        }
    }

    unsafe fn parse(path: &str) -> Result<Pidl, String> {
        let w = wide(path);
        let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        unsafe { SHParseDisplayName(PCWSTR(w.as_ptr()), None, &mut pidl, 0, None) }
            .map_err(|e| format!("경로를 셸에서 찾지 못했습니다: {path} ({e})"))?;
        Ok(Pidl(pidl))
    }

    unsafe fn menu_for_items(owner: HWND, paths: &[String]) -> Result<IContextMenu, String> {
        let pidls = paths.iter().map(|p| unsafe { parse(p) }).collect::<Result<Vec<_>, _>>()?;
        let parent: IShellFolder = unsafe { SHBindToParent(pidls[0].0, None) }
            .map_err(|e| format!("상위 폴더를 열지 못했습니다: {e}"))?;
        let children: Vec<*const ITEMIDLIST> =
            pidls.iter().map(|p| unsafe { ILFindLastID(p.0) } as *const ITEMIDLIST).collect();
        unsafe { parent.GetUIObjectOf::<IContextMenu>(owner, &children, None) }
            .map_err(|e| format!("메뉴를 가져오지 못했습니다: {e}"))
    }

    unsafe fn menu_for_background(owner: HWND, folder: &str) -> Result<IContextMenu, String> {
        let pidl = unsafe { parse(folder) }?;
        let sf: IShellFolder = unsafe { SHBindToObject(None, pidl.0, None) }
            .map_err(|e| format!("폴더를 열지 못했습니다: {e}"))?;
        unsafe { sf.CreateViewObject(owner) }.map_err(|e| format!("메뉴를 가져오지 못했습니다: {e}"))
    }

    unsafe fn verb_of(menu: &IContextMenu, offset: u32) -> String {
        let mut buf = [0u16; 128];
        let ok = unsafe {
            menu.GetCommandString(offset as usize, GCS_VERBW, None, PSTR(buf.as_mut_ptr() as *mut u8), buf.len() as u32)
        };
        if ok.is_err() {
            return String::new();
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..n]).to_ascii_lowercase()
    }

    unsafe fn run_menu(host: HWND, req: &Request) -> Result<ShellMenuResult, String> {
        let owner = HWND(req.owner as *mut c_void);
        let menu = if req.paths.is_empty() {
            let folder = req.folder.as_deref().ok_or("열 폴더가 없습니다.")?;
            unsafe { menu_for_background(owner, folder) }?
        } else {
            unsafe { menu_for_items(owner, &req.paths) }?
        };

        let hmenu: HMENU = unsafe { CreatePopupMenu() }.map_err(|e| e.to_string())?;
        let mut flags = CMF_NORMAL | CMF_EXPLORE;
        if !req.paths.is_empty() {
            flags |= CMF_CANRENAME;
        }
        if req.extended {
            flags |= CMF_EXTENDEDVERBS;
        }
        let hr = unsafe { menu.QueryContextMenu(hmenu, 0, ID_FIRST, ID_LAST, flags) };
        if let Err(e) = hr.ok() {
            unsafe {
                let _ = DestroyMenu(hmenu);
            }
            return Err(format!("메뉴를 만들지 못했습니다: {e}"));
        }

        ACTIVE.with(|cell| *cell.borrow_mut() = Some(menu.clone()));
        let mut pt = POINT::default();
        let cmd = unsafe {
            let _ = GetCursorPos(&mut pt);
            let _ = SetForegroundWindow(host);
            let c = TrackPopupMenuEx(hmenu, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, pt.x, pt.y, host, None);
            let _ = PostMessageW(Some(host), WM_NULL, WPARAM(0), LPARAM(0));
            c.0 as u32
        };
        ACTIVE.with(|cell| *cell.borrow_mut() = None);

        let result = if cmd >= ID_FIRST && cmd <= ID_LAST {
            let offset = cmd - ID_FIRST;
            let verb = unsafe { verb_of(&menu, offset) };
            unsafe {
                let _ = SetForegroundWindow(owner);
            }
            if verb == "rename" {
                ShellMenuResult { verb, chosen: true, handled_by_app: true }
            } else {
                let dir_w = req.folder.as_deref().map(wide);
                let mut mask = CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE;
                unsafe {
                    if GetKeyState(VK_SHIFT.0 as i32) < 0 {
                        mask |= CMIC_MASK_SHIFT_DOWN;
                    }
                    if GetKeyState(VK_CONTROL.0 as i32) < 0 {
                        mask |= CMIC_MASK_CONTROL_DOWN;
                    }
                }
                let verb_id = offset as usize as *const u8;
                let info = CMINVOKECOMMANDINFOEX {
                    cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                    fMask: mask,
                    hwnd: owner,
                    lpVerb: PCSTR(verb_id),
                    lpVerbW: PCWSTR(verb_id as *const u16),
                    lpDirectoryW: dir_w.as_ref().map(|d| PCWSTR(d.as_ptr())).unwrap_or(PCWSTR::null()),
                    nShow: SW_SHOWNORMAL.0,
                    ptInvoke: pt,
                    ..Default::default()
                };
                unsafe { menu.InvokeCommand(&info as *const CMINVOKECOMMANDINFOEX as *const CMINVOKECOMMANDINFO) }
                    .map_err(|e| format!("메뉴 명령을 실행하지 못했습니다: {e}"))?;
                ShellMenuResult { verb, chosen: true, handled_by_app: false }
            }
        } else {
            unsafe {
                let _ = SetForegroundWindow(owner);
            }
            ShellMenuResult::default()
        };
        unsafe {
            let _ = DestroyMenu(hmenu);
        }
        Ok(result)
    }
}
