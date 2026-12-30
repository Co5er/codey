import { memo, useEffect, useRef, useState } from "react";
import {
  IconAlertCircle,
  IconClock,
  IconCoin,
  IconDownload,
  IconFileText,
  IconLogin2,
  IconRefresh,
  IconUserCheck,
} from "@tabler/icons-react";

import { Tooltip } from "../../../components/ui";
import {
  buildCooldownDetailItems,
  COOLDOWN_FAST_TICK_MS,
  cooldownEntryKey,
  formatCooldownExactTime,
  formatCooldownKind,
  formatCooldownSource,
  formatCooldownSummary,
  formatRecentlyClearedSummary,
  nextCooldownTickDelayMs,
} from "../../../officialAccountCooldown";
import type {
  AccountCooldownGroup,
  AccountCooldownTime,
  OfficialAccountFailoverMode,
  OfficialAccountRecentlyClearedEntry,
} from "../../../officialAccountCooldown";
import {
  formatWindowCost,
  formatWindowTokens,
  windowUsageKey,
  windowUsageTitle,
} from "../../../officialAccountWindowUsage";
import { validateOfficialRouteConcurrency } from "../../../officialRouteSettings";
import type { CooldownClock } from "../list/RouteRow";
import {
  formatFetchedAgo,
  formatRequestCount,
  formatResetTime,
  formatSubscriptionExpiry,
  formatSubscriptionRenewal,
  formatSuccessRate,
  quotaTone,
  remainingLabel,
  remainingPercent,
  windowCode,
  windowLabel,
} from "../model/formatters";
import type { RouteRow } from "../model/routeRows";
import { invalidCredentialText, isAccountCredentialInvalid } from "../model/routeStatus";
import type { AccountUsageSnapshot, QuotaWindowSnapshot, RouteStats, WindowUsageState } from "../model/types";
import { RtMeter, RtSwitch } from "../ui/RtControls";
import { cx } from "../ui/RtPopover";

const EMPTY_COOLDOWN_TIMES: AccountCooldownTime[] = [];

