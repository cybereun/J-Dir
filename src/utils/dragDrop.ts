import type React from "react";
import { apiStartNativeDrag, isTauriRuntimeAvailable } from "../services/tauriApi";

export const DND_MIME = "application/x-jdir-items";

export type DropMode = "copy" | "move";

/**
 * What a plain drag (no Ctrl/Shift) does:
 * - "explorer": like Windows Explorer — same drive moves, another drive copies.
 * - "copy": always copies (Shift still moves).
 */
export type DragStyle = "explorer" | "copy";

const DRAG_STYLE_KEY = "jdir.dragStyle";

let dragStyle: DragStyle = (() => {
  try {
    return localStorage.getItem(DRAG_STYLE_KEY) === "copy" ? "copy" : "explorer";
  } catch {
    return "explorer";
  }
})();

export function getDragStyle(): DragStyle {
  return dragStyle;
}

export function setDragStyle(style: DragStyle): void {
  dragStyle = style;
  try {
    localStorage.setItem(DRAG_STYLE_KEY, style);
  } catch {
    // ignore
  }
}

// dataTransfer contents are unreadable during dragover, so remember what is being dragged.
// Native (OS) drags carry real files instead of our custom payload, so drops back onto J-Dir's own
// panes are recognised through this remembered state as well.
let currentDragPaths: string[] = [];
let currentDragSourcePane = 0;
// The OS drop event can arrive just after the native drag call has returned, so the last own drag
// is kept for a moment to tell J-Dir's drags apart from files dragged in from other programs.
let lastOwnDrag: { paths: string[]; endedAt: number } = { paths: [], endedAt: 0 };

type DragLike = Pick<React.DragEvent, "dataTransfer">;

/** Hands the drag to Windows so other programs receive the actual files (and J-Dir's own panes too). */
export function beginNativeDrag(sourcePaneIndex: number, paths: string[], allowMove: boolean): void {
  currentDragPaths = paths;
  currentDragSourcePane = sourcePaneIndex;
  void apiStartNativeDrag(paths, allowMove, collectDropZones(paths), window.devicePixelRatio || 1)
    .catch(() => undefined)
    .finally(() => endDrag());
}

export function beginDrag(e: React.DragEvent, sourcePaneIndex: number, paths: string[]): void {
  if (isTauriRuntimeAvailable()) {
    e.preventDefault();
    beginNativeDrag(sourcePaneIndex, paths, dragStyle === "explorer" || e.shiftKey);
    return;
  }
  currentDragPaths = paths;
  currentDragSourcePane = sourcePaneIndex;
  e.dataTransfer.setData(DND_MIME, JSON.stringify({ sourcePaneIndex, paths }));
  e.dataTransfer.setData("text/plain", paths.join("\n"));
  e.dataTransfer.effectAllowed = "copyMove";
}

/** Pointer travel (CSS px) before a press on an item turns into a drag; smaller wobbles stay a click. */
const DRAG_THRESHOLD = 6;

/**
 * Starts the OS file drag ourselves once the pointer has moved past [`DRAG_THRESHOLD`] with the left
 * button held. The webview's own `dragstart` fires after a couple of pixels (so a slightly shaky click
 * became a drag) and never fires at all while Shift is held.
 */
export function watchItemDrag(e: React.MouseEvent, sourcePaneIndex: number, paths: string[]): void {
  if (e.button !== 0 || !isTauriRuntimeAvailable()) return;
  const startX = e.clientX;
  const startY = e.clientY;
  const cleanup = () => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", cleanup);
  };
  const onMove = (ev: MouseEvent) => {
    if ((ev.buttons & 1) === 0) return cleanup();
    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
    cleanup();
    beginNativeDrag(sourcePaneIndex, paths, dragStyle === "explorer" || ev.shiftKey);
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", cleanup);
}

export function endDrag(): void {
  if (currentDragPaths.length > 0) {
    lastOwnDrag = { paths: currentDragPaths, endedAt: Date.now() };
  }
  currentDragPaths = [];
}

export function isJdirDrag(e: DragLike): boolean {
  return currentDragPaths.length > 0 || Array.from(e.dataTransfer.types).includes(DND_MIME);
}

export function readDrag(e: DragLike): { sourcePaneIndex: number; paths: string[] } | null {
  if (currentDragPaths.length > 0) {
    return { sourcePaneIndex: currentDragSourcePane, paths: [...currentDragPaths] };
  }
  try {
    const raw = e.dataTransfer.getData(DND_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { sourcePaneIndex: number; paths: string[] };
    return parsed.paths?.length ? parsed : null;
  } catch {
    return null;
  }
}

function normalize(p: string): string {
  return p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
}

function samePathSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a.map(normalize));
  return b.every((p) => set.has(normalize(p)));
}

