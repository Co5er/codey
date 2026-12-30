import { useState, type DragEvent } from "react";
import { IconDots, IconGripVertical, IconRefresh, IconStar, IconStarFilled } from "@tabler/icons-react";

import type { ModelContextConfig, ModelReasoningEffort } from "../../../App.types";
import { CONTEXT_WINDOW_PRESETS, MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS } from "../../../modelContextPresets";
import { modelIdsEqual, moveModelId } from "../../../modelIds";
import {
  MODEL_REASONING_EFFORT_LEVELS,
  normalizeReasoningEfforts,
  reasoningEffortsEqual,
} from "../../../modelReasoningEfforts";
import { formatTokenK, parseTokenK } from "../../../tokenUnits";
import type { ModelRowView } from "../model/modelRows";
import type { RouteModelPatch } from "../model/modelWrites";
import { RtMenu, RtPopover, cx, type RtMenuItem } from "../ui/RtPopover";

export type ContextEditorProps = {
  model: string;
  value: ModelContextConfig | undefined;
  locked: boolean;
  onApply: (policy: ModelContextConfig | undefined) => void;
  onMore: () => void;
};

/** 上下文窗口的行内编辑：常用档位一点即存，其他数值按 K 输入。 */
export function ContextEditor({ model, value, locked, onApply, onMore }: ContextEditorProps) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const current = value?.contextWindowTokens;
  const applyCustom = () => {
    const tokens = parseTokenK(text);
    if (tokens === undefined || tokens < MIN_CONTEXT_WINDOW_TOKENS || tokens > MAX_CONTEXT_WINDOW_TOKENS) {
      setError(`请输入 ${formatTokenK(MIN_CONTEXT_WINDOW_TOKENS)}–${formatTokenK(MAX_CONTEXT_WINDOW_TOKENS)} 之间的数值（K）`);
      return;
    }
    onApply({ ...value, contextWindowTokens: tokens });
  };
  return (
    <div className="rt-editor">
      <p className="rt-editor-title">上下文窗口 <span className="rt-mono">{model}</span></p>
      <div className="rt-chips" role="group" aria-label={`${model} 上下文窗口`}>
        <button
          type="button"
          className="rt-chip"
          aria-pressed={current === undefined}
          disabled={locked}
          data-autofocus
          onClick={() => onApply(undefined)}
        >
          默认
        </button>
        {CONTEXT_WINDOW_PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className="rt-chip"
            aria-pressed={current === preset.value}
            disabled={locked}
            onClick={() => onApply({ ...value, contextWindowTokens: preset.value })}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="rt-editor-row">
        <input
          className="rt-input"
          inputMode="decimal"
          aria-label={`${model} 自定义上下文窗口（K Token）`}
          aria-invalid={Boolean(error) || undefined}
          placeholder={current !== undefined ? `${formatTokenK(current)}` : "自定义"}
          value={text}
          disabled={locked}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && text.trim()) {
              event.preventDefault();
              applyCustom();
            }
          }}
        />
        <span className="rt-editor-unit">K</span>
        <button type="button" className="rt-btn is-tint" disabled={locked || !text.trim()} onClick={applyCustom}>应用</button>
      </div>
      {error ? <p className="rt-field-error" role="alert">{error}</p> : null}
      <p className="rt-editor-hint">
        「默认」跟随模型目录；修改后需重启 Codex 生效。
        <button type="button" className="rt-link" onClick={onMore}>压缩阈值与输出预留…</button>
      </p>
    </div>
  );
}

export type EffortEditorProps = {
  model: string;
  efforts: readonly ModelReasoningEffort[];
  autoEfforts: readonly ModelReasoningEffort[];
  supportedLevels?: readonly string[];
  locked: boolean;
  /** null 表示恢复跟随上游模板。 */
  onApply: (efforts: ModelReasoningEffort[] | null) => void;
};

