export type OfficialAccountFailoverMode = "off" | "observe" | "switch";

export type OfficialAccountCooldownKind =
  | "quota_exhausted"
  | "account_unavailable"
  | "rate_limited"
  | (string & {});

export type OfficialAccountCooldownSource =
  | "resets_at"
  | "resets_in_seconds"
  | "rate_limit_headers"
  | "retry_after"
  | "usage_snapshot"
  | "default"
  | (string & {});

export type OfficialAccountCooldownChannel = "codex" | "siwc" | (string & {});

export type OfficialAccountCooldownClearedBy =
  | "expired"
  | "success"
  | "usage"
  | "manual"
  | (string & {});

export type OfficialAccountCooldownEntry = {
  accountId: string;
  channel: OfficialAccountCooldownChannel;
  limitFamily: string;
  kind: OfficialAccountCooldownKind;
  until: number;
  setAt: number;
  source: OfficialAccountCooldownSource;
  upstreamType: string | null;
  upstreamCode: string | null;
  reachedType: string | null;
  models: string[];
  requestId: string | null;
  hits: number;
};

export type OfficialAccountRecentlyClearedEntry = {
  accountId: string;
  channel: OfficialAccountCooldownChannel;
  limitFamily: string;
  kind: OfficialAccountCooldownKind;
  plannedUntil: number;
  clearedAt: number;
  clearedBy: OfficialAccountCooldownClearedBy;
};

export type OfficialAccountCooldownSnapshot = {
  status: string;
  mode: string;
  now: number;
  cooldowns: OfficialAccountCooldownEntry[];
  recentlyCleared: OfficialAccountRecentlyClearedEntry[];
  disabledAccountIds?: string[];
};

export type AccountCooldownTime = {
  until: number;
  recheck: boolean;
  entries: OfficialAccountCooldownEntry[];
};

export type AccountCooldownGroup = {
  visible: AccountCooldownTime[];
  hidden: AccountCooldownTime[];
  all: AccountCooldownTime[];
  hiddenCount: number;
};

export type CooldownDetailItem = {
  label: string;
  value: string;
};

export const MAX_VISIBLE_ACCOUNT_COOLDOWNS = 3;
export const RECENTLY_CLEARED_WINDOW_SECONDS = 24 * 60 * 60;
export const COOLDOWN_FAST_TICK_MS = 1_000;
export const COOLDOWN_SLOW_TICK_MS = 30_000;

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 60 * SECONDS_PER_MINUTE;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;

export function cooldownEntryKey(
  entry: Pick<OfficialAccountCooldownEntry, "accountId" | "channel" | "limitFamily" | "kind" | "until">,
): string {
  return `${entry.accountId}|${entry.channel}|${entry.limitFamily}|${entry.kind}|${entry.until}`;
}

export function nextCooldownTickDelayMs(
  entries: readonly Pick<OfficialAccountCooldownEntry, "until">[],
  nowSeconds: number,
): number | null {
  if (!Number.isFinite(nowSeconds)) return null;
  let minPositiveRemaining = Infinity;
  for (const entry of entries) {
    if (!Number.isFinite(entry.until)) continue;
    const remaining = Math.ceil(entry.until - nowSeconds);
    if (remaining > 0 && remaining < minPositiveRemaining) {
      minPositiveRemaining = remaining;
    }
  }
  if (!Number.isFinite(minPositiveRemaining)) return null;
  return minPositiveRemaining < SECONDS_PER_MINUTE
    ? COOLDOWN_FAST_TICK_MS
    : COOLDOWN_SLOW_TICK_MS;
}

export function normalizeFailoverMode(mode: unknown): OfficialAccountFailoverMode {
  return mode === "observe" || mode === "switch" ? mode : "off";
}

export function normalizeDisabledAccountIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  for (const item of ids) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen].sort();
}

export function isAccountFailoverEnabled(
  accountId: string,
  disabledAccountIds: readonly string[],
): boolean {
  return !disabledAccountIds.includes(accountId);
}

export function cooldownTriggersFailover(
  entry: Pick<OfficialAccountCooldownEntry, "kind" | "reachedType">,
): boolean {
  if (entry.kind !== "quota_exhausted") return false;
  const reachedType = typeof entry.reachedType === "string"
    ? entry.reachedType.trim().toLowerCase()
    : "";
  return reachedType === "workspace_owner_credits_depleted" || !reachedType.startsWith("workspace_");
}

export function formatCooldownKind(kind: string): string {
  switch (kind) {
    case "quota_exhausted":
      return "额度耗尽";
    case "account_unavailable":
      return "套餐或余额不可用";
    case "rate_limited":
      return "临时限流";
    default:
      return kind;
  }
}

