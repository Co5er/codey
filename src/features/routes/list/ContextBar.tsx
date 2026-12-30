import { useMemo, useState } from "react";
import { IconChevronDown, IconInfoCircle, IconSearch, IconStarFilled } from "@tabler/icons-react";

import type { OfficialAccount } from "../../../App.types";
import { modelKey } from "../../../modelIds";
import type { OfficialAccountFailoverMode } from "../../../officialAccountCooldown";
import { accountLabel, formatPlan, planTagClass } from "../model/formatters";
import type { RouteRow } from "../model/routeRows";
import type { AccountUsageSnapshot } from "../model/types";
import { RtAvatar } from "../ui/RtControls";
import { RtMenu, RtPopover, cx, type RtMenuItem } from "../ui/RtPopover";

export const FAILOVER_MODES: ReadonlyArray<{ value: OfficialAccountFailoverMode; label: string; description: string }> = [
  { value: "off", label: "关闭", description: "不记录冷却，也不换号；切到这里会清空已有冷却" },
  { value: "observe", label: "仅记录", description: "记录冷却并在线路上提示，到期自动解除，不换号" },
  { value: "switch", label: "自动换号", description: "周期额度或工作区点数用尽时，改用其他参与换号的官方账号" },
];

export function failoverModeLabel(mode: OfficialAccountFailoverMode) {
  return FAILOVER_MODES.find((option) => option.value === mode)?.label ?? "关闭";
}

export type DefaultModelPickerProps = {
  rows: readonly RouteRow[];
  locked: boolean;
  onPick: (routeId: string, model: string) => void;
};

