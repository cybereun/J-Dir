import { useEffect, useState } from "react";
import { apiFileIcons } from "../services/tauriApi";

/**
 * Explorer's file icons, fetched from Windows in batches and cached for the session.
 * Most files share their extension's icon (the program that opens them); a few types carry their
 * own icon per file (programs, shortcuts, icon files), so those are looked up by path.
 */

const PER_FILE = new Set(["exe", "lnk", "ico", "url", "msc", "cpl", "scr", "appref-ms", "cur", "ani"]);
const BATCH = 48;

type Size = "s" | "l";
type Entry = { url: string | null; waiters: ((url: string | null) => void)[]; done: boolean };

const cache = new Map<string, Entry>();
const queue: Record<Size, { key: string; path: string; byExtension: boolean }[]> = { s: [], l: [] };
let scheduled = false;

export function iconKey(path: string, ext: string, size: Size): { key: string; path: string; byExtension: boolean } {
  const e = ext.toLowerCase();
  if (PER_FILE.has(e)) return { key: `${size}|f|${path.toLowerCase()}`, path, byExtension: false };
  return { key: `${size}|e|${e}`, path: e ? `x.${e}` : "x", byExtension: true };
}

function toDataUrl(w: number, h: number, b64: string): string | null {
  try {
    const bin = atob(b64);
    const data = new Uint8ClampedArray(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.putImageData(new ImageData(data, w, h), 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

async function flush() {
  scheduled = false;
  for (const size of ["s", "l"] as Size[]) {
    while (queue[size].length) {
      const batch = queue[size].splice(0, BATCH);
      let images: Awaited<ReturnType<typeof apiFileIcons>> = [];
      try {
        images = await apiFileIcons(
          batch.map((b) => ({ path: b.path, byExtension: b.byExtension })),
          size === "l"
        );
      } catch {
        images = [];
      }
      batch.forEach((b, i) => {
        const img = images[i];
        const entry = cache.get(b.key);
        if (!entry) return;
        entry.url = img ? toDataUrl(img.w, img.h, img.rgba) : null;
        entry.done = true;
        entry.waiters.splice(0).forEach((w) => w(entry.url));
      });
    }
  }
}

function request(path: string, ext: string, size: Size, cb: (url: string | null) => void): string | null | undefined {
  const k = iconKey(path, ext, size);
  let entry = cache.get(k.key);
  if (entry?.done) return entry.url;
  if (!entry) {
    entry = { url: null, waiters: [], done: false };
    cache.set(k.key, entry);
    queue[size].push(k);
    if (!scheduled) {
      scheduled = true;
      // Let the whole list render first, then ask Windows once for all of it.
      window.setTimeout(() => void flush(), 0);
    }
  }
  entry.waiters.push(cb);
  return undefined;
}

/** Forget per-file icons (e.g. after F5) so changed programs/shortcuts show their new icon. */
export function clearPerFileIcons() {
  for (const k of [...cache.keys()]) if (k.includes("|f|")) cache.delete(k);
}

/**
 * The data URL of the Windows icon for a file, `undefined` while loading, `null` if Windows had
 * none. `px` is the CSS size; 32 px sources are used up to 24 px, 48 px sources above.
 */
export function useSystemIcon(path: string, ext: string, px: number, enabled: boolean): string | null | undefined {
  const size: Size = px * (window.devicePixelRatio || 1) > 32 ? "l" : "s";
  const [url, setUrl] = useState<string | null | undefined>(() => {
    if (!enabled) return null;
    const k = iconKey(path, ext, size);
    const e = cache.get(k.key);
    return e?.done ? e.url : undefined;
  });
  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      return;
    }
    let alive = true;
    const now = request(path, ext, size, (u) => alive && setUrl(u));
    if (now !== undefined) setUrl(now);
    return () => {
      alive = false;
    };
  }, [path, ext, size, enabled]);
  return url;
}