/** 思考强度的行内编辑：勾选该模型支持的档位，与自动适配一致时不保存声明。 */
export function EffortEditor({ model, efforts, autoEfforts, supportedLevels, locked, onApply }: EffortEditorProps) {
  const [draft, setDraft] = useState<ModelReasoningEffort[]>(() => [...efforts]);
  const levels = supportedLevels?.length
    ? MODEL_REASONING_EFFORT_LEVELS.filter((level) => supportedLevels.includes(level))
    : MODEL_REASONING_EFFORT_LEVELS;
  const selected = new Set(draft.map((effort) => effort.level));
  const normalized = normalizeReasoningEfforts(draft);
  const followsTemplate = reasoningEffortsEqual(normalized, autoEfforts);
  const unchanged = reasoningEffortsEqual(normalized, normalizeReasoningEfforts(efforts));
  return (
    <div className="rt-editor">
      <p className="rt-editor-title">思考强度 <span className="rt-mono">{model}</span></p>
      <div className="rt-chips" role="group" aria-label={`${model} 支持的思考强度`}>
        {levels.map((level, index) => (
          <button
            key={level}
            type="button"
            className="rt-chip"
            aria-pressed={selected.has(level)}
            disabled={locked}
            data-autofocus={index === 0 || undefined}
            onClick={() => setDraft((current) => current.some((effort) => effort.level === level)
              ? current.filter((effort) => effort.level !== level)
              : [...current, { level, value: level }])}
          >
            {level}
          </button>
        ))}
      </div>
      <p className="rt-editor-hint">档位名称即发送给上游的取值；与自动适配一致时跟随上游模板，保存后立即生效。</p>
      <div className="rt-editor-foot">
        <button type="button" className="rt-btn" disabled={locked || followsTemplate} onClick={() => setDraft([...autoEfforts])}>
          恢复自动适配
        </button>
        <button
          type="button"
          className="rt-btn is-primary"
          disabled={locked || unchanged}
          onClick={() => onApply(followsTemplate ? null : normalized)}
        >
          应用
        </button>
      </div>
    </div>
  );
}

export type ModelInlineTableProps = {
  routeLabel: string;
  /** 官方线路的思考强度由官方目录决定，只读。 */
  official: boolean;
  routeEnabled: boolean;
  models: readonly ModelRowView[];
  /** 可以拖动或用键盘调整顺序。 */
  sortable: boolean;
  locked: boolean;
  syncing: boolean;
  /** 刚把某个模型设为默认后，给出撤销入口。 */
  undo: { text: string; onUndo: () => void } | null;
  onReorder: (models: string[]) => void;
  onSetDefault: (model: string) => void;
  onPatch: (patch: RouteModelPatch) => void;
  onOpenCatalog: () => void;
  onSync: () => void;
};

