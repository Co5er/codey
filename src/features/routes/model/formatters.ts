import type { ModelContextConfig, ModelReasoningEffort, OfficialAccount, Profile } from "../../../App.types";
import { MODEL_REASONING_EFFORT_LEVELS } from "../../../modelReasoningEfforts";
import { routeDisplayPrefix } from "../../../routeShortNames";
import { maskEmail, maskUrl } from "../../../sensitiveText";
import { formatTokenK } from "../../../tokenUnits";

// 本页所有套餐名、窗口代码、时间与脱敏文案都从这里取，线路行、展开卡与抽屉显示一致。

/* ---------- 套餐 ---------- */

export function normalizePlan(plan?: string) {
  const value = plan?.trim().toLowerCase() || "";
  // 只有带价格的 Pro 别名需要去除分隔符。
  if (!value.includes("0")) return value;
  const compact = value.replace(/[\s_$-]/g, "");
  if (compact === "pro100") return "prolite";
  if (compact === "pro200") return "pro";
  if (compact === "pro500") return "promax";
  return value;
}

export function isProPlan(plan?: string) {
  const normalized = normalizePlan(plan);
  return normalized === "prolite" || normalized === "pro" || normalized === "promax";
}

const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  prolite: "Pro 100",
  pro: "Pro 200",
  promax: "Pro 500",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

export function formatPlan(plan?: string) {
  const key = normalizePlan(plan);
  // 套餐名来自上游，只读取表自身的条目，避免 constructor 之类的取值命中原型。
  const label = Object.prototype.hasOwnProperty.call(PLAN_LABELS, key) ? PLAN_LABELS[key] : undefined;
  return label ?? (plan?.trim() || "");
}

export function planTagClass(plan?: string) {
  const normalized = normalizePlan(plan);
  if (normalized === "plus") return "rt-plan is-plus";
  if (normalized === "prolite") return "rt-plan is-pro is-pro-100";
  if (normalized === "pro") return "rt-plan is-pro is-pro-200";
  if (normalized === "promax") return "rt-plan is-pro is-pro-500";
  if (normalized === "team" || normalized === "business" || normalized === "enterprise") return "rt-plan is-team";
  return "rt-plan is-default";
}

/* ---------- 额度窗口 ---------- */

export type QuotaTone = "normal" | "warning" | "danger";

export function windowCode(minutes: number) {
  if (minutes === 300) return "5H";
  if (minutes === 10080) return "7D";
  if (minutes === 43200) return "30D";
  if (minutes % 1440 === 0) return `${minutes / 1440}D`;
  if (minutes % 60 === 0) return `${minutes / 60}H`;
  return `${minutes}M`;
}

