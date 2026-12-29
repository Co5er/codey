import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { IconAlertCircle, IconBrandOpenai, IconClipboard, IconClock, IconCoin, IconDownload, IconFileText, IconFolderOpen, IconLogin2 as IconLogin, IconPlus, IconRefresh, IconSearch, IconSparkles, IconTrash, IconX } from "@tabler/icons-react";

import { invoke } from "./api";
import { errorText } from "./appUtils";
import { useOfficialAccounts } from "./useOfficialAccounts";
import { useOfficialAccountLoginPoll } from "./useOfficialAccountLoginPoll";
import { OfficialLoginCallback } from "./OfficialLoginCallback";
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Switch, TextArea, Tooltip } from "./components/ui";
import { downloadResource } from "./features/codex-extensions/download";
import { maskEmail } from "./sensitiveText";
import {
  API_PRICING_CHECKED,
  emptyWindowUsage,
  formatWindowCost,
  formatWindowTokens,
  quotaWindowRange,
  recordingIncomplete,
  summarizeWindowUsage,
  windowUsageKey,
  windowUsageTitle,
} from "./officialAccountWindowUsage";
import type { NativeOverview, PriceSync, QuotaUsageGroup, QuotaUsageResult, WindowUsageSummary } from "./officialAccountWindowUsage";
import {
  buildCooldownDetailItems,
  COOLDOWN_FAST_TICK_MS,
  cooldownEntryKey,
  formatCooldownExactTime,
  formatCooldownKind,
  formatCooldownSource,
  formatCooldownSummary,
  formatRecentlyClearedSummary,
  groupCooldownsByAccount,
  isAccountFailoverEnabled,
  nextCooldownTickDelayMs,
  normalizeDisabledAccountIds,
  normalizeFailoverMode,
  selectRecentClearedForAccount,
} from "./officialAccountCooldown";
import type {
  AccountCooldownGroup,
  AccountCooldownTime,
  OfficialAccountCooldownEntry,
  OfficialAccountCooldownSnapshot,
  OfficialAccountFailoverMode,
  OfficialAccountRecentlyClearedEntry,
} from "./officialAccountCooldown";
import type { Confirmation, OfficialAccount, OfficialAccountsResult } from "./App.types";

type Subscription = { subscriptionExpiresAt: number | null; error?: string };
type SubscriptionCacheEntry = { key: string; until: number; result: Subscription };

export type AccountUsageSnapshot = {
  authGeneration?: number;
  subscription?: Subscription | "loading";
  status: string; message?: string; reason?: string; fetchedAt?: number; stale?: boolean;
  // 官方额度接口随额度一起返回的当前套餐，比账号记录里添加账号时的快照新。
  planType?: string;
  subscriptionActiveUntil?: number;
  primary?: { usedPercent: number; windowMinutes: number; resetsAt?: number } | null;
  secondary?: { usedPercent: number; windowMinutes: number; resetsAt?: number } | null;
  resetCredits?: { availableCount?: number; nextExpiresAt?: number; expiresAt?: number[] } | null;
};

export type OfficialAccountFailoverBrief = {
  mode: OfficialAccountFailoverMode;
  coolingAccountIds: ReadonlySet<string>;
  disabledAccountIds: readonly string[];
};

type AccountFilterKind = "all" | "cooling" | "siwcInvalid" | "participating" | "excluded";

// 缓存分组以便异步更新单价时重算，不重复请求官方额度或扫描会话。
type WindowUsageState =
  | { status: "loading" }
  | { status: "ok"; summary: WindowUsageSummary; incomplete: boolean; nativeCalls?: number;
      groups?: QuotaUsageGroup[]; at?: number; syncedAt?: number }
  | { status: "unavailable"; message: string };

type LoginStart = { loginId: string; authUrl: string; browserOpened?: boolean; callbackWarning?: string | null };
type OfficialAccountCredentialExport = {
  status?: string;
  fileName: string;
  content: string;
};

// 账号较多时连续额度查询容易触发官方风控，逐条读取之间留出间隔。
const USAGE_QUERY_STAGGER_MS = 200;
const SUBSCRIPTION_CACHE_MS = 15 * 60_000;
const SUBSCRIPTION_RETRY_MS = 60_000;
const MANUAL_CREDENTIAL_MAX_BYTES = 64 * 1024;
const WINDOW_USAGE_TTL_MS = 15_000;
const WINDOW_USAGE_CACHE_LIMIT = 128;
const COOLDOWN_POLL_INTERVAL_MS = 30_000;
const FAILOVER_MODE_OPTIONS: ReadonlyArray<{ value: OfficialAccountFailoverMode; label: string }> = [
  { value: "off", label: "关闭" },
  { value: "observe", label: "仅记录" },
  { value: "switch", label: "自动换号" },
];
const EMPTY_COOLDOWN_TIMES: AccountCooldownTime[] = [];

type CooldownState = {
  mode: OfficialAccountFailoverMode;
  cooldowns: OfficialAccountCooldownEntry[];
  recentlyCleared: OfficialAccountRecentlyClearedEntry[];
  disabledAccountIds: string[];
  syncedNowSeconds: number;
  syncedAtMs: number;
};

const INITIAL_COOLDOWN_STATE: CooldownState = {
  mode: "off",
  cooldowns: [],
  recentlyCleared: [],
  disabledAccountIds: [],
  syncedNowSeconds: 0,
  syncedAtMs: 0,
};
const LOADING_WINDOW = { status: "loading" } as const;
const EMPTY_WINDOW = { status: "ok", summary: emptyWindowUsage(), incomplete: false } as const;
const SQLITE_UNAVAILABLE = { status: "unavailable", message: "请求日志未使用 SQLite 记录，无法按窗口统计用量" } as const;

type WindowRange = { fromUnixMs: number; toUnixMs: number };
type WindowQueryPass = { sqlite?: boolean; unavailableUntil?: number; probe?: Promise<WindowUsageState> };
type WindowUpdate = readonly [string, WindowUsageState | undefined];

// 设置弹窗关闭后可以卸载整个面板。短期结果和在途查询按窗口起点跨挂载复用。
const windowCache = new Map<string, { accountId: string; value: WindowUsageState; expires: number }>();
const inFlightWindows = new Map<string, { accountId: string; promise: Promise<WindowUsageState> }>();

function invalidateWindowUsage(accountId?: string) {
  for (const entries of [windowCache, inFlightWindows]) {
    for (const [key, entry] of entries) {
      if (accountId === undefined || entry.accountId === accountId) entries.delete(key);
    }
  }
}

function cachedWindow(key: string, now: number) {
  const hit = windowCache.get(key);
  return hit && hit.expires > now ? hit.value : undefined;
}

function fetchWindow(accountId: string, key: string, range: WindowRange) {
  const pending = inFlightWindows.get(key);
  if (pending) return pending.promise;
  const promise: Promise<WindowUsageState> = invoke<QuotaUsageResult>("query_route_request_log_quota_usage", {
    officialAccountId: accountId, ...range,
  }).then((result): WindowUsageState => result.queryable ? {
    status: "ok",
    summary: summarizeWindowUsage(result.groups, range.toUnixMs),
    groups: result.groups, at: range.toUnixMs, nativeCalls: result.nativeCalls,
    incomplete: recordingIncomplete(result.recordingHealth) || !!result.nativePartial || !!result.reason,
  } : SQLITE_UNAVAILABLE).catch((error): WindowUsageState => ({
    status: "unavailable", message: errorText(error),
  })).then((value) => {
    // 手动刷新或账号变更可以替换尚未完成的请求，旧结果不能写回缓存。
    if (inFlightWindows.get(key)?.promise === promise) {
      inFlightWindows.delete(key);
      if (value.status === "ok") {
        windowCache.delete(key);
        windowCache.set(key, { accountId, value, expires: Date.now() + WINDOW_USAGE_TTL_MS });
        if (windowCache.size > WINDOW_USAGE_CACHE_LIMIT) windowCache.delete(windowCache.keys().next().value!);
      }
    }
    return value;
  });
  inFlightWindows.set(key, { accountId, promise });
  return promise;
}

async function queryWindow(pass: WindowQueryPass, accountId: string, key: string, range: WindowRange, isCancelled: () => boolean) {
  // 首个实际查询同时探测 SQLite。其余窗口只在探测期间等待，确认可用后可并行。
  while (pass.probe) await pass.probe;
  if (isCancelled()) return;
  const now = Date.now();
  if ((pass.unavailableUntil ?? 0) > now) return SQLITE_UNAVAILABLE;
  const cached = cachedWindow(key, now);
  if (cached) return cached;
  const request = fetchWindow(accountId, key, range);
  if (!pass.sqlite) pass.probe = request;
  const result = await request;
  if (pass.probe === request) pass.probe = undefined;
  if (!isCancelled()) {
    if (result === SQLITE_UNAVAILABLE) {
      pass.sqlite = false;
      pass.unavailableUntil = Date.now() + WINDOW_USAGE_TTL_MS;
    } else if (result.status === "ok" && (pass.unavailableUntil ?? 0) <= Date.now()) {
      pass.sqlite = true;
    }
  }
  return result;
}

function sameWindowUsage(left: WindowUsageState | undefined, right: WindowUsageState | undefined) {
  if (left === right) return true;
  if (left?.status === "unavailable" && right?.status === "unavailable") return left.message === right.message;
  return left?.status === "ok" && right?.status === "ok" && left.incomplete === right.incomplete
    && left.nativeCalls === right.nativeCalls && JSON.stringify(left.groups) === JSON.stringify(right.groups)
    && left.summary.calls === right.summary.calls && left.summary.tokens === right.summary.tokens
    && left.summary.costUsd === right.summary.costUsd && left.summary.unpricedCalls === right.summary.unpricedCalls
    && left.summary.missingUsageCalls === right.summary.missingUsageCalls;
}

function applyWindowUpdates(current: Record<string, WindowUsageState>, updates: Iterable<WindowUpdate>) {
  let next = current;
  for (const [key, value] of updates) {
    const previous = next[key];
    // 后台重读时保留上次成功值。
    if ((value === LOADING_WINDOW && previous?.status === "ok") || sameWindowUsage(previous, value)) continue;
    if (next === current) next = { ...current };
    if (value) next[key] = value;
    else delete next[key];
  }
  return next;
}

function normalizePlan(plan?: string) {
  const value = plan?.trim().toLowerCase() || "";
  // 只有带价格的 Pro 别名需要去除分隔符。
  if (!value.includes("0")) return value;
  const compact = value.replace(/[\s_$-]/g, "");
  if (compact === "pro100") return "prolite";
  if (compact === "pro200") return "pro";
  if (compact === "pro500") return "promax";
  return value;
}

function isProPlan(plan?: string) {
  const p = normalizePlan(plan);
  return p === "prolite" || p === "pro" || p === "promax";
}