/** True when the OS reported a drop of files that J-Dir itself is dragging (or just dragged). */
export function isOwnDrag(paths: string[]): boolean {
  if (currentDragPaths.length > 0) return samePathSet(currentDragPaths, paths);
  return Date.now() - lastOwnDrag.endedAt < 3000 && samePathSet(lastOwnDrag.paths, paths);
}

export function isSameOrInside(candidate: string, ancestor: string): boolean {
  const c = normalize(candidate);
  const a = normalize(ancestor);
  return c === a || c.startsWith(a + "\\");
}

/** `c:` for drive paths, `\\server\share` for network paths. */
function volumeOf(p: string): string {
  const n = normalize(p);
  const drive = n.match(/^([a-z]:)/);
  if (drive) return drive[1];
  const unc = n.match(/^(\\\\[^\\]+\\[^\\]+)/);
  return unc ? unc[1] : n;
}

function parentOf(p: string): string {
  const n = normalize(p);
  const i = n.lastIndexOf("\\");
  return i < 0 ? n : n.slice(0, i);
}

/** Every dragged item already lives directly in `destPath` (dropping it back where it came from). */
export function allAlreadyIn(paths: string[], destPath: string): boolean {
  const dest = normalize(destPath).replace(/\\$/, "");
  return paths.length > 0 && paths.every((p) => parentOf(p).replace(/\\$/, "") === dest);
}

function sameVolume(paths: string[], destPath: string): boolean {
  const v = volumeOf(destPath);
  return paths.every((p) => volumeOf(p) === v);
}

/**
 * Explorer's rule for a drop: Ctrl copies, Shift moves, otherwise same drive moves and another drive
 * copies ([`DragStyle`] "copy" makes the plain case copy). Dropping items back into the folder they
 * are in does nothing unless Ctrl asks for a copy. Files dragged in from other programs copy unless
 * Shift is held: J-Dir cannot see whether that program allows its files to be moved.
 * Returns null when the drop should do nothing.
 */
export function resolveDropMode(
  keys: { ctrl: boolean; shift: boolean },
  paths: string[],
  destPath: string,
  ownDrag: boolean
): DropMode | null {
  const inPlace = allAlreadyIn(paths, destPath);
  if (keys.ctrl) return "copy";
  if (inPlace) return null;
  if (keys.shift) return "move";
  if (!ownDrag || dragStyle === "copy") return "copy";
  return sameVolume(paths, destPath) ? "move" : "copy";
}

/** [`resolveDropMode`] for an HTML drag event inside J-Dir (browser preview build). */
export function dropModeFor(
  e: Pick<React.DragEvent, "ctrlKey" | "shiftKey">,
  destPath: string
): DropMode | null {
  return resolveDropMode({ ctrl: e.ctrlKey, shift: e.shiftKey }, currentDragPaths, destPath, true);
}

export function dragIncludesDestination(paths: string[], destPath: string): boolean {
  return paths.some((p) => isSameOrInside(destPath, p));
}

/**
 * What a plain drop (no Ctrl/Shift) of `paths` onto `destPath` does, as the drag cursor shows it:
 * 1 = copies, 2 = moves, 3 = nothing, 4 = same folder (nothing, or a copy with Ctrl).
 */
function cursorHint(paths: string[], destPath: string): number {
  if (dragIncludesDestination(paths, destPath)) return 3;
  if (allAlreadyIn(paths, destPath)) return 4;
  return dragStyle === "explorer" && sameVolume(paths, destPath) ? 2 : 1;
}

/**
 * Snapshot of every drop target on screen as [left, top, right, bottom, hint] in CSS px, innermost
 * first, each clipped to the scroll areas around it. The webview cannot be asked anything while the
 * OS drag runs, so the drag source uses this to draw the cursor for J-Dir's own window: the webview's
 * drop target always reports "copy".
 */
export function collectDropZones(paths: string[]): number[][] {
  const zones: { area: number; z: number[] }[] = [];
  document.querySelectorAll<HTMLElement>("[data-drop-path]").forEach((el) => {
    const dest = el.dataset.dropPath;
    if (!dest) return;
    const r = el.getBoundingClientRect();
    let [l, t, rr, b] = [r.left, r.top, r.right, r.bottom];
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const c = p.getBoundingClientRect();
      [l, t, rr, b] = [Math.max(l, c.left), Math.max(t, c.top), Math.min(rr, c.right), Math.min(b, c.bottom)];
    }
    if (rr <= l || b <= t) return;
    zones.push({ area: (rr - l) * (b - t), z: [l, t, rr, b, cursorHint(paths, dest)] });
  });
  // Drop targets nest (a folder row inside its pane); the smaller one is the one under the pointer.
  return zones.sort((a, b) => a.area - b.area).map((x) => x.z);
}