export function windowLabel(minutes: number) {
  if (minutes === 300) return "5 小时";
  if (minutes === 10080) return "每周";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/** 剩余额度百分比，限制在 0–100 之间。 */
export function remainingPercent(usedPercent: number) {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

export function remainingLabel(remaining: number) {
  return remaining > 0 && remaining < 1 ? "<1%" : `${Math.round(remaining)}%`;
}

export function quotaTone(remaining: number): QuotaTone {
  return remaining <= 10 ? "danger" : remaining <= 30 ? "warning" : "normal";
}

/* ---------- 时间 ---------- */

const pad2 = (value: number) => String(value).padStart(2, "0");

export type ResetTime = { exact: string; compact: string; relative: string; full: string };

export function formatResetTime(resetsAt: number | undefined, nowMs = Date.now()): ResetTime | null {
  if (!resetsAt) return null;
  const date = new Date(resetsAt * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date(nowMs);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const remaining = resetsAt * 1000 - nowMs;
  let relative: string;
  if (remaining <= 0) {
    relative = "即将重置";
  } else {
    const hours = Math.floor(remaining / 3_600_000);
    relative = hours >= 48
      ? `${Math.floor(hours / 24)} 天后`
      : hours >= 1
        ? `${hours} 小时后`
        : `${Math.max(1, Math.floor(remaining / 60_000))} 分钟后`;
  }
  const sameDay = (left: Date, right: Date) =>
    left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  let dateLabel: string;
  let compactDate: string;
  if (sameDay(date, now)) {
    dateLabel = compactDate = "今天 ";
  } else if (sameDay(date, tomorrow)) {
    dateLabel = compactDate = "明天 ";
  } else if (date.getFullYear() === now.getFullYear()) {
    dateLabel = `${date.getMonth() + 1}月${date.getDate()}日 `;
    compactDate = `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} `;
  } else {
    dateLabel = compactDate = `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} `;
  }
  const exact = `${dateLabel}${time}`;
  return { exact, compact: `${compactDate}${time}`, relative, full: `${exact} 重置（${relative}）` };
}

export type Subscription = { subscriptionExpiresAt: number | null; error?: string };

export function formatSubscriptionExpiry(subscription: Subscription | "loading") {
  if (subscription === "loading") return "正在查询到期时间…";
  if (subscription.error) return "到期时间查询失败";
  if (subscription.subscriptionExpiresAt === null) return "官方未提供到期时间";
  const date = new Date(subscription.subscriptionExpiresAt * 1000);
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `套餐到期 ${day} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatSubscriptionRenewal(activeUntil: number | undefined, nowMs = Date.now()) {
  if (typeof activeUntil !== "number" || !Number.isFinite(activeUntil) || activeUntil <= 0) return null;
  const date = new Date(activeUntil * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const remaining = date.getTime() - nowMs;
  const relative = remaining <= 0
    ? "续费时间已过"
    : remaining >= 86_400_000 ? `${Math.floor(remaining / 86_400_000)}天后续费`
      : remaining >= 3_600_000 ? `${Math.floor(remaining / 3_600_000)}小时后续费`
        : `${Math.max(1, Math.ceil(remaining / 60_000))}分钟后续费`;
  const year = date.getFullYear() === new Date(nowMs).getFullYear() ? "" : `${date.getFullYear()}年`;
  return {
    text: `${relative}（${year}${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}）`,
    title: `续费时间：${date.toLocaleString("zh-CN", { hour12: false })}`,
  };
}

/** 列表行里的冷却剩余时间：只保留最大的两级单位，窄列里也放得下。 */
export function formatCountdown(remainingSeconds: number) {
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return "即将恢复";
  const total = Math.ceil(remainingSeconds);
  if (total >= 86_400) {
    const days = Math.floor(total / 86_400);
    const hours = Math.floor((total % 86_400) / 3_600);
    return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
  }
  if (total >= 3_600) {
    const hours = Math.floor(total / 3_600);
    const minutes = Math.floor((total % 3_600) / 60);
    return minutes > 0 ? `${hours}小时${minutes}分` : `${hours}小时`;
  }
  if (total >= 60) return `${Math.floor(total / 60)}分钟`;
  return `${total}秒`;
}

/** 额度数据上次从官方读取距今多久。 */
export function formatFetchedAgo(fetchedAtSeconds: number | undefined, nowMs = Date.now()) {
  if (typeof fetchedAtSeconds !== "number" || !Number.isFinite(fetchedAtSeconds) || fetchedAtSeconds <= 0) return "";
  const elapsed = Math.max(0, Math.floor(nowMs / 1000 - fetchedAtSeconds));
  if (elapsed < 60) return "刚刚更新";
  if (elapsed < 3_600) return `${Math.floor(elapsed / 60)} 分钟前更新`;
  if (elapsed < 86_400) return `${Math.floor(elapsed / 3_600)} 小时前更新`;
  return `${Math.floor(elapsed / 86_400)} 天前更新`;
}

/* ---------- 线路与账号 ---------- */

const PROTOCOL_LABELS: Record<Profile["upstreamProtocol"], string> = {
  official: "官方账号",
  openaiResponses: "OpenAI Responses",
  openaiChatCompletions: "Chat Completions",
  anthropicMessages: "Anthropic Messages",
};

export function routeProtocolLabel(protocol: Profile["upstreamProtocol"]) {
  return PROTOCOL_LABELS[protocol] ?? "OpenAI Responses";
}

/** 托管该线路的插件 ID；非插件线路返回空字符串。 */
export function routePluginOwner(route: Pick<Profile, "pluginOwnerId"> | null | undefined) {
  return route?.pluginOwnerId?.trim() ?? "";
}

/** 传输类插件线路由插件自行发出请求，认证、代理与协议特性都不在线路上配置。 */
export function isPluginTransportRoute(route: Pick<Profile, "pluginOwnerId" | "pluginRouteSpec"> | null | undefined) {
  return Boolean(routePluginOwner(route) && route?.pluginRouteSpec?.transport);
}

/** 线路名可以留空；控件标签与提示在缺少线路名时改用短名称。 */
export function routeLabel(profile: Pick<Profile, "name" | "shortName">) {
  return profile.name.trim() || routeDisplayPrefix(profile as Profile) || "未命名线路";
}

export function formatRouteAddress(url: string, masked: boolean) {
  const trimmed = url.trim();
  if (!trimmed) return "待填写 URL";
  if (masked) return maskUrl(trimmed);
  try {
    return new URL(trimmed).host || trimmed;
  } catch {
    return trimmed;
  }
}

export function displayUrl(url: string, masked: boolean) {
  return masked ? maskUrl(url) : url;
}

export function displayEmail(account: Pick<OfficialAccount, "email"> | null | undefined, masked: boolean) {
  const email = account?.email?.trim();
  if (!email) return "";
  return masked ? maskEmail(email) : email;
}

/** 账号在标签与提示里的称呼：邮箱优先，其次账号 ID。 */
export function accountLabel(account: Pick<OfficialAccount, "email" | "accountId" | "id">, masked = false) {
  return displayEmail(account, masked) || account.accountId || account.id;
}

/**
 * 头像色相：官方、插件、失效账号各用固定色相，第三方线路按线路 ID 取稳定色相，
 * 相邻线路不会随排序变化而换色。
 */
export function avatarHue(kind: "official" | "custom" | "plugin" | "invalid", seed: string) {
  if (kind === "official") return 185;
  if (kind === "plugin") return 70;
  if (kind === "invalid") return 25;
  let hash = 0;
  for (const character of seed) hash = (hash * 31 + character.codePointAt(0)!) % 360;
  // 避开官方（青绿）与失效（红）所在的色段，让三类线路一眼可分。
  const hues = [255, 145, 295, 215, 325, 105];
  return hues[hash % hues.length];
}

/* ---------- 24 小时统计 ---------- */

export function formatRequestCount(total: number | null | undefined) {
  return total == null || !Number.isFinite(total) ? "—" : Math.max(0, Math.trunc(total)).toLocaleString("en-US");
}

export function formatSuccessRate(rate: number | null | undefined) {
  if (rate == null || !Number.isFinite(rate)) return "—";
  const clamped = Math.max(0, Math.min(100, rate));
  return clamped === 100 || clamped === 0 ? `${clamped}%` : `${clamped.toFixed(1)}%`;
}

export function formatLatency(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;
}

/* ---------- 模型设置摘要 ---------- */

export function formatContextWindow(policy: ModelContextConfig | undefined) {
  return policy?.contextWindowTokens ? `${formatTokenK(policy.contextWindowTokens)}K` : "";
}

/** 思考强度摘要：连续档位写成区间，其余逐个列出。 */
export function formatEffortRange(efforts: readonly Pick<ModelReasoningEffort, "level">[]) {
  const levels = MODEL_REASONING_EFFORT_LEVELS.filter((level) => efforts.some((effort) => effort.level === level));
  if (levels.length === 0) return "";
  if (levels.length === 1) return levels[0];
  const first = MODEL_REASONING_EFFORT_LEVELS.indexOf(levels[0]);
  const contiguous = levels.every((level, index) => MODEL_REASONING_EFFORT_LEVELS[first + index] === level);
  return contiguous ? `${levels[0]}–${levels[levels.length - 1]}` : levels.join(" / ");
}
