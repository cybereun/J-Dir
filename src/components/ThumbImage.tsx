import React, { useState, useSyncExternalStore } from "react";
import { FileEntry } from "../types/jdir";
import { thumbnailUrl } from "../services/tauriApi";
import { EntryGraphic3DIcon } from "./GraphicIcons";

/* ---------- thumbnail size (CSS px), shared by every pane, Ctrl+wheel to change ---------- */

const KEY = "jdir.thumbSize";
export const THUMB_MIN = 64;
export const THUMB_MAX = 256;
export const THUMB_DEFAULT = 96;
const listeners = new Set<() => void>();

export function getThumbSize(): number {
  const v = Number(localStorage.getItem(KEY));
  return Number.isFinite(v) && v >= THUMB_MIN && v <= THUMB_MAX ? v : THUMB_DEFAULT;
}

export function setThumbSize(px: number) {
  const v = Math.max(THUMB_MIN, Math.min(THUMB_MAX, Math.round(px / 16) * 16));
  localStorage.setItem(KEY, String(v));
  listeners.forEach((l) => l());
}

export function useThumbSize(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getThumbSize
  );
}

/** Ask Windows for a few fixed sizes only, so the WebView cache is reused while zooming. */
const BUCKETS = [64, 96, 128, 160, 192, 256, 320, 384, 512];
function bucketFor(css: number): number {
  const want = css * (window.devicePixelRatio || 1);
  return BUCKETS.find((b) => b >= want) ?? 512;
}

/** Explorer's thumbnail for the entry (photo, video frame, document preview, or its big icon),
 * fitted into a size×size box; J-Dir's own icon while loading or when Windows has none. */
export const ThumbImage: React.FC<{ entry: FileEntry; size: number }> = ({ entry, size }) => {
  const [state, setState] = useState<"loading" | "ok" | "fail">("loading");
  const src = thumbnailUrl(entry.path, bucketFor(size), entry.modifiedMs);
  return (
    <div className="thumb-box" style={{ width: size, height: size }}>
      {state !== "ok" && (
        <span className="thumb-fallback">
          <EntryGraphic3DIcon entry={entry} size={Math.min(48, Math.round(size * 0.5))} />
        </span>
      )}
      {src && state !== "fail" && (
        <img
          key={src}
          className={`thumb-img ${state === "ok" ? "ready" : ""}`}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setState("ok")}
          onError={() => setState("fail")}
        />
      )}
    </div>
  );
};
