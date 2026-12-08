import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import type { FileEntry } from "../types/jdir";

const GROUPS: { label: string; exts: string[] }[] = [
  { label: "문서", exts: ["hwp", "hwpx", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md"] },
  { label: "이미지", exts: ["jpg", "jpeg", "png", "gif", "bmp", "webp", "svg", "heic", "tif", "tiff"] },
  { label: "압축", exts: ["zip", "7z", "rar", "alz", "egg", "tar", "gz"] },
  { label: "실행", exts: ["exe", "msi", "bat", "cmd", "ps1"] },
  { label: "영상", exts: ["mp4", "mkv", "avi", "mov", "wmv", "webm"] },
  { label: "음악", exts: ["mp3", "wav", "flac", "m4a", "ogg", "aac"] },
];

const EXT_TOKEN = /^\*\.([^*?.\\/]+)$/;

/** Splits a filter like `*.pdf;*.zip;보고서` into its extensions and the other tokens. */
function parseFilter(value: string): { exts: string[]; others: string[] } {
  const exts: string[] = [];
  const others: string[] = [];
  for (const raw of value.split(";")) {
    const t = raw.trim();
    if (!t) continue;
    const m = t.match(EXT_TOKEN);
    if (m) {
      const ext = m[1].toLowerCase();
      if (!exts.includes(ext)) exts.push(ext);
    } else {
      others.push(t);
    }
  }
  return { exts, others };
}

function buildFilter(exts: string[], others: string[]): string {
  return [...others, ...exts.map((e) => `*.${e}`)].join(";");
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

interface Props {
  entries: FileEntry[];
  value: string;
  onChange: (value: string) => void;
  /** Tooltip and heading, e.g. "보이기" or "제외". */
  title: string;
  icon?: React.ReactNode;
}

/**
 * Button for the pane filter fields: opens a list of the extensions present in the current folder
 * (with counts) plus common groups; ticking them writes `*.ext;...` into the field.
 */
export const ExtensionFilterMenu: React.FC<Props> = ({ entries, value, onChange, title, icon }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of entries) {
      if (e.isDir) continue;
      const ext = extOf(e.name);
      if (ext) m.set(ext, (m.get(ext) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [entries]);

  const { exts: selected, others } = parseFilter(value);

  const setSelected = (next: string[]) => onChange(buildFilter(next, others));
  const toggleExt = (ext: string) =>
    setSelected(selected.includes(ext) ? selected.filter((x) => x !== ext) : [...selected, ext]);
  const toggleGroup = (exts: string[]) => {
    const allOn = exts.every((x) => selected.includes(x));
    setSelected(allOn ? selected.filter((x) => !exts.includes(x)) : [...selected, ...exts.filter((x) => !selected.includes(x))]);
  };

  // The filter bar sits at the bottom of a pane, so the menu opens upward when there is no room below.
  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const left = Math.min(r.left, window.innerWidth - 268);
    if (window.innerHeight - r.bottom < 320) setPos({ left, bottom: window.innerHeight - r.top + 4 });
    else setPos({ left, top: r.bottom + 4 });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !btnRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  return (
    <>
      <button
        type="button"
        ref={btnRef}
        className={`ext-filter-btn ${open ? "open" : ""} ${selected.length > 0 ? "has-value" : ""}`}
        title={`확장자로 ${title} 선택`}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        {icon}
        <ChevronDown size={10} />
      </button>
      {open &&
        createPortal(
        <div
          ref={menuRef}
          className="ext-filter-menu"
          style={{ left: pos.left, top: pos.top, bottom: pos.bottom }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="ext-filter-head">
            <span>확장자 {title}</span>
            {selected.length > 0 && (
              <button type="button" className="ext-filter-clear" onClick={() => setSelected([])}>
                모두 해제
              </button>
            )}
          </div>
          <div className="ext-filter-groups">
            {GROUPS.map((g) => {
              const on = g.exts.every((x) => selected.includes(x));
              return (
                <button
                  key={g.label}
                  type="button"
                  className={`ext-group-chip ${on ? "on" : ""}`}
                  title={g.exts.map((x) => `.${x}`).join(" ")}
                  onClick={() => toggleGroup(g.exts)}
                >
                  {g.label}
                </button>
              );
            })}
          </div>
          <div className="ext-filter-list">
            {counts.length === 0 && <div className="ext-filter-empty">이 폴더에는 파일이 없습니다.</div>}
            {counts.map(([ext, n]) => (
              <label key={ext} className="ext-filter-item">
                <input type="checkbox" checked={selected.includes(ext)} onChange={() => toggleExt(ext)} />
                <span className="ext-name">.{ext}</span>
                <span className="ext-count">{n}</span>
              </label>
            ))}
            {selected
              .filter((ext) => !counts.some(([c]) => c === ext))
              .map((ext) => (
                <label key={ext} className="ext-filter-item is-absent">
                  <input type="checkbox" checked onChange={() => toggleExt(ext)} />
                  <span className="ext-name">.{ext}</span>
                  <span className="ext-count">0</span>
                </label>
              ))}
          </div>
        </div>,
          // Inside the app root so the theme's colour variables apply.
          btnRef.current?.closest(".jdir-app-root") ?? document.body
        )}
    </>
  );
};