export function formatCooldownSource(source: string): string {
  switch (source) {
    case "resets_at":
    case "resets_in_seconds":
      return "上游返回的恢复时间";
    case "rate_limit_headers":
      return "额度响应头";
    case "retry_after":
      return "Retry-After";
    case "usage_snapshot":
      return "额度查询";
    case "default":
      return "默认时长";
    default:
      return source;
  }
}

export function formatCooldownClearedBy(clearedBy: string): string {
  switch (clearedBy) {
    case "expired":
      return "到期";
    case "success":
      return "请求成功";
    case "usage":
      return "额度查询显示已恢复";
    case "manual":
      return "手动解除";
    default:
      return clearedBy;
  }
}

export function formatCooldownChannel(channel: string): string {
  switch (channel) {
    case "codex":
      return "默认通道";
    case "siwc":
      return "官方直连";
    default:
      return channel;
  }
}

export function formatCooldownRemaining(remaining: number): string {
  if (!Number.isFinite(remaining) || remaining <= 0) return "即将";
  if (remaining >= SECONDS_PER_DAY) {
    const days = Math.floor(remaining / SECONDS_PER_DAY);
    const hours = Math.floor((remaining % SECONDS_PER_DAY) / SECONDS_PER_HOUR);
    return hours > 0
      ? `约 ${days} 天 ${hours} 小时后`
      : `约 ${days} 天后`;
  }
  if (remaining >= SECONDS_PER_HOUR) {
    const hours = Math.floor(remaining / SECONDS_PER_HOUR);
    const minutes = Math.floor((remaining % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
    return minutes > 0
      ? `约 ${hours} 小时 ${minutes} 分后`
      : `约 ${hours} 小时后`;
  }
  if (remaining >= SECONDS_PER_MINUTE) {
    const minutes = Math.floor(remaining / SECONDS_PER_MINUTE);
    return `约 ${minutes} 分后`;
  }
  return `${remaining} 秒后`;
}

export function formatCooldownSummary(
  time: Pick<AccountCooldownTime, "until" | "recheck">,
  nowSeconds: number,
  { hasLater = false, showSeconds = false } = {},
): string {
  const remaining = Math.ceil(time.until - nowSeconds);
  if (!Number.isFinite(remaining) || remaining <= 0) {
    if (time.recheck) return "即将重新判断";
    return hasLater ? "部分限制即将到期" : "即将恢复可用";
  }
  const action = time.recheck ? "重新判断" : hasLater ? "部分限制到期" : "恢复可用";
  const when = formatCooldownExactTime(time.until, nowSeconds, showSeconds || remaining < SECONDS_PER_MINUTE);
  return `${when} ${action} · ${formatCooldownRemaining(remaining)}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function isSameCalendarDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function formatClock(date: Date, includeSeconds: boolean): string {
  const base = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return includeSeconds ? `${base}:${pad2(date.getSeconds())}` : base;
}

export function formatCooldownExactTime(untilSeconds: number, nowSeconds: number, includeSeconds = true): string {
  if (!Number.isFinite(untilSeconds)) return "-";
  const date = new Date(untilSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "-";
  const ref = new Date((Number.isFinite(nowSeconds) ? nowSeconds : Date.now() / 1000) * 1000);
  const time = formatClock(date, includeSeconds);
  if (isSameCalendarDay(date, ref)) {
    return `今天 ${time}`;
  }
  const tomorrow = new Date(ref);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (isSameCalendarDay(date, tomorrow)) {
    return `明天 ${time}`;
  }
  if (date.getFullYear() === ref.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function formatClearedTimestamp(
  timestampSeconds: number,
  referenceSeconds: number,
  forceDate = false,
): string {
  if (!Number.isFinite(timestampSeconds)) return "-";
  const date = new Date(timestampSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "-";
  const ref = new Date((Number.isFinite(referenceSeconds) ? referenceSeconds : Date.now() / 1000) * 1000);
  const time = formatClock(date, false);
  if (!forceDate && isSameCalendarDay(date, ref)) {
    return time;
  }
  if (date.getFullYear() === ref.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function buildCooldownDetailItems(
  entry: OfficialAccountCooldownEntry,
  mode: OfficialAccountFailoverMode = "observe",
): CooldownDetailItem[] {
  const items: CooldownDetailItem[] = [
    { label: "原因", value: formatCooldownKind(entry.kind) },
    {
      label: "依据",
      value: formatCooldownSource(entry.source),
    },
  ];
  if (mode === "switch") {
    items.push({
      label: "触发自动换号",
      value: cooldownTriggersFailover(entry) ? "是" : "否",
    });
  }
  const models = Array.isArray(entry.models)
    ? entry.models.map((item) => item.trim()).filter(Boolean)
    : [];
  if (models.length > 0) {
    items.push({ label: "触发模型", value: models.join("、") });
  }
  const upstreamType = entry.upstreamType?.trim() || "";
  const upstreamCode = entry.upstreamCode?.trim() || "";
  if (upstreamType || upstreamCode) {
    const value = upstreamType && upstreamCode && upstreamCode !== upstreamType
      ? `${upstreamType}（${upstreamCode}）`
      : upstreamType || upstreamCode;
    items.push({ label: "上游错误", value });
  }
  if (entry.channel && entry.channel !== "codex") {
    items.push({ label: "通道", value: formatCooldownChannel(entry.channel) });
  }
  if (entry.limitFamily && entry.limitFamily !== "default") {
    items.push({ label: "额度族", value: entry.limitFamily });
  }
  if (Number.isFinite(entry.hits) && entry.hits > 1) {
    items.push({ label: "命中次数", value: `${Math.floor(entry.hits)} 次` });
  }
  return items;
}

export function groupCooldownsByAccount(
  cooldowns: readonly OfficialAccountCooldownEntry[],
  maxVisible = MAX_VISIBLE_ACCOUNT_COOLDOWNS,
): Record<string, AccountCooldownGroup> {
  const limit = Math.max(0, Math.floor(maxVisible));
  const buckets = new Map<string, OfficialAccountCooldownEntry[]>();
  for (const entry of cooldowns) {
    if (!entry?.accountId) continue;
    const list = buckets.get(entry.accountId);
    if (list) list.push(entry);
    else buckets.set(entry.accountId, [entry]);
  }
  const result: Record<string, AccountCooldownGroup> = {};
  for (const [accountId, entries] of buckets) {
    // 只合并展示时间。通道、额度族和来源仍逐条保留，供悬停查看。
    const all: AccountCooldownTime[] = [];
    for (const entry of entries.sort((left, right) => left.until - right.until)) {
      const last = all[all.length - 1];
      if (last && last.until === entry.until) {
        last.entries.push(entry);
        last.recheck ||= entry.kind === "account_unavailable";
      } else {
        all.push({ until: entry.until, recheck: entry.kind === "account_unavailable", entries: [entry] });
      }
    }
    const visible = all.slice(0, limit);
    const hidden = all.slice(limit);
    result[accountId] = {
      visible,
      hidden,
      all,
      hiddenCount: hidden.length,
    };
  }
  return result;
}

export function selectRecentClearedForAccount(
  accountId: string,
  activeCooldowns: readonly OfficialAccountCooldownEntry[],
  recentlyCleared: readonly OfficialAccountRecentlyClearedEntry[],
  nowSeconds: number,
  windowSeconds = RECENTLY_CLEARED_WINDOW_SECONDS,
): OfficialAccountRecentlyClearedEntry | null {
  if (!accountId || !Number.isFinite(nowSeconds)) return null;
  if (activeCooldowns.some((entry) => entry.accountId === accountId)) return null;
  let latest: OfficialAccountRecentlyClearedEntry | null = null;
  for (const entry of recentlyCleared) {
    if (entry.accountId !== accountId) continue;
    if (!Number.isFinite(entry.clearedAt) || entry.clearedAt <= 0) continue;
    if (nowSeconds - entry.clearedAt > windowSeconds) continue;
    if (!latest || entry.clearedAt > latest.clearedAt) {
      latest = entry;
    }
  }
  return latest;
}

export function formatRecentlyClearedSummary(
  entry: Pick<OfficialAccountRecentlyClearedEntry, "clearedAt" | "clearedBy" | "plannedUntil">,
  nowSeconds: number,
): string {
  const clearedDate = new Date(entry.clearedAt * 1000);
  const plannedDate = new Date(entry.plannedUntil * 1000);
  const crossBetweenTimes =
    !Number.isNaN(clearedDate.getTime()) &&
    !Number.isNaN(plannedDate.getTime()) &&
    !isSameCalendarDay(clearedDate, plannedDate);
  const clearedTime = formatClearedTimestamp(entry.clearedAt, nowSeconds);
  const plannedTime = formatClearedTimestamp(entry.plannedUntil, nowSeconds, crossBetweenTimes);
  const reason = formatCooldownClearedBy(entry.clearedBy);
  return `最近一次冷却已于 ${clearedTime} 解除（${reason}，原定 ${plannedTime}）`;
}
