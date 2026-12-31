import { useSyncExternalStore } from "react";

/**
 * One table for every user-changeable keyboard shortcut. Handlers ask `matches(e, "closeTab")`
 * instead of testing keys themselves, so the settings dialog can rebind anything listed here.
 *
 * A combo is written "Ctrl+Shift+T", "Alt+ArrowUp", "F2", "Delete". Letters and digits are read
 * from `KeyboardEvent.code`, so shortcuts keep working while the Korean IME is on.
 */

export type ShortcutScope = "app" | "pane";

export interface ShortcutAction {
  id: string;
  label: string;
  group: string;
  scope: ShortcutScope;
  defaults: string[];
}

export const MAX_KEYS_PER_ACTION = 2;

export const SHORTCUT_ACTIONS: ShortcutAction[] = [
  { id: "newTab", label: "새 탭 (현재 폴더)", group: "탭", scope: "app", defaults: ["Ctrl+T"] },
  { id: "closeTab", label: "현재 탭 닫기", group: "탭", scope: "app", defaults: ["Ctrl+W"] },
  { id: "reopenTab", label: "닫은 탭 다시 열기", group: "탭", scope: "app", defaults: ["Ctrl+Shift+T"] },
  { id: "nextTab", label: "다음 탭", group: "탭", scope: "app", defaults: ["Ctrl+Tab"] },
  { id: "prevTab", label: "이전 탭", group: "탭", scope: "app", defaults: ["Ctrl+Shift+Tab"] },

  { id: "goUp", label: "상위 폴더로", group: "이동", scope: "pane", defaults: ["Alt+ArrowUp", "Backspace"] },
  { id: "back", label: "뒤로", group: "이동", scope: "pane", defaults: ["Alt+ArrowLeft"] },
  { id: "forward", label: "앞으로", group: "이동", scope: "pane", defaults: ["Alt+ArrowRight"] },
  { id: "refresh", label: "새로 고침", group: "이동", scope: "pane", defaults: ["F5"] },
  { id: "focusPane1", label: "1번 패널로", group: "이동", scope: "app", defaults: ["Alt+1"] },
  { id: "focusPane2", label: "2번 패널로", group: "이동", scope: "app", defaults: ["Alt+2"] },
  { id: "focusPane3", label: "3번 패널로", group: "이동", scope: "app", defaults: ["Alt+3"] },
  { id: "focusPane4", label: "4번 패널로", group: "이동", scope: "app", defaults: ["Alt+4"] },

  { id: "copy", label: "복사", group: "파일", scope: "app", defaults: ["Ctrl+C"] },
  { id: "cut", label: "잘라내기", group: "파일", scope: "app", defaults: ["Ctrl+X"] },
  { id: "paste", label: "붙여넣기", group: "파일", scope: "app", defaults: ["Ctrl+V"] },
  { id: "undo", label: "실행 취소", group: "파일", scope: "app", defaults: ["Ctrl+Z"] },
  { id: "delete", label: "휴지통으로 삭제", group: "파일", scope: "app", defaults: ["Delete"] },
  { id: "deletePermanent", label: "완전 삭제", group: "파일", scope: "app", defaults: ["Shift+Delete"] },
  { id: "rename", label: "이름 바꾸기", group: "파일", scope: "pane", defaults: ["F2"] },
  { id: "newFolder", label: "새 폴더 만들기", group: "파일", scope: "pane", defaults: ["Ctrl+N", "F7"] },
  { id: "selectAll", label: "모두 선택", group: "파일", scope: "pane", defaults: ["Ctrl+A"] },
  { id: "properties", label: "속성", group: "파일", scope: "pane", defaults: ["Alt+Enter"] },
  { id: "sendToNextPane", label: "다음 패널로 이동 전송", group: "파일", scope: "app", defaults: ["F6"] },
  { id: "compareFolders", label: "옆 패널과 폴더 비교", group: "파일", scope: "app", defaults: ["Ctrl+Shift+D"] },

  { id: "search", label: "검색 창 열기", group: "기타", scope: "app", defaults: ["Ctrl+F"] },
  { id: "zoomIn", label: "화면 크게", group: "보기", scope: "app", defaults: ["Ctrl+="] },
  { id: "zoomOut", label: "화면 작게", group: "보기", scope: "app", defaults: ["Ctrl+-"] },
  { id: "zoomReset", label: "화면 배율 100%", group: "보기", scope: "app", defaults: ["Ctrl+0"] },
  { id: "toggleMagnifier", label: "돋보기 켜기/끄기", group: "보기", scope: "app", defaults: ["Ctrl+Shift+M"] },
  { id: "openSettings", label: "설정 열기", group: "기타", scope: "app", defaults: ["Ctrl+,"] },
];

const ACTION_BY_ID = new Map(SHORTCUT_ACTIONS.map((a) => [a.id, a]));

