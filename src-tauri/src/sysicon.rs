//! The icons Windows Explorer shows for files: per extension (the associated program's icon,
//! e.g. 한글 for .hwp) or per file for .exe/.lnk/.ico, which carry their own icon.
//! Returned as raw RGBA so the frontend can turn them into images without an encoder here.

use serde::{Deserialize, Serialize};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct IconRequest {
    /// A real file path (per-file icons) or just "x.<ext>" (per-extension icons).
    pub path: String,
    /// True when `path` is only a name and the file need not exist.
    pub by_extension: bool,
}

#[derive(Serialize, Debug)]
pub struct IconImage {
    pub w: u32,
    pub h: u32,
    /// RGBA, base64.
    pub rgba: String,
}

#[cfg(windows)]
mod imp {
    use super::{IconImage, IconRequest};
    use base64::Engine;
    use std::ffi::c_void;
    use windows_sys::core::GUID;
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, DIB_RGB_COLORS,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Controls::{ImageList_GetIcon, HIMAGELIST};
    use windows_sys::Win32::UI::Shell::{
        SHGetFileInfoW, SHGetImageList, SHFILEINFOW, SHGFI_ICON, SHGFI_OVERLAYINDEX, SHGFI_SMALLICON,
        SHGFI_SYSICONINDEX, SHGFI_USEFILEATTRIBUTES,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    const SHIL_LARGE: i32 = 0; // 32 px
    const SHIL_EXTRALARGE: i32 = 2; // 48 px
    const ILD_TRANSPARENT: u32 = 1;
    const IID_IMAGELIST: GUID = GUID::from_u128(0x46eb5926_582e_4017_9fdf_e8998daa0950);

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    unsafe fn bitmap_bits(hdc: *mut c_void, hbm: *mut c_void, w: i32, h: i32) -> Option<Vec<u8>> {
        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB as u32,
            ..std::mem::zeroed()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let lines = GetDIBits(hdc as _, hbm as _, 0, h as u32, buf.as_mut_ptr() as _, &mut bmi, DIB_RGB_COLORS);
        if lines == 0 {
            None
        } else {
            Some(buf)
        }
    }

    unsafe fn icon_to_rgba(hicon: HICON) -> Option<IconImage> {
        let mut ii: ICONINFO = std::mem::zeroed();
        if GetIconInfo(hicon, &mut ii) == 0 {
            return None;
        }
        let color = ii.hbmColor;
        let mask = ii.hbmMask;
        let result = (|| {
            if color.is_null() {
                return None;
            }
            let mut bm: BITMAP = std::mem::zeroed();
            if GetObjectW(color as _, std::mem::size_of::<BITMAP>() as i32, &mut bm as *mut _ as _) == 0 {
                return None;
            }
            let (w, h) = (bm.bmWidth, bm.bmHeight);
            if w <= 0 || h <= 0 || w > 256 || h > 256 {
                return None;
            }
            let hdc = GetDC(std::ptr::null_mut());
            let bgra = bitmap_bits(hdc as _, color as _, w, h);
            let mask_bits = if mask.is_null() { None } else { bitmap_bits(hdc as _, mask as _, w, h) };
            ReleaseDC(std::ptr::null_mut(), hdc);
            let mut px = bgra?;
            let has_alpha = px.chunks_exact(4).any(|p| p[3] != 0);
            for (i, p) in px.chunks_exact_mut(4).enumerate() {
                p.swap(0, 2); // BGRA -> RGBA
                if !has_alpha {
                    // Old-style icon: the mask says which pixels are transparent (white = transparent).
                    let transparent = mask_bits.as_ref().map(|m| m[i * 4] != 0).unwrap_or(false);
                    p[3] = if transparent { 0 } else { 255 };
                }
            }
            Some(IconImage {
                w: w as u32,
                h: h as u32,
                rgba: base64::engine::general_purpose::STANDARD.encode(&px),
            })
        })();
        if !color.is_null() {
            DeleteObject(color as _);
        }
        if !mask.is_null() {
            DeleteObject(mask as _);
        }
        result
    }

    pub fn file_icons(reqs: Vec<IconRequest>, large: bool) -> Vec<Option<IconImage>> {
        unsafe {
            // SHGetFileInfo needs COM on this thread (shell extensions, overlay handlers).
            let _ = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            let mut list: *mut c_void = std::ptr::null_mut();
            let which = if large { SHIL_EXTRALARGE } else { SHIL_LARGE };
            if SHGetImageList(which, &IID_IMAGELIST, &mut list) < 0 || list.is_null() {
                return reqs.iter().map(|_| None).collect();
            }
            let out = reqs
                .iter()
                .map(|r| {
                    let mut sfi: SHFILEINFOW = std::mem::zeroed();
                    let name = wide(&r.path);
                    // Per-file lookups also ask for the overlay (the shortcut arrow on .lnk files).
                    let flags = if r.by_extension {
                        SHGFI_SYSICONINDEX | SHGFI_USEFILEATTRIBUTES
                    } else {
                        SHGFI_SYSICONINDEX | SHGFI_ICON | SHGFI_SMALLICON | SHGFI_OVERLAYINDEX
                    };
                    let ok = SHGetFileInfoW(
                        name.as_ptr(),
                        FILE_ATTRIBUTE_NORMAL,
                        &mut sfi,
                        std::mem::size_of::<SHFILEINFOW>() as u32,
                        flags,
                    );
                    if ok == 0 {
                        return None;
                    }
                    if !sfi.hIcon.is_null() {
                        DestroyIcon(sfi.hIcon);
                    }
                    let (index, overlay) = if r.by_extension {
                        (sfi.iIcon, 0u32)
                    } else {
                        (sfi.iIcon & 0x00FF_FFFF, ((sfi.iIcon as u32) >> 24) & 0xFF)
                    };
                    // INDEXTOOVERLAYMASK(i) = i << 8
                    let hicon = ImageList_GetIcon(list as HIMAGELIST, index, ILD_TRANSPARENT | (overlay << 8));
                    if hicon.is_null() {
                        return None;
                    }
                    let img = icon_to_rgba(hicon);
                    DestroyIcon(hicon);
                    img
                })
                .collect();
            // IImageList::Release (IUnknown vtable slot 2)
            let vtbl = *(list as *const *const usize);
            let release: extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(*vtbl.add(2));
            release(list);
            out
        }
    }
}

#[cfg(windows)]
pub use imp::file_icons;

#[cfg(not(windows))]
pub fn file_icons(reqs: Vec<IconRequest>, _large: bool) -> Vec<Option<IconImage>> {
    reqs.iter().map(|_| None).collect()
}
