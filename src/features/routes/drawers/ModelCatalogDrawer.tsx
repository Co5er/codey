import { useEffect, useMemo, useState } from "react";
import { IconAlertTriangle, IconCheck, IconPlus, IconRefresh, IconSearch, IconTrash, IconX } from "@tabler/icons-react";

import type { ModelContextConfig, ModelReasoningEffort, ModelState, OfficialModelState } from "../../../App.types";
import { ModelSettingsFields } from "../../../components/ModelSettingsFields";
import { Button } from "../../../components/ui";
import { canConfigureUltrafast, indexModelSettings, modelKey, modelSetting } from "../../../modelIds";
import {
  filterModelOptions,
  MODEL_PICKER_PAGE_SIZE,
  nextVisibleModelCount,
  visibleModelOptions,
} from "../../../modelPickerPagination";
import { RtAvatar, RtSegment, RtSwitch } from "../ui/RtControls";
import { RtDrawer } from "../ui/RtDrawer";

type CatalogScope = "enabled" | "all" | "manual";

export type ModelCatalogDrawerProps = {
  open: boolean;
  container: HTMLElement | null;
  /** 目录所属线路的显示信息。 */
  route: { title: string; shortName: string; hue: number } | null;
  officialOnly: boolean;
  isBusy: boolean;
  busy: string | null;
  /** 正在等待上游返回模型列表。 */
  loading?: boolean;
  customModelInput: string;
  modelInputError: string;
  modelSyncWarning: string;
  autoReviewSupported: boolean;
  reasoningEffortCapabilities?: Record<string, readonly string[]>;
  thirdPartyModelOptions: string[];
  modelState: ModelState;
  draftModelSet: Set<string>;
  draftModelContexts: Record<string, ModelContextConfig>;
  draftModelUltrafast: Record<string, boolean>;
  draftReasoningEfforts: Record<string, ModelReasoningEffort[]>;
  reasoningEffortAutoByModel: Record<string, ModelReasoningEffort[]>;
  manualThirdPartyModelKeys: Set<string>;
  onOpenChange: (open: boolean) => void;
  onCustomModelInputChange: (model: string) => void;
  onAddCustomModel: () => void;
  onToggleDraftModel: (model: string | readonly string[], checked: boolean) => void;
  onDeleteThirdPartyModel: (model: string) => void;
  onAutoReviewSupportedChange: (checked: boolean) => void;
  onUpdateDraftModelContext: (model: string, policy: ModelContextConfig | undefined) => void;
  onUpdateDraftReasoningEffort: (model: string, efforts: ModelReasoningEffort[]) => void;
  onResetDraftReasoningEffort: (model: string) => void;
  onUpdateDraftModelUltrafast: (model: string, value: boolean | undefined) => void;
  onSave: () => void;
  /** 向上游重新读取目录；抽屉本身基于已保存的目录即可打开。 */
  onSync: () => void;
};

/**
 * 线路的模型目录。打开时直接使用已保存的目录，联网同步是抽屉里的显式动作；
 * 搜索框兼作手动添加入口，每个模型可展开配置上下文预算、思考强度与速度档位。
 */
