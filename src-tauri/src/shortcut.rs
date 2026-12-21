//! Reads where a Windows shortcut (.lnk) points, without COM, by parsing the Shell Link
//! binary format (MS-SHLLINK). Used so double-clicking a shortcut to a folder opens that
//! folder inside the J-Dir pane instead of launching Explorer.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutTarget {
    pub target: String,
    pub is_dir: bool,
    pub exists: bool,
}

const HAS_ID_LIST: u32 = 0x1;
const HAS_LINK_INFO: u32 = 0x2;
const HAS_NAME: u32 = 0x4;
const HAS_RELATIVE_PATH: u32 = 0x8;
const HAS_WORKING_DIR: u32 = 0x10;
const HAS_ARGUMENTS: u32 = 0x20;
const HAS_ICON_LOCATION: u32 = 0x40;
const IS_UNICODE: u32 = 0x80;

fn u16_at(b: &[u8], o: usize) -> Option<u16> {
    b.get(o..o + 2).map(|s| u16::from_le_bytes([s[0], s[1]]))
}
fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    b.get(o..o + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// NUL-terminated UTF-16 string starting at `o`.
fn wstr_at(b: &[u8], o: usize) -> Option<String> {
    let mut units = Vec::new();
    let mut i = o;
    loop {
        let u = u16_at(b, i)?;
        if u == 0 {
            break;
        }
        units.push(u);
        i += 2;
    }
    Some(String::from_utf16_lossy(&units))
}

/// NUL-terminated string in the system ANSI code page (CP949 on Korean Windows).
fn astr_at(b: &[u8], o: usize) -> Option<String> {
    let rest = b.get(o..)?;
    let end = rest.iter().position(|&c| c == 0)?;
    Some(ansi_to_string(&rest[..end]))
}

fn ansi_to_string(bytes: &[u8]) -> String {
    if bytes.is_ascii() {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_ACP};
        unsafe {
            let n = MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), bytes.len() as i32, std::ptr::null_mut(), 0);
            if n > 0 {
                let mut buf = vec![0u16; n as usize];
                MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), bytes.len() as i32, buf.as_mut_ptr(), n);
                return String::from_utf16_lossy(&buf);
            }
        }
    }
    let (s, _, _) = encoding_rs::EUC_KR.decode(bytes);
    s.into_owned()
}

#[cfg(windows)]
fn expand_env(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    use windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW;
    let src: Vec<u16> = s.encode_utf16().chain([0]).collect();
    unsafe {
        let n = ExpandEnvironmentStringsW(src.as_ptr(), std::ptr::null_mut(), 0);
        if n == 0 {
            return s.to_string();
        }
        let mut buf = vec![0u16; n as usize];
        ExpandEnvironmentStringsW(src.as_ptr(), buf.as_mut_ptr(), n);
        String::from_utf16_lossy(&buf[..(n as usize).saturating_sub(1)])
    }
}
#[cfg(not(windows))]
fn expand_env(s: &str) -> String {
    s.to_string()
}

fn join_suffix(base: &str, suffix: &str) -> String {
    if suffix.is_empty() {
        base.to_string()
    } else if base.ends_with('\\') {
        format!("{base}{suffix}")
    } else {
        format!("{base}\\{suffix}")
    }
}

/// Target path from the LinkInfo structure (local or network).
fn link_info_target(b: &[u8], at: usize) -> Option<String> {
    let header_size = u32_at(b, at + 4)? as usize;
    let flags = u32_at(b, at + 8)?;
    let local_off = u32_at(b, at + 16)? as usize;
    let net_off = u32_at(b, at + 20)? as usize;
    let suffix_off = u32_at(b, at + 24)? as usize;
    let unicode = header_size >= 0x24;

    let suffix = if unicode {
        let o = u32_at(b, at + 32)? as usize;
        if o != 0 { wstr_at(b, at + o)? } else { astr_at(b, at + suffix_off)? }
    } else {
        astr_at(b, at + suffix_off).unwrap_or_default()
    };

    if flags & 0x1 != 0 {
        let base = if unicode && u32_at(b, at + 28)? != 0 {
            wstr_at(b, at + u32_at(b, at + 28)? as usize)?
        } else {
            astr_at(b, at + local_off)?
        };
        if !base.is_empty() {
            return Some(join_suffix(&base, &suffix));
        }
    }
    if flags & 0x2 != 0 {
        let n = at + net_off;
        let net_name_off = u32_at(b, n + 8)? as usize;
        let net = if net_name_off > 0x14 {
            let uo = u32_at(b, n + 20)? as usize;
            if uo != 0 { wstr_at(b, n + uo)? } else { astr_at(b, n + net_name_off)? }
        } else {
            astr_at(b, n + net_name_off)?
        };
        if !net.is_empty() {
            return Some(join_suffix(&net, &suffix));
        }
    }
    None
}

