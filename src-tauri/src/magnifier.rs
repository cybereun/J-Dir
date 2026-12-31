//! A real magnifying lens: a round, click-through, always-on-top window that follows the mouse
//! and shows the screen under it enlarged (Windows Magnification API). It only appears while the
//! cursor is over J-Dir's main window.

use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};

/// Zoom ×100 (200 = 2×) and lens diameter in DIPs, read by the lens thread on every frame.
static ZOOM: AtomicU32 = AtomicU32::new(200);
static SIZE: AtomicU32 = AtomicU32::new(240);
static OWNER: AtomicIsize = AtomicIsize::new(0);
static HOST: AtomicIsize = AtomicIsize::new(0);

pub const ZOOM_MIN: u32 = 125;
pub const ZOOM_MAX: u32 = 600;
pub const SIZE_MIN: u32 = 140;
pub const SIZE_MAX: u32 = 480;

pub fn configure(zoom_pct: u32, size: u32) {
    ZOOM.store(zoom_pct.clamp(ZOOM_MIN, ZOOM_MAX), Ordering::SeqCst);
    SIZE.store(size.clamp(SIZE_MIN, SIZE_MAX), Ordering::SeqCst);
}

pub fn is_on() -> bool {
    HOST.load(Ordering::SeqCst) != 0
}

#[cfg(not(windows))]
pub fn set_enabled(_owner: isize, _on: bool) -> Result<bool, String> {
    Err("Windows에서만 쓸 수 있습니다.".into())
}

