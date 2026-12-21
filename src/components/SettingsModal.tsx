import React, { useEffect, useMemo, useState } from "react";
import { Image as ImageIcon, Keyboard, RotateCcw, Settings, SlidersHorizontal, X } from "lucide-react";
import type { DragStyle } from "../utils/dragDrop";
import {
  MAX_KEYS_PER_ACTION,
  SHORTCUT_ACTIONS,
  conflictFor,
  eventToCombo,
  isCustomized,
  prettyCombo,
  reservedReason,
  resetAllShortcuts,
  setActionKeys,
  useShortcutBindings,
} from "../utils/shortcuts";
import { setIconStyle, useIconStyle } from "../utils/iconStyle";

type Tab = "general" | "shortcuts" | "display";

interface SettingsModalProps {
  dragStyle: DragStyle;
  onChangeDragStyle: (style: DragStyle) => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onClose: () => void;
}

/** ⚙ 설정: 일반(드래그 방식) · 단축키(변경/초기화) · 표시(아이콘). */
export const SettingsModal: React.FC<SettingsModalProps> = ({
  dragStyle,
  onChangeDragStyle,
  onNotify,
  onClose,
}) => {
  const [tab, setTab] = useState<Tab>("shortcuts");
  const bindings = useShortcutBindings();
  const iconStyle = useIconStyle();
  /** The slot waiting for a key: [actionId, slot index]. */
  const [recording, setRecording] = useState<[string, number] | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [pendingSwap, setPendingSwap] = useState<{ id: string; slot: number; combo: string; otherId: string } | null>(
    null
  );

  const groups = useMemo(() => {
    const out: { name: string; items: typeof SHORTCUT_ACTIONS }[] = [];
    for (const a of SHORTCUT_ACTIONS) {
      let g = out.find((x) => x.name === a.group);
      if (!g) out.push((g = { name: a.group, items: [] }));
      g.items.push(a);
    }
    return out;
  }, []);

  const assign = (id: string, slot: number, combo: string) => {
    const keys = [...(bindings[id] ?? [])];
    keys[slot] = combo;
    setActionKeys(id, keys.filter(Boolean));
  };

  // Key capture while a slot is recording. Capture phase + stopPropagation so the app's own
  // shortcuts (Ctrl+W, Delete, ...) do not fire while the user is choosing a key.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(null);
        setMessage(null);
        return;
      }
      const combo = eventToCombo(e);
      if (!combo) return; // modifier alone: keep waiting
      const why = reservedReason(combo);
      if (why) {
        setMessage({ text: `${prettyCombo(combo)}: ${why}`, error: true });
        return;
      }
      const [id, slot] = recording;
      setRecording(null);
      const other = conflictFor(combo, id);
      if (other) {
        setPendingSwap({ id, slot, combo, otherId: other.id });
        setMessage(null);
        return;
      }
      assign(id, slot, combo);
      setMessage({ text: `${prettyCombo(combo)} 지정됨` });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, bindings]);

  // Esc closes the dialog when nothing is recording
  useEffect(() => {
    if (recording || pendingSwap) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, pendingSwap, onClose]);

  const labelOf = (id: string) => SHORTCUT_ACTIONS.find((a) => a.id === id)?.label ?? id;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog modal-lg settings-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Settings size={16} />
            <span>설정</span>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="닫기 (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="settings-tabs" role="tablist">
          <button type="button" className={`settings-tab ${tab === "general" ? "active" : ""}`} onClick={() => setTab("general")}>
            <SlidersHorizontal size={13} />
            <span>일반</span>
          </button>
          <button type="button" className={`settings-tab ${tab === "shortcuts" ? "active" : ""}`} onClick={() => setTab("shortcuts")}>
            <Keyboard size={13} />
            <span>단축키</span>
          </button>
          <button type="button" className={`settings-tab ${tab === "display" ? "active" : ""}`} onClick={() => setTab("display")}>
            <ImageIcon size={13} />
            <span>표시</span>
          </button>
        </div>

        <div className="modal-body settings-body">
          {tab === "general" && (
            <div className="settings-section">
              <h3 className="modal-section-heading">마우스로 끌어다 놓기</h3>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="drag-style"
                  checked={dragStyle === "explorer"}
                  onChange={() => onChangeDragStyle("explorer")}
                />
                <span>
                  <b>탐색기 방식</b> — 같은 드라이브는 이동, 다른 드라이브는 복사 (Ctrl 누르면 복사 · Shift 누르면 이동)
                </span>
              </label>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="drag-style"
                  checked={dragStyle === "copy"}
                  onChange={() => onChangeDragStyle("copy")}
                />
                <span>
                  <b>항상 복사</b> — 어디로 끌어도 복사 (Shift 누르면 이동)
                </span>
              </label>
            </div>
          )}

          {tab === "display" && (
            <div className="settings-section">
              <h3 className="modal-section-heading">파일 아이콘</h3>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="icon-style"
                  checked={iconStyle === "system"}
                  onChange={() => setIconStyle("system")}
                />
                <span>
                  <b>Windows 아이콘</b> — 탐색기처럼 설치된 프로그램의 아이콘으로 표시 (한글, PDF, 파워포인트 등)
                </span>
              </label>
              <label className="settings-radio">
                <input
                  type="radio"
                  name="icon-style"
                  checked={iconStyle === "builtin"}
                  onChange={() => setIconStyle("builtin")}
                />
                <span>
                  <b>J-Dir 기본 아이콘</b> — 종류별 입체 아이콘
                </span>
              </label>
            </div>
          )}

          {tab === "shortcuts" && (
            <div className="settings-section">
              <div className="shortcut-toolbar">
                <span className="shortcut-help">
                  칸을 누른 뒤 원하는 키를 누르세요. Esc는 취소, 칸 옆 ×는 지우기입니다. 동작마다 키를 {MAX_KEYS_PER_ACTION}개까지 지정할 수 있습니다.
                </span>
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={() => {
                    resetAllShortcuts();
                    setMessage({ text: "모든 단축키를 기본값으로 되돌렸습니다." });
                  }}
                >
                  <RotateCcw size={13} />
                  <span>전체 기본값</span>
                </button>
              </div>

              {message && <div className={`shortcut-message ${message.error ? "error" : ""}`}>{message.text}</div>}

              {pendingSwap && (
                <div className="shortcut-message warn">
                  <span>
                    {prettyCombo(pendingSwap.combo)}은(는) 이미 '{labelOf(pendingSwap.otherId)}'에 쓰이고 있습니다. '
                    {labelOf(pendingSwap.id)}'(으)로 옮길까요?
                  </span>
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => {
                      const { id, slot, combo, otherId } = pendingSwap;
                      setActionKeys(
                        otherId,
                        (bindings[otherId] ?? []).filter((k) => k.toLowerCase() !== combo.toLowerCase())
                      );
                      assign(id, slot, combo);
                      setPendingSwap(null);
                      setMessage({ text: `${prettyCombo(combo)} → '${labelOf(id)}'` });
                    }}
                  >
                    옮기기
                  </button>
                  <button type="button" className="secondary-btn" onClick={() => setPendingSwap(null)}>
                    취소
                  </button>
                </div>
              )}

              <table className="shortcut-table">
                <tbody>
                  {groups.map((g) => (
                    <React.Fragment key={g.name}>
                      <tr className="shortcut-group-row">
                        <td colSpan={3}>{g.name}</td>
                      </tr>
                      {g.items.map((a) => {
                        const keys = bindings[a.id] ?? [];
                        return (
                          <tr key={a.id} data-action={a.id}>
                            <td className="shortcut-label">
                              {a.label}
                              {isCustomized(a.id) && <span className="shortcut-changed" title="기본값에서 바뀜">●</span>}
                            </td>
                            <td className="shortcut-keys">
                              {Array.from({ length: MAX_KEYS_PER_ACTION }, (_, slot) => {
                                const isRec = recording?.[0] === a.id && recording[1] === slot;
                                const k = keys[slot];
                                if (!k && slot > keys.length) return null;
                                return (
                                  <span key={slot} className="shortcut-slot-wrap">
                                    <button
                                      type="button"
                                      className={`shortcut-slot ${isRec ? "recording" : ""} ${k ? "" : "empty"}`}
                                      onClick={() => {
                                        setPendingSwap(null);
                                        setMessage(null);
                                        setRecording(isRec ? null : [a.id, slot]);
                                      }}
                                    >
                                      {isRec ? "키를 누르세요…" : k ? prettyCombo(k) : "+ 추가"}
                                    </button>
                                    {k && !isRec && (
                                      <button
                                        type="button"
                                        className="shortcut-clear"
                                        title="이 키 지우기"
                                        onClick={() => setActionKeys(a.id, keys.filter((_, i) => i !== slot))}
                                      >
                                        <X size={11} />
                                      </button>
                                    )}
                                  </span>
                                );
                              })}
                            </td>
                            <td className="shortcut-reset">
                              {isCustomized(a.id) && (
                                <button
                                  type="button"
                                  className="mini-ghost-btn"
                                  onClick={() => {
                                    const def = SHORTCUT_ACTIONS.find((x) => x.id === a.id)!.defaults;
                                    const clash = def
                                      .map((c) => conflictFor(c, a.id))
                                      .find(Boolean);
                                    if (clash) {
                                      onNotify(
                                        `기본 키가 '${clash.label}'에 쓰이고 있어 되돌릴 수 없습니다. 그쪽 키를 먼저 바꿔 주세요.`,
                                        true
                                      );
                                      return;
                                    }
                                    setActionKeys(a.id, def);
                                  }}
                                >
                                  기본값
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