/// Parses the bytes of a .lnk file. `lnk_dir` resolves a relative-path-only shortcut.
pub fn parse_lnk(b: &[u8], lnk_dir: Option<&Path>) -> Option<String> {
    if u32_at(b, 0)? != 0x4C {
        return None;
    }
    let flags = u32_at(b, 0x14)?;
    let mut pos = 0x4C;
    if flags & HAS_ID_LIST != 0 {
        pos += 2 + u16_at(b, pos)? as usize;
    }
    let mut target = None;
    if flags & HAS_LINK_INFO != 0 {
        let size = u32_at(b, pos)? as usize;
        target = link_info_target(b, pos);
        pos += size;
    }

    // StringData: NAME, RELATIVE_PATH, WORKING_DIR, ARGUMENTS, ICON_LOCATION (in this order)
    let unit = if flags & IS_UNICODE != 0 { 2 } else { 1 };
    let mut relative = None;
    for bit in [HAS_NAME, HAS_RELATIVE_PATH, HAS_WORKING_DIR, HAS_ARGUMENTS, HAS_ICON_LOCATION] {
        if flags & bit == 0 {
            continue;
        }
        let count = u16_at(b, pos)? as usize;
        let start = pos + 2;
        let end = start + count * unit;
        let raw = b.get(start..end)?;
        if bit == HAS_RELATIVE_PATH {
            relative = Some(if unit == 2 {
                let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                String::from_utf16_lossy(&units)
            } else {
                ansi_to_string(raw)
            });
        }
        pos = end;
    }

    // ExtraData: EnvironmentVariableDataBlock (0xA0000001) holds targets like %USERPROFILE%\...
    if target.is_none() {
        let mut p = pos;
        while let Some(size) = u32_at(b, p) {
            let size = size as usize;
            if size < 8 {
                break;
            }
            if u32_at(b, p + 4) == Some(0xA000_0001) {
                let uni = wstr_at(b, p + 8 + 260).filter(|s| !s.is_empty());
                let env = uni.or_else(|| astr_at(b, p + 8));
                if let Some(e) = env.filter(|s| !s.is_empty()) {
                    target = Some(expand_env(&e));
                }
                break;
            }
            p += size;
        }
    }

    if target.is_none() {
        if let (Some(rel), Some(dir)) = (relative, lnk_dir) {
            let joined: PathBuf = dir.join(rel);
            target = Some(joined.to_string_lossy().into_owned());
        }
    }
    target.map(|t| expand_env(&t))
}

pub fn resolve_shortcut(path: &str) -> Result<Option<ShortcutTarget>, String> {
    let p = Path::new(path);
    let bytes = std::fs::read(p).map_err(|e| format!("바로 가기를 읽을 수 없습니다: {e}"))?;
    let Some(target) = parse_lnk(&bytes, p.parent()) else {
        return Ok(None);
    };
    let meta = std::fs::metadata(&target);
    Ok(Some(ShortcutTarget {
        is_dir: meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
        exists: meta.is_ok(),
        target,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a minimal unicode .lnk with a LinkInfo local base path.
    fn make_lnk(local: &str) -> Vec<u8> {
        let mut b = vec![0u8; 0x4C];
        b[0..4].copy_from_slice(&0x4Cu32.to_le_bytes());
        b[0x14..0x18].copy_from_slice(&(HAS_LINK_INFO | IS_UNICODE).to_le_bytes());
        // LinkInfo with header 0x24 and unicode local base path
        let header = 0x24usize;
        let ansi = b"\0".to_vec(); // empty ANSI base path
        let suffix = b"\0".to_vec();
        let uni: Vec<u8> = local.encode_utf16().chain([0]).flat_map(|u| u.to_le_bytes()).collect();
        let uni_suffix = vec![0u8, 0u8];
        let local_off = header;
        let suffix_off = local_off + ansi.len();
        let uni_off = suffix_off + suffix.len();
        let uni_suffix_off = uni_off + uni.len();
        let size = uni_suffix_off + uni_suffix.len();
        let mut li = vec![0u8; header];
        li[0..4].copy_from_slice(&(size as u32).to_le_bytes());
        li[4..8].copy_from_slice(&(header as u32).to_le_bytes());
        li[8..12].copy_from_slice(&1u32.to_le_bytes());
        li[16..20].copy_from_slice(&(local_off as u32).to_le_bytes());
        li[24..28].copy_from_slice(&(suffix_off as u32).to_le_bytes());
        li[28..32].copy_from_slice(&(uni_off as u32).to_le_bytes());
        li[32..36].copy_from_slice(&(uni_suffix_off as u32).to_le_bytes());
        li.extend(ansi);
        li.extend(suffix);
        li.extend(uni);
        li.extend(uni_suffix);
        b.extend(li);
        b.extend([0u8; 4]); // terminal block
        b
    }

    #[test]
    fn reads_unicode_local_path() {
        let b = make_lnk(r"D:\자료\보고서");
        assert_eq!(parse_lnk(&b, None).as_deref(), Some(r"D:\자료\보고서"));
    }

    #[test]
    fn rejects_non_lnk() {
        assert_eq!(parse_lnk(b"hello world, not a shortcut at all......", None), None);
    }
}