/** Keys the dialog refuses: Windows takes them first, or J-Dir needs them for lists and dialogs. */
export function reservedReason(combo: string): string | null {
  const c = combo.toLowerCase();
  if (["alt+f4", "ctrl+alt+delete", "ctrl+shift+escape", "alt+tab", "ctrl+escape"].includes(c)) {
    return "Windows가 먼저 사용하는 키입니다.";
  }
  if (c.includes("meta") || c.includes("win+")) return "Windows 키 조합은 쓸 수 없습니다.";
  if (["enter", "escape", "tab", "shift+tab", "arrowup", "arrowdown", "arrowleft", "arrowright",
       "home", "end", "pageup", "pagedown", "space", "shift+arrowup", "shift+arrowdown"].includes(c)) {
    return "목록 이동·확인·취소에 쓰는 키라 지정할 수 없습니다.";
  }
  const parts = combo.split("+");
  const key = parts[parts.length - 1];
  const hasCtrlOrAlt = parts.includes("Ctrl") || parts.includes("Alt");
  if (!hasCtrlOrAlt && key.length === 1) {
    return "글자·숫자 키는 Ctrl 또는 Alt와 함께 지정해 주세요. (그냥 누르면 이름 찾기에 쓰입니다)";
  }
  return null;
}

const KEY_NAMES: Record<string, string> = {
  " ": "Space",
  Esc: "Escape",
  Del: "Delete",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
};

/** The combo string for a key event, or "" for a bare modifier press. */
export function eventToCombo(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): string {
  let key: string;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  else if (/^Numpad[0-9]$/.test(e.code)) key = e.code.slice(6);
  else if (e.code === "Comma") key = ",";
  else if (e.code === "Period") key = ".";
  else if (e.code === "Slash") key = "/";
  else if (e.code === "Minus") key = "-";
  else if (e.code === "Equal") key = "=";
  else key = KEY_NAMES[e.key] ?? e.key;
  if (["Control", "Alt", "Shift", "Meta", "AltGraph", "HangulMode", "HanjaMode", "Process", "Unidentified"].includes(key)) {
    return "";
  }
  if (key.length === 1) key = key.toUpperCase();
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Meta");
  return [...mods, key].join("+");
}

/** "Alt+ArrowUp" -> "Alt+↑" for display. */
export function prettyCombo(combo: string): string {
  return combo
    .replace("ArrowUp", "↑")
    .replace("ArrowDown", "↓")
    .replace("ArrowLeft", "←")
    .replace("ArrowRight", "→")
    .replace("Backspace", "Backspace")
    .replace("Delete", "Del");
}

// ---------- store (localStorage, shared by every component) ----------

const STORAGE_KEY = "jdir.shortcuts";
type Overrides = Record<string, string[]>;

function loadOverrides(): Overrides {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let overrides: Overrides = loadOverrides();
let bindings: Record<string, string[]> = build();
const listeners = new Set<() => void>();

function build(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const a of SHORTCUT_ACTIONS) {
    const o = overrides[a.id];
    out[a.id] = Array.isArray(o) ? o.filter(Boolean).slice(0, MAX_KEYS_PER_ACTION) : [...a.defaults];
  }
  return out;
}

function commit(next: Overrides) {
  overrides = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    /* storage full or blocked: keep the in-memory copy */
  }
  bindings = build();
  listeners.forEach((l) => l());
}

export function getBindings(): Record<string, string[]> {
  return bindings;
}

export function keysFor(id: string): string[] {
  return bindings[id] ?? [];
}

/** The first key of an action, for tooltips: "새 폴더 (Ctrl+N)". */
export function hintFor(id: string): string {
  const k = keysFor(id);
  return k.length ? k.map(prettyCombo).join(", ") : "지정 안 됨";
}

export function setActionKeys(id: string, keys: string[]) {
  const action = ACTION_BY_ID.get(id);
  if (!action) return;
  const clean = [...new Set(keys.filter(Boolean))].slice(0, MAX_KEYS_PER_ACTION);
  const next = { ...overrides };
  if (clean.join("|") === action.defaults.join("|")) delete next[id];
  else next[id] = clean;
  commit(next);
}

/** Which other action already uses `combo` (case-insensitive), if any. */
export function conflictFor(combo: string, exceptId?: string): ShortcutAction | null {
  const c = combo.toLowerCase();
  for (const a of SHORTCUT_ACTIONS) {
    if (a.id === exceptId) continue;
    if ((bindings[a.id] ?? []).some((k) => k.toLowerCase() === c)) return a;
  }
  return null;
}

export function resetAllShortcuts() {
  commit({});
}

export function isCustomized(id: string): boolean {
  return id in overrides;
}

export function matches(e: KeyboardEvent, id: string): boolean {
  const combo = eventToCombo(e).toLowerCase();
  if (!combo) return false;
  return (bindings[id] ?? []).some((k) => k.toLowerCase() === combo);
}

/** The action (of the given scope) bound to this event, if any. */
export function actionFor(e: KeyboardEvent, scope: ShortcutScope): string | null {
  const combo = eventToCombo(e).toLowerCase();
  if (!combo) return null;
  for (const a of SHORTCUT_ACTIONS) {
    if (a.scope !== scope) continue;
    if ((bindings[a.id] ?? []).some((k) => k.toLowerCase() === combo)) return a.id;
  }
  return null;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Re-renders when shortcuts change (labels, hint strip, settings dialog). */
export function useShortcutBindings(): Record<string, string[]> {
  return useSyncExternalStore(subscribe, getBindings, getBindings);
}