export function ModelCatalogDrawer({
  open,
  container,
  route,
  officialOnly,
  isBusy,
  busy,
  loading = false,
  customModelInput,
  modelInputError,
  modelSyncWarning,
  autoReviewSupported,
  reasoningEffortCapabilities = {},
  thirdPartyModelOptions,
  modelState,
  draftModelSet,
  draftModelContexts,
  draftModelUltrafast,
  draftReasoningEfforts,
  reasoningEffortAutoByModel,
  manualThirdPartyModelKeys,
  onOpenChange,
  onCustomModelInputChange,
  onAddCustomModel,
  onToggleDraftModel,
  onDeleteThirdPartyModel,
  onAutoReviewSupportedChange,
  onUpdateDraftModelContext,
  onUpdateDraftReasoningEffort,
  onResetDraftReasoningEffort,
  onUpdateDraftModelUltrafast,
  onSave,
  onSync,
}: ModelCatalogDrawerProps) {
  const [scope, setScope] = useState<CatalogScope>("all");
  const [visibleCount, setVisibleCount] = useState(MODEL_PICKER_PAGE_SIZE);
  useEffect(() => {
    if (open) setVisibleCount(MODEL_PICKER_PAGE_SIZE);
  }, [open, customModelInput, scope]);

  const contexts = indexModelSettings(draftModelContexts);
  const syncedUltrafast = useMemo(
    () => new Set(modelState.syncedUltrafastModels?.map(modelKey)),
    [modelState.syncedUltrafastModels],
  );
  const officialCatalog = useMemo(() => {
    const available = new Map(modelState.officialModels.map((model) => [modelKey(model.slug), model]));
    const seen = new Set<string>();
    const models: OfficialModelState[] = [];
    for (const id of modelState.officialModelIds) {
      const key = modelKey(id);
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(available.get(key) ?? {
        slug: id,
        displayName: id,
        supported: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: "low",
      });
    }
    return models;
  }, [modelState.officialModelIds, modelState.officialModels]);

  // 统一成一份条目列表：官方线路列出账号可用的官方模型，其余线路列出同步到的与手动添加的模型。
  const entries = useMemo(() => {
    if (!open) return [];
    if (officialOnly) {
      const query = customModelInput.trim().toLowerCase();
      return officialCatalog
        .filter((model) => !query || `${model.slug} ${model.displayName}`.toLowerCase().includes(query))
        .map((model) => ({ id: model.slug, label: model.displayName, manual: false }));
    }
    return filterModelOptions(thirdPartyModelOptions, customModelInput).map((model) => ({
      id: model,
      label: model,
      manual: manualThirdPartyModelKeys.has(modelKey(model)),
    }));
  }, [customModelInput, manualThirdPartyModelKeys, officialCatalog, officialOnly, open, thirdPartyModelOptions]);
  const totalCount = officialOnly ? officialCatalog.length : thirdPartyModelOptions.length;
  const scoped = entries.filter((entry) =>
    scope === "enabled" ? draftModelSet.has(modelKey(entry.id)) : scope === "manual" ? entry.manual : true);
  const visible = visibleModelOptions(scoped, visibleCount);
  const matchingIds = scoped.map((entry) => entry.id);
  const selectedMatching = matchingIds.filter((id) => draftModelSet.has(modelKey(id))).length;
  const allSelected = matchingIds.length > 0 && selectedMatching === matchingIds.length;
  const manualCount = entries.filter((entry) => entry.manual).length;
  // 等待上游返回模型列表时始终可以取消；保存等其他操作进行中才锁定关闭。
  const dismissLocked = isBusy && !loading;
  const canAdd = !officialOnly && customModelInput.trim() !== "";

  return (
    <RtDrawer
      open={open}
      container={container}
      onClose={() => onOpenChange(false)}
      dismissLocked={dismissLocked}
      className="is-catalog"
      title="模型目录"
      subtitle={route ? `${route.title} · ${officialOnly ? "该官方账号可用的模型" : "同步到的与手动添加的模型"}` : "当前线路"}
      lead={route ? <RtAvatar text={route.shortName} hue={route.hue} /> : null}
      actions={
        <button
          type="button"
          className="rt-btn is-tint"
          disabled={isBusy}
          title="向上游重新读取模型目录；未保存的勾选会被同步结果替换"
          onClick={onSync}
        >
          <IconRefresh size={13} className={loading ? "rt-spin" : undefined} aria-hidden="true" />
          <span>{loading ? "同步中…" : "同步上游"}</span>
        </button>
      }
      footer={
        <>
          <span className="rt-drawer-note">
            {loading ? "正在获取模型" : <>已启用 <b>{draftModelSet.size}</b> 个</>}
          </span>
          <Button variant="outline" disabled={dismissLocked} onClick={() => onOpenChange(false)}>取消</Button>
          <Button disabled={isBusy || loading || (officialOnly && officialCatalog.length === 0)} onClick={onSave}>
            {busy === "save-models" ? null : <IconCheck aria-hidden="true" />}
            {busy === "save-models" ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      {modelSyncWarning && (
        <p className="rt-alert is-warning" role="alert">
          <IconAlertTriangle size={14} aria-hidden="true" />
          <span>{modelSyncWarning}</span>
        </p>
      )}
      <div className="rt-catalog-tools">
        <label className="rt-search is-block">
          <IconSearch size={14} aria-hidden="true" />
          <input
            type="search"
            className="rt-search-input"
            autoFocus
            aria-label={officialOnly ? "搜索模型" : "搜索或添加模型"}
            aria-invalid={Boolean(modelInputError) || undefined}
            placeholder={officialOnly ? "搜索模型" : "搜索，或输入模型 ID 后回车添加"}
            spellCheck={false}
            value={customModelInput}
            disabled={isBusy}
            onChange={(event) => onCustomModelInputChange(event.target.value)}
            onKeyDown={(event) => {
              if (canAdd && event.key === "Enter" && !isBusy) {
                event.preventDefault();
                onAddCustomModel();
              }
            }}
          />
          {customModelInput ? (
            <button type="button" className="rt-search-clear" aria-label="清空搜索" disabled={isBusy} onClick={() => onCustomModelInputChange("")}>
              <IconX size={12} aria-hidden="true" />
            </button>
          ) : null}
        </label>
        {!officialOnly && (
          <button type="button" className="rt-btn is-tint" disabled={isBusy || !canAdd} onClick={onAddCustomModel}>
            <IconPlus size={13} aria-hidden="true" />
            <span>添加</span>
          </button>
        )}
      </div>
      {modelInputError && <p className="rt-field-error" role="alert">{modelInputError}</p>}
      <div className="rt-catalog-bar">
        <RtSegment
          label="目录范围"
          value={scope}
          options={[
            { value: "all", label: "全部", count: customModelInput.trim() ? entries.length : totalCount },
            { value: "enabled", label: "已启用", count: draftModelSet.size },
            ...(officialOnly ? [] : [{ value: "manual" as const, label: "手动添加", count: manualCount }]),
          ]}
          onChange={setScope}
        />
        <button
          type="button"
          className="rt-link"
          disabled={isBusy || loading || matchingIds.length === 0}
          onClick={() => onToggleDraftModel(matchingIds, !allSelected)}
        >
          {allSelected ? "全不选" : customModelInput.trim() ? "全选搜索结果" : "全选"}
        </button>
      </div>
      {!officialOnly && (
        <div className="rt-opt is-compact">
          <div className="rt-opt-text">
            <span>Auto Review</span>
            <small>确认该线路支持 <code>codex-auto-review</code> 模型后再开启</small>
          </div>
          <RtSwitch
            checked={autoReviewSupported}
            label="当前线路支持 auto-review"
            disabled={isBusy}
            onChange={onAutoReviewSupportedChange}
          />
        </div>
      )}
      <div className="rt-catalog" role="list" aria-busy={loading || undefined}>
        {loading ? (
          <p className="rt-pane-empty" role="status">正在获取当前线路可用的模型…可随时关闭抽屉放弃这次同步</p>
        ) : visible.length === 0 ? (
          <p className="rt-pane-empty">
            {totalCount === 0
              ? officialOnly ? "尚未读取到该账号可用的模型，请点击「同步上游」" : "目录为空。输入模型 ID 手动添加，或点击「同步上游」读取"
              : scope === "enabled" && draftModelSet.size === 0
                ? "还没有启用模型，切到「全部」勾选"
                : officialOnly ? "没有匹配的官方模型" : "没有匹配的模型，可直接回车把它作为模型 ID 添加"}
          </p>
        ) : visible.map((entry) => {
          const key = modelKey(entry.id);
          const selected = draftModelSet.has(key);
          return (
            <div key={entry.id} role="listitem" className={selected ? "rt-catalog-row is-on" : "rt-catalog-row"}>
              <label className="rt-catalog-main">
                <input
                  type="checkbox"
                  className="rt-check"
                  checked={selected}
                  disabled={isBusy}
                  aria-label={`当前线路支持 ${entry.id}`}
                  onChange={(event) => onToggleDraftModel(entry.id, event.target.checked)}
                />
                <span className="rt-catalog-name rt-mono" title={entry.id}>{entry.label}</span>
                {entry.manual ? <span className="rt-tag">手动添加</span> : null}
              </label>
              {entry.manual && (
                <button
                  type="button"
                  className="rt-icon-btn is-small is-danger"
                  disabled={isBusy}
                  aria-label={`删除其他模型 ${entry.id}`}
                  title="从目录删除这个手动添加的模型"
                  onClick={() => onDeleteThirdPartyModel(entry.id)}
                >
                  <IconTrash size={13} aria-hidden="true" />
                </button>
              )}
              <div className="rt-catalog-settings">
                {officialOnly ? (
                  <ModelSettingsFields
                    model={entry.id}
                    policy={contexts.get(key)}
                    disabled={isBusy}
                    ultrafast={{ synced: syncedUltrafast.has(key) }}
                    onChange={(policy) => onUpdateDraftModelContext(entry.id, policy)}
                  />
                ) : (
                  <ModelSettingsFields
                    model={entry.id}
                    policy={contexts.get(key)}
                    disabled={isBusy}
                    onChange={(policy) => onUpdateDraftModelContext(entry.id, policy)}
                    ultrafast={canConfigureUltrafast(entry.id) ? {
                      synced: syncedUltrafast.has(key),
                      override: draftModelUltrafast[key],
                      onChange: (value) => onUpdateDraftModelUltrafast(entry.id, value),
                    } : undefined}
                    reasoning={{
                      efforts: modelSetting(draftReasoningEfforts, key) ?? [],
                      autoEfforts: modelSetting(reasoningEffortAutoByModel, key) ?? [],
                      supportedLevels: modelSetting(reasoningEffortCapabilities, key),
                      onChange: (efforts) => onUpdateDraftReasoningEffort(entry.id, efforts),
                      onReset: () => onResetDraftReasoningEffort(entry.id),
                    }}
                  />
                )}
              </div>
            </div>
          );
        })}
        {!loading && visible.length < scoped.length && (
          <button
            type="button"
            className="rt-btn rt-catalog-more"
            disabled={isBusy}
            onClick={() => setVisibleCount((count) => nextVisibleModelCount(count, scoped.length))}
          >
            再显示 {Math.min(MODEL_PICKER_PAGE_SIZE, scoped.length - visible.length)} 个
          </button>
        )}
      </div>
    </RtDrawer>
  );
}