/** 全局默认模型的快速选择：按线路分组，可按模型或线路名搜索。 */
export function DefaultModelPicker({ rows, locked, onPick }: DefaultModelPickerProps) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows
      .filter((row) => row.profile && row.enabled && row.models.length > 0)
      .map((row) => {
        const routeMatched = needle !== "" && `${row.title} ${row.shortName}`.toLowerCase().includes(needle);
        const models = row.models.filter((model) =>
          !needle || routeMatched || model.id.toLowerCase().includes(needle) || model.displayName.toLowerCase().includes(needle));
        return { row, models };
      })
      .filter((group) => group.models.length > 0);
  }, [query, rows]);
  return (
    <div className="rt-picker">
      <label className="rt-search is-block">
        <IconSearch size={14} aria-hidden="true" />
        <input
          type="search"
          className="rt-search-input"
          data-autofocus
          aria-label="搜索默认模型或线路"
          placeholder="搜索模型或线路"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="rt-picker-list" role="listbox" aria-label="可选的全局默认模型">
        {groups.length === 0 ? <p className="rt-picker-empty">没有匹配的模型</p> : groups.map(({ row, models }) => (
          <div key={row.id} className="rt-picker-group">
            <div className="rt-picker-head">
              <RtAvatar text={row.shortName} hue={row.hue} className="is-mini" />
              <span>{row.title}</span>
            </div>
            {models.map((model) => {
              const selected = row.defaultModel !== "" && modelKey(row.defaultModel) === modelKey(model.id);
              return (
                <button
                  key={model.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={cx("rt-picker-option", selected && "is-selected")}
                  disabled={locked || selected}
                  onClick={() => onPick(row.id, model.id)}
                >
                  <span className="rt-mono">{model.displayName}</span>
                  {selected ? <IconStarFilled size={12} className="rt-star" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

export type ContextBarProps = {
  rows: readonly RouteRow[];
  defaultSelection: { row: RouteRow; model: { id: string; displayName: string } } | null;
  /** 自动换号已开启，但默认模型所在账号没有参与。 */
  defaultExcludedFromFailover: boolean;
  /** null 表示账号列表尚未读到。 */
  accounts: readonly OfficialAccount[] | null;
  usages: Readonly<Record<string, AccountUsageSnapshot | null | undefined>>;
  officialAccountAvailable: boolean;
  failoverMode: OfficialAccountFailoverMode;
  maskSensitive: boolean;
  /** 控制台或账号操作进行中。 */
  locked: boolean;
  failoverLocked: boolean;
  onSetDefaultModel: (routeId: string, model: string) => void;
  onSetLoginAccount: (account: OfficialAccount) => void;
  onAddAccount: () => void;
  onImportCurrentLogin: () => void;
  onSetFailoverMode: (mode: OfficialAccountFailoverMode) => void;
  onShowRoute: (routeId: string) => void;
};

/** 一行说清三件事：请求默认去哪、Codex 以谁的身份登录、官方额度用尽时怎么办。 */
export function ContextBar({
  rows,
  defaultSelection,
  defaultExcludedFromFailover,
  accounts,
  usages,
  officialAccountAvailable,
  failoverMode,
  maskSensitive,
  locked,
  failoverLocked,
  onSetDefaultModel,
  onSetLoginAccount,
  onAddAccount,
  onImportCurrentLogin,
  onSetFailoverMode,
  onShowRoute,
}: ContextBarProps) {
  const loginAccount = accounts?.find((account) => account.isDefault) ?? null;
  const loginUsage = loginAccount ? usages[loginAccount.id] : null;
  const loginPlan = (loginUsage?.status === "ok" ? loginUsage.planType : undefined) || loginAccount?.planType;
  const loginText = loginAccount
    ? accountLabel(loginAccount, maskSensitive)
    : accounts === null ? "读取中…" : officialAccountAvailable ? "当前官方账号" : "未导入";
  const hasPickableModel = rows.some((row) => row.profile && row.enabled && row.models.length > 0);

  const loginItems: RtMenuItem[] = [
    { kind: "heading", key: "heading", label: "Codex 登录身份" },
    ...(accounts ?? []).map((account): RtMenuItem => ({
      key: account.id,
      label: accountLabel(account, maskSensitive),
      description: account.invalid ? "凭据已失效，需要重新登录" : undefined,
      hint: formatPlan((usages[account.id]?.status === "ok" ? usages[account.id]?.planType : undefined) || account.planType),
      checked: account.isDefault,
      disabled: locked || account.invalid || account.isDefault,
      onSelect: () => onSetLoginAccount(account),
    })),
    ...((accounts ?? []).length > 0 ? [{ kind: "separator", key: "sep" } as const] : []),
    { key: "import", label: "导入当前 Codex 登录", disabled: locked, onSelect: onImportCurrentLogin },
    { key: "add", label: "添加官方账号…", disabled: locked, onSelect: onAddAccount },
  ];

  const failoverItems: RtMenuItem[] = [
    { kind: "heading", key: "heading", label: "冷却与换号" },
    ...FAILOVER_MODES.map((option): RtMenuItem => ({
      key: option.value,
      label: option.label,
      description: option.description,
      checked: failoverMode === option.value,
      disabled: failoverLocked,
      onSelect: () => onSetFailoverMode(option.value),
    })),
  ];

  return (
    <div className="rt-ctx" role="region" aria-label="默认模型、登录身份与换号策略">
      <RtPopover
        label="切换全局默认模型"
        align="start"
        panelClassName="rt-picker-panel"
        disabled={!hasPickableModel}
        trigger={(props) => (
          <button
            type="button"
            className="rt-ctx-item is-first"
            disabled={!hasPickableModel}
            aria-label={defaultSelection
              ? `切换全局默认模型，当前为 ${defaultSelection.model.displayName}`
              : "选择全局默认模型"}
            {...props}
          >
            <IconStarFilled size={13} className="rt-star" aria-hidden="true" />
            <span className="rt-ctx-label">默认</span>
            <strong className="rt-ctx-value">{defaultSelection ? defaultSelection.model.displayName : "尚未设置"}</strong>
            {defaultSelection ? <span className="rt-tag">{defaultSelection.row.shortName}</span> : null}
            <IconChevronDown size={12} className="rt-ctx-caret" aria-hidden="true" />
          </button>
        )}
      >
        {(close) => (
          <DefaultModelPicker
            rows={rows}
            locked={locked}
            onPick={(routeId, model) => {
              close();
              onSetDefaultModel(routeId, model);
            }}
          />
        )}
      </RtPopover>
      {defaultExcludedFromFailover && defaultSelection ? (
        <button
          type="button"
          className="rt-ctx-note"
          aria-label="默认模型所在账号未参与自动换号，点击查看该线路"
          onClick={() => onShowRoute(defaultSelection.row.id)}
        >
          <IconInfoCircle size={13} aria-hidden="true" />
          <span>未参与换号</span>
        </button>
      ) : null}

      <RtMenu
        label="Codex 登录身份"
        align="start"
        items={loginItems}
        trigger={(props) => (
          <button type="button" className="rt-ctx-item" aria-label={`Codex 登录身份：${loginText}`} {...props}>
            <span className="rt-ctx-label">登录身份</span>
            <strong className="rt-ctx-value">{loginText}</strong>
            {loginAccount && formatPlan(loginPlan) ? <span className={planTagClass(loginPlan)}>{formatPlan(loginPlan)}</span> : null}
            <IconChevronDown size={12} className="rt-ctx-caret" aria-hidden="true" />
          </button>
        )}
      />

      <RtMenu
        label="冷却与换号策略"
        align="start"
        className="rt-ctx-fixed"
        items={failoverItems}
        trigger={(props) => (
          <button type="button" className="rt-ctx-item" aria-label={`换号策略：${failoverModeLabel(failoverMode)}`} {...props}>
            <span>换号策略</span>
            <strong className="rt-ctx-value">{failoverModeLabel(failoverMode)}</strong>
            <IconChevronDown size={12} className="rt-ctx-caret" aria-hidden="true" />
          </button>
        )}
      />
    </div>
  );
}
