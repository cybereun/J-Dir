import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { apiListDirectory } from "../services/tauriApi";
import { Folder3DIcon } from "./GraphicIcons";

/* ---------------------------------------------------------------------------------------------
 * Address bar helpers: folder suggestions while typing a path, and the ▸ menu after each
 * breadcrumb segment that lists its subfolders.
 * ------------------------------------------------------------------------------------------- */

const cache = new Map<string, { at: number; dirs: string[] }>();
const CACHE_MS = 15000;

/** Subfolder names of `dir` (cached briefly; hidden folders included only when asked). */
export async function listSubfolders(dir: string, showHidden: boolean): Promise<string[]> {
  const key = `${showHidden ? 1 : 0}|${dir.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.dirs;
  const entries = await apiListDirectory(dir, showHidden);
  const dirs = entries
    .filter((e) => e.isDir)
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, "ko", { numeric: true, sensitivity: "base" }));
  cache.set(key, { at: Date.now(), dirs });
  return dirs;
}

/** Split typed text into the folder to list and the partial name after the last separator.
 * "C:\Us" -> ["C:\", "Us"], "C:" -> null (drive only), "C:\Users\" -> ["C:\Users\", ""]. */
export function splitTyped(text: string): { dir: string; partial: string } | null {
  const t = text.replace(/\//g, "\\");
  const i = t.lastIndexOf("\\");
  if (i < 0) return null;
  const dir = t.slice(0, i + 1);
  if (!/^([a-zA-Z]:\\|\\\\[^\\]+\\[^\\]+\\)/.test(dir)) return null;
  return { dir, partial: t.slice(i + 1) };
}

interface AddressInputProps {
  initial: string;
  showHidden: boolean;
  onSubmit: (path: string) => void;
  onCancel: () => void;
}

export const AddressInput: React.FC<AddressInputProps> = ({ initial, showHidden, onSubmit, onCancel }) => {
  const [value, setValue] = useState(initial);
  const [items, setItems] = useState<string[]>([]);
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqId = useRef(0);
  const split = useMemo(() => splitTyped(value), [value]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!split || !open) {
      setItems([]);
      return;
    }
    const id = ++reqId.current;
    const t = window.setTimeout(async () => {
      try {
        const dirs = await listSubfolders(split.dir, showHidden);
        if (id !== reqId.current) return;
        const p = split.partial.toLowerCase();
        const starts = dirs.filter((d) => d.toLowerCase().startsWith(p));
        const contains = p ? dirs.filter((d) => !d.toLowerCase().startsWith(p) && d.toLowerCase().includes(p)) : [];
        setItems([...starts, ...contains].slice(0, 14));
        setActive(-1);
      } catch {
        if (id === reqId.current) setItems([]);
      }
    }, 90);
    return () => window.clearTimeout(t);
  }, [split?.dir, split?.partial, open, showHidden]); // eslint-disable-line react-hooks/exhaustive-deps

  const complete = (name: string) => {
    if (!split) return;
    const next = `${split.dir}${name}\\`;
    setValue(next);
    setOpen(true);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) el.setSelectionRange(next.length, next.length);
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (items.length && open) setOpen(false);
      else onCancel();
      return;
    }
    if (e.key === "ArrowDown" && items.length) {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (a + 1) % items.length);
      return;
    }
    if (e.key === "ArrowUp" && items.length) {
      e.preventDefault();
      setActive((a) => (a <= 0 ? items.length - 1 : a - 1));
      return;
    }
    if (e.key === "Tab" && items.length && open) {
      e.preventDefault();
      complete(items[active >= 0 ? active : 0]);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0 && items[active] && split) {
        onSubmit(`${split.dir}${items[active]}`);
      } else {
        onSubmit(value.trim());
      }
    }
  };

  return (
    <div className="address-edit-form">
      <input
        ref={inputRef}
        type="text"
        className="address-input"
        value={value}
        spellCheck={false}
        onChange={(e) => {
          setValue(e.target.value);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => window.setTimeout(onCancel, 120)}
      />
      {open && items.length > 0 && (
        <div className="address-suggest" onMouseDown={(e) => e.preventDefault()}>
          {items.map((name, i) => (
            <button
              key={name}
              type="button"
              className={`address-suggest-item ${i === active ? "active" : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => split && onSubmit(`${split.dir}${name}`)}
            >
              <Folder3DIcon size={14} />
              <span>{name}</span>
            </button>
          ))}
          <div className="address-suggest-hint">Tab 완성 · ↑↓ 고르기 · Enter 이동</div>
        </div>
      )}
    </div>
  );
};

/* ---------- ▸ after a breadcrumb segment: its subfolders ---------- */

interface CrumbMenuProps {
  dir: string;
  current: string | null; // the next segment's name, highlighted
  showHidden: boolean;
  onNavigate: (path: string) => void;
}

export const CrumbMenu: React.FC<CrumbMenuProps> = ({ dir, current, showHidden, onNavigate }) => {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [dirs, setDirs] = useState<string[] | null>(null);
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [pos]);

  const toggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (pos) {
      setPos(null);
      return;
    }
    const r = btn.current!.getBoundingClientRect();
    setPos({ x: r.left, y: r.bottom + 2 });
    setDirs(null);
    try {
      setDirs(await listSubfolders(dir, showHidden));
    } catch {
      setDirs([]);
    }
  };

  const base = dir.endsWith("\\") ? dir : `${dir}\\`;
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`crumb-sep crumb-menu-btn ${pos ? "open" : ""}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={toggle}
        title="하위 폴더 보기"
      >
        <ChevronRight size={11} />
      </button>
      {pos &&
        createPortal(
          <div
            className="crumb-menu"
            style={{ left: Math.min(pos.x, window.innerWidth - 260), top: pos.y, maxHeight: window.innerHeight - pos.y - 16 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {dirs === null && <div className="crumb-menu-empty">불러오는 중…</div>}
            {dirs && dirs.length === 0 && <div className="crumb-menu-empty">하위 폴더가 없습니다</div>}
            {dirs?.map((name) => (
              <button
                key={name}
                type="button"
                className={`crumb-menu-item ${current && name.toLowerCase() === current.toLowerCase() ? "current" : ""}`}
                onClick={() => {
                  setPos(null);
                  onNavigate(`${base}${name}`);
                }}
              >
                <Folder3DIcon size={14} />
                <span>{name}</span>
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
};