function CooldownDetailTooltip({ time, nowSeconds, mode }: {
  time: AccountCooldownTime;
  nowSeconds: number;
  mode: OfficialAccountFailoverMode;
}) {
  return (
    <div className="rt-tip">
      <div className="rt-tip-title">
        {time.recheck ? "重新判断时间" : "预计恢复时间"} {formatCooldownExactTime(time.until, nowSeconds)}
      </div>
      {time.entries.map((entry) => (
        <dl key={cooldownEntryKey(entry)} className="rt-tip-list">
          {buildCooldownDetailItems(entry, mode).map((item) => (
            <div key={item.label} className="rt-tip-row">
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      ))}
    </div>
  );
}

function CooldownOverflowTooltip({ times, nowSeconds }: { times: AccountCooldownTime[]; nowSeconds: number }) {
  return (
    <div className="rt-tip">
      <div className="rt-tip-title">其他恢复时间</div>
      <ul className="rt-tip-all">
        {times.map((time) => (
          <li key={time.until}>
            {formatCooldownExactTime(time.until, nowSeconds)}
            {time.entries.map((entry) => (
              <div key={cooldownEntryKey(entry)}>
                {formatCooldownKind(entry.kind)}（{formatCooldownSource(entry.source)}）
              </div>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

export type CooldownNoticeProps = {
  accountId: string;
  accountLabel: string;
  /** 页面是否正显示；隐藏时暂停倒计时与到期通知。 */
  active: boolean;
  mode: OfficialAccountFailoverMode;
  group: AccountCooldownGroup | undefined;
  recentCleared: OfficialAccountRecentlyClearedEntry | null;
  syncedNowSeconds: number;
  syncedAtMs: number;
  disabled: boolean;
  clearing: boolean;
  onClear: (accountId: string) => void;
  onExpired: () => void;
};

/**
 * 冷却解除条：列出该账号的恢复时间并提供手动解除。倒计时只在这个组件里滚动，
 * 到期时通知页面重新读取冷却，同一个到期时间只通知一次。
 */
export const CooldownNotice = memo(function CooldownNotice({
  accountId,
  accountLabel,
  active,
  mode,
  group,
  recentCleared,
  syncedNowSeconds,
  syncedAtMs,
  disabled,
  clearing,
  onClear,
  onExpired,
}: CooldownNoticeProps) {
  const [tick, setTick] = useState(0);
  const notifiedExpiryRef = useRef<Set<number> | null>(null);
  const notifiedExpiry = notifiedExpiryRef.current ??= new Set<number>();

  const hasActive = Boolean(group && group.visible.length > 0);
  const times = group?.all ?? EMPTY_COOLDOWN_TIMES;
  const elapsedMs = Math.max(0, Date.now() - syncedAtMs);
  const nowSeconds = syncedNowSeconds + Math.floor(elapsedMs / 1000);
  const delayMs = hasActive ? nextCooldownTickDelayMs(times, nowSeconds) : null;

  useEffect(() => {
    if (!active) return;
    const deadlines = new Set(times.map((time) => time.until));
    for (const until of notifiedExpiry) {
      if (!deadlines.has(until)) notifiedExpiry.delete(until);
    }
    let hasNewExpiry = false;
    for (const until of deadlines) {
      if (until <= nowSeconds && !notifiedExpiry.has(until)) {
        notifiedExpiry.add(until);
        hasNewExpiry = true;
      }
    }
    if (hasNewExpiry) {
      onExpired();
    }
  }, [active, times, nowSeconds, notifiedExpiry, onExpired]);

  useEffect(() => {
    if (!active || delayMs === null) return;
    const remainderMs = Math.max(0, Date.now() - syncedAtMs) % COOLDOWN_FAST_TICK_MS;
    const waitMs = delayMs === COOLDOWN_FAST_TICK_MS && remainderMs > 0
      ? Math.max(20, COOLDOWN_FAST_TICK_MS - remainderMs)
      : delayMs;
    const timer = setTimeout(() => {
      setTick((current) => current + 1);
    }, waitMs);
    return () => clearTimeout(timer);
  }, [active, delayMs, nowSeconds, syncedAtMs, tick]);

  if (hasActive && group) {
    const tone = group.visible.some((time) => time.recheck) ? "is-danger" : "is-warning";
    return (
      <div className={cx("rt-cooldown", tone)}>
        <div className="rt-cooldown-list">
          {group.visible.map((time, index) => (
            <div key={time.until} className={cx("rt-cooldown-row", time.recheck ? "is-danger" : "is-warning")}>
              <Tooltip content={<CooldownDetailTooltip time={time} nowSeconds={nowSeconds} mode={mode} />}>
                <span className="rt-cooldown-trigger">
                  <IconClock size={12} aria-hidden="true" />
                  <span className="rt-cooldown-summary">
                    {formatCooldownSummary(time, nowSeconds, { hasLater: index < times.length - 1, showSeconds: times.length > 1 })}
                  </span>
                </span>
              </Tooltip>
            </div>
          ))}
          {group.hiddenCount > 0 ? (
            <div className="rt-cooldown-row">
              <Tooltip content={<CooldownOverflowTooltip times={group.hidden} nowSeconds={nowSeconds} />}>
                <span className="rt-cooldown-more">另有 {group.hiddenCount} 个恢复时间</span>
              </Tooltip>
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="rt-btn is-quiet"
          disabled={disabled || clearing}
          aria-busy={clearing || undefined}
          aria-label={`解除 ${accountLabel} 的冷却记录`}
          onClick={(event) => {
            event.stopPropagation();
            onClear(accountId);
          }}
        >
          解除
        </button>
      </div>
    );
  }

  if (recentCleared) {
    return <p className="rt-cooldown-cleared">{formatRecentlyClearedSummary(recentCleared, nowSeconds)}</p>;
  }
  return null;
});

/** 额度窗口内的本地用量：Token 与按公开 API 价格估算的费用。 */
export function WindowUsageMetrics({ usage }: { usage: WindowUsageState | undefined }) {
  if (!usage) return null;
  if (usage.status === "loading") return <span className="rt-usage is-muted">统计中…</span>;
  if (usage.status === "unavailable") {
    return <span className="rt-usage is-muted" title={usage.message}>用量暂不可用</span>;
  }
  if (!usage.summary.calls) {
    return (
      <span
        className="rt-usage is-muted"
        title={usage.incomplete ? "本地记录不完整，无法确认实际用量" : "此窗口内没有可归属该账号的路由或原生会话记录"}
      >
        {usage.incomplete ? "暂无完整记录" : "暂无本地记录"}
      </span>
    );
  }
  if (!usage.summary.tokens && !usage.summary.costUsd) {
    return (
      <span className="rt-usage is-muted" title={`本窗口记录了 ${usage.summary.calls} 次请求`}>
        {usage.summary.missingUsageCalls ? "用量未记录" : "无计费用量"}
      </span>
    );
  }
  return (
    <span className="rt-usage" title={windowUsageTitle(usage.summary, usage.incomplete, usage.nativeCalls, usage.syncedAt)}>
      <span className="rt-usage-item">
        <IconFileText size={11} aria-hidden="true" />
        <span>{formatWindowTokens(usage.summary, usage.incomplete)}</span>
      </span>
      <span className="rt-usage-item">
        <IconCoin size={11} aria-hidden="true" />
        <span>{formatWindowCost(usage.summary, usage.incomplete)}</span>
      </span>
    </span>
  );
}

// 官方额度附带的主动重置次数；接口没有返回时不显示。
function resetCreditsSummary(credits: AccountUsageSnapshot["resetCredits"]) {
  const count = Number(credits?.availableCount);
  if (!credits || !Number.isFinite(count) || count < 0) return null;
  const times = credits.expiresAt?.filter((time) => Number.isFinite(time) && time > 0) ?? [];
  if (times.length && count > 0) {
    const title = times.map((time) => new Date(time * 1000).toLocaleString("zh-CN", { hour12: false })).join("\n");
    return { count: Math.floor(count), title: "各次过期时间\n" + title };
  }
  const nextExpiresAt = Number(credits.nextExpiresAt);
  const title = count === 0
    ? "当前没有可用的主动重置次数"
    : Number.isFinite(nextExpiresAt) && nextExpiresAt > 0
      ? `最早一次将于 ${new Date(nextExpiresAt * 1000).toLocaleString("zh-CN", { hour12: false })} 过期`
      : "官方未返回过期时间";
  return { count: Math.floor(count), title };
}

function QuotaWindowBlock({ window, usage }: { window: QuotaWindowSnapshot; usage: WindowUsageState | undefined }) {
  const remaining = remainingPercent(window.usedPercent);
  const tone = quotaTone(remaining);
  const reset = formatResetTime(window.resetsAt);
  const summary = `已消耗 ${window.usedPercent}%，剩余 ${remainingLabel(remaining)}`;
  return (
    <div
      className="rt-window"
      title={window.resetsAt ? `重置时间：${new Date(window.resetsAt * 1000).toLocaleString("zh-CN")}（${summary}）` : summary}
    >
      <p className="rt-window-head">
        <span><b className="rt-window-code">{windowCode(window.windowMinutes)}</b>{windowLabel(window.windowMinutes)}</span>
        <b className={tone !== "normal" ? `is-${tone}` : undefined}>剩余 {remainingLabel(remaining)}</b>
      </p>
      <RtMeter value={remaining} tone={tone} />
      <p className="rt-window-foot">
        <span title={reset?.full}>{reset ? `${reset.relative}重置 · ${reset.compact}` : "暂无重置信息"}</span>
        <WindowUsageMetrics usage={usage} />
      </p>
    </div>
  );
}

function ConcurrencyField({ value, disabled, onSave }: { value: number; disabled: boolean; onSave: (value: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const editing = text !== null;
  const error = editing ? validateOfficialRouteConcurrency(text) : "";
  const commit = () => {
    if (text === null || error) return;
    const next = Number(text.trim());
    setText(null);
    if (next !== value) onSave(next);
  };
  if (!editing) {
    return (
      <button
        type="button"
        className="rt-val"
        disabled={disabled}
        title="同时进行的请求数上限；0 表示不限制，达到上限后排队等待"
        aria-label={`并发上限：${value > 0 ? value : "不限"}，点击修改`}
        onClick={() => setText(String(value))}
      >
        {value > 0 ? value : "不限"}
      </button>
    );
  }
  return (
    <span className="rt-inline-edit">
      <input
        className="rt-input is-number"
        inputMode="numeric"
        autoFocus
        aria-label="并发上限"
        aria-invalid={Boolean(error) || undefined}
        title={error || "0 表示不限制"}
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setText(null);
          }
        }}
      />
      <button type="button" className="rt-btn is-tint" disabled={disabled || Boolean(error)} onClick={commit}>保存</button>
      <button type="button" className="rt-btn" onClick={() => setText(null)}>取消</button>
    </span>
  );
}

export type OfficialDetailCardProps = {
  row: RouteRow;
  usage: AccountUsageSnapshot | null | undefined;
  usageLoading: boolean;
  windowUsages: Readonly<Record<string, WindowUsageState>>;
  /** 该线路近 24 小时的请求统计；没有请求日志时为 null。 */
  stats: RouteStats | null;
  failoverMode: OfficialAccountFailoverMode;
  failoverEnabled: boolean;
  failoverToggling: boolean;
  cooldownGroup: AccountCooldownGroup | undefined;
  recentCleared: OfficialAccountRecentlyClearedEntry | null;
  clock: CooldownClock;
  clearingCooldown: boolean;
  active: boolean;
  /** 控制台或账号操作进行中。 */
  locked: boolean;
  /** 冷却与换号的写操作进行中。 */
  cooldownLocked: boolean;
  /** 进行中的账号操作标识，如 `export:<账号 ID>`。 */
  pending: string | null;
  onRefreshUsage: () => void;
  onSetLogin: () => void;
  onExport: () => void;
  onRelogin: () => void;
  onToggleSiwc: () => void;
  onToggleWebsockets: (checked: boolean) => void;
  onToggleFailover: (enabled: boolean) => void;
  onClearCooldown: (accountId: string) => void;
  onCooldownExpired: () => void;
  onSaveConcurrency: (value: number) => void;
};

/** 展开托盘右卡（官方线路）：额度与重置时间、窗口用量估算、冷却解除，以及直连、WS 与换号三个即时开关。 */
export function OfficialDetailCard({
  row,
  usage,
  usageLoading,
  windowUsages,
  stats,
  failoverMode,
  failoverEnabled,
  failoverToggling,
  cooldownGroup,
  recentCleared,
  clock,
  clearingCooldown,
  active,
  locked,
  cooldownLocked,
  pending,
  onRefreshUsage,
  onSetLogin,
  onExport,
  onRelogin,
  onToggleSiwc,
  onToggleWebsockets,
  onToggleFailover,
  onClearCooldown,
  onCooldownExpired,
  onSaveConcurrency,
}: OfficialDetailCardProps) {
  const { account, profile } = row;
  const invalid = isAccountCredentialInvalid(account, usage);
  const windows = usage?.status === "ok"
    ? [usage.primary, usage.secondary].filter((window): window is QuotaWindowSnapshot => Boolean(window))
    : [];
  const credits = usage?.status === "ok" ? resetCreditsSummary(usage.resetCredits) : null;
  const renewal = !invalid && usage?.status === "ok" ? formatSubscriptionRenewal(usage.subscriptionActiveUntil) : null;
  const siwcStatus = account?.siwcStatus ?? "none";
  const siwcBusy = Boolean(account) && (pending === `siwc:${account!.id}` || pending === `siwc-remove:${account!.id}`);
  const websockets = profile ? profile.officialWebsockets ?? !profile.officialSiwc : false;
  const showCooldown = failoverMode !== "off" && Boolean(account)
    && (Boolean(cooldownGroup && cooldownGroup.visible.length > 0) || recentCleared !== null);
  const updated = usage?.status === "ok" ? (usage.stale ? "上次成功数据" : formatFetchedAgo(usage.fetchedAt)) : "";

  return (
    <section className="rt-pane rt-pane-side" aria-label={`${row.label} 的额度与通道`}>
      <header className="rt-pane-head">
        <h3>额度</h3>
        {updated ? <small>{updated}</small> : null}
        <div className="rt-pane-actions">
          <button
            type="button"
            className="rt-icon-btn is-small"
            disabled={locked || usageLoading || !account || invalid}
            aria-label={usageLoading ? "正在刷新额度" : "刷新额度"}
            aria-busy={usageLoading || undefined}
            title={usageLoading ? "正在刷新额度…" : "刷新额度"}
            onClick={onRefreshUsage}
          >
            <IconRefresh size={14} className={usageLoading ? "rt-spin" : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="rt-icon-btn is-small"
            disabled={locked || !account || invalid || account.isDefault}
            aria-label={account?.isDefault ? "当前 Codex 登录身份" : "设为 Codex 登录身份"}
            title={account?.isDefault ? "当前 Codex 登录身份" : "设为 Codex 登录身份"}
            onClick={onSetLogin}
          >
            <IconUserCheck size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="rt-icon-btn is-small"
            disabled={locked || !account}
            aria-label={`导出官方账号 ${row.label}`}
            aria-busy={(account && pending === `export:${account.id}`) || undefined}
            title="导出账号文件；文件含登录凭据，请妥善保管"
            onClick={onExport}
          >
            <IconDownload size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="rt-icon-btn is-small"
            disabled={locked}
            aria-label="重新登录官方账号"
            title="在浏览器重新登录，刷新该账号的凭据"
            onClick={onRelogin}
          >
            <IconLogin2 size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="rt-side-main">
        {!account ? (
          <p className="rt-pane-empty">未找到该线路对应的官方账号记录</p>
        ) : invalid ? (
          <p className="rt-alert is-danger" role="alert">
            <IconAlertCircle size={13} aria-hidden="true" />
            <span>{invalidCredentialText(account, usage)}</span>
            <button type="button" className="rt-link" disabled={locked} onClick={onRelogin}>重新登录</button>
          </p>
        ) : !usage ? (
          <p className="rt-pane-empty">正在读取额度…</p>
        ) : usage.status !== "ok" ? (
          <p className="rt-alert">
            <span>{usage.message || "额度暂不可用"}</span>
            <button type="button" className="rt-link" disabled={locked || usageLoading} onClick={onRefreshUsage}>重试</button>
          </p>
        ) : windows.length === 0 ? (
          <p className="rt-pane-empty">官方未返回额度窗口</p>
        ) : (
          <div className="rt-windows">
            {windows.map((window) => (
              <QuotaWindowBlock
                key={window.windowMinutes}
                window={window}
                usage={windowUsages[windowUsageKey(account.id, window.windowMinutes)]}
              />
            ))}
          </div>
        )}
        {account && !invalid && (credits || renewal || usage?.subscription) ? (
          <p className="rt-side-meta">
            {credits ? <span title={credits.title}>主动重置 <b>{credits.count}</b> 次</span> : null}
            {renewal
              ? <span title={renewal.title}>{renewal.text}</span>
              : usage?.subscription ? <span>{formatSubscriptionExpiry(usage.subscription)}</span> : null}
          </p>
        ) : null}
        {showCooldown && account ? (
          <CooldownNotice
            accountId={account.id}
            accountLabel={row.label}
            active={active}
            mode={failoverMode}
            group={cooldownGroup}
            recentCleared={recentCleared}
            syncedNowSeconds={clock.syncedNowSeconds}
            syncedAtMs={clock.syncedAtMs}
            disabled={locked || cooldownLocked}
            clearing={clearingCooldown}
            onClear={onClearCooldown}
            onExpired={onCooldownExpired}
          />
        ) : null}
      </div>

      <div className="rt-side-opts">
        <div className="rt-kv">
          <span title="授权后通过 OpenAI 官方通道调用 ChatGPT 订阅；未授权时使用默认通道">
            官方直连
            {siwcStatus === "invalid" ? <em className="rt-kv-note is-warning">授权已失效</em> : null}
          </span>
          <RtSwitch
            checked={siwcStatus === "active"}
            label={siwcStatus === "active" ? "停用官方直连" : siwcStatus === "invalid" ? "重新授权官方直连" : "启用官方直连"}
            title={siwcStatus === "active"
              ? "官方直连已启用；关闭将撤销授权并恢复默认通道"
              : siwcStatus === "invalid"
                ? `${account?.siwcInvalidReason || "官方直连授权已失效"}，点击重新授权`
                : "尚未授权官方直连，点击单独授权"}
            disabled={locked || !account || invalid}
            busy={siwcBusy}
            onChange={onToggleSiwc}
          />
        </div>
        <div className="rt-kv">
          <span title="优先使用 WebSocket 长连接，握手失败或明确不支持时回退 SSE。使用上游代理时保持 SSE；实际传输方式以请求日志为准">
            WebSocket 优先
          </span>
          <RtSwitch
            checked={websockets}
            label={`线路 ${row.label} WS 优先`}
            disabled={locked || !profile}
            onChange={onToggleWebsockets}
          />
        </div>
        <div className="rt-kv">
          <span title="开启后，该账号的周期额度或工作区点数用尽时可自动换出，也可作为其他账号的候选">
            参与自动换号
            {failoverMode !== "switch" ? <em className="rt-kv-note">换号策略未开启</em> : null}
          </span>
          <RtSwitch
            checked={failoverEnabled}
            label={`${row.label} 参与换号`}
            title={failoverMode !== "switch"
              ? "换号策略设为「自动换号」后生效"
              : failoverEnabled
                ? "已参与自动换号；关闭后既不从此账号换出，也不作为候选换入"
                : "已排除出自动换号"}
            disabled={locked || cooldownLocked || !account || invalid || failoverMode !== "switch"}
            busy={failoverToggling}
            onChange={onToggleFailover}
          />
        </div>
        <div className="rt-kv">
          <span>并发上限</span>
          <ConcurrencyField value={profile?.maxConcurrency ?? account?.maxConcurrency ?? 0} disabled={locked || !account} onSave={onSaveConcurrency} />
        </div>
        {stats && stats.total > 0 ? (
          <div className="rt-kv">
            <span>近 24 小时</span>
            <b>{formatRequestCount(stats.total)} 次请求 · 成功率 {formatSuccessRate(stats.successRate)}</b>
          </div>
        ) : null}
      </div>
    </section>
  );
}
