import React, { useCallback, useRef } from "react";

/** Where a dragged tab would land: before `beforeTabId` in pane `paneIndex`, or at the end. */
export interface TabDropTarget {
  paneIndex: number;
  beforeTabId: string | null;
}

const MARK_BEFORE = "tab-drop-before";
const MARK_END = "tab-drop-end";
const THRESHOLD = 6;

function clearMarks() {
  document.querySelectorAll(`.${MARK_BEFORE}, .${MARK_END}`).forEach((el) => {
    el.classList.remove(MARK_BEFORE, MARK_END);
  });
}

/** Tab bar element under the point -> drop target (left half of a tab = before it). */
export function tabTargetAt(x: number, y: number): { target: TabDropTarget; mark: Element } | null {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const tab = el.closest<HTMLElement>("[data-tab-id]");
  const bar = el.closest<HTMLElement>("[data-tabbar-pane]");
  if (!bar) return null;
  const paneIndex = Number(bar.dataset.tabbarPane);
  if (tab) {
    const r = tab.getBoundingClientRect();
    if (x < r.left + r.width / 2) {
      return { target: { paneIndex, beforeTabId: tab.dataset.tabId! }, mark: tab };
    }
    const next = tab.nextElementSibling as HTMLElement | null;
    if (next?.dataset.tabId) {
      return { target: { paneIndex, beforeTabId: next.dataset.tabId }, mark: next };
    }
  }
  const tabs = bar.querySelectorAll<HTMLElement>("[data-tab-id]");
  const last = tabs[tabs.length - 1];
  return { target: { paneIndex, beforeTabId: null }, mark: last ?? bar };
}

/**
 * Pointer-driven tab dragging (not HTML5 drag, which is reserved for files): press a tab, move a
 * few pixels, and drop it on any pane's tab bar to reorder it or move it to that pane.
 */
export function useTabDrag(
  paneIndex: number,
  onMove: (fromPane: number, tabId: string, to: TabDropTarget) => void
) {
  const dragging = useRef(false);
  const suppressClick = useRef(false);

  const onTabMouseDown = useCallback(
    (e: React.MouseEvent, tabId: string) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button")) return;
      const x0 = e.clientX;
      const y0 = e.clientY;
      let current: TabDropTarget | null = null;
      const move = (ev: MouseEvent) => {
        if (!dragging.current) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < THRESHOLD) return;
          dragging.current = true;
          document.body.classList.add("tab-dragging");
        }
        clearMarks();
        const hit = tabTargetAt(ev.clientX, ev.clientY);
        current = hit?.target ?? null;
        if (hit) {
          hit.mark.classList.add(
            hit.target.beforeTabId === null ? MARK_END : MARK_BEFORE
          );
        }
      };
      const up = () => {
        window.removeEventListener("mousemove", move, true);
        window.removeEventListener("mouseup", up, true);
        clearMarks();
        document.body.classList.remove("tab-dragging");
        if (dragging.current) {
          dragging.current = false;
          suppressClick.current = true;
          window.setTimeout(() => (suppressClick.current = false), 0);
          if (current) onMove(paneIndex, tabId, current);
        }
      };
      window.addEventListener("mousemove", move, true);
      window.addEventListener("mouseup", up, true);
    },
    [paneIndex, onMove]
  );

  /** True right after a drag ended, so the tab's click does not also select it. */
  const consumeClick = () => suppressClick.current;

  return { onTabMouseDown, consumeClick };
}