#[cfg(windows)]
pub use imp::set_enabled;

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::sync::mpsc::channel;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{CreateEllipticRgn, CreateSolidBrush, HBRUSH, SetWindowRgn};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::Magnification::{
        MagInitialize, MagSetWindowFilterList, MagSetWindowSource, MagSetWindowTransform, MagUninitialize,
        MAGTRANSFORM, MS_SHOWMAGNIFIEDCURSOR, MW_FILTERMODE_EXCLUDE, WC_MAGNIFIER,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, 
        GetWindowRect, IsIconic, IsWindow, PeekMessageW, PostMessageW, PostQuitMessage, RegisterClassW, SetLayeredWindowAttributes,
        SetWindowPos, ShowWindow, TranslateMessage, HWND_TOPMOST, LWA_ALPHA, MSG, SWP_NOACTIVATE,
        SW_HIDE, SW_SHOWNA, WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WM_QUIT, PM_REMOVE, WNDCLASSW, WS_CHILD, WS_EX_LAYERED,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP, WS_VISIBLE,
    };

    const RING: i32 = 3;

    thread_local! {
        static LENS: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
        static LAST: std::cell::Cell<(i32, i32, i32, u32, bool)> = const { std::cell::Cell::new((i32::MIN, 0, 0, 0, false)) };
    }

    /// Turn the lens on or off; returns the new state.
    pub fn set_enabled(owner: isize, on: bool) -> Result<bool, String> {
        OWNER.store(owner, Ordering::SeqCst);
        let host = HOST.load(Ordering::SeqCst);
        if !on {
            if host != 0 {
                unsafe {
                    let _ = PostMessageW(Some(HWND(host as *mut c_void)), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
            return Ok(false);
        }
        if host != 0 {
            return Ok(true);
        }
        let (tx, rx) = channel::<Result<(), String>>();
        std::thread::Builder::new()
            .name("jdir-magnifier".into())
            .spawn(move || unsafe { lens_thread(tx) })
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|_| "돋보기를 시작하지 못했습니다.".to_string())??;
        Ok(true)
    }

    unsafe fn lens_thread(ready: std::sync::mpsc::Sender<Result<(), String>>) {
        unsafe {
            if !MagInitialize().as_bool() {
                let _ = ready.send(Err("Windows 돋보기 기능(Magnification)을 쓸 수 없습니다.".into()));
                return;
            }
            let hinst = GetModuleHandleW(None).unwrap_or_default();
            let class = w!("JDirLensHost");
            let brush: HBRUSH = CreateSolidBrush(COLORREF(0x00F6_823B)); // BGR of #3b82f6
            let wc = WNDCLASSW {
                lpfnWndProc: Some(host_proc),
                hInstance: hinst.into(),
                lpszClassName: class,
                hbrBackground: brush,
                ..Default::default()
            };
            RegisterClassW(&wc);
            let host = match CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class,
                w!("J-Dir 돋보기"),
                WS_POPUP,
                0,
                0,
                10,
                10,
                None,
                None,
                Some(hinst.into()),
                None,
            ) {
                Ok(h) => h,
                Err(e) => {
                    let _ = MagUninitialize();
                    let _ = ready.send(Err(format!("돋보기 창을 만들지 못했습니다: {e}")));
                    return;
                }
            };
            let _ = SetLayeredWindowAttributes(host, COLORREF(0), 255, LWA_ALPHA);
            let lens = match CreateWindowExW(
                Default::default(),
                WC_MAGNIFIER,
                PCWSTR::null(),
                WS_CHILD | WS_VISIBLE | WINDOW_STYLE(MS_SHOWMAGNIFIEDCURSOR as u32),
                RING,
                RING,
                4,
                4,
                Some(host),
                None,
                Some(hinst.into()),
                None,
            ) {
                Ok(h) => h,
                Err(e) => {
                    let _ = DestroyWindow(host);
                    let _ = MagUninitialize();
                    let _ = ready.send(Err(format!("돋보기를 만들지 못했습니다: {e}")));
                    return;
                }
            };
            let mut exclude = [host];
            let _ = MagSetWindowFilterList(lens, MW_FILTERMODE_EXCLUDE, 1, exclude.as_mut_ptr());
            LENS.with(|c| c.set(lens.0 as isize));
            HOST.store(host.0 as isize, Ordering::SeqCst);
            let _ = ready.send(Ok(()));

            // Our own ~60 fps loop: the magnifier keeps repainting, and pending WM_PAINT would
            // starve WM_TIMER, so a timer never fires.
            let mut msg = MSG::default();
            'run: loop {
                for _ in 0..64 {
                    if !PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                        break;
                    }
                    if msg.message == WM_QUIT {
                        break 'run;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                if !IsWindow(Some(host)).as_bool() {
                    break;
                }
                tick(host);
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            HOST.store(0, Ordering::SeqCst);
            let _ = MagUninitialize();
        }
    }

    unsafe fn tick(host: HWND) {
        unsafe {
            let lens = HWND(LENS.with(|c| c.get()) as *mut c_void);
            let owner = HWND(OWNER.load(Ordering::SeqCst) as *mut c_void);
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            let mut wr = RECT::default();
            let inside = !owner.0.is_null()
                && !IsIconic(owner).as_bool()
                && GetWindowRect(owner, &mut wr).is_ok()
                && pt.x >= wr.left
                && pt.x < wr.right
                && pt.y >= wr.top
                && pt.y < wr.bottom;
            if !inside {
                if LAST.with(|c| c.get().4) {
                    let _ = ShowWindow(host, SW_HIDE);
                    LAST.with(|c| c.set((i32::MIN, 0, 0, 0, false)));
                }
                return;
            }
            let dpi = if owner.0.is_null() { 96 } else { GetDpiForWindow(owner).max(96) };
            let d = (SIZE.load(Ordering::SeqCst) * dpi / 96) as i32;
            let zoom = ZOOM.load(Ordering::SeqCst);
            let last = LAST.with(|c| c.get());
            let resized = last.2 != d || last.3 != zoom || !last.4;
            if last.0 != pt.x || last.1 != pt.y || resized {
                let (x, y) = (pt.x - d / 2, pt.y - d / 2);
                let _ = SetWindowPos(host, Some(HWND_TOPMOST), x, y, d, d, SWP_NOACTIVATE);
            }
            if resized {
                let inner = d - RING * 2;
                let _ = SetWindowPos(lens, None, RING, RING, inner, inner, SWP_NOACTIVATE);
                SetWindowRgn(host, Some(CreateEllipticRgn(0, 0, d + 1, d + 1)), true);
                SetWindowRgn(lens, Some(CreateEllipticRgn(0, 0, inner + 1, inner + 1)), true);
                let z = zoom as f32 / 100.0;
                let mut t = MAGTRANSFORM { v: [z, 0.0, 0.0, 0.0, z, 0.0, 0.0, 0.0, 1.0] };
                let _ = MagSetWindowTransform(lens, &mut t);
            }
            // Source rectangle: the area under the lens, shrunk by the zoom, centred on the cursor.
            let src = ((d - RING * 2) as f32 * 100.0 / zoom as f32) as i32;
            let r = RECT { left: pt.x - src / 2, top: pt.y - src / 2, right: pt.x - src / 2 + src, bottom: pt.y - src / 2 + src };
            let _ = MagSetWindowSource(lens, r);
            if !last.4 {
                let _ = ShowWindow(host, SW_SHOWNA);
            }
            LAST.with(|c| c.set((pt.x, pt.y, d, zoom, true)));
        }
    }

    unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        unsafe {
            match msg {
                WM_CLOSE => {
                    let _ = DestroyWindow(hwnd);
                    LRESULT(0)
                }
                WM_DESTROY => {
                    PostQuitMessage(0);
                    LRESULT(0)
                }
                _ => DefWindowProcW(hwnd, msg, wp, lp),
            }
        }
    }
}
