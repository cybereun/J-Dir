import React, { useEffect, useMemo, useRef, useState } from "react";
import { Edit3, X } from "lucide-react";
import { FileEntry, PathPair } from "../types/jdir";
import { apiRenameItem } from "../services/tauriApi";

/* ---------------------------------------------------------------------------------------------
 * Bulk rename: a name pattern with tokens, find/replace, case and extension options, a live
 * preview of every new name, and one Ctrl+Z for the whole batch.
 * ------------------------------------------------------------------------------------------- */

export type CaseMode = "keep" | "lower" | "upper";
export type ExtMode = "keep" | "lower" | "upper" | "set";

export interface BulkRenameOptions {
  pattern: string; // tokens: {name} {n} {date} {ext} {folder}
  start: number;
  step: number;
  digits: number;
  find: string;
  replace: string;
  regex: boolean;
  ignoreCase: boolean;
  caseMode: CaseMode;
  extMode: ExtMode;
  extValue: string;
}

export const DEFAULT_BULK_OPTIONS: BulkRenameOptions = {
  pattern: "{name}",
  start: 1,
  step: 1,
  digits: 2,
  find: "",
  replace: "",
  regex: false,
  ignoreCase: true,
  caseMode: "keep",
  extMode: "keep",
  extValue: "",
};

const INVALID = /[\\/:*?"<>|]/;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export function splitName(entry: Pick<FileEntry, "name" | "isDir">): { base: string; ext: string } {
  if (entry.isDir) return { base: entry.name, ext: "" };
  const dot = entry.name.lastIndexOf(".");
  if (dot <= 0) return { base: entry.name, ext: "" };
  return { base: entry.name.slice(0, dot), ext: entry.name.slice(dot + 1) };
}