/** 展开托盘左卡：已启用模型表。排序、设默认、上下文窗口与思考强度都在行内完成，不需要先联网同步。 */
export function ModelInlineTable({
  routeLabel,
  official,
  routeEnabled,
  models,
  sortable,
  locked,
  syncing,
  undo,
  onReorder,
  onSetDefault,
  onPatch,
  onOpenCatalog,
  onSync,
}: ModelInlineTableProps) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const ids = models.map((model) => model.id);
  const reorder = (source: string, target: string) => {
    const next = moveModelId(ids, source, target);
    if (next) onReorder(next);
  };
  return (
    <section className="rt-pane rt-pane-models" aria-label={`${routeLabel} 的模型`}>
      <header className="rt-pane-head">
        <h3>模型</h3>
        <small>已启用 {routeEnabled ? models.length : 0}</small>
        <div className="rt-pane-actions">
          <button
            type="button"
            className="rt-btn"
            disabled={locked}
            title="从上游重新读取模型目录"
            onClick={onSync}
          >
            <IconRefresh size={13} className={syncing ? "rt-spin" : undefined} aria-hidden="true" />
            <span>同步上游</span>
          </button>
          <button type="button" className="rt-btn is-tint" disabled={locked} onClick={onOpenCatalog}>管理目录</button>
        </div>
      </header>
      {undo ? (
        <div className="rt-undo" role="status">
          <span>{undo.text}</span>
          <button type="button" className="rt-link" disabled={locked} onClick={undo.onUndo}>撤销</button>
        </div>
      ) : null}
      {!routeEnabled ? (
        <p className="rt-pane-empty">线路已停用，启用后可使用并调整模型</p>
      ) : models.length === 0 ? (
        <p className="rt-pane-empty">
          尚未启用模型。{official ? "点击「管理目录」勾选该账号可用的模型" : "点击「管理目录」手动添加，或先「同步上游」读取可用模型"}
        </p>
      ) : (
        <div className="rt-models" role="list">
          <div className="rt-model-row is-head" aria-hidden="true">
            <span />
            <span>名称</span>
            <span>上下文</span>
            <span className="rt-c-effort">思考强度</span>
            <span />
            <span />
          </div>
          {models.map((model, index) => {
            const isDragged = dragged !== null && modelIdsEqual(dragged, model.id);
            const acceptsDrop = sortable && dragged !== null && !isDragged;
            const menuItems: RtMenuItem[] = [
              {
                key: "default",
                label: model.isDefault ? "已是全局默认" : "设为全局默认",
                disabled: locked || model.isDefault,
                onSelect: () => onSetDefault(model.id),
              },
              { key: "more", label: "更多模型设置…", disabled: locked, onSelect: onOpenCatalog },
              { kind: "separator", key: "sep" },
              {
                key: "remove",
                label: "从线路移除",
                tone: "danger",
                title: official && models.length <= 1 ? "官方账号线路至少需要保留一个模型" : undefined,
                disabled: locked || (official && models.length <= 1),
                onSelect: () => onPatch({ kind: "disable", model: model.id }),
              },
            ];
            return (
              <div
                key={model.id}
                role="listitem"
                className={cx(
                  "rt-model-row",
                  model.isDefault && "is-default",
                  acceptsDrop && dropOn !== null && modelIdsEqual(dropOn, model.id) && "is-drop",
                )}
                onDragOver={(event: DragEvent<HTMLDivElement>) => {
                  if (!acceptsDrop) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDropOn((current) => (current !== null && modelIdsEqual(current, model.id) ? current : model.id));
                }}
                onDrop={(event: DragEvent<HTMLDivElement>) => {
                  if (dragged === null) return;
                  event.preventDefault();
                  if (acceptsDrop) reorder(dragged, model.id);
                  setDragged(null);
                  setDropOn(null);
                }}
              >
                <button
                  type="button"
                  className="rt-model-grip"
                  disabled={!sortable}
                  draggable={sortable}
                  aria-label={`调整模型 ${model.displayName} 的顺序`}
                  title="在同一线路内拖动排序，也可按方向键调整"
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/plain", model.id);
                    event.dataTransfer.effectAllowed = "move";
                    setDragged(model.id);
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setDropOn(null);
                  }}
                  onKeyDown={(event) => {
                    if (!sortable) return;
                    const step = event.key === "ArrowUp" || event.key === "ArrowLeft"
                      ? -1
                      : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
                    if (step === 0) return;
                    event.preventDefault();
                    const target = ids[index + step];
                    if (target) reorder(model.id, target);
                  }}
                >
                  <IconGripVertical size={13} aria-hidden="true" />
                </button>
                <span className="rt-model-id rt-mono" title={model.id}>{model.displayName}</span>
                <RtPopover
                  label={`${model.displayName} 上下文窗口`}
                  align="start"
                  panelClassName="rt-editor-panel"
                  disabled={locked}
                  trigger={(props) => (
                    <button
                      type="button"
                      className={cx("rt-val", !model.contextLabel && "is-default")}
                      disabled={locked}
                      aria-label={`${model.displayName} 上下文窗口：${model.contextLabel || "默认"}`}
                      {...props}
                    >
                      {model.contextLabel || "默认"}
                    </button>
                  )}
                >
                  {(close) => (
                    <ContextEditor
                      model={model.displayName}
                      value={model.context}
                      locked={locked}
                      onApply={(policy) => {
                        close();
                        onPatch({ kind: "context", model: model.id, policy });
                      }}
                      onMore={() => {
                        close();
                        onOpenCatalog();
                      }}
                    />
                  )}
                </RtPopover>
                {official ? (
                  <span className="rt-val is-static rt-c-effort" title="官方模型的思考强度由官方模型目录决定">
                    {model.effortLabel || "—"}
                  </span>
                ) : (
                  <RtPopover
                    label={`${model.displayName} 思考强度`}
                    align="start"
                    className="rt-c-effort"
                    panelClassName="rt-editor-panel"
                    disabled={locked}
                    trigger={(props) => (
                      <button
                        type="button"
                        className={cx("rt-val", !model.effortsCustom && "is-default")}
                        disabled={locked}
                        aria-label={`${model.displayName} 思考强度：${model.effortsCustom ? model.effortLabel || "已清空" : "默认"}`}
                        {...props}
                      >
                        {model.effortsCustom ? model.effortLabel || "已清空" : "默认"}
                      </button>
                    )}
                  >
                    {(close) => (
                      <EffortEditor
                        model={model.displayName}
                        efforts={model.efforts}
                        autoEfforts={model.autoEfforts}
                        supportedLevels={model.supportedLevels}
                        locked={locked}
                        onApply={(efforts) => {
                          close();
                          onPatch({ kind: "reasoning", model: model.id, efforts });
                        }}
                      />
                    )}
                  </RtPopover>
                )}
                <button
                  type="button"
                  className={cx("rt-icon-btn is-small", model.isDefault && "is-starred")}
                  disabled={locked || model.isDefault}
                  aria-label={model.isDefault ? `${model.displayName}，当前全局默认模型` : `设 ${model.displayName} 为全局默认模型`}
                  title={model.isDefault ? "当前全局默认模型" : "设为全局默认"}
                  onClick={() => onSetDefault(model.id)}
                >
                  {model.isDefault ? <IconStarFilled size={14} aria-hidden="true" /> : <IconStar size={14} aria-hidden="true" />}
                </button>
                <RtMenu
                  label={`模型 ${model.displayName} 的更多操作`}
                  items={menuItems}
                  trigger={(props) => (
                    <button type="button" className="rt-icon-btn is-small" aria-label={`模型 ${model.displayName} 的更多操作`} {...props}>
                      <IconDots size={14} aria-hidden="true" />
                    </button>
                  )}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
