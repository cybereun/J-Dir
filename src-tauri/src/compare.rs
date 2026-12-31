//! Two-folder comparison (by name; files by size and modified time, folders recursively) and the
//! copy plan that brings the other side up to date ("only here" or "newer here" items).

use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// FAT/exFAT keep modified times in 2-second steps; treat closer times as equal.
const TIME_SLACK_MS: i64 = 2000;
/// Stop descending after this many entries so a huge tree cannot hang the comparison.
const MAX_WALK: usize = 300_000;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CompareStatus {
    /// Present only on this side.
    Only,
    /// Same name on both sides; this one is newer.
    Newer,
    /// Same name on both sides; this one is older.
    Older,
    /// Same time, different size (or a folder whose contents differ).
    Differs,
    Same,
    /// A file on one side and a folder on the other.
    Conflict,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompareResult {
    /// Lower-cased name -> status, for the left folder's entries.
    pub left: HashMap<String, CompareStatus>,
    pub right: HashMap<String, CompareStatus>,
    /// True when a folder was too large to compare to the end (its status may be "same" wrongly).
    pub truncated: bool,
}

#[derive(Clone)]
struct Meta {
    name: String,
    is_dir: bool,
    size: u64,
    mtime_ms: i64,
}

fn ms(t: std::io::Result<SystemTime>) -> i64 {
    t.ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn list(dir: &Path) -> Result<HashMap<String, Meta>, String> {
    let rd = fs::read_dir(dir).map_err(|e| format!("{}: {}", dir.display(), e))?;
    let mut out = HashMap::new();
    for ent in rd.flatten() {
        let Ok(md) = ent.metadata() else { continue };
        let name = ent.file_name().to_string_lossy().into_owned();
        out.insert(
            name.to_lowercase(),
            Meta { name, is_dir: md.is_dir(), size: md.len(), mtime_ms: ms(md.modified()) },
        );
    }
    Ok(out)
}

fn file_status(a: &Meta, b: &Meta) -> (CompareStatus, CompareStatus) {
    let dt = a.mtime_ms - b.mtime_ms;
    if dt.abs() <= TIME_SLACK_MS {
        if a.size == b.size {
            (CompareStatus::Same, CompareStatus::Same)
        } else {
            (CompareStatus::Differs, CompareStatus::Differs)
        }
    } else if dt > 0 {
        (CompareStatus::Newer, CompareStatus::Older)
    } else {
        (CompareStatus::Older, CompareStatus::Newer)
    }
}

/// True when both folder trees hold the same names with the same files (short-circuits).
fn trees_equal(a: &Path, b: &Path, budget: &mut usize, truncated: &mut bool) -> bool {
    let (Ok(la), Ok(lb)) = (list(a), list(b)) else { return false };
    if la.len() != lb.len() {
        return false;
    }
    if *budget < la.len() {
        *truncated = true;
        return true;
    }
    *budget -= la.len();
    for (k, ma) in &la {
        let Some(mb) = lb.get(k) else { return false };
        if ma.is_dir != mb.is_dir {
            return false;
        }
        if ma.is_dir {
            if !trees_equal(&a.join(&ma.name), &b.join(&mb.name), budget, truncated) {
                return false;
            }
        } else if file_status(ma, mb).0 != CompareStatus::Same {
            return false;
        }
    }
    true
}

pub fn compare_dirs(left: &str, right: &str) -> Result<CompareResult, String> {
    let (lp, rp) = (PathBuf::from(left), PathBuf::from(right));
    let (la, lb) = (list(&lp)?, list(&rp)?);
    let mut res = CompareResult::default();
    let mut budget = MAX_WALK;
    for (k, a) in &la {
        let status = match lb.get(k) {
            None => (CompareStatus::Only, None),
            Some(b) if a.is_dir != b.is_dir => (CompareStatus::Conflict, Some(CompareStatus::Conflict)),
            Some(b) if a.is_dir => {
                let s = if trees_equal(&lp.join(&a.name), &rp.join(&b.name), &mut budget, &mut res.truncated) {
                    CompareStatus::Same
                } else {
                    CompareStatus::Differs
                };
                (s, Some(s))
            }
            Some(b) => {
                let (x, y) = file_status(a, b);
                (x, Some(y))
            }
        };
        res.left.insert(k.clone(), status.0);
        if let Some(r) = status.1 {
            res.right.insert(k.clone(), r);
        }
    }
    for k in lb.keys() {
        res.right.entry(k.clone()).or_insert(CompareStatus::Only);
    }
    Ok(res)
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncItem {
    /// File or (missing) folder to copy.
    pub source: String,
    /// Folder it goes into.
    pub dest_dir: String,
    /// True when it replaces an older file of the same name.
    pub overwrite: bool,
}

/// What to copy from `src` into `dst` so `dst` gets everything that is missing or newer in `src`,
/// limited to the top-level `names` (lower-case; empty = all). Older or equal files are left alone.
pub fn sync_plan(src: &str, dst: &str, names: &[String]) -> Result<Vec<SyncItem>, String> {
    let mut out = Vec::new();
    let mut budget = MAX_WALK;
    plan_into(Path::new(src), Path::new(dst), Some(names), &mut out, &mut budget)?;
    Ok(out)
}

fn plan_into(
    src: &Path,
    dst: &Path,
    only: Option<&[String]>,
    out: &mut Vec<SyncItem>,
    budget: &mut usize,
) -> Result<(), String> {
    let ls = list(src)?;
    let ld = if dst.exists() { list(dst)? } else { HashMap::new() };
    if *budget < ls.len() {
        return Err("폴더가 너무 커서 비교를 끝내지 못했습니다.".into());
    }
    *budget -= ls.len();
    let mut keys: Vec<&String> = ls.keys().collect();
    keys.sort();
    for k in keys {
        if let Some(filter) = only {
            if !filter.is_empty() && !filter.iter().any(|f| f == k) {
                continue;
            }
        }
        let a = &ls[k];
        let source = src.join(&a.name);
        match ld.get(k) {
            None => out.push(SyncItem {
                source: source.to_string_lossy().into_owned(),
                dest_dir: dst.to_string_lossy().into_owned(),
                overwrite: false,
            }),
            Some(b) if a.is_dir && b.is_dir => {
                plan_into(&source, &dst.join(&b.name), None, out, budget)?;
            }
            Some(b) if !a.is_dir && !b.is_dir => {
                if file_status(a, b).0 == CompareStatus::Newer {
                    out.push(SyncItem {
                        source: source.to_string_lossy().into_owned(),
                        dest_dir: dst.to_string_lossy().into_owned(),
                        overwrite: true,
                    });
                }
            }
            Some(_) => {} // file vs folder: leave for the user
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn touch(p: &Path, body: &str, age_s: u64) {
        fs::write(p, body).unwrap();
        let t = SystemTime::now() - Duration::from_secs(age_s);
        fs::File::options().write(true).open(p).unwrap().set_modified(t).unwrap();
    }

    #[test]
    fn compares_and_plans() {
        let root = std::env::temp_dir().join(format!("jdir-cmp-{}", std::process::id()));
        let (l, r) = (root.join("L"), root.join("R"));
        let _ = fs::remove_dir_all(&root);
        for d in [&l, &r, &l.join("sub"), &r.join("sub"), &l.join("same"), &r.join("same")] {
            fs::create_dir_all(d).unwrap();
        }
        touch(&l.join("only.txt"), "x", 10);
        touch(&l.join("new.txt"), "new", 10);
        touch(&r.join("new.txt"), "old", 1000);
        touch(&l.join("eq.txt"), "e", 500);
        touch(&r.join("eq.txt"), "e", 500);
        touch(&l.join("sub").join("deep.txt"), "d2", 10);
        touch(&r.join("sub").join("deep.txt"), "d1", 1000);
        touch(&l.join("same").join("s.txt"), "s", 500);
        touch(&r.join("same").join("s.txt"), "s", 500);
        touch(&r.join("right-only.txt"), "r", 10);

        let c = compare_dirs(l.to_str().unwrap(), r.to_str().unwrap()).unwrap();
        assert_eq!(c.left["only.txt"], CompareStatus::Only);
        assert_eq!(c.left["new.txt"], CompareStatus::Newer);
        assert_eq!(c.right["new.txt"], CompareStatus::Older);
        assert_eq!(c.left["eq.txt"], CompareStatus::Same);
        assert_eq!(c.left["sub"], CompareStatus::Differs);
        assert_eq!(c.left["same"], CompareStatus::Same);
        assert_eq!(c.right["right-only.txt"], CompareStatus::Only);

        let plan = sync_plan(l.to_str().unwrap(), r.to_str().unwrap(), &[]).unwrap();
        let names: Vec<String> = plan
            .iter()
            .map(|p| Path::new(&p.source).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["new.txt", "only.txt", "deep.txt"]);
        assert!(plan[0].overwrite && !plan[1].overwrite);
        let _ = fs::remove_dir_all(&root);
    }
}
