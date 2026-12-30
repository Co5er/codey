import { useState } from "react";
import { IconAdjustmentsHorizontal, IconCheck } from "@tabler/icons-react";

import type { Config } from "../../../App.types";
import { ModelCombobox } from "../../../components/ModelCombobox";
import { Button, NumberInput } from "../../../components/ui";
import type { SubagentModelOption } from "../../../subagentModels";
import { RtSwitch } from "../ui/RtControls";
import { RtDrawer } from "../ui/RtDrawer";

export type RoutingSettings = {
  localRouterEnabled: boolean;
  routeRequestLogEnabled: boolean;
  miscModel: string;
  streamMaxRetries: number;
};

export function routingSettingsOf(config: Pick<Config, "localRouterEnabled" | "routeRequestLog" | "miscModel" | "streamMaxRetries">): RoutingSettings {
  return {
    localRouterEnabled: config.localRouterEnabled,
    routeRequestLogEnabled: config.routeRequestLog.enabled,
    miscModel: config.miscModel,
    streamMaxRetries: config.streamMaxRetries,
  };
}

export function routingSettingsEqual(left: RoutingSettings, right: RoutingSettings) {
  return left.localRouterEnabled === right.localRouterEnabled
    && left.routeRequestLogEnabled === right.routeRequestLogEnabled
    && left.miscModel === right.miscModel
    && left.streamMaxRetries === right.streamMaxRetries;
}

export type RoutingSettingsDrawerProps = {
  container: HTMLElement | null;
  /** 已保存的路由设置，作为草稿的起点。 */
  saved: RoutingSettings;
  subagentModelOptions: SubagentModelOption[];
  /** 杂事模型下拉的默认分组：全局默认模型所在线路的 providerId。 */
  preferredProviderId?: string;
  isBusy: boolean;
  onClose: () => void;
  onSave: (settings: RoutingSettings) => Promise<boolean>;
};

/**
 * 路由设置抽屉：本地路由与请求日志开关、杂事模型、会话重试。
 * 草稿只存在于抽屉内，保存只提交这四项，不受其他页面未保存更改的影响。
 */
export function RoutingSettingsDrawer({
  container,
  saved,
  subagentModelOptions,
  preferredProviderId,
  isBusy,
  onClose,
  onSave,
}: RoutingSettingsDrawerProps) {
  const [draft, setDraft] = useState<RoutingSettings>(saved);
  const unchanged = routingSettingsEqual(draft, saved);
  const miscKey = draft.miscModel.trim().toLowerCase();
  const miscUnavailable = miscKey !== "" && !subagentModelOptions.some((option) => option.value.toLowerCase() === miscKey);
  const save = async () => {
    if (isBusy || unchanged) return;
    if (await onSave(draft)) onClose();
  };
  return (
    <RtDrawer
      open
      container={container}
      onClose={onClose}
      dismissLocked={isBusy}
      className="is-narrow"
      title="路由设置"
      subtitle="本地路由、请求日志与辅助任务的模型"
      lead={<span className="rt-drawer-icon" aria-hidden="true"><IconAdjustmentsHorizontal size={17} /></span>}
      onKeyDown={(event) => {
        if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          void save();
        }
      }}
      footer={
        <>
          <Button variant="outline" disabled={isBusy} onClick={onClose}>取消</Button>
          <Button disabled={isBusy || unchanged} onClick={() => void save()}>
            <IconCheck aria-hidden="true" />
            保存设置
          </Button>
        </>
      }
    >
      <div className="rt-form">
        <p className="rt-form-section">路由</p>
        <div className="rt-opt">
          <div className="rt-opt-text">
            <span>本地路由</span>
            <small>
              开启后所有已启用线路同时生效，模型请求按所选模型分发到对应线路；关闭后由 Codex 当前 Provider 直接处理。
              保存并重启 Codex 后生效
            </small>
          </div>
          <RtSwitch
            checked={draft.localRouterEnabled}
            label="启用本地路由"
            autoFocus
            disabled={isBusy}
            onChange={(checked) => setDraft((current) => ({ ...current, localRouterEnabled: checked }))}
          />
        </div>
        <div className="rt-opt">
          <div className="rt-opt-text">
            <span>请求日志</span>
            <small>
              记录经过 Codey 路由的请求，供请求日志、用量分析与线路的近 24 小时统计使用；保存后立即生效，无需重启
              {!draft.localRouterEnabled ? "。本地路由关闭时不产生新记录" : ""}
            </small>
          </div>
          <RtSwitch
            checked={draft.routeRequestLogEnabled}
            label="开启请求日志记录"
            disabled={isBusy}
            onChange={(checked) => setDraft((current) => ({ ...current, routeRequestLogEnabled: checked }))}
          />
        </div>

        <p className="rt-form-section">辅助任务</p>
        <div className="rt-field">
          <div className="rt-field-head">
            <span className="rt-field-label">杂事模型</span>
            <button
              type="button"
              className="rt-link"
              disabled={isBusy || draft.miscModel.trim() === ""}
              onClick={() => setDraft((current) => ({ ...current, miscModel: "" }))}
            >
              恢复默认
            </button>
          </div>
          <ModelCombobox
            aria-label="杂事模型"
            value={draft.miscModel}
            placeholder={subagentModelOptions.length === 0 ? "所有线路均暂无模型" : "默认选择"}
            disabled={isBusy || subagentModelOptions.length === 0}
            options={subagentModelOptions}
            preferredProviderId={preferredProviderId}
            onChange={(value) => {
              if (subagentModelOptions.some((option) => option.value === value)) {
                setDraft((current) => ({ ...current, miscModel: value }));
              }
            }}
          />
          {miscUnavailable ? (
            <small className="rt-field-error" role="alert">
              当前选择不在可用模型列表中，请重新选择；保存后若仍无法解析，将沿用默认行为
            </small>
          ) : (
            <small className="rt-field-hint">
              会话命名、Git 提交消息、环境建议与自动复核回退使用的模型；留空沿用 Codex 的默认选择。
              会话命名在重启 Codex 后使用所选模型；任一线路提供 codex-auto-review 时，自动复核仍优先使用专用模型
              {!draft.localRouterEnabled ? "。本地路由关闭时自动复核回退不会生效" : ""}
            </small>
          )}
        </div>
        <div className="rt-opt">
          <div className="rt-opt-text">
            <span>会话重试</span>
            <small>每轮请求的流式错误重试次数（0–100）；切换传输方式时可能另行计数。保存并重启 Codex 后生效</small>
          </div>
          <NumberInput
            size="sm"
            value={draft.streamMaxRetries}
            minValue={0}
            maxValue={100}
            disabled={isBusy}
            aria-label="会话错误重试次数"
            onChange={(value) => {
              if (Number.isInteger(value) && value >= 0 && value <= 100) {
                setDraft((current) => ({ ...current, streamMaxRetries: value }));
              }
            }}
          />
        </div>
      </div>
    </RtDrawer>
  );
}