function ymd(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** New name for each entry, in order. Throws on an invalid regex. */
export function computeNewNames(
  entries: Pick<FileEntry, "name" | "isDir" | "modifiedMs">[],
  o: BulkRenameOptions,
  folderName = ""
): string[] {
  let re: RegExp | null = null;
  if (o.find) {
    const src = o.regex ? o.find : o.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(src, o.ignoreCase ? "gi" : "g");
  }
  return entries.map((e, i) => {
    const { base, ext } = splitName(e);
    const num = String(o.start + i * o.step).padStart(Math.max(1, o.digits), "0");
    let stem = (o.pattern || "{name}")
      .replace(/\{name\}/gi, base)
      .replace(/\{n\}/gi, num)
      .replace(/\{date\}/gi, ymd(e.modifiedMs))
      .replace(/\{ext\}/gi, ext)
      .replace(/\{folder\}/gi, folderName);
    if (re) stem = stem.replace(re, o.replace);
    if (o.caseMode === "lower") stem = stem.toLowerCase();
    if (o.caseMode === "upper") stem = stem.toUpperCase();
    let newExt = ext;
    if (!e.isDir) {
      if (o.extMode === "lower") newExt = ext.toLowerCase();
      if (o.extMode === "upper") newExt = ext.toUpperCase();
      if (o.extMode === "set") newExt = o.extValue.trim().replace(/^\.+/, "");
    }
    stem = stem.replace(/[. ]+$/, "").trim();
    return newExt ? `${stem}.${newExt}` : stem;
  });
}

export type RowStatus = "ok" | "same" | "invalid" | "duplicate" | "exists";

/** Problems with the planned names: duplicates within the batch, clashes with other files in the
 * folder (names in `others`), invalid characters, or no change. */
export function statusFor(newNames: string[], oldNames: string[], others: Set<string>): RowStatus[] {
  const counts = new Map<string, number>();
  newNames.forEach((n) => counts.set(n.toLowerCase(), (counts.get(n.toLowerCase()) ?? 0) + 1));
  return newNames.map((n, i) => {
    if (!n || INVALID.test(n) || RESERVED.test(n) || n.length > 255) return "invalid";
    if (n === oldNames[i]) return "same";
    if ((counts.get(n.toLowerCase()) ?? 0) > 1) return "duplicate";
    if (others.has(n.toLowerCase())) return "exists";
    return "ok";
  });
}

const STATUS_TEXT: Record<RowStatus, string> = {
  ok: "",
  same: "변경 없음",
  invalid: "쓸 수 없는 이름",
  duplicate: "새 이름이 겹침",
  exists: "같은 이름의 파일이 이미 있음",
};

const OPTIONS_KEY = "jdir.bulkRename";

interface Props {
  entries: FileEntry[]; // in display order
  allNames: string[]; // every name in the folder (for clash checks)
  folderName: string;
  onClose: () => void;
  onDone: (pairs: PathPair[], failed: number, firstError: string | null) => void;
}

export const BulkRenameModal: React.FC<Props> = ({ entries, allNames, folderName, onClose, onDone }) => {
  const [o, setO] = useState<BulkRenameOptions>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) || "null");
      // The pattern and find text are per job; remember only the options around them.
      // Case/extension changes are per job too: reapplying last time's "UPPER" silently would surprise.
      if (!saved) return DEFAULT_BULK_OPTIONS;
      const { start, step, digits, regex, ignoreCase } = saved as Partial<BulkRenameOptions>;
      return {
        ...DEFAULT_BULK_OPTIONS,
        ...(typeof start === "number" ? { start } : {}),
        ...(typeof step === "number" ? { step } : {}),
        ...(typeof digits === "number" ? { digits } : {}),
        ...(typeof regex === "boolean" ? { regex } : {}),
        ...(typeof ignoreCase === "boolean" ? { ignoreCase } : {}),
      };
    } catch {
      return DEFAULT_BULK_OPTIONS;
    }
  });
  const [busy, setBusy] = useState(false);
  const patternRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof BulkRenameOptions>(k: K, v: BulkRenameOptions[K]) => setO((p) => ({ ...p, [k]: v }));

  useEffect(() => {
    patternRef.current?.focus();
    patternRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onClose]);

  const plan = useMemo(() => {
    try {
      const newNames = computeNewNames(entries, o, folderName);
      const oldNames = entries.map((e) => e.name);
      const mine = new Set(oldNames.map((n) => n.toLowerCase()));
      const others = new Set(allNames.map((n) => n.toLowerCase()).filter((n) => !mine.has(n)));
      return { newNames, status: statusFor(newNames, oldNames, others), error: null as string | null };
    } catch (err) {
      return { newNames: entries.map((e) => e.name), status: entries.map(() => "same" as RowStatus), error: String(err) };
    }
  }, [entries, o, allNames, folderName]);

  const changes = plan.status.filter((s) => s === "ok").length;
  const blocked = plan.status.some((s) => s === "invalid" || s === "duplicate" || s === "exists");

  const insertToken = (t: string) => {
    const el = patternRef.current;
    if (!el) return set("pattern", o.pattern + t);
    const a = el.selectionStart ?? o.pattern.length;
    const b = el.selectionEnd ?? a;
    const next = o.pattern.slice(0, a) + t + o.pattern.slice(b);
    set("pattern", next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(a + t.length, a + t.length);
    });
  };

  const apply = async () => {
    if (blocked || changes === 0 || busy) return;
    setBusy(true);
    localStorage.setItem(
      OPTIONS_KEY,
      JSON.stringify({ start: o.start, step: o.step, digits: o.digits, regex: o.regex, ignoreCase: o.ignoreCase })
    );
    const jobs = entries
      .map((e, i) => ({ entry: e, to: plan.newNames[i], st: plan.status[i] }))
      .filter((j) => j.st === "ok");
    const pairs: PathPair[] = [];
    let failed = 0;
    let firstError: string | null = null;
    // Names that swap within the batch (a->b, b->a) need a temporary name first.
    const oldLower = new Set(jobs.map((j) => j.entry.name.toLowerCase()));
    const needsTemp = jobs.some(
      (j) => oldLower.has(j.to.toLowerCase()) && j.to.toLowerCase() !== j.entry.name.toLowerCase()
    );
    const staged: { from: string; current: string; to: string }[] = [];
    for (const [i, j] of jobs.entries()) {
      try {
        if (needsTemp) {
          const tmp = await apiRenameItem(j.entry.path, `~jdir-rename-${Date.now()}-${i}.tmp`);
          staged.push({ from: j.entry.path, current: tmp, to: j.to });
        } else {
          const np = await apiRenameItem(j.entry.path, j.to);
          pairs.push({ from: j.entry.path, to: np });
        }
      } catch (err) {
        failed++;
        firstError ??= `${j.entry.name}: ${err}`;
      }
    }
    for (const s of staged) {
      try {
        const np = await apiRenameItem(s.current, s.to);
        pairs.push({ from: s.from, to: np });
      } catch (err) {
        failed++;
        firstError ??= `${s.to}: ${err}`;
        // Put it back under its old name rather than leaving the temporary name behind.
        const oldName = s.from.split(/[\\/]/).pop() || s.to;
        await apiRenameItem(s.current, oldName).catch(() => {});
      }
    }
    setBusy(false);
    onDone(pairs, failed, firstError);
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog modal-lg bulk-rename-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Edit3 size={15} />
            <span>일괄 이름 바꾸기 · {entries.length}개</span>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="닫기 (Esc)" disabled={busy}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body bulk-rename-body">
          <div className="bulk-grid">
            <label className="bulk-label" htmlFor="bulk-pattern">새 이름</label>
            <div className="bulk-field">
              <input
                id="bulk-pattern"
                ref={patternRef}
                className="bulk-input"
                value={o.pattern}
                onChange={(e) => set("pattern", e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void apply();
                }}
                spellCheck={false}
              />
              <div className="bulk-tokens">
                {[
                  ["{name}", "원래 이름"],
                  ["{n}", "번호"],
                  ["{date}", "수정한 날짜"],
                  ["{folder}", "폴더 이름"],
                ].map(([t, label]) => (
                  <button key={t} type="button" className="bulk-token" onClick={() => insertToken(t)} title={`${t} 넣기`}>
                    {label} <code>{t}</code>
                  </button>
                ))}
              </div>
            </div>

            <label className="bulk-label">번호</label>
            <div className="bulk-field bulk-inline">
              <span>시작</span>
              <input type="number" className="bulk-num" value={o.start} onChange={(e) => set("start", Number(e.target.value) || 0)} />
              <span>증가</span>
              <input type="number" className="bulk-num" value={o.step} onChange={(e) => set("step", Number(e.target.value) || 1)} />
              <span>자릿수</span>
              <input type="number" className="bulk-num" min={1} max={6} value={o.digits} onChange={(e) => set("digits", Math.max(1, Math.min(6, Number(e.target.value) || 1)))} />
              <span className="bulk-hint">예: {String(o.start).padStart(o.digits, "0")}, {String(o.start + o.step).padStart(o.digits, "0")} …</span>
            </div>

            <label className="bulk-label" htmlFor="bulk-find">찾기</label>
            <div className="bulk-field bulk-inline">
              <input id="bulk-find" className="bulk-input" value={o.find} onChange={(e) => set("find", e.target.value)} placeholder="바꿀 글자" spellCheck={false} />
              <span>→</span>
              <input className="bulk-input" value={o.replace} onChange={(e) => set("replace", e.target.value)} placeholder="새 글자 (비우면 지움)" spellCheck={false} />
              <label className="bulk-check">
                <input type="checkbox" checked={o.ignoreCase} onChange={(e) => set("ignoreCase", e.target.checked)} /> 대소문자 무시
              </label>
              <label className="bulk-check">
                <input type="checkbox" checked={o.regex} onChange={(e) => set("regex", e.target.checked)} /> 정규식
              </label>
            </div>

            <label className="bulk-label">대소문자</label>
            <div className="bulk-field bulk-inline">
              {([
                ["keep", "그대로"],
                ["lower", "소문자"],
                ["upper", "대문자"],
              ] as [CaseMode, string][]).map(([v, l]) => (
                <label key={v} className="bulk-check">
                  <input type="radio" name="bulk-case" checked={o.caseMode === v} onChange={() => set("caseMode", v)} /> {l}
                </label>
              ))}
            </div>

            <label className="bulk-label">확장자</label>
            <div className="bulk-field bulk-inline">
              {([
                ["keep", "그대로"],
                ["lower", "소문자"],
                ["upper", "대문자"],
                ["set", "바꾸기"],
              ] as [ExtMode, string][]).map(([v, l]) => (
                <label key={v} className="bulk-check">
                  <input type="radio" name="bulk-ext" checked={o.extMode === v} onChange={() => set("extMode", v)} /> {l}
                </label>
              ))}
              {o.extMode === "set" && (
                <input className="bulk-input bulk-ext" value={o.extValue} onChange={(e) => set("extValue", e.target.value)} placeholder="예: jpg (비우면 확장자 없음)" spellCheck={false} />
              )}
            </div>
          </div>

          {plan.error && <div className="shortcut-message error">찾기 정규식이 올바르지 않습니다: {plan.error}</div>}

          <div className="bulk-preview">
            <table>
              <thead>
                <tr>
                  <th>원래 이름</th>
                  <th>새 이름</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {entries.map((e, i) => {
                  const st = plan.status[i];
                  return (
                    <tr key={e.path} className={`bulk-row st-${st}`}>
                      <td title={e.name}>{e.name}</td>
                      <td title={plan.newNames[i]}>{plan.newNames[i]}</td>
                      <td className="bulk-status">{STATUS_TEXT[st]}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <div className="bulk-footer">
          <span className="bulk-summary">
            {blocked ? "빨간 줄을 고쳐야 바꿀 수 있습니다." : `${changes}개 이름이 바뀝니다. 끝난 뒤 Ctrl+Z로 한 번에 되돌릴 수 있습니다.`}
          </span>
          <button type="button" className="secondary-btn" onClick={onClose} disabled={busy}>
            취소
          </button>
          <button type="button" className="primary-btn" onClick={() => void apply()} disabled={busy || blocked || changes === 0}>
            {busy ? "바꾸는 중…" : "이름 바꾸기"}
          </button>
        </div>
      </div>
    </div>
  );
};
