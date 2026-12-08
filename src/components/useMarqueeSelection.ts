import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Pointer travel (px) before a press on empty space becomes a selection rectangle. */
const START_THRESHOLD = 4;
/** Distance from the list's top/bottom edge where dragging scrolls the list. */
const EDGE = 24;

// Where a press must NOT start a rectangle: items (they drag), the header, inputs and buttons.
// In the details view only the name cell of a row drags; the other cells start a rectangle.
const NO_MARQUEE =
  "input, textarea, button, thead, .col-resizer, .parent-dir-row, .parent-card, .file-card, .pane-error-box";

/**
 * Explorer-style rubber-band selection for a scrolling file list. Items are found through their
 * `data-idx` attribute (index into `paths`). Ctrl toggles the items the rectangle covers, Shift adds
 * them, otherwise they replace the selection. Dragging near the top or bottom edge scrolls the list.
 */
export function useMarqueeSelection(opts: {
  containerRef: React.RefObject<HTMLElement | null>;
  paths: string[];
  selectedPaths: string[];
  disabled?: boolean;
  onSelect: (paths: string[]) => void;
}) {
  const [rect, setRect] = useState<MarqueeRect | null>(null);
  const suppressClickRef = useRef(false);
  const latest = useRef(opts);
  latest.current = opts;
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => () => stopRef.current?.(), []);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    const { containerRef, disabled } = latest.current;
    const container = containerRef.current;
    if (!container || disabled || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest(NO_MARQUEE)) return;
    if (target.closest("tr.file-row") && target.closest(".cell-name")) return;
    const box = container.getBoundingClientRect();
    // A press on the scrollbars scrolls; it does not select.
    if (e.clientX - box.left >= container.clientWidth || e.clientY - box.top >= container.clientHeight) return;
    e.preventDefault();

    const toContent = (cx: number, cy: number) => ({
      x: cx - box.left + container.scrollLeft,
      y: cy - box.top + container.scrollTop,
    });
    const start = toContent(e.clientX, e.clientY);
    const additive = e.shiftKey;
    const toggle = e.ctrlKey || e.metaKey;
    const base = new Set(toggle || additive ? latest.current.selectedPaths : []);

    // Item positions in content coordinates; the layout does not change while the rectangle is drawn.
    const items: { path: string; l: number; t: number; r: number; b: number }[] = [];
    container.querySelectorAll<HTMLElement>("[data-idx]").forEach((el) => {
      const path = latest.current.paths[Number(el.dataset.idx)];
      if (path === undefined) return;
      const r = el.getBoundingClientRect();
      const tl = toContent(r.left, r.top);
      items.push({ path, l: tl.x, t: tl.y, r: tl.x + r.width, b: tl.y + r.height });
    });

    let active = false;
    let lastX = e.clientX;
    let lastY = e.clientY;
    let lastKey = "";
    let raf = 0;

    const update = () => {
      const cur = toContent(lastX, lastY);
      const l = Math.min(start.x, cur.x);
      const t = Math.min(start.y, cur.y);
      const r = Math.max(start.x, cur.x);
      const b = Math.max(start.y, cur.y);
      setRect({ left: l, top: t, width: r - l, height: b - t });
      const next = new Set(base);
      for (const it of items) {
        if (it.r < l || it.l > r || it.b < t || it.t > b) continue;
        if (toggle && base.has(it.path)) next.delete(it.path);
        else next.add(it.path);
      }
      const ordered = latest.current.paths.filter((p) => next.has(p));
      const key = ordered.join("\n");
      if (key !== lastKey) {
        lastKey = key;
        latest.current.onSelect(ordered);
      }
    };

    const autoScroll = () => {
      raf = 0;
      if (!active) return;
      const top = box.top + EDGE;
      const bottom = box.top + container.clientHeight - EDGE;
      let dy = 0;
      if (lastY < top) dy = -Math.ceil((top - lastY) / 3);
      else if (lastY > bottom) dy = Math.ceil((lastY - bottom) / 3);
      if (dy !== 0) {
        const before = container.scrollTop;
        container.scrollTop += dy;
        if (container.scrollTop !== before) update();
        raf = requestAnimationFrame(autoScroll);
      }
    };

    const onMove = (ev: MouseEvent) => {
      if ((ev.buttons & 1) === 0) return stop();
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (!active) {
        const s = toContent(ev.clientX, ev.clientY);
        if (Math.hypot(s.x - start.x, s.y - start.y) < START_THRESHOLD) return;
        active = true;
      }
      update();
      if (!raf) raf = requestAnimationFrame(autoScroll);
    };

    const stop = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", stop);
      if (raf) cancelAnimationFrame(raf);
      stopRef.current = null;
      if (active) {
        // The click that follows the mouseup must not reset the selection just drawn.
        suppressClickRef.current = true;
        window.setTimeout(() => (suppressClickRef.current = false), 0);
        setRect(null);
      }
    };

    stopRef.current?.();
    stopRef.current = stop;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", stop);
  }, []);

  /** True (once) when a click is the tail of a rectangle selection and should be ignored. */
  const consumeClick = useCallback(() => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  }, []);

  return { rect, onMouseDown, consumeClick };
}
