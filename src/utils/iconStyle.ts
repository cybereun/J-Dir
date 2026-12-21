import { useSyncExternalStore } from "react";

/** "system": the icon Windows Explorer shows (the installed program's icon). "builtin": J-Dir's own 3D icons. */
export type IconStyle = "system" | "builtin";

const KEY = "jdir.iconStyle";
let current: IconStyle = (() => {
  try {
    return localStorage.getItem(KEY) === "builtin" ? "builtin" : "system";
  } catch {
    return "system";
  }
})();
const listeners = new Set<() => void>();

export function getIconStyle(): IconStyle {
  return current;
}

export function setIconStyle(next: IconStyle) {
  current = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

export function useIconStyle(): IconStyle {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getIconStyle,
    getIconStyle
  );
}
