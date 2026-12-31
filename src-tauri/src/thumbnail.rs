//! Explorer's thumbnails (IShellItemImageFactory): photo/video previews, document previews where a
//! handler is installed, and the large icon otherwise. Served through the `jdirthumb` URI scheme
//! as a 32-bit BMP so the WebView can decode, lazy-load and cache it like any image.

/// Percent-decode a URI path component (UTF-8).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
            if let Some(v) = hex {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Wrap top-down, straight-alpha BGRA pixels in a BITMAPV5 file (bottom-up rows are not needed:
/// a negative height marks top-down).
pub fn bmp_from_bgra(w: u32, h: u32, bgra: &[u8]) -> Vec<u8> {
    let header = 14u32 + 124;
    let size = header + bgra.len() as u32;
    let mut v = Vec::with_capacity(size as usize);
    v.extend_from_slice(b"BM");
    v.extend_from_slice(&size.to_le_bytes());
    v.extend_from_slice(&0u32.to_le_bytes());
    v.extend_from_slice(&header.to_le_bytes());
    // BITMAPV5HEADER
    v.extend_from_slice(&124u32.to_le_bytes());
    v.extend_from_slice(&(w as i32).to_le_bytes());
    v.extend_from_slice(&(-(h as i32)).to_le_bytes());
    v.extend_from_slice(&1u16.to_le_bytes());
    v.extend_from_slice(&32u16.to_le_bytes());
    v.extend_from_slice(&3u32.to_le_bytes()); // BI_BITFIELDS
    v.extend_from_slice(&(bgra.len() as u32).to_le_bytes());
    v.extend_from_slice(&2835i32.to_le_bytes());
    v.extend_from_slice(&2835i32.to_le_bytes());
    v.extend_from_slice(&0u32.to_le_bytes());
    v.extend_from_slice(&0u32.to_le_bytes());
    v.extend_from_slice(&0x00FF_0000u32.to_le_bytes()); // R
    v.extend_from_slice(&0x0000_FF00u32.to_le_bytes()); // G
    v.extend_from_slice(&0x0000_00FFu32.to_le_bytes()); // B
    v.extend_from_slice(&0xFF00_0000u32.to_le_bytes()); // A
    v.extend_from_slice(b"BGRs"); // LCS_sRGB
    v.extend_from_slice(&[0u8; 36]); // endpoints
    v.extend_from_slice(&[0u8; 12]); // gamma
    v.extend_from_slice(&4u32.to_le_bytes()); // LCS_GM_IMAGES
    v.extend_from_slice(&[0u8; 12]); // profile data/size/reserved
    v.extend_from_slice(bgra);
    v
}

#[cfg(windows)]
pub fn thumbnail_bmp(path: &str, size: u32) -> Result<Vec<u8>, String> {
    imp::thumbnail(path, size).map(|(w, h, px)| bmp_from_bgra(w, h, &px))
}

#[cfg(not(windows))]
pub fn thumbnail_bmp(_path: &str, _size: u32) -> Result<Vec<u8>, String> {
    Err("unsupported".into())
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
        DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_RESIZETOFIT,
    };

    pub fn thumbnail(path: &str, size: u32) -> Result<(u32, u32, Vec<u8>), String> {
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let r = run(path, size);
            if init.is_ok() {
                CoUninitialize();
            }
            r
        }
    }

    unsafe fn run(path: &str, size: u32) -> Result<(u32, u32, Vec<u8>), String> {
        let w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let factory: IShellItemImageFactory =
            unsafe { SHCreateItemFromParsingName(PCWSTR(w.as_ptr()), None) }.map_err(|e| e.to_string())?;
        let s = size as i32;
        let hbmp = unsafe { factory.GetImage(SIZE { cx: s, cy: s }, SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK) }
            .map_err(|e| e.to_string())?;
        let obj = HGDIOBJ(hbmp.0);
        let mut bm = BITMAP::default();
        let got = unsafe { GetObjectW(obj, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut c_void)) };
        if got == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0 {
            unsafe {
                let _ = DeleteObject(obj);
            }
            return Err("bitmap".into());
        }
        let (bw, bh) = (bm.bmWidth as u32, bm.bmHeight as u32);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: bw as i32,
                biHeight: -(bh as i32),
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut px = vec![0u8; (bw * bh * 4) as usize];
        let dc = unsafe { GetDC(None) };
        let lines = unsafe {
            GetDIBits(dc, hbmp, 0, bh, Some(px.as_mut_ptr() as *mut c_void), &mut info, DIB_RGB_COLORS)
        };
        unsafe {
            ReleaseDC(None, dc);
            let _ = DeleteObject(obj);
        }
        if lines == 0 {
            return Err("pixels".into());
        }
        // Photos come back with alpha 0 everywhere; icons come premultiplied.
        if px.chunks_exact(4).all(|p| p[3] == 0) {
            for p in px.chunks_exact_mut(4) {
                p[3] = 255;
            }
        } else {
            for p in px.chunks_exact_mut(4) {
                let a = p[3] as u32;
                if a != 0 && a != 255 {
                    for c in &mut p[..3] {
                        *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                    }
                }
            }
        }
        Ok((bw, bh, px))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_korean_path() {
        assert_eq!(percent_decode("C%3A%5C%ED%95%9C%EA%B8%80.jpg"), "C:\\한글.jpg");
        assert_eq!(percent_decode("a%2"), "a%2");
    }

    #[test]
    fn bmp_header_size() {
        let b = bmp_from_bgra(1, 1, &[1, 2, 3, 4]);
        assert_eq!(b.len(), 14 + 124 + 4);
        assert_eq!(&b[0..2], b"BM");
    }
}

type Job = (String, u32, Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>);

/// Run thumbnail extraction on a few background workers so a folder of photos or videos never
/// blocks the UI or spawns one thread per image.
pub fn enqueue(path: String, size: u32, done: Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>) {
    use std::sync::mpsc::{channel, Sender};
    use std::sync::{Arc, Mutex, OnceLock};
    static POOL: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    let tx = POOL.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        for i in 0..4 {
            let rx = rx.clone();
            let _ = std::thread::Builder::new().name(format!("jdir-thumb-{i}")).spawn(move || loop {
                let job = match rx.lock() {
                    Ok(r) => r.recv(),
                    Err(_) => return,
                };
                let Ok((p, s, cb)) = job else { return };
                let r = std::panic::catch_unwind(|| thumbnail_bmp(&p, s)).unwrap_or_else(|_| Err("panic".into()));
                cb(r);
            });
        }
        Mutex::new(tx)
    });
    if let Ok(tx) = tx.lock() {
        let _ = tx.send((path, size, done));
    }
}
