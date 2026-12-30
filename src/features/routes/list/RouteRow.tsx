import { useEffect, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { IconChevronRight, IconDots, IconStarFilled, IconUserCheck } from "@tabler/icons-react";

import { nextCooldownTickDelayMs } from "../../../officialAccountCooldown";
import { formatCountdown, formatRequestCount, formatSuccessRate } from "../model/formatters";
import type { RouteRow } from "../model/routeRows";
import type { RouteStatus } from "../model/routeStatus";
import { RtAvatar, RtDot, RtMeter, RtSwitch } from "../ui/RtControls";
import { RtMenu, cx, type RtMenuItem } from "../ui/RtPopover";

/** 冷却查询返回的服务端时间与本机收到它的时刻，用来在不重新请求的情况下推算当前时间。 */
export type CooldownClock = { syncedNowSeconds: number; syncedAtMs: number };

export function cooldownNowSeconds(clock: CooldownClock) {
  return clock.syncedNowSeconds > 0
    ? clock.syncedNowSeconds + Math.floor(Math.max(0, Date.now() - clock.syncedAtMs) / 1000)
    : Math.floor(Date.now() / 1000);
}

/** 冷却剩余时间：只有这一小段文字随时间重渲染，不带动整张列表。 */
export function CoolingLabel({ until, recheck = false, clock, active }: {
  until: number;
  recheck?: boolean;
  clock: CooldownClock;
  active: boolean;
}) {
  const [tick, setTick] = useState(0);
  const nowSeconds = cooldownNowSeconds(clock);
  const delay = nextCooldownTickDelayMs([{ until }], nowSeconds);
  useEffect(() => {
    if (!active || delay === null) return;
    const timer = setTimeout(() => setTick((value) => value + 1), delay);
    return () => clearTimeout(timer);
  }, [active, delay, nowSeconds, tick]);
  const remaining = until - nowSeconds;
  return <>{remaining <= 0 ? (recheck ? "即将重新判断" : "即将恢复") : `冷却 ${formatCountdown(remaining)}`}</>;
}

export function RouteStatusBadge({ status, clock, active, className }: {
  status: RouteStatus;
  clock: CooldownClock;
  active: boolean;
  className?: string;
}) {
  const title = status.issues.length > 0
    ? status.issues.map((issue) => `${issue.label}：${issue.detail}`).join("\n")
    : "线路可用";
  return (
    <span className={cx("rt-status", `is-${status.tone}`, className)} title={title}>
      <RtDot tone={status.tone} />
      <span className="rt-status-text">
        {status.kind === "cooling" && status.coolingUntil !== undefined
          ? <CoolingLabel until={status.coolingUntil} recheck={status.coolingRecheck} clock={clock} active={active} />
          : status.label}
      </span>
      {status.extraCount > 0 ? <span className="rt-status-more">+{status.extraCount}</span> : null}
    </span>
  );
}

/** 请求日志统计在列表行里的呈现状态。 */
export type RowStatsMode = "ok" | "loading" | "disabled" | "unavailable";

function RouteMetric({ row, statsMode, locked, onRelogin, onRemoveAccount }: {
  row: RouteRow;
  statsMode: RowStatsMode;
  locked: boolean;
  onRelogin: () => void;
  onRemoveAccount: () => void;
}) {
  if (row.kind === "invalid") {
    return (
      <div className="rt-row-actions">
        <button type="button" className="rt-btn is-tint" disabled={locked} onClick={onRelogin}>重新登录</button>
        <button type="button" className="rt-btn" disabled={locked} onClick={onRemoveAccount}>移除</button>
      </div>
    );
  }
  if (row.quota) {
    if (row.quota.state === "ok") {
      return (
        <div className="rt-quota" data-stale={row.quota.stale || undefined} title={row.quota.stale ? "上次成功读取的额度" : undefined}>
          {row.quota.windows.slice(0, 2).map((window) => (
            <div key={window.windowMinutes} className="rt-quota-item" title={`${window.code} 剩余 ${window.remainingLabel}`}>
              <div className="rt-quota-head">
                <span>{window.code}</span>
                <b className={window.tone !== "normal" ? `is-${window.tone}` : undefined}>{window.remainingLabel}</b>
              </div>
              <RtMeter value={window.remaining} tone={window.tone} />
            </div>
          ))}
        </div>
      );
    }
    const text = row.quota.state === "loading" ? "正在读取额度…"
      : row.quota.state === "empty" ? "官方未返回额度窗口"
        : row.quota.message;
    return <span className="rt-cell-note" title={text}>{text}</span>;
  }
  if (!row.enabled) return <span className="rt-cell-note">—</span>;
  if (statsMode === "disabled") return <span className="rt-cell-note" title="开启请求日志后显示近 24 小时请求数与成功率">未开启日志</span>;
  if (statsMode === "unavailable") return <span className="rt-cell-note">—</span>;
  if (statsMode === "loading" && !row.stats) return <span className="rt-cell-note">统计中…</span>;
  const stats = row.stats;
  if (!stats || stats.total === 0) return <span className="rt-cell-note" title="近 24 小时没有经过该线路的请求">近 24 小时无请求</span>;
  return (
    <div className="rt-stat" title={`近 24 小时 ${formatRequestCount(stats.total)} 次请求，成功 ${formatRequestCount(stats.succeeded)} 次`}>
      <div className="rt-stat-item"><span>请求</span><b>{formatRequestCount(stats.total)}</b></div>
      <div className="rt-stat-item">
        <span>成功率</span>
        <b className={stats.successRate !== null && stats.successRate < 90 ? "is-warning" : undefined}>{formatSuccessRate(stats.successRate)}</b>
      </div>
    </div>
  );
}

export type RouteRowItemProps = {
  row: RouteRow;
  expanded: boolean;
  /** 展开托盘的内容；仅在展开时渲染。 */
  tray?: ReactNode;
  clock: CooldownClock;
  /** 页面是否正显示，倒计时只在显示时运行。 */
  active: boolean;
  /** 控制台有操作进行中：开关与菜单暂不可用。 */
  locked: boolean;
  /** 这条线路的启停正在保存。 */
  toggleBusy: boolean;
  statsMode: RowStatsMode;
  /** 可以拖动或用键盘调整顺序。 */
  sortable: boolean;
  sortHint: string;
  dropTarget: boolean;
  menuItems: readonly RtMenuItem[];
  onToggleExpand: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onRelogin: () => void;
  onRemoveAccount: () => void;
  /** 按相邻位置移动：-1 向上，1 向下。 */
  onMove: (direction: -1 | 1) => void;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
};

const INTERACTIVE_SELECTOR = "button, a, input, textarea, select, label, [role='switch'], [role='menu'], [role='dialog']";

/** 一条线路的折叠行：头像与名称、状态、额度或近 24 小时统计、模型预览、启用开关与更多操作。 */
export function RouteRowItem({
  row,
  expanded,
  tray,
  clock,
  active,
  locked,
  toggleBusy,
  statsMode,
  sortable,
  sortHint,
  dropTarget,
  menuItems,
  onToggleExpand,
  onToggleEnabled,
  onRelogin,
  onRemoveAccount,
  onMove,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: RouteRowItemProps) {
  const expandable = row.kind !== "invalid";
  const titleId = `rt-route-${row.id}`;
  const trayId = `rt-tray-${row.id}`;
  const primaryModel = row.models.find((model) => model.id === row.defaultModel) ?? row.models[0];
  const moveByKey = (event: KeyboardEvent<HTMLElement>, requireAlt: boolean) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (requireAlt !== event.altKey) return;
    if (!sortable) return;
    event.preventDefault();
    event.stopPropagation();
    onMove(event.key === "ArrowUp" ? -1 : 1);
  };
  return (
    <article
      className={cx(
        "rt-row",
        `is-${row.kind}`,
        expanded && "is-open",
        !row.enabled && "is-off",
        dropTarget && "is-drop",
      )}
      aria-labelledby={titleId}
      data-route-id={row.id}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div
        className="rt-row-main"
        onClick={(event: MouseEvent<HTMLDivElement>) => {
          if (!expandable) return;
          if ((event.target as HTMLElement).closest(INTERACTIVE_SELECTOR)) return;
          // 拖选文本时的点击不展开。
          if (window.getSelection()?.toString()) return;
          onToggleExpand();
        }}
        onKeyDown={(event) => moveByKey(event, true)}
      >
        <div className="rt-who">
          {expandable ? (
            <button
              type="button"
              className="rt-chevron"
              aria-expanded={expanded}
              aria-controls={expanded ? trayId : undefined}
              aria-label={`${expanded ? "收起" : "展开"}线路 ${row.label}`}
              onClick={onToggleExpand}
            >
              <IconChevronRight size={14} stroke={2.2} aria-hidden="true" />
            </button>
          ) : <span className="rt-chevron is-placeholder" aria-hidden="true" />}
          {row.profile ? (
            <button
              type="button"
              className="rt-grip"
              disabled={!sortable}
              draggable={sortable}
              aria-label={`调整线路 ${row.label} 的顺序`}
              title={sortHint}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onKeyDown={(event) => moveByKey(event, false)}
            >
              <RtAvatar text={row.shortName} hue={row.hue} muted={!row.enabled} />
            </button>
          ) : <RtAvatar text={row.shortName} hue={row.hue} />}
          <div className="rt-name">
            <div className="rt-name-line">
              <strong id={titleId} className="rt-title" title={row.title}>{row.title}</strong>
              {row.planLabel ? <span className={row.planClass}>{row.planLabel}</span> : null}
              {row.isLoginAccount ? (
                <span className="rt-tag is-login" title="当前 Codex 登录身份">
                  <IconUserCheck size={11} aria-hidden="true" />登录
                </span>
              ) : null}
              {row.kind === "plugin" ? <span className="rt-tag">插件</span> : null}
              {row.defaultModel ? (
                <span className="rt-star" title="包含全局默认模型" role="img" aria-label="包含全局默认模型">
                  <IconStarFilled size={12} aria-hidden="true" />
                </span>
              ) : null}
            </div>
            <div className="rt-sub" title={row.subtitleTitle}>
              <RouteStatusBadge status={row.status} clock={clock} active={active} className="is-inline" />
              <span className="rt-sub-text">{row.subtitle}</span>
            </div>
          </div>
        </div>

        <div className="rt-c-status">
          <RouteStatusBadge status={row.status} clock={clock} active={active} />
        </div>

        <div className="rt-c-metric">
          <RouteMetric row={row} statsMode={statsMode} locked={locked} onRelogin={onRelogin} onRemoveAccount={onRemoveAccount} />
        </div>

        <div className="rt-c-models">
          {row.profile && primaryModel ? (
            <>
              <span className="rt-model-name" title={primaryModel.displayName}>{primaryModel.displayName}</span>
              <em className={row.models.length > 1 ? "rt-model-count" : "rt-model-count is-solo"}>共 {row.models.length}</em>
            </>
          ) : row.profile ? <span className="rt-cell-note">未配置模型</span> : null}
        </div>

        {row.profile ? (
          <RtSwitch
            checked={row.enabled}
            label={`${row.enabled ? "停用" : "启用"}线路 ${row.label}`}
            title={row.enabled ? `停用线路「${row.label}」` : `启用线路「${row.label}」`}
            disabled={locked}
            busy={toggleBusy}
            onChange={onToggleEnabled}
          />
        ) : <span aria-hidden="true" />}

        <RtMenu
          label={`线路 ${row.label} 的更多操作`}
          items={menuItems}
          trigger={(props) => (
            <button type="button" className="rt-icon-btn" aria-label={`线路 ${row.label} 的更多操作`} {...props}>
              <IconDots size={16} aria-hidden="true" />
            </button>
          )}
        />
      </div>
      {expanded && tray ? <div className="rt-tray" id={trayId}>{tray}</div> : null}
    </article>
  );
}