function formatPlan(plan?: string) {
  const known: Record<string, string> = { free: "Free", plus: "Plus", prolite: "Pro 100", pro: "Pro 200", promax: "Pro 500", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };
  const label = known[normalizePlan(plan)];
  return typeof label === "string" ? label : plan?.trim() || "";
}

function planTagClass(plan?: string) {
  const p = normalizePlan(plan);
  if (p === "plus") return "official-account-plan-badge is-plus";
  if (p === "prolite") return "official-account-plan-badge is-pro is-pro-100";
  if (p === "pro") return "official-account-plan-badge is-pro is-pro-200";
  if (p === "promax") return "official-account-plan-badge is-pro is-pro-500";
  if (p === "team" || p === "business" || p === "enterprise") return "official-account-plan-badge is-team";
  return "official-account-plan-badge is-default";
}

function formatSubscriptionExpiry(subscription: Subscription | "loading") {
  if (subscription === "loading") return "正在查询到期时间…";
  if (subscription.error) return "到期时间查询失败";
  if (subscription.subscriptionExpiresAt === null) return "官方未提供到期时间";
  const date = new Date(subscription.subscriptionExpiresAt * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `套餐到期 ${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatSpecificResetTime(resetsAt?: number): { full: string; short: string; exact: string; compact: string; relative: string } | null {
  if (!resetsAt) return null;
  const date = new Date(resetsAt * 1000);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  const remaining = resetsAt * 1000 - Date.now();
  let relative = "";
  if (remaining <= 0) {
    relative = "即将重置";
  } else {
    const hours = Math.floor(remaining / 3_600_000);
    if (hours >= 48) {
      relative = `${Math.floor(hours / 24)} 天后`;
    } else if (hours >= 1) {
      relative = `${hours} 小时后`;
    } else {
      relative = `${Math.max(1, Math.floor(remaining / 60_000))} 分钟后`;
    }
  }

  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow =
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate();

  let dateLabel = "";
  let compactDate = "";
  if (isToday) {
    dateLabel = "今天 ";
    compactDate = "今天 ";
  } else if (isTomorrow) {
    dateLabel = "明天 ";
    compactDate = "明天 ";
  } else if (date.getFullYear() === now.getFullYear()) {
    dateLabel = `${date.getMonth() + 1}月${date.getDate()}日 `;
    compactDate = `${pad(date.getMonth() + 1)}/${pad(date.getDate())} `;
  } else {
    dateLabel = `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} `;
    compactDate = dateLabel;
  }

  const exact = `${dateLabel}${time}`;
  return {
    exact,
    compact: `${compactDate}${time}`,
    relative,
    short: `${exact} 重置`,
    full: `${exact} 重置${relative ? `（${relative}）` : ""}`,
  };
}

function formatSubscriptionRenewal(activeUntil?: number) {
  if (typeof activeUntil !== "number" || !Number.isFinite(activeUntil) || activeUntil <= 0) return null;
  const date = new Date(activeUntil * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const now = Date.now();
  const remaining = date.getTime() - now;
  const relative = remaining <= 0
    ? "续费时间已过"
    : remaining >= 86_400_000 ? `${Math.floor(remaining / 86_400_000)}天后续费`
      : remaining >= 3_600_000 ? `${Math.floor(remaining / 3_600_000)}小时后续费`
        : `${Math.max(1, Math.ceil(remaining / 60_000))}分钟后续费`;
  const year = date.getFullYear() === new Date(now).getFullYear() ? "" : `${date.getFullYear()}年`;
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return {
    text: `${relative}（${year}${date.getMonth() + 1}月${date.getDate()}日 ${time}）`,
    title: `续费时间：${date.toLocaleString("zh-CN", { hour12: false })}`,
  };
}

function windowLabel(minutes: number) {
  if (minutes === 300) return "5 小时";
  if (minutes === 10080) return "每周";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

export function windowCode(minutes: number) {
  if (minutes === 300) return "5H";
  if (minutes === 10080) return "7D";
  if (minutes === 43200) return "30D";
  if (minutes % 1440 === 0) return `${minutes / 1440}D`;
  if (minutes % 60 === 0) return `${minutes / 60}H`;
  return `${minutes}M`;
}

// 失效账号不再查询额度：卡片直接显示本地失效原因，重新添加账号后才恢复查询。
function invalidUsageSnapshot(account: OfficialAccount): AccountUsageSnapshot {
  return {
    status: "error",
    reason: "official_account_invalid",
    message: account.invalidReason || "账号已失效，不再查询额度；重新添加该账号即可恢复",
  };
}

function usageListKey(accounts: OfficialAccount[] | null) {
  return accounts?.map((account) => `${account.id}:${account.invalid ? 1 : 0}`).join("\n") ?? "";
}

// 官方额度附带的主动重置次数；接口没有返回时不显示。
function resetCreditsSummary(credits: AccountUsageSnapshot["resetCredits"]) {
  const count = Number(credits?.availableCount);
  if (!credits || !Number.isFinite(count) || count < 0) return null;
  const times = credits.expiresAt?.filter(t => Number.isFinite(t) && t > 0) ?? [];
  if (times.length && count > 0) {
    const title = times.map(t => new Date(t * 1000).toLocaleString("zh-CN", { hour12: false })).join("\n");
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

function QuotaSources({ native, pricing, syncing, onSync }: {
  native: NativeOverview | null; pricing: PriceSync | null; syncing: boolean; onSync: () => void;
}) {
  const table = pricing?.snapshot;
  const updated = table ? new Date(table.syncedAt).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }) : API_PRICING_CHECKED;
  const describe = (groups: QuotaUsageGroup[]) => {
    const summary = summarizeWindowUsage(groups, Date.now(), table);
    return `${formatWindowTokens(summary, false)} Token · ${formatWindowCost(summary, false)}`;
  };
  return (
    <div className="official-quota-sources">
      <div title="本机最近 7 天 OpenAI 原生会话的补充用量，已排除重复的路由请求。未归属用量不计入任何账号。">
        <span>近 7 天原生会话</span>
        {!native ? "统计中…" : <>
          <strong>{native.groups.length ? describe(native.groups) : native.partial ? "暂不可用" : "暂无已归属记录"}</strong>
          {native.unassignedGroups.length > 0 && <span>未归属 {describe(native.unassignedGroups)}</span>}
          {native.partial && <span>记录不完整</span>}
        </>}
      </div>
      <div title="打开账号页时自动同步 models.dev 标准价，分档价使用内置表。仅下载公开目录，不上传账号和用量。">
        <span>{pricing?.stale ? "同步失败 · " : ""}{table ? pricing?.stale ? "缓存价" : "models.dev" : "内置价"} {updated}</span>
        {pricing?.unsaved && <span>未写入缓存</span>}
        <Button variant="link" size="xs" disabled={syncing} onClick={onSync} aria-label="同步计费表">
          <IconRefresh size={13} aria-hidden="true" />{syncing ? "同步中…" : "同步价格"}
        </Button>
      </div>
    </div>
  );
}

function WindowUsageMetrics({ usage }: { usage: WindowUsageState | undefined }) {
  if (!usage) return null;
  if (usage.status === "loading") {
    return <span className="official-account-usage-metrics is-muted">统计中…</span>;
  }
  if (usage.status === "unavailable") {
    return <span className="official-account-usage-metrics is-muted" title={usage.message}>用量暂不可用</span>;
  }
  if (!usage.summary.calls) {
    return (
      <span className="official-account-usage-metrics is-muted"
        title={usage.incomplete ? "本地记录不完整，无法确认实际用量" : "此窗口内没有可归属该账号的路由或原生会话记录"}>
        {usage.incomplete ? "暂无完整记录" : "暂无本地记录"}
      </span>
    );
  }
  if (!usage.summary.tokens && !usage.summary.costUsd) {
    return <span className="official-account-usage-metrics is-muted" title={`本窗口记录了 ${usage.summary.calls} 次请求`}>
      {usage.summary.missingUsageCalls ? "用量未记录" : "无计费用量"}
    </span>;
  }
  return (
    <span className="official-account-usage-metrics" title={windowUsageTitle(usage.summary, usage.incomplete, usage.nativeCalls, usage.syncedAt)}>
      <span className="official-account-usage-metric">
        <IconFileText size={11} aria-hidden="true" />
        <span>{formatWindowTokens(usage.summary, usage.incomplete)}</span>
      </span>
      <span className="official-account-usage-metric">
        <IconCoin size={11} aria-hidden="true" />
        <span>{formatWindowCost(usage.summary, usage.incomplete)}</span>
      </span>
    </span>
  );
}

function UsageLine({
  snapshot,
  accountId,
  windowUsages,
  onRetry,
}: {
  snapshot: AccountUsageSnapshot | null;
  accountId: string;
  windowUsages: Record<string, WindowUsageState>;
  onRetry?: () => void;
}) {
  if (!snapshot) return <small className="official-account-usage">正在读取额度…</small>;
  if (snapshot.status !== "ok") {
    return (
      <small className="official-account-usage is-muted">
        <span>{snapshot.message || "额度暂不可用"}</span>
        {onRetry ? (
          <button
            type="button"
            className="official-account-usage-action"
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
          >
            重试
          </button>
        ) : null}
      </small>
    );
  }
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (window): window is NonNullable<typeof window> => Boolean(window),
  );
  if (windows.length === 0) return <small className="official-account-usage is-muted">官方未返回额度窗口</small>;
  const credits = resetCreditsSummary(snapshot.resetCredits);
  return (
    <div className="official-account-usage-rows">
      {credits ? (
        <div className="official-account-usage-credits" title={credits.title}>
          主动重置次数：<strong>{credits.count}</strong>
        </div>
      ) : null}
      <div className="official-account-usage-grid">
        {windows.map((window, index) => {
          const remainingPercent = Math.max(0, Math.min(100, 100 - window.usedPercent));
          const remainingLabel = remainingPercent > 0 && remainingPercent < 1
            ? "<1%" : `${Math.round(remainingPercent)}%`;
          const resetInfo = formatSpecificResetTime(window.resetsAt);
          const toneClass =
            remainingPercent <= 10
              ? "is-danger"
              : remainingPercent <= 30
                ? "is-warning"
                : "is-normal";
          const summary = `已消耗 ${window.usedPercent}%，剩余 ${remainingLabel}`;
          const fullTimeTitle = window.resetsAt
            ? `重置时间：${new Date(window.resetsAt * 1000).toLocaleString("zh-CN")}（${summary}）`
            : summary;
          return (
            <div
              key={`${window.windowMinutes}-${index}`}
              className="official-account-usage-cell"
              title={fullTimeTitle}
            >
              <div className="official-account-usage-meter-row">
                <span
                  className="official-account-usage-code"
                  title={`${windowLabel(window.windowMinutes)}额度窗口`}
                >
                  {windowCode(window.windowMinutes)}
                </span>
                <div className="official-account-progress-track" aria-hidden="true">
                  <div
                    className={`official-account-progress-fill ${toneClass}`}
                    style={{ width: `${remainingPercent}%` }}
                  />
                </div>
                <span className={`official-account-usage-percent ${toneClass}`}>{remainingLabel}</span>
              </div>
              <div className="official-account-usage-cell-foot">
                <WindowUsageMetrics usage={windowUsages[windowUsageKey(accountId, window.windowMinutes)]} />
                {resetInfo ? (
                  <span className="official-account-usage-reset" title={resetInfo.full}>
                    <IconClock size={11} className="official-account-usage-clock" aria-hidden="true" />
                    <span>{resetInfo.relative}</span>
                    <span className="official-account-usage-reset-time">· {resetInfo.compact}</span>
                  </span>
                ) : (
                  <span className="official-account-usage-reset-none">暂无重置信息</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {snapshot.stale ? <span className="official-account-usage-stale">上次成功数据</span> : null}
    </div>
  );
}

function CooldownDetailTooltip({
  time,
  nowSeconds,
  mode,
}: {
  time: AccountCooldownTime;
  nowSeconds: number;
  mode: OfficialAccountFailoverMode;
}) {
  return (
    <div className="official-account-cooldown-tooltip">
      <div className="official-account-cooldown-tooltip-title">
        {time.recheck ? "重新判断时间" : "预计恢复时间"} {formatCooldownExactTime(time.until, nowSeconds)}
      </div>
      {time.entries.map((entry) => (
        <dl key={cooldownEntryKey(entry)} className="official-account-cooldown-tooltip-list">
          {buildCooldownDetailItems(entry, mode).map((item) => (
            <div key={item.label} className="official-account-cooldown-tooltip-row">
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      ))}
    </div>
  );
}

function CooldownOverflowTooltip({
  times,
  nowSeconds,
}: {
  times: AccountCooldownTime[];
  nowSeconds: number;
}) {
  return (
    <div className="official-account-cooldown-tooltip">
      <div className="official-account-cooldown-tooltip-title">
        其他恢复时间
      </div>
      <ul className="official-account-cooldown-tooltip-all">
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

const AccountCooldownSection = memo(function AccountCooldownSection({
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
}: {
  accountId: string;
  accountLabel: string;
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
}) {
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
    const boxTone = group.visible.some((time) => time.recheck)
      ? "is-danger"
      : "is-warning";
    return (
      <div className={`official-account-cooldown-box ${boxTone}`}>
        <div className="official-account-cooldown-list">
          {group.visible.map((time, index) => (
            <div key={time.until} className={`official-account-cooldown-row ${time.recheck ? "is-danger" : "is-warning"}`}>
              <Tooltip content={<CooldownDetailTooltip time={time} nowSeconds={nowSeconds} mode={mode} />}>
                <span className="official-account-cooldown-trigger">
                  <IconClock size={12} className="official-account-cooldown-icon" aria-hidden="true" />
                  <span className="official-account-cooldown-summary">
                    {formatCooldownSummary(time, nowSeconds, { hasLater: index < times.length - 1, showSeconds: times.length > 1 })}
                  </span>
                </span>
              </Tooltip>
            </div>
          ))}
          {group.hiddenCount > 0 ? (
            <div className="official-account-cooldown-more-row">
              <Tooltip content={<CooldownOverflowTooltip times={group.hidden} nowSeconds={nowSeconds} />}>
                <span className="official-account-cooldown-more">另有 {group.hiddenCount} 个恢复时间</span>
              </Tooltip>
            </div>
          ) : null}
        </div>
        <Button
          variant="outline"
          size="xs"
          className="official-account-cooldown-clear"
          disabled={disabled}
          loading={clearing}
          aria-label={`解除 ${accountLabel} 的冷却记录`}
          onClick={(event) => {
            event.stopPropagation();
            onClear(accountId);
          }}
        >
          解除
        </Button>
      </div>
    );
  }

  if (recentCleared) {
    return (
      <small className="official-account-cooldown-cleared">
        {formatRecentlyClearedSummary(recentCleared, nowSeconds)}
      </small>
    );
  }

  return null;
});

type SwitchTipAction = "hover" | "focus" | "close";

function createSwitchTipController() {
  const cards = new Map<string, (action: SwitchTipAction) => void>();
  let current: string | null = null;
  function clear(accountId = current) {
    if (accountId === null || current !== accountId) return;
    current = null;
    cards.get(accountId)?.("close");
  }
  return {
    clear,
    show(accountId: string, action: "hover" | "focus") {
      if (current !== accountId) clear();
      const card = cards.get(accountId);
      if (!card) return;
      current = accountId;
      card(action);
    },
    register(accountId: string, card: (action: SwitchTipAction) => void) {
      cards.set(accountId, card);
      return () => {
        clear(accountId);
        cards.delete(accountId);
      };
    },
  };
}

type SwitchTipController = ReturnType<typeof createSwitchTipController>;

function SwitchAccountTooltip({ accountId, active, controller, children }: {
  accountId: string; active: boolean; controller: SwitchTipController; children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    let showing = false;
    const show = () => {
      timer = undefined;
      showing = true;
      setOpen(true);
    };
    return controller.register(accountId, (action) => {
      if (action === "hover") {
        if (!showing && timer === undefined) timer = window.setTimeout(show, 400);
        return;
      }
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      const next = action === "focus";
      if (showing !== next) {
        showing = next;
        setOpen(next);
      }
    });
  }, [accountId, active, controller]);
  return (
    <Tooltip asChild content="点击切换为默认账号" open={active && open} onOpenChange={(next) => { if (!next) controller.clear(accountId); }}>
      {children}
    </Tooltip>
  );
}

export type OfficialAccountsPanelProps = {
  officialAccountAvailable: boolean;
  isBusy: boolean;
  /** 「线路与模型」菜单是否打开；关闭时不再获取官方额度与套餐数据。 */
  active: boolean;
  maskSensitive?: boolean;
  popupContainer: HTMLElement | null;
  onAccountsLoaded?: (accounts: OfficialAccount[] | null) => void;
  onAccountsChanged: (result: OfficialAccountsResult) => void;
  onNotice: (notice: { tone: "success" | "info" | "error"; text: string }) => void;
  onRequestConfirmation?: (confirmation: Confirmation) => void;
  onUsagesChange?: (usages: Record<string, AccountUsageSnapshot | null>) => void;
  onFailoverStateChange?: (state: OfficialAccountFailoverBrief) => void;
  highlightedAccountId?: string | null;
};

// 关闭时保留最后的内容，让 HeroUI 的遮罩完成 100ms 退出动画。
function useLazyDialogValue<T>(value: T | null) {
  const [retained, setRetained] = useState(value);
  useEffect(() => {
    if (value === retained) return;
    if (value !== null) {
      setRetained(value);
      return;
    }
    const timer = setTimeout(() => setRetained(null), 150);
    return () => clearTimeout(timer);
  }, [value, retained]);
  return value ?? retained;
}

function OfficialAccountsPanelComponent({
  officialAccountAvailable,
  isBusy,
  active,
  maskSensitive = false,
  popupContainer,
  onAccountsLoaded,
  onAccountsChanged,
  onNotice,
  onRequestConfirmation,
  onUsagesChange,
  onFailoverStateChange,
  highlightedAccountId = null,
}: OfficialAccountsPanelProps) {
  const { accounts, loadError, applyResult, refresh, refreshRoutes } = useOfficialAccounts({
    onAccountsLoaded,
    onAccountsChanged,
  });
  const [accountQuery, setAccountQuery] = useState("");
  const [accountFilter, setAccountFilter] = useState<AccountFilterKind>("all");
  const [pending, setPending] = useState<string | null>(null);
  const [confirmAccount, setConfirmAccount] = useState<OfficialAccount | null>(null);
  const [usages, setUsages] = useState<Record<string, AccountUsageSnapshot | null>>({});
  const [usagePending, setUsagePending] = useState<Record<string, symbol>>({});
  const [windowUsages, setWindowUsages] = useState<Record<string, WindowUsageState>>({});
  const [pricing, setPricing] = useState<PriceSync | null>(null);
  const [syncingPrices, setSyncingPrices] = useState(false);
  const [native, setNative] = useState<NativeOverview | null>(null);
  const priceRequest = useRef(0);
  const nativeRequest = useRef(0);
  const syncPrices = useCallback(async (force: boolean) => {
    const ticket = ++priceRequest.current;
    setSyncingPrices(true);
    try {
      const next = await invoke<PriceSync>("query_quota_pricing", { force });
      if (ticket === priceRequest.current) setPricing(next);
    } catch {
      if (ticket === priceRequest.current) setPricing((last) => ({ snapshot: last?.snapshot ?? null, stale: true }));
    } finally {
      if (ticket === priceRequest.current) setSyncingPrices(false);
    }
  }, []);
  const loadNative = useCallback(async () => {
    const ticket = ++nativeRequest.current;
    try {
      const result = await invoke<NativeOverview>("query_native_quota_usage");
      if (ticket === nativeRequest.current) setNative(result);
    } catch {
      if (ticket === nativeRequest.current) setNative({ groups: [], unassignedGroups: [], partial: true });
    }
  }, []);
  const pricedWindows = useMemo(() => {
    const table = pricing?.snapshot;
    if (!table) return windowUsages;
    const next = { ...windowUsages };
    for (const [key, entry] of Object.entries(next)) {
      if (entry.status === "ok" && entry.groups && entry.at) {
        next[key] = { ...entry, syncedAt: table.syncedAt, summary: summarizeWindowUsage(entry.groups, entry.at, table) };
      }
    }
    return next;
  }, [windowUsages, pricing]);
  const [cooldownState, setCooldownState] = useState<CooldownState>(INITIAL_COOLDOWN_STATE);
  const [cooldownModePending, setCooldownModePending] = useState(false);
  const [togglingFailoverId, setTogglingFailoverId] = useState<string | null>(null);
  const [clearingCooldownId, setClearingCooldownId] = useState<string | null>(null);
  const [login, setLogin] = useState<LoginStart | null>(null);
  const [loginError, setLoginError] = useState("");
  const [copied, setCopied] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState("");
  const [manualFileReading, setManualFileReading] = useState(false);
  const [manualFileName, setManualFileName] = useState("");
  // SIWC 二次授权与添加账号的登录共用轮询形态，但作用于既有账号。
  const [siwcLogin, setSiwcLogin] = useState<(LoginStart & { accountId: string }) | null>(null);
  const [siwcError, setSiwcError] = useState("");
  const [siwcCopied, setSiwcCopied] = useState(false);
  const [confirmSiwcAccount, setConfirmSiwcAccount] = useState<OfficialAccount | null>(null);
  const [confirmDefaultAccount, setConfirmDefaultAccount] = useState<OfficialAccount | null>(null);
  const loginDialog = useLazyDialogValue(login);
  const siwcDialog = useLazyDialogValue(siwcLogin);
  const manualDialog = useLazyDialogValue(useMemo(() => manualOpen ? {
    input: manualInput, error: manualError, fileName: manualFileName, reading: manualFileReading,
  } : null, [manualOpen, manualInput, manualError, manualFileName, manualFileReading]));
  const defaultAccountDialog = useLazyDialogValue(confirmDefaultAccount);
  const disableSiwcDialog = useLazyDialogValue(confirmSiwcAccount);
  const removeAccountDialog = useLazyDialogValue(confirmAccount);
  const switchTipRef = useRef<SwitchTipController | null>(null);
  const switchTipController = switchTipRef.current ??= createSwitchTipController();
  const loginRef = useRef<LoginStart | null>(null);
  loginRef.current = login;
  const siwcLoginRef = useRef<(LoginStart & { accountId: string }) | null>(null);
  siwcLoginRef.current = siwcLogin;
  const manualFileInputRef = useRef<HTMLInputElement | null>(null);
  const manualFileReadSequenceRef = useRef(0);

  const accountsRef = useRef<OfficialAccount[]>([]);
  accountsRef.current = accounts ?? [];
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const cooldownStateRef = useRef(cooldownState);
  cooldownStateRef.current = cooldownState;
  const cooldownQuerySeqRef = useRef(0);
  const cooldownMutationSeqRef = useRef(0);
  const cooldownMutationInFlightRef = useRef(0);
  const expiryRefetchQueuedRef = useRef(false);
  const windowPass = useRef<WindowQueryPass | null>(null);
  const subscriptions = useRef(new Map<string, SubscriptionCacheEntry>());
  const subscriptionQueue = useRef(Promise.resolve());
  const usageRequestsRef = useRef<Map<string, symbol> | null>(null);
  const usageRequests = usageRequestsRef.current ??= new Map<string, symbol>();

  const applyCooldownSnapshot = useCallback((snapshot: OfficialAccountCooldownSnapshot) => {
    const mode = normalizeFailoverMode(snapshot?.mode);
    const observing = mode !== "off";
    const syncedAtMs = Date.now();
    const syncedNowSeconds = typeof snapshot?.now === "number" && Number.isFinite(snapshot.now)
      ? Math.floor(snapshot.now)
      : Math.floor(syncedAtMs / 1000);
    const cooldowns = observing && Array.isArray(snapshot?.cooldowns) ? snapshot.cooldowns : [];
    const recentlyCleared = observing && Array.isArray(snapshot?.recentlyCleared) ? snapshot.recentlyCleared : [];
    const incomingDisabledIds = snapshot?.disabledAccountIds === undefined
      ? undefined
      : normalizeDisabledAccountIds(snapshot.disabledAccountIds);
    setCooldownState((current) => {
      const disabledAccountIds = incomingDisabledIds ?? current.disabledAccountIds;
      const sameDisabledIds =
        current.disabledAccountIds.length === disabledAccountIds.length
        && current.disabledAccountIds.every((id, index) => id === disabledAccountIds[index]);
      if (
        mode === "off"
        && current.mode === "off"
        && current.cooldowns.length === 0
        && current.recentlyCleared.length === 0
        && sameDisabledIds
      ) {
        return current;
      }
      return {
        mode,
        cooldowns,
        recentlyCleared,
        disabledAccountIds,
        syncedNowSeconds,
        syncedAtMs,
      };
    });
  }, []);

  const fetchCooldowns = useCallback(async () => {
    if (!activeRef.current || cooldownMutationInFlightRef.current > 0) return;
    const querySeq = ++cooldownQuerySeqRef.current;
    const mutationSeq = cooldownMutationSeqRef.current;
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>("query_official_account_cooldowns");
      if (
        !mountedRef.current
        || !activeRef.current
        || querySeq !== cooldownQuerySeqRef.current
        || mutationSeq !== cooldownMutationSeqRef.current
      ) {
        return;
      }
      applyCooldownSnapshot(snapshot);
    } catch {
      // 冷却查询失败不影响账号与额度展示，等待下一轮刷新。
    }
  }, [applyCooldownSnapshot]);

  const handleCooldownExpired = useCallback(() => {
    if (expiryRefetchQueuedRef.current) return;
    expiryRefetchQueuedRef.current = true;
    void Promise.resolve().then(() => {
      expiryRefetchQueuedRef.current = false;
      void fetchCooldowns();
    });
  }, [fetchCooldowns]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (cancelled) return;
        void run();
      }, COOLDOWN_POLL_INTERVAL_MS);
    };
    const run = async () => {
      await fetchCooldowns();
      schedule();
    };
    void run();
    return () => {
      cancelled = true;
      cooldownQuerySeqRef.current += 1;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, fetchCooldowns]);

  function applyAccountMutation(result: OfficialAccountsResult, accountId = result.accountId) {
    invalidateWindowUsage(accountId);
    const affected = new Set(accountId === undefined ? usageRequests.keys() : [accountId]);
    const previous = accountsRef.current;
    const next = result.accounts ?? previous;
    const oldDefault = previous.find((account) => account.isDefault);
    if (accountId && oldDefault && oldDefault.id !== accountId && next.some((account) => account.isDefault && account.id !== oldDefault.id)) {
      invalidateWindowUsage(oldDefault.id);
      affected.add(oldDefault.id);
    }
    applyResult(result);
    // 列表变化会由 effect 重启整轮；其余情况下只补回被变更打断的读取。
    const samePass = active && usageListKey(previous) === usageListKey(next);
    for (const id of affected) {
      if (usageRequests.delete(id) && samePass && next.some((account) => account.id === id && !account.invalid)) {
        if (windowPass.current?.probe) windowPass.current = null;
        void refreshUsage(id, false);
      }
    }
  }

  // 额度窗口确定后，只读本地请求日志统计该账号窗口内的用量，不访问官方接口。
  const loadWindowUsage = useCallback(async (
    accountId: string,
    snapshot: AccountUsageSnapshot,
    pass: WindowQueryPass,
    isCancelled: () => boolean,
  ) => {
    const now = Date.now();
    const initial = new Map<string, WindowUsageState | undefined>();
    const queries: { key: string; cacheKey: string; range: WindowRange }[] = [];
    for (const window of [snapshot.primary, snapshot.secondary]) {
      if (!window) continue;
      const key = windowUsageKey(accountId, window.windowMinutes);
      const range = quotaWindowRange(window, now);
      if (!range || range === "empty") {
        initial.set(key, range === "empty" ? EMPTY_WINDOW : undefined);
      } else if ((pass.unavailableUntil ?? 0) > now) {
        initial.set(key, SQLITE_UNAVAILABLE);
      } else {
        const cacheKey = `${key}|${range.fromUnixMs}`;
        const cached = cachedWindow(cacheKey, now);
        initial.set(key, cached ?? LOADING_WINDOW);
        if (!cached) queries.push({ key, cacheKey, range });
      }
    }
    if (initial.size) setWindowUsages((current) => applyWindowUpdates(current, initial));
    if (!queries.length) return;
    const results = await Promise.all(queries.map(async ({ key, cacheKey, range }): Promise<WindowUpdate> =>
      [key, await queryWindow(pass, accountId, cacheKey, range, isCancelled)]));
    if (!isCancelled()) setWindowUsages((current) => applyWindowUpdates(current, results));
  }, []);

  const refreshUsage = useCallback(async (accountId: string, force: boolean, isCancelled: () => boolean = () => false) => {
    if (isCancelled()) return;
    if (force) {
      invalidateWindowUsage(accountId);
      windowPass.current = null;
      void loadNative();
    }
    const pass = windowPass.current ??= {};
    const request = Symbol();
    usageRequests.set(accountId, request);
    const superseded = () => isCancelled() || usageRequests.get(accountId) !== request;
    let windows: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    const setLoading = (loading: boolean) => {
      if (superseded()) return;
      setUsagePending(current => {
        if (loading) return { ...current, [accountId]: request };
        if (current[accountId] !== request) return current;
        const next = { ...current };
        delete next[accountId];
        return next;
      });
    };
    setLoading(true);
    setUsages((current) => Object.prototype.hasOwnProperty.call(current, accountId) ? current : { ...current, [accountId]: null });
    try {
      const usage = await invoke<AccountUsageSnapshot>("query_official_account_usage", {
        accountId,
        forceRefresh: force,
      });
      if (superseded()) return;
      const known = accountsRef.current.find((account) => account.id === accountId);
      const plan = normalizePlan(usage.planType || known?.planType);
      const canQuery = active && known && !known.invalid && !usage.reason && plan && plan !== "free"
        && !formatSubscriptionRenewal(usage.subscriptionActiveUntil);
      const key = `${known?.addedAt}:${usage.authGeneration}:${plan}`;
      const cached = subscriptions.current.get(accountId);
      const snapshot = { ...usage };
      // 手动刷新可跳过成功缓存，失败后仍需等待短暂的重试间隔。
      if (canQuery && cached?.key === key && cached.until > Date.now() && (!force || cached.result.error)) {
        snapshot.subscription = cached.result;
      } else {
        subscriptions.current.delete(accountId);
        if (canQuery && (force || (usage.status === "ok" && !usage.stale))) {
          snapshot.subscription = "loading";
        }
      }
      setUsages((current) => ({ ...current, [accountId]: snapshot }));
      // 后端确认账号失效后重算线路：卡片随即标红、隐藏切换默认入口，失效
      // 账号的线路同时从列表里移除。只在状态发生变化时重算一次，已标记失效的
      // 账号再次返回失效原因不会重复触发。
      const becameInvalid =
        snapshot.reason === "official_account_invalid" && !known?.invalid;
      const recovered = Boolean(known?.invalid) && snapshot.status === "ok";
      if (becameInvalid || recovered) {
        invalidateWindowUsage(accountId);
        void refreshRoutes();
      }
      if (snapshot.status === "ok") {
        windows = loadWindowUsage(accountId, snapshot, pass, superseded);
        if (force && cooldownStateRef.current.mode !== "off") {
          void fetchCooldowns();
        }
      }
      if (snapshot.subscription !== "loading") return;

      // 等待其他账号的订阅时仍可手动刷新，只在当前账号实际查询时禁用按钮。
      const querySubscription = async () => {
        if (superseded()) return;
        if (!force) setLoading(true);
        let result: Subscription;
        try {
          result = await invoke<Subscription>("query_official_account_subscription", { accountId });
        } catch (error) {
          result = { subscriptionExpiresAt: null, error: errorText(error) };
        }
        if (superseded()) return;
        if (!force) setLoading(false);
        const expiresAt = result.subscriptionExpiresAt;
        const until = Date.now() + (result.error ? SUBSCRIPTION_RETRY_MS : SUBSCRIPTION_CACHE_MS);
        subscriptions.current.set(accountId, {
          key, result, until: expiresAt === null ? until : Math.min(until, expiresAt * 1000),
        });
        setUsages((current) => ({ ...current, [accountId]: { ...snapshot, subscription: result } }));
      };
      if (force) await querySubscription();
      else queued = subscriptionQueue.current = subscriptionQueue.current.then(querySubscription);
    } catch (error) {
      if (superseded()) return;
      setUsages((current) => ({ ...current, [accountId]: { status: "error", message: errorText(error) } }));
    } finally {
      const release = () => {
        if (usageRequests.get(accountId) === request) usageRequests.delete(accountId);
      };
      setLoading(false);
      if (windows || queued) void Promise.allSettled([windows, queued]).then(release);
      else release();
    }
  }, [active, fetchCooldowns, refreshRoutes, loadWindowUsage, loadNative, usageRequests]);

  // 官方额度和套餐只在「线路与模型」菜单打开期间获取：每次打开都按当前账号
  // 列表重取一遍（后端 60 秒缓存之外的请求会真的打到官方），菜单关闭后不再
  // 后台轮询，账号卡片里的套餐也只在打开菜单时更新。查询跟随账号 id 与失效
  // 状态，检测到失效后重读列表不会重启整轮查询。
  const accountListKey = useMemo(() => usageListKey(accounts), [accounts]);
  useEffect(() => {
    if (!active) return;
    void syncPrices(false);
    return () => { priceRequest.current++; };
  }, [active, syncPrices]);
  useEffect(() => {
    if (!active || accounts === null) return;
    void loadNative();
    return () => { nativeRequest.current++; };
  }, [active, accountListKey, accounts === null, loadNative]);
  useEffect(() => {
    if (!active) return;
    windowPass.current = null;
    const list = accountsRef.current;
    if (list.length === 0) return;
    let cancelled = false;
    void (async () => {
      // 逐个账号顺序读取额度，并在两次请求之间留出间隔，避免同时向官方接口发起多个请求。
      let queried = 0;
      for (const account of list) {
        if (cancelled) return;
        if (account.invalid) {
          // 失效账号不再查询额度，卡片直接显示本地失效原因。
          setUsages((current) => ({ ...current, [account.id]: invalidUsageSnapshot(account) }));
          continue;
        }
        if (queried > 0) {
          await new Promise((resolve) => setTimeout(resolve, USAGE_QUERY_STAGGER_MS));
          if (cancelled) return;
        }
        queried += 1;
        await refreshUsage(account.id, false, () => cancelled);
      }
      if (!cancelled && queried > 0 && cooldownStateRef.current.mode !== "off") {
        void fetchCooldowns();
      }
    })();
    return () => {
      cancelled = true;
      usageRequests.clear();
      subscriptionQueue.current = Promise.resolve();
      setUsagePending((current) => (Object.keys(current).length === 0 ? current : {}));
    };
  }, [active, accountListKey, fetchCooldowns, refreshUsage, usageRequests]);

  useOfficialAccountLoginPoll({
    loginId: login?.loginId,
    command: "poll_official_account_login",
    onSuccess: (result) => {
      applyAccountMutation(result);
      setLogin(null);
      onNotice({ tone: "success", text: result.warning ? `账号已添加；${result.warning}` : "官方账号已添加" });
    },
    onError: setLoginError,
    expiredMessage: "登录已过期，请重新开始",
    failedMessage: "登录失败",
  });
  useOfficialAccountLoginPoll({
    loginId: siwcLogin?.loginId,
    command: "poll_official_account_siwc",
    onSuccess: (result) => {
      applyAccountMutation(result, siwcLogin?.accountId);
      setSiwcLogin(null);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `已启用官方直连；${result.warning}` : "已启用官方直连，对话将通过 OpenAI 官方通道调用订阅",
      });
    },
    onError: setSiwcError,
    expiredMessage: "授权已过期，请重新开始",
    failedMessage: "授权失败",
  });

  async function startSiwc(account: OfficialAccount) {
    setPending(`siwc:${account.id}`);
    try {
      const result = await invoke<LoginStart>("start_official_account_siwc", { accountId: account.id });
      setSiwcError("");
      setSiwcCopied(false);
      setSiwcLogin({ ...result, accountId: account.id });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  async function closeSiwc() {
    const current = siwcLoginRef.current;
    if (!current) return;
    siwcLoginRef.current = null;
    setSiwcLogin(null);
    try {
      await invoke("cancel_official_account_siwc", { loginId: current.loginId });
    } catch {
      // The session expires on its own; nothing to surface.
    }
  }

  async function copySiwcUrl() {
    if (!siwcLogin) return;
    try {
      await navigator.clipboard.writeText(siwcLogin.authUrl);
      setSiwcCopied(true);
    } catch {
      setSiwcCopied(false);
      onNotice({ tone: "info", text: "无法访问剪贴板，请手动复制授权链接" });
    }
  }

  async function executeRemoveSiwc(account: OfficialAccount) {
    setPending(`siwc-remove:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("remove_official_account_siwc", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `已停用官方直连；${result.warning}` : "已停用官方直连，对话恢复默认通道",
      });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  function handleRemoveSiwc(account: OfficialAccount) {
    const label = accountLabel(account);
    if (onRequestConfirmation) {
      onRequestConfirmation({
        action: "disable-official-account-siwc",
        title: `停用「${label}」的官方直连？`,
        description: "将撤销授权并恢复默认通道；账号的额度查询与登录不受影响。",
        confirmLabel: "停用直连",
        run: () => void executeRemoveSiwc(account),
      });
      return;
    }
    setConfirmSiwcAccount(account);
  }

  async function startLogin() {
    setPending("login");
    try {
      const result = await invoke<LoginStart>("start_official_account_login");
      setLoginError("");
      setCopied(false);
      setLogin(result);
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  async function closeLogin() {
    const current = loginRef.current;
    if (!current) return;
    loginRef.current = null;
    setLogin(null);
    try {
      await invoke("cancel_official_account_login", { loginId: current.loginId });
    } catch {
      // The session expires on its own; nothing to surface.
    }
  }

  async function copyAuthUrl() {
    if (!login) return;
    try {
      await navigator.clipboard.writeText(login.authUrl);
      setCopied(true);
    } catch {
      setCopied(false);
      onNotice({ tone: "info", text: "无法访问剪贴板，请手动复制登录链接" });
    }
  }

  function cancelManualFileRead() {
    manualFileReadSequenceRef.current += 1;
    setManualFileReading(false);
    setManualFileName("");
  }

  function openManual() {
    cancelManualFileRead();
    setManualError("");
    setManualInput("");
    if (manualFileInputRef.current) manualFileInputRef.current.value = "";
    setManualOpen(true);
  }

  function closeManual() {
    if (!manualOpen || pending === "manual") return;
    cancelManualFileRead();
    setManualOpen(false);
    setManualInput("");
    setManualError("");
    if (manualFileInputRef.current) manualFileInputRef.current.value = "";
  }

  async function readManualFile(file: File) {
    const request = ++manualFileReadSequenceRef.current;
    setManualError("");
    setManualFileName("");
    setManualInput("");
    setManualFileReading(true);
    try {
      if (!file.name.toLowerCase().endsWith(".json")) {
        throw new Error("请选择 .json 格式的账号文件");
      }
      if (file.size > MANUAL_CREDENTIAL_MAX_BYTES) {
        throw new Error("账号文件不能超过 64 KiB");
      }
      const content = await file.text();
      if (request !== manualFileReadSequenceRef.current) return;
      setManualInput(content);
      setManualFileName(file.name);
    } catch (error) {
      if (request === manualFileReadSequenceRef.current) {
        setManualError(error instanceof Error ? error.message : `无法读取账号文件：${errorText(error)}`);
      }
    } finally {
      if (request === manualFileReadSequenceRef.current) setManualFileReading(false);
    }
  }

  async function submitManual() {
    if (!manualOpen || manualFileReading || pending === "manual") return;
    const credential = manualInput.trim();
    if (!credential) {
      setManualError("请粘贴 Refresh Token 或 OAuth JSON");
      return;
    }
    setPending("manual");
    setManualError("");
    try {
      const result = await invoke<OfficialAccountsResult>("import_official_account_credential", { credential });
      applyAccountMutation(result);
      cancelManualFileRead();
      setManualOpen(false);
      setManualInput("");
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `账号已添加；${result.warning}` : "官方账号已添加",
      });
    } catch (error) {
      setManualError(errorText(error));
    } finally {
      setPending(null);
    }
  }

  async function exportAccount(account: OfficialAccount) {
    const pendingKey = `export:${account.id}`;
    setPending(pendingKey);
    try {
      const result = await invoke<OfficialAccountCredentialExport>(
        "export_official_account_credential",
        { accountId: account.id },
      );
      if (
        typeof result.fileName !== "string"
        || result.fileName.trim() === ""
        || typeof result.content !== "string"
        || result.content.trim() === ""
      ) {
        throw new Error("账号文件内容无效，请重试");
      }
      downloadResource(result.fileName, result.content, "application/json;charset=utf-8");
      onNotice({ tone: "success", text: "账号文件已导出，请妥善保管，不要分享给他人" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending((current) => current === pendingKey ? null : current);
    }
  }

  async function importCurrent() {
    setPending("import");
    try {
      const result = await invoke<OfficialAccountsResult>("import_current_codex_login");
      applyAccountMutation(result);
      onNotice({ tone: "success", text: "已导入当前 Codex 登录的官方账号" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  // 卡片点击即切换默认账号；切换会改动 Codex 登录身份，先弹确认窗。
  function askSetDefault(account: OfficialAccount) {
    if (disabled) return;
    const label = accountLabel(account);
    if (onRequestConfirmation) {
      onRequestConfirmation({
        action: "set-default-official-account",
        title: `切换默认官方账号为「${label}」？`,
        description: "默认账号决定 Codex 的登录身份；本地路由会即时切换，其余登录态在重启后完全生效。",
        confirmLabel: "设为默认",
        run: () => void setDefault(account),
      });
      return;
    }
    setConfirmDefaultAccount(account);
  }

  async function setDefault(account: OfficialAccount) {
    setPending(`default:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("set_default_official_account", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning
          ? `已切换默认官方账号；${result.warning}`
          : result.restartRequired
            ? "已切换默认官方账号，Codex 重启后以该账号登录"
            : "已切换默认官方账号；本地路由已即时切换，Codex 其余登录态在重启后完全生效",
      });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
      // 失败原因可能是账号已失效，重读列表即可显示失效标识并收起切换入口。
      void refresh(true);
    } finally {
      setPending(null);
    }
  }

  // 页面开启脱敏时，账号标签与提示统一使用脱敏后的邮箱。
  const accountLabel = useCallback(
    (account: OfficialAccount) => {
      const email = account.email?.trim();
      if (!email) return account.accountId || account.id;
      return maskSensitive ? maskEmail(email) : email;
    },
    [maskSensitive],
  );

  async function executeRemove(account: OfficialAccount) {
    setPending(`remove:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("remove_official_account", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({ tone: result.warning ? "info" : "success", text: result.warning ? `账号已移除；${result.warning}` : "官方账号已移除" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  function handleRemove(account: OfficialAccount) {
    const label = accountLabel(account);
    const title = `移除官方账号「${label}」？`;
    const description = account.isDefault
      ? "它是当前默认账号，移除后 Codex 将退出该账号登录。"
      : "确定要移除该官方账号吗？移除后将无法继续使用该账号。";
    if (onRequestConfirmation) {
      onRequestConfirmation({
        action: "delete-official-account",
        title,
        description,
        confirmLabel: "移除账号",
        run: () => void executeRemove(account),
      });
      return;
    }
    setConfirmAccount(account);
  }

  const disabled = isBusy || pending !== null;
  const cooldownMutationBusy = cooldownModePending || togglingFailoverId !== null || clearingCooldownId !== null;

  async function handleFailoverModeChange(nextMode: OfficialAccountFailoverMode) {
    if (disabled || cooldownMutationBusy || nextMode === cooldownStateRef.current.mode) return;
    const previousState = cooldownStateRef.current;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setCooldownModePending(true);
    setCooldownState((current) => ({
      ...current,
      mode: nextMode,
      ...(nextMode === "off" ? { cooldowns: [], recentlyCleared: [] } : {}),
    }));
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "set_official_account_failover_mode",
        { mode: nextMode },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        setCooldownState(previousState);
      }
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) setCooldownModePending(false);
    }
  }

  const handleAccountFailoverEnabledChange = useCallback(async (accountId: string, enabled: boolean) => {
    if (disabled || cooldownMutationBusy) return;
    if (isAccountFailoverEnabled(accountId, cooldownStateRef.current.disabledAccountIds) === enabled) return;
    const previousState = cooldownStateRef.current;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setTogglingFailoverId(accountId);
    setCooldownState((current) => {
      const nextIds = new Set(current.disabledAccountIds);
      if (enabled) nextIds.delete(accountId);
      else nextIds.add(accountId);
      return {
        ...current,
        disabledAccountIds: [...nextIds].sort(),
      };
    });
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "set_official_account_failover_enabled",
        { accountId, enabled },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        setCooldownState(previousState);
      }
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) {
        setTogglingFailoverId((current) => (current === accountId ? null : current));
      }
    }
  }, [applyCooldownSnapshot, cooldownMutationBusy, disabled, onNotice]);

  const handleClearCooldown = useCallback(async (accountId: string) => {
    if (disabled || cooldownMutationBusy) return;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setClearingCooldownId(accountId);
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "clear_official_account_cooldown",
        { accountId },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) {
        setClearingCooldownId((current) => (current === accountId ? null : current));
      }
    }
  }, [applyCooldownSnapshot, cooldownMutationBusy, disabled, onNotice]);

  const cooldownGroups = useMemo(
    () => cooldownState.mode !== "off" ? groupCooldownsByAccount(cooldownState.cooldowns) : {},
    [cooldownState.cooldowns, cooldownState.mode],
  );
  const coolingAccountIds = useMemo(
    () => new Set(
      Object.entries(cooldownGroups)
        .filter(([, group]) => group.visible.length > 0)
        .map(([id]) => id),
    ),
    [cooldownGroups],
  );
  useEffect(() => {
    onUsagesChange?.(usages);
  }, [onUsagesChange, usages]);
  useEffect(() => {
    onFailoverStateChange?.({
      mode: cooldownState.mode,
      coolingAccountIds,
      disabledAccountIds: cooldownState.disabledAccountIds,
    });
  }, [cooldownState.disabledAccountIds, cooldownState.mode, coolingAccountIds, onFailoverStateChange]);
  useEffect(() => {
    if (cooldownState.mode === "off" && accountFilter === "cooling") {
      setAccountFilter("all");
    } else if (cooldownState.mode !== "switch" && (accountFilter === "participating" || accountFilter === "excluded")) {
      setAccountFilter("all");
    }
  }, [accountFilter, cooldownState.mode]);
  const filteredAccounts = useMemo(() => {
    if (!accounts) return null;
    const needle = accountQuery.trim().toLowerCase();
    return accounts.filter((account) => {
      if (accountFilter === "cooling" && !coolingAccountIds.has(account.id)) return false;
      if (accountFilter === "siwcInvalid" && (account.siwcStatus ?? "none") !== "invalid") return false;
      if (accountFilter === "participating") {
        if (account.invalid || !isAccountFailoverEnabled(account.id, cooldownState.disabledAccountIds)) return false;
      }
      if (accountFilter === "excluded") {
        if (account.invalid || isAccountFailoverEnabled(account.id, cooldownState.disabledAccountIds)) return false;
      }
      if (!needle) return true;
      const snapshotPlan = usages[account.id]?.status === "ok" ? usages[account.id]?.planType : undefined;
      const plan = formatPlan(snapshotPlan || account.planType);
      const haystack = [
        account.email ?? "",
        account.routeName ?? "",
        account.routeShortName ?? "",
        account.accountId ?? "",
        plan,
      ].join(" ").toLowerCase();
      return haystack.includes(needle);
    });
  }, [accountFilter, accountQuery, accounts, cooldownState.disabledAccountIds, coolingAccountIds, usages]);
  const accountFiltering = accountQuery.trim() !== "" || accountFilter !== "all";
  const coolingCount = coolingAccountIds.size;
  const participatingCount = useMemo(
    () => (accounts ?? []).filter((account) => !account.invalid && isAccountFailoverEnabled(account.id, cooldownState.disabledAccountIds)).length,
    [accounts, cooldownState.disabledAccountIds],
  );
  const cooldownReferenceNow = cooldownState.syncedNowSeconds > 0
    ? cooldownState.syncedNowSeconds + Math.max(0, Math.floor((Date.now() - cooldownState.syncedAtMs) / 1000))
    : Math.floor(Date.now() / 1000);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!siwcCopied) return;
    const timer = window.setTimeout(() => setSiwcCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [siwcCopied]);

  return (
    <div className="official-accounts-panel" aria-label="官方账号">
      <div className="official-accounts-header">
        <div className="official-accounts-title-group">
          <div className="official-accounts-avatar-pill" aria-hidden="true">
            <IconBrandOpenai size={15} />
          </div>
          <div className="official-accounts-heading-text">
            <div className="official-accounts-title-row">
              <span className="official-accounts-title">官方账号</span>
              {accounts && accounts.length > 0 && (
                <Badge variant="secondary">{accounts.length} 个账号</Badge>
              )}
            </div>
            <small className="official-accounts-subtitle">
              管理 ChatGPT 官方账号身份与使用额度
            </small>
          </div>
        </div>
        <div className="official-accounts-actions">
          <Tooltip content="把 Codex 里已登录的 ChatGPT 账号加入列表">
            <Button variant="link" color="primary" size="xs" disabled={disabled} loading={pending === "import"} onClick={() => void importCurrent()}>
              <IconLogin size={13} aria-hidden="true" />
              <span>导入当前登录</span>
            </Button>
          </Tooltip>
          <Tooltip content="粘贴 Refresh Token 或 OAuth JSON">
            <Button variant="link" color="primary" size="xs" disabled={disabled} onClick={openManual}>
              <IconClipboard size={13} aria-hidden="true" />
              <span>手动输入</span>
            </Button>
          </Tooltip>
          <Button variant="default" size="xs" disabled={disabled} loading={pending === "login"} onClick={() => void startLogin()}>
            <IconPlus size={13} aria-hidden="true" />
            <span>添加账号</span>
          </Button>
        </div>
      </div>

      <div className="official-accounts-cooldown-bar">
        <div className="official-accounts-cooldown-meta">
          <span className="official-accounts-cooldown-label">冷却与换号</span>
          <small className="official-accounts-cooldown-desc">
            关闭会清空冷却。刷新确认额度耗尽后自动记录，重启后保留，到期自动解除。仅记录时不换号。自动换号会在账号周期额度或工作区点数用尽时改用其他参与换号的官方账号，其他限制只记录，历史无法安全转移时不会换号。
          </small>
        </div>
        <div
          className="official-accounts-cooldown-segmented"
          role="radiogroup"
          aria-label="冷却与换号"
        >
          {FAILOVER_MODE_OPTIONS.map((option) => {
            const selected = cooldownState.mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className="official-accounts-cooldown-option"
                disabled={disabled || cooldownMutationBusy}
                onClick={() => void handleFailoverModeChange(option.value)}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <QuotaSources native={native} pricing={pricing} syncing={syncingPrices} onSync={() => void syncPrices(true)} />
      {loadError && <small className="official-accounts-error" role="alert">{loadError}</small>}
      {accounts === null && !loadError && (
        <small className="official-accounts-empty" role="status">正在读取官方账号…</small>
      )}
      {accounts && accounts.length === 0 && !loadError && (
        <small className="official-accounts-empty">尚未添加官方账号。添加后每个账号都会成为一条官方线路，设为默认只决定 Codex 的登录身份和页头额度来源。</small>
      )}

      {accounts && accounts.length > 0 && (
        <div className="studio-list-toolbar official-accounts-filter-bar">
          <div className="studio-search-box">
            <IconSearch size={14} className="studio-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="studio-search-input"
              aria-label="搜索官方账号"
              placeholder="搜索邮箱、名称或套餐"
              value={accountQuery}
              onChange={(event) => setAccountQuery(event.target.value)}
            />
            {accountQuery && (
              <button
                type="button"
                className="studio-search-clear"
                aria-label="清空账号搜索"
                onClick={() => setAccountQuery("")}
              >
                <IconX size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="studio-filter-pills" role="group" aria-label="筛选官方账号">
            <button
              type="button"
              className={`studio-filter-pill${accountFilter === "all" ? " is-active" : ""}`}
              aria-pressed={accountFilter === "all"}
              onClick={() => setAccountFilter("all")}
            >
              全部
            </button>
            {cooldownState.mode !== "off" && (
              <button
                type="button"
                className={`studio-filter-pill${accountFilter === "cooling" ? " is-active" : ""}`}
                aria-pressed={accountFilter === "cooling"}
                onClick={() => setAccountFilter("cooling")}
              >
                冷却中{coolingCount > 0 ? ` (${coolingCount})` : ""}
              </button>
            )}
            <button
              type="button"
              className={`studio-filter-pill${accountFilter === "siwcInvalid" ? " is-active" : ""}`}
              aria-pressed={accountFilter === "siwcInvalid"}
              onClick={() => setAccountFilter("siwcInvalid")}
            >
              直连失效
            </button>
            {cooldownState.mode === "switch" && (
              <>
                <button
                  type="button"
                  className={`studio-filter-pill${accountFilter === "participating" ? " is-active" : ""}`}
                  aria-pressed={accountFilter === "participating"}
                  onClick={() => setAccountFilter("participating")}
                >
                  参与换号 ({participatingCount})
                </button>
                <button
                  type="button"
                  className={`studio-filter-pill${accountFilter === "excluded" ? " is-active" : ""}`}
                  aria-pressed={accountFilter === "excluded"}
                  onClick={() => setAccountFilter("excluded")}
                >
                  未参与
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {accounts && accounts.length > 0 && filteredAccounts && filteredAccounts.length === 0 && (
        <div className="studio-filter-empty">
          <span>未找到匹配的官方账号</span>
          {accountFiltering && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setAccountQuery("");
                setAccountFilter("all");
              }}
            >
              清除筛选
            </Button>
          )}
        </div>
      )}

      {filteredAccounts && filteredAccounts.length > 0 && (
        <ul className="official-account-list">
          {filteredAccounts.map((account, index) => {
            const label = accountLabel(account);
            // 账号记录里的套餐只反映添加账号时的登录信息。额度查询每次都带
            // 官方当前的套餐，有它时以它为准，降级后才不会继续显示 Pro。
            const snapshotPlan = usages[account.id]?.status === "ok" ? usages[account.id]?.planType : undefined;
            const planType = snapshotPlan || account.planType;
            const plan = formatPlan(planType);
            const usageLoading = Boolean(usagePending[account.id]);
            const usageSnapshot = usages[account.id] ?? null;
            const siwcStatus = account.siwcStatus ?? "none";
            const siwcBusy = pending !== null && (pending === `siwc:${account.id}` || pending === `siwc-remove:${account.id}`);
            // 后端标记失效或额度查询刚发现凭据被拒时，额度行换成失效交互。
            const usageInvalid =
              Boolean(account.invalid) ||
              usageSnapshot?.reason === "official_account_invalid" ||
              usageSnapshot?.reason === "official_account_credential_rejected";
            const usageInvalidText =
              usageSnapshot?.reason === "official_account_credential_rejected"
                ? "官方已拒绝该账号的凭据，需要重新添加"
                : account.invalidReason || usageSnapshot?.message || "账号凭据已失效";
            const renewal = !usageInvalid && usageSnapshot?.status === "ok"
              ? formatSubscriptionRenewal(usageSnapshot.subscriptionActiveUntil)
              : null;
            const observingCooldowns = cooldownState.mode !== "off";
            const cooldownGroup = observingCooldowns ? cooldownGroups[account.id] : undefined;
            const recentCleared = observingCooldowns && !cooldownGroup
              ? selectRecentClearedForAccount(
                  account.id,
                  cooldownState.cooldowns,
                  cooldownState.recentlyCleared,
                  cooldownReferenceNow,
                )
              : null;
            const showCooldown = observingCooldowns
              && (Boolean(cooldownGroup && cooldownGroup.visible.length > 0) || recentCleared !== null);
            const showFailoverSwitch = cooldownState.mode === "switch" && !account.invalid;
            const failoverEnabled = isAccountFailoverEnabled(account.id, cooldownState.disabledAccountIds);
            const failoverTip = failoverEnabled
              ? "已参与自动换号。账号周期额度或工作区点数用尽时可自动换出，也可作为其他账号的候选。关闭后不参与自动换号"
              : "已排除出自动换号：既不从此账号自动换出，也不作为候选换入";
            const switchable = !account.isDefault && !account.invalid;
            const siwcTip =
              siwcStatus === "active"
                ? "官方直连已启用，对话走 OpenAI 官方通道；点击停用并撤销授权，恢复默认通道"
                : siwcStatus === "invalid"
                  ? `${account.siwcInvalidReason || "官方直连授权已失效"}，点击重新授权`
                  : "尚未授权官方直连，点击单独授权；添加账号后仍可使用默认通道";
            const card = (
              <li
                key={account.id}
                className={`official-account-item${index % 2 === 1 ? " is-alt" : ""}${account.isDefault ? " is-default" : ""}${account.invalid ? " is-invalid" : ""}${switchable ? " is-switchable" : ""}${highlightedAccountId === account.id ? " is-highlighted" : ""}`}
                {...(switchable
                  ? {
                      role: "button",
                      tabIndex: 0,
                      "aria-label": `将 ${label} 设为默认官方账号`,
                      onPointerOverCapture: (event: React.PointerEvent) => {
                        if (event.pointerType === "touch") return;
                        const target = event.target as HTMLElement;
                        const nestedTrigger = target.closest("[data-slot='tooltip-trigger']");
                        const overControl = target.closest("button, a, input, textarea, label, [role='switch'], [data-slot='switch'], .official-account-failover-toggle") ||
                          (nestedTrigger && nestedTrigger !== event.currentTarget);
                        if (overControl) switchTipController.clear();
                        else switchTipController.show(account.id, "hover");
                      },
                      onPointerLeave: () => switchTipController.clear(account.id),
                      onFocusCapture: (event: React.FocusEvent) => {
                        if (event.target === event.currentTarget) switchTipController.show(account.id, "focus");
                        else switchTipController.clear();
                      },
                      onBlurCapture: (event: React.FocusEvent) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          switchTipController.clear(account.id);
                        }
                      },
                      onClick: (event: React.MouseEvent) => {
                        // li 自身也是 role=button，不能把卡片算进交互元素。
                        if ((event.target as HTMLElement).closest("button, a, input, textarea, label, [role='switch'], [data-slot='switch'], .official-account-failover-toggle")) return;
                        // 拖选文本时的点击不弹确认窗。
                        if (window.getSelection()?.toString()) return;
                        switchTipController.clear(account.id);
                        askSetDefault(account);
                      },
                      onKeyDown: (event: React.KeyboardEvent) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          switchTipController.clear(account.id);
                          askSetDefault(account);
                        }
                      },
                    }
                  : {})}
              >
                <div className="official-account-item-top">
                  <div className="official-account-item-left">
                    <div className="official-account-item-icon-pill" aria-hidden="true">
                      <IconBrandOpenai size={16} className="official-account-avatar" />
                    </div>
                    <div className="official-account-main">
                      <div className="official-account-line">
                        <strong title={label}>{label}</strong>
                      </div>
                      <div className="official-account-tags">
                        {account.isDefault && (
                          <span
                            className={`official-account-default-corner${account.invalid ? " is-invalid" : officialAccountAvailable ? " is-ready" : " is-pending"}`}
                            title={
                              account.invalid
                                ? "默认官方账号（凭据已失效）"
                                : officialAccountAvailable
                                  ? "默认官方账号，Codex 以此账号登录"
                                  : "默认官方账号，Codex 重启后生效"
                            }
                          >
                            默认
                          </span>
                        )}
                        {plan && (
                          <span className={planTagClass(planType)}>
                            {isProPlan(planType) ? (
                              <IconSparkles size={11} stroke={2.2} className="official-account-plan-icon" aria-hidden="true" />
                            ) : null}
                            <span>{plan}</span>
                          </span>
                        )}
                        {account.invalid && (
                          <Badge variant="destructive" title={account.invalidReason}>
                            已失效
                          </Badge>
                        )}
                        {!account.invalid && (
                          <Tooltip content={siwcTip} asChild>
                            <button
                              type="button"
                              className={`official-account-siwc-chip is-${siwcStatus}`}
                              disabled={disabled || siwcBusy}
                              aria-label={
                                siwcStatus === "active"
                                  ? "停用官方直连"
                                  : siwcStatus === "invalid"
                                    ? "重新授权官方直连"
                                    : "启用官方直连"
                              }
                              onClick={() =>
                                siwcStatus === "active" ? handleRemoveSiwc(account) : void startSiwc(account)
                              }
                            >
                              <IconBrandOpenai size={11} className={siwcBusy ? "animate-spin" : undefined} aria-hidden="true" />
                              <span>{siwcStatus === "invalid" ? "官方直连 · 已失效" : "官方直连"}</span>
                            </button>
                          </Tooltip>
                        )}
                      </div>
                      {showFailoverSwitch && (
                        <div className="official-account-failover-row">
                          <span
                            className="official-account-failover-toggle"
                            title={failoverTip}
                            onClick={(event) => event.stopPropagation()}
                          >
                            <Switch
                              size="xs"
                              className="official-account-failover-switch"
                              label="参与换号"
                              checked={failoverEnabled}
                              disabled={disabled || cooldownMutationBusy}
                              loading={togglingFailoverId === account.id}
                              aria-label={`${label} 参与换号`}
                              onCheckedChange={(checked) => void handleAccountFailoverEnabledChange(account.id, checked)}
                            />
                          </span>
                        </div>
                      )}
                      {!renewal && !usageInvalid && usageSnapshot?.subscription && (
                        <small className="official-account-subscription">
                          {formatSubscriptionExpiry(usageSnapshot.subscription)}
                        </small>
                      )}
                      {renewal && (
                        <small className="official-account-renewal" title={renewal.title}>
                          <IconClock size={12} aria-hidden="true" />
                          <span>{renewal.text}</span>
                        </small>
                      )}
                    </div>
                  </div>
                </div>
                <div className="official-account-usage-container">
                  {usageInvalid ? (
                    <small className="official-account-usage is-error">
                      <IconAlertCircle size={12} className="official-account-usage-error-icon" aria-hidden="true" />
                      <span>{usageInvalidText}</span>
                      <button
                        type="button"
                        className="official-account-usage-action"
                        disabled={disabled}
                        onClick={(event) => {
                          event.stopPropagation();
                          void startLogin();
                        }}
                      >
                        重新添加
                      </button>
                      <button
                        type="button"
                        className="official-account-usage-action"
                        disabled={disabled}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleRemove(account);
                        }}
                      >
                        移除账号
                      </button>
                    </small>
                  ) : (
                    <UsageLine
                      snapshot={usageSnapshot}
                      accountId={account.id}
                      windowUsages={pricedWindows}
                      onRetry={() => void refreshUsage(account.id, true)}
                    />
                  )}
                  {showCooldown ? (
                    <AccountCooldownSection
                      accountId={account.id}
                      accountLabel={label}
                      active={active}
                      mode={cooldownState.mode}
                      group={cooldownGroup}
                      recentCleared={recentCleared}
                      syncedNowSeconds={cooldownState.syncedNowSeconds}
                      syncedAtMs={cooldownState.syncedAtMs}
                      disabled={disabled || cooldownMutationBusy}
                      clearing={clearingCooldownId === account.id}
                      onClear={handleClearCooldown}
                      onExpired={handleCooldownExpired}
                    />
                  ) : null}
                </div>
                <div className="official-account-controls">
                  {!account.invalid && !usageInvalid && (
                    <Tooltip content={usageLoading ? "正在刷新额度…" : "刷新额度"}>
                      <Button
                        variant="link"
                        size="icon-sm"
                        className="official-account-usage-refresh-btn"
                        disabled={disabled || usageLoading}
                        aria-label={usageLoading ? "正在刷新额度" : "刷新额度"}
                        aria-busy={usageLoading}
                        onClick={() => void refreshUsage(account.id, true)}
                      >
                        <IconRefresh size={14} className={usageLoading ? "animate-spin" : undefined} aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  )}
                  <Tooltip content="导出账号文件；文件含登录凭据，请妥善保管">
                    <Button
                      variant="link"
                      size="icon-sm"
                      className="official-account-export-btn"
                      disabled={disabled}
                      loading={pending === `export:${account.id}`}
                      aria-label={`导出官方账号 ${label}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        void exportAccount(account);
                      }}
                    >
                      <IconDownload size={14} aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <Button
                    variant="link"
                    color="danger"
                    size="icon-sm"
                    className="official-account-delete-btn"
                    disabled={disabled}
                    loading={pending === `remove:${account.id}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleRemove(account);
                    }}
                    aria-label={`移除官方账号 ${label}`}
                    title="移除账号"
                  >
                    <IconTrash size={14} aria-hidden="true" />
                  </Button>
                </div>
              </li>
            );
            return switchable ? (
              <SwitchAccountTooltip key={account.id} accountId={account.id} active={active && !disabled} controller={switchTipController}>
                {card}
              </SwitchAccountTooltip>
            ) : card;
          })}
        </ul>
      )}

      {loginDialog !== null ? (
        <Dialog open={login !== null} onOpenChange={(open) => { if (!open && login) void closeLogin(); }}>
          <DialogContent className="official-login-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>添加官方账号</DialogTitle>
              <DialogDescription>
                {loginDialog.browserOpened === false
                  ? "未能自动打开浏览器，请复制下方链接手动打开并完成 ChatGPT 登录。"
                  : "已在系统浏览器打开 ChatGPT 登录页，完成登录后会自动回到这里。"}
              </DialogDescription>
            </DialogHeader>
            <div className="official-login-body">
              <code className="official-login-url" title={loginDialog.authUrl}>{loginDialog.authUrl}</code>
              {loginError
                ? <small className="official-accounts-error" role="alert">{loginError}</small>
                : <small className="official-login-waiting">等待浏览器完成登录…（10 分钟内有效）</small>}
            </div>
            <OfficialLoginCallback
              key={loginDialog.loginId}
              loginId={loginDialog.loginId}
              command="submit_official_account_login_callback"
              disabled={!login || Boolean(loginError)}
              warning={loginDialog.callbackWarning}
            />
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!login} onClick={() => void copyAuthUrl()}>
                {copied ? "已复制" : "复制登录链接"}
              </Button>
              {loginError ? (
                <Button size="sm" disabled={!login || pending === "login"} onClick={() => { if (login) void startLogin(); }}>重新开始</Button>
              ) : (
                <Button variant="secondary" size="sm" disabled={!login} onClick={() => void closeLogin()}>取消</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {siwcDialog !== null ? (
        <Dialog open={siwcLogin !== null} onOpenChange={(open) => { if (!open && siwcLogin) void closeSiwc(); }}>
          <DialogContent className="official-login-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>启用官方直连</DialogTitle>
              <DialogDescription>
                {siwcDialog.browserOpened === false
                  ? "未能自动打开浏览器，请复制下方链接手动打开并完成授权。"
                  : "已在系统浏览器打开授权页。授权后将通过 OpenAI 官方通道调用你的 ChatGPT 订阅，完成后会自动回到这里。"}
              </DialogDescription>
            </DialogHeader>
            <div className="official-login-body">
              <code className="official-login-url" title={siwcDialog.authUrl}>{siwcDialog.authUrl}</code>
              {siwcError
                ? <small className="official-accounts-error" role="alert">{siwcError}</small>
                : <small className="official-login-waiting">等待浏览器完成授权…（10 分钟内有效）</small>}
            </div>
            <OfficialLoginCallback
              key={siwcDialog.loginId}
              loginId={siwcDialog.loginId}
              command="submit_official_account_siwc_callback"
              disabled={!siwcLogin || Boolean(siwcError)}
              warning={siwcDialog.callbackWarning}
            />
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!siwcLogin} onClick={() => void copySiwcUrl()}>
                {siwcCopied ? "已复制" : "复制授权链接"}
              </Button>
              {siwcError ? (
                <Button size="sm" disabled={!siwcLogin} onClick={() => {
                  if (!siwcLogin) return;
                  const account = accountsRef.current.find((item) => item.id === siwcLogin.accountId);
                  setSiwcLogin(null);
                  if (account) void startSiwc(account);
                }}>重新开始</Button>
              ) : (
                <Button variant="secondary" size="sm" disabled={!siwcLogin} onClick={() => void closeSiwc()}>取消</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {manualDialog !== null ? (
        <Dialog open={manualOpen} onOpenChange={(open) => { if (!open) closeManual(); }}>
          <DialogContent
            className="sm:w-[520px]"
            container={popupContainer}
            onEscapeKeyDown={(event) => { if (pending === "manual") event.preventDefault(); }}
            onPointerDownOutside={(event) => { if (pending === "manual") event.preventDefault(); }}
          >
            <DialogHeader>
              <DialogTitle>手动添加官方账号</DialogTitle>
              <DialogDescription>
                粘贴 Refresh Token 或 OAuth JSON，也可以选择其他 Codey 导出的账号文件。只含 Refresh Token 时会向官方换取登录；已含 access token 的 JSON 直接保存，不会轮换来源令牌。
              </DialogDescription>
            </DialogHeader>
            <div className="official-login-body">
              <div className="official-manual-file-row">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!manualOpen || pending === "manual" || manualFileReading}
                  loading={manualDialog.reading}
                  onClick={() => manualFileInputRef.current?.click()}
                >
                  <IconFolderOpen size={14} aria-hidden="true" />
                  {manualDialog.reading ? "正在读取" : "选择账号文件"}
                </Button>
                <span className="official-manual-file-help">
                  仅支持 .json，最多 64 KiB
                </span>
                <input
                  ref={manualFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  aria-label="选择 Codey 导出的账号文件"
                  disabled={!manualOpen || pending === "manual" || manualFileReading}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (manualOpen && file) void readManualFile(file);
                  }}
                />
              </div>
              <TextArea
                aria-label="Refresh Token 或 OAuth JSON"
                aria-invalid={Boolean(manualDialog.error)}
                error={Boolean(manualDialog.error)}
                autoFocus
                autoComplete="off"
                className="min-h-[148px] resize-y font-mono text-xs leading-relaxed"
                disabled={!manualOpen || pending === "manual"}
                placeholder="Refresh Token 或 OAuth JSON"
                spellCheck={false}
                value={manualDialog.input}
                onChange={(event) => {
                  if (!manualOpen) return;
                  if (manualFileReading) cancelManualFileRead();
                  setManualFileName("");
                  setManualInput(event.target.value);
                  if (manualError) setManualError("");
                }}
              />
              {manualDialog.fileName ? (
                <small className="official-manual-file-loaded">
                  已载入 {manualDialog.fileName}，请检查内容后添加
                </small>
              ) : null}
              {manualDialog.error ? <small className="official-accounts-error" role="alert">{manualDialog.error}</small> : null}
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!manualOpen || pending === "manual"} onClick={closeManual}>取消</Button>
              <Button size="sm" disabled={!manualOpen || disabled || manualFileReading || manualInput.trim() === ""} loading={pending === "manual"} onClick={() => void submitManual()}>
                添加
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {defaultAccountDialog !== null ? (
        <Dialog open={confirmDefaultAccount !== null} onOpenChange={(open) => { if (!open && confirmDefaultAccount) setConfirmDefaultAccount(null); }}>
          <DialogContent className="confirmation-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>
                {`切换默认官方账号为「${accountLabel(defaultAccountDialog)}」？`}
              </DialogTitle>
              <DialogDescription>
                默认账号决定 Codex 的登录身份；本地路由会即时切换，其余登录态在重启后完全生效。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={!confirmDefaultAccount} onClick={() => setConfirmDefaultAccount(null)}>取消</Button>
              <Button
                disabled={!confirmDefaultAccount || disabled}
                loading={pending === `default:${defaultAccountDialog.id}`}
                onClick={() => {
                  if (!confirmDefaultAccount) return;
                  setConfirmDefaultAccount(null);
                  void setDefault(confirmDefaultAccount);
                }}
              >
                设为默认
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {disableSiwcDialog !== null ? (
        <Dialog open={confirmSiwcAccount !== null} onOpenChange={(open) => { if (!open && confirmSiwcAccount) setConfirmSiwcAccount(null); }}>
          <DialogContent className="confirmation-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>
                {`停用「${accountLabel(disableSiwcDialog)}」的官方直连？`}
              </DialogTitle>
              <DialogDescription>
                将撤销授权并恢复默认通道；账号的额度查询与登录不受影响。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={!confirmSiwcAccount} onClick={() => setConfirmSiwcAccount(null)}>取消</Button>
              <Button
                variant="destructive"
                disabled={!confirmSiwcAccount || disabled}
                loading={pending === `siwc-remove:${disableSiwcDialog.id}`}
                onClick={() => {
                  if (!confirmSiwcAccount) return;
                  setConfirmSiwcAccount(null);
                  void executeRemoveSiwc(confirmSiwcAccount);
                }}
              >
                停用直连
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {removeAccountDialog !== null ? (
        <Dialog open={confirmAccount !== null} onOpenChange={(open) => { if (!open && confirmAccount) setConfirmAccount(null); }}>
          <DialogContent className="confirmation-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>
                {`移除官方账号「${accountLabel(removeAccountDialog)}」？`}
              </DialogTitle>
              <DialogDescription>
                {removeAccountDialog.isDefault
                  ? "它是当前默认账号，移除后 Codex 将退出该账号登录。"
                  : "确定要移除该官方账号吗？移除后将无法继续使用该账号。"}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={!confirmAccount} onClick={() => setConfirmAccount(null)}>取消</Button>
              <Button
                variant="destructive"
                disabled={!confirmAccount || disabled}
                loading={pending === `remove:${removeAccountDialog.id}`}
                onClick={() => {
                  if (!confirmAccount) return;
                  setConfirmAccount(null);
                  void executeRemove(confirmAccount);
                }}
              >
                <IconTrash aria-hidden="true" />
                移除账号
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

export const OfficialAccountsPanel = memo(OfficialAccountsPanelComponent);
