import { formatCompactUsageNumber } from "./usageFormatters";

// 官方账号卡片按额度窗口汇总路由与原生用量，按公开 API 价格估算费用。
// 估算只用于横向比较，不等于订阅额度的实际消耗。
export const API_PRICING_SOURCE = "https://developers.openai.com/api/docs/pricing";
export const API_PRICING_CHECKED = "2026-12-19";

export type PricingTier = "standard" | "fast" | "ultrafast" | "flex" | "batch";
/** USD / 1M token：输入、缓存读取、缓存写入（30 分钟）、输出；缓存价为 null 时按输入价计。 */
type Rates = readonly [input: number, cachedInput: number | null, cacheWrite: number | null, output: number];
/** long 为输入超过 272K token 时整次请求适用的价格；模型未区分时所有请求用 short。 */
type TierPrice = { readonly short: Rates; readonly long?: Rates };
type ModelPrice = Partial<Record<PricingTier, TierPrice>>;
export type PriceSnapshot = { syncedAt: number; models: Record<string, TierPrice> };
export type PriceSync = { snapshot: PriceSnapshot | null; stale: boolean; unsaved?: boolean };

const LONG_CONTEXT_NOTE = "272K";

// 价目页未列出的模型、档位或上下文组合一律视为未计价，不按倍数推算。
// GPT-6.2 取自各自的模型页：长上下文输入与缓存价翻倍、输出 1.5 倍，Batch 为标准价一半，
// Fast 为同上下文标准价 2 倍，Ultrafast 至 2027-02-28 为标准价 3 倍（含长上下文）。
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "gpt-6.3-astra": {
    standard: { short: [8, 0.4, 10, 40], long: [16, 0.8, 20, 60] },
    batch: { short: [4, 0.2, 5, 20], long: [8, 0.4, 10, 30] },
    fast: { short: [16, 0.8, 20, 80], long: [32, 1.6, 40, 120] },
  },
  "gpt-6.2-astra": {
    standard: { short: [8, 0.4, 10, 40], long: [16, 0.8, 20, 60] },
    batch: { short: [4, 0.2, 5, 20], long: [8, 0.4, 10, 30] },
    fast: { short: [16, 0.8, 20, 80], long: [32, 1.6, 40, 120] },
    ultrafast: { short: [24, 1.2, 30, 120], long: [48, 2.4, 60, 180] },
  },
  "gpt-6.2-sol": {
    standard: { short: [2, 0.1, 2.5, 10], long: [4, 0.2, 5, 15] },
    batch: { short: [1, 0.05, 1.25, 5], long: [2, 0.1, 2.5, 7.5] },
    fast: { short: [4, 0.2, 5, 20], long: [8, 0.4, 10, 30] },
    ultrafast: { short: [6, 0.3, 7.5, 30], long: [12, 0.6, 15, 45] },
  },
  "gpt-6-astra": {
    standard: { short: [10, 1, 12.5, 50], long: [20, 2, 25, 75] },
    batch: { short: [5, 0.5, 6.25, 25], long: [10, 1, 12.5, 37.5] },
    flex: { short: [5, 0.5, 6.25, 25], long: [10, 1, 12.5, 37.5] },
    fast: { short: [20, 2, 25, 100], long: [40, 4, 50, 150] },
    ultrafast: { short: [60, 6, 75, 300], long: [120, 12, 150, 450] },
  },
  "gpt-6.1-sol": {
    standard: { short: [2, 0.1, 2.5, 10], long: [4, 0.2, 5, 15] },
    batch: { short: [1, 0.05, 1.25, 5], long: [2, 0.1, 2.5, 7.5] },
    flex: { short: [1, 0.05, 1.25, 5], long: [2, 0.1, 2.5, 7.5] },
    fast: { short: [4, 0.2, 5, 20], long: [8, 0.4, 10, 30] },
    ultrafast: { short: [12, 0.6, 15, 60], long: [24, 1.2, 30, 90] },
  },
  "gpt-6.1-terra": {
    standard: { short: [1, 0.05, 1.25, 5], long: [2, 0.1, 2.5, 7.5] },
    batch: { short: [0.5, 0.025, 0.625, 2.5], long: [1, 0.05, 1.25, 3.75] },
    flex: { short: [0.5, 0.025, 0.625, 2.5], long: [1, 0.05, 1.25, 3.75] },
    fast: { short: [2, 0.1, 2.5, 10], long: [4, 0.2, 5, 15] },
  },
  "gpt-6-luna": {
    standard: { short: [0.1, 0.01, 0.125, 0.5], long: [0.2, 0.02, 0.25, 0.75] },
    batch: { short: [0.05, 0.005, 0.0625, 0.25], long: [0.1, 0.01, 0.125, 0.375] },
    flex: { short: [0.05, 0.005, 0.0625, 0.25], long: [0.1, 0.01, 0.125, 0.375] },
    fast: { short: [0.2, 0.02, 0.25, 1], long: [0.4, 0.04, 0.5, 1.5] },
  },
  "gpt-6-sol": {
    standard: { short: [2, 0.2, 2.5, 10], long: [4, 0.4, 5, 15] },
    batch: { short: [1, 0.1, 1.25, 5], long: [2, 0.2, 2.5, 7.5] },
    flex: { short: [1, 0.1, 1.25, 5], long: [2, 0.2, 2.5, 7.5] },
    fast: { short: [4, 0.4, 5, 20], long: [8, 0.8, 10, 30] },
  },
  "gpt-5.6-sol": {
    standard: { short: [5, 0.5, 6.25, 30], long: [10, 1, 12.5, 45] },
    batch: { short: [2.5, 0.25, 3.125, 15], long: [5, 0.5, 6.25, 22.5] },
    flex: { short: [2.5, 0.25, 3.125, 15], long: [5, 0.5, 6.25, 22.5] },
    fast: { short: [10, 1, 12.5, 60], long: [20, 2, 25, 90] },
  },
  "gpt-5.6-terra": {
    standard: { short: [2, 0.2, 2.5, 12], long: [4, 0.4, 5, 18] },
    batch: { short: [1, 0.1, 1.25, 6], long: [2, 0.2, 2.5, 9] },
    flex: { short: [1, 0.1, 1.25, 6], long: [2, 0.2, 2.5, 9] },
    fast: { short: [4, 0.4, 5, 24], long: [8, 0.8, 10, 36] },
  },
  "gpt-5.6-luna": {
    standard: { short: [0.2, 0.02, 0.25, 1.2], long: [0.4, 0.04, 0.5, 1.8] },
    batch: { short: [0.1, 0.01, 0.125, 0.6], long: [0.2, 0.02, 0.25, 0.9] },
    flex: { short: [0.1, 0.01, 0.125, 0.6], long: [0.2, 0.02, 0.25, 0.9] },
    fast: { short: [0.4, 0.04, 0.5, 2.4], long: [0.8, 0.08, 1, 3.6] },
  },
  "gpt-5.5": {
    standard: { short: [5, 0.5, null, 30], long: [10, 1, null, 45] },
    batch: { short: [2.5, 0.25, null, 15], long: [5, 0.5, null, 22.5] },
    flex: { short: [2.5, 0.25, null, 15], long: [5, 0.5, null, 22.5] },
    fast: { short: [12.5, 1.25, null, 75] },
  },
  "gpt-5.4": {
    standard: { short: [2.5, 0.25, null, 15], long: [5, 0.5, null, 22.5] },
    batch: { short: [1.25, 0.13, null, 7.5], long: [2.5, 0.25, null, 11.25] },
    flex: { short: [1.25, 0.13, null, 7.5], long: [2.5, 0.25, null, 11.25] },
    fast: { short: [5, 0.5, null, 30] },
  },
  "gpt-5.4-mini": {
    standard: { short: [0.75, 0.075, null, 4.5] },
    batch: { short: [0.375, 0.0375, null, 2.25] },
    flex: { short: [0.375, 0.0375, null, 2.25] },
    fast: { short: [1.5, 0.15, null, 9] },
  },
  "gpt-5.3-codex": {
    standard: { short: [1.75, 0.175, null, 14] },
    fast: { short: [3.5, 0.35, null, 28] },
  },
  "gpt-5.2": {
    standard: { short: [1.75, 0.175, null, 14] },
    batch: { short: [0.875, 0.0875, null, 7] },
    flex: { short: [0.875, 0.0875, null, 7] },
    fast: { short: [3.5, 0.35, null, 28] },
  },
};

/** GPT-6.2 的 Ultrafast 自 2027-03-01（太平洋时间）起改为标准价 6 倍。 */
export const ULTRAFAST_PRICE_CHANGES: Readonly<Record<string, { fromUnixMs: number; price: TierPrice }>> = {
  "gpt-6.2-astra": {
    fromUnixMs: Date.UTC(2027, 2, 1, 8),
    price: { short: [48, 2.4, 60, 240], long: [96, 4.8, 120, 360] },
  },
  "gpt-6.2-sol": {
    fromUnixMs: Date.UTC(2027, 2, 1, 8),
    price: { short: [12, 0.6, 15, 60], long: [24, 1.2, 30, 90] },
  },
};

/** ChatGPT 登录下的自动审核免费且不计入套餐额度（ChatGPT Rate Card）。 */
const FREE_MODELS = new Set(["codex-auto-review"]);

export type QuotaUsageGroup = {
  model: string;
  serviceTier: string | null;
  requestedServiceTier: string | null;
  longContext: boolean;
  publicApi: boolean;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  missingUsage: number;
};
export type RecordingHealth = {
  enabled?: boolean;
  active?: boolean;
  sampleRatePerMillion?: number;
  droppedFull?: number;
  droppedClosed?: number;
  writeDropped?: number;
  writeFailures?: number;
  observerPanics?: number;
  writerPanics?: number;
  shutdownTimeouts?: number;
};
export type QuotaUsageResult = {
  queryable: boolean;
  reason?: string | null;
  groups: QuotaUsageGroup[];
  totalCalls: number;
  recordingHealth?: RecordingHealth;
  nativeCalls?: number;
  nativePartial?: boolean;
};
export type NativeOverview = { groups: QuotaUsageGroup[]; unassignedGroups: QuotaUsageGroup[]; partial: boolean };
export type WindowUsageSummary = {
  calls: number;
  tokens: number;
  costUsd: number;
  unpricedCalls: number;
  missingUsageCalls: number;
};
export type QuotaWindow = { usedPercent: number; windowMinutes: number; resetsAt?: number };

const count = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

export function normalizePriceModel(model: string): string {
  const key = model.trim().toLowerCase();
  // 官方账号线路的请求模型带「线路/模型」前缀，计价只看最后一段。
  const base = key.slice(key.lastIndexOf("/") + 1);
  const id = base.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return id === "gpt-5.6" ? "gpt-5.6-sol" : id;
}

function normalizeTier(value: string | null): PricingTier | null | undefined {
  const tier = value?.trim().toLowerCase() || "";
  if (!tier) return undefined;
  switch (tier) {
    case "default": case "standard": case "auto": return "standard";
    case "priority": case "fast": return "fast";
    case "ultrafast": return "ultrafast";
    case "flex": return "flex";
    case "batch": return "batch";
    default: return null;
  }
}

/**
 * 实际计费档位。公开 API（含官方直连）回显实际处理档位，官方直连还会在发送前删除请求档位；
 * ChatGPT 后端对 Fast 请求仍回显 default，只能以发出的请求档位为准。都没有记录时按标准档。
 * 返回 null 表示记录了无法识别的档位。
 */
export function billingTier(group: Pick<QuotaUsageGroup, "serviceTier" | "requestedServiceTier" | "publicApi">) {
  const response = normalizeTier(group.serviceTier);
  const requested = normalizeTier(group.requestedServiceTier);
  const tier = group.publicApi ? response : requested !== undefined ? requested : response;
  return tier === undefined ? "standard" : tier;
}

function tierPrice(model: string, tier: PricingTier, atUnixMs: number): TierPrice | undefined {
  const change = tier === "ultrafast" ? ULTRAFAST_PRICE_CHANGES[model] : undefined;
  if (change && atUnixMs >= change.fromUnixMs) return change.price;
  return MODEL_PRICES[model]?.[tier];
}

/** 单个分组的估算费用（USD）；没有已核对价格时返回 null。 */
export function groupCostUsd(group: QuotaUsageGroup, atUnixMs: number, snapshot?: PriceSnapshot | null): number | null {
  const model = normalizePriceModel(group.model);
  if (FREE_MODELS.has(model)) return 0;
  const prices = Object.prototype.hasOwnProperty.call(MODEL_PRICES, model) ? MODEL_PRICES[model] : undefined;
  const tier = billingTier(group);
  if (!tier) return null;
  // models.dev 只更新标准价。不能把它乘以一个系数推算未知档位或长上下文价。
  const synced = tier === "standard" && snapshot && Object.prototype.hasOwnProperty.call(snapshot.models, model)
    ? snapshot.models[model] : undefined;
  const builtin = prices && tierPrice(model, tier, atUnixMs);
  const price = synced ?? builtin;
  if (!price) return null;
  // 长上下文阈值属于模型：模型区分长上下文而该档位未公布长上下文价时不计价。
  const modelHasLong = price.long || (prices && Object.values(prices).some((entry) => entry?.long));
  const rates = group.longContext && modelHasLong ? price.long ?? builtin?.long : price.short;
  if (!rates) return null;
  const [inputRate, cachedRate, writeRate, outputRate] = rates;
  const input = count(group.inputTokens);
  const cached = Math.min(input, count(group.cachedInputTokens));
  const writes = Math.min(input - cached, count(group.cacheCreationInputTokens));
  const uncached = input - cached - writes;
  return (uncached * inputRate + cached * (cachedRate ?? inputRate)
    + writes * (writeRate ?? inputRate) + count(group.outputTokens) * outputRate) / 1_000_000;
}

export function summarizeWindowUsage(groups: readonly QuotaUsageGroup[], atUnixMs: number, snapshot?: PriceSnapshot | null): WindowUsageSummary {
  const summary: WindowUsageSummary = { calls: 0, tokens: 0, costUsd: 0, unpricedCalls: 0, missingUsageCalls: 0 };
  for (const group of groups) {
    summary.calls += count(group.calls);
    summary.tokens += count(group.totalTokens);
    summary.missingUsageCalls += count(group.missingUsage);
    // 没有任何用量的分组（如失败请求）不影响费用，也不算未计价。
    if (count(group.inputTokens) + count(group.outputTokens) === 0) {
      if (count(group.totalTokens) > 0) summary.unpricedCalls += count(group.calls);
      continue;
    }
    const cost = groupCostUsd(group, atUnixMs, snapshot);
    if (cost == null) summary.unpricedCalls += count(group.calls);
    else summary.costUsd += cost;
  }
  return summary;
}

export function emptyWindowUsage(): WindowUsageSummary {
  return { calls: 0, tokens: 0, costUsd: 0, unpricedCalls: 0, missingUsageCalls: 0 };
}

/** 请求日志关闭、采样或丢弃过记录时，统计结果可能偏低。 */
export function recordingIncomplete(health: RecordingHealth | null | undefined): boolean {
  if (!health) return false;
  return health.enabled === false || health.active === false
    || (health.sampleRatePerMillion ?? 1_000_000) < 1_000_000
    || [health.droppedFull, health.droppedClosed, health.writeDropped, health.writeFailures,
      health.observerPanics, health.writerPanics, health.shutdownTimeouts].some((value) => count(value) > 0);
}

/**
 * 当前额度窗口对应的本地查询范围：窗口从重置时间往前推一个窗口长度开始。
 * 缺少重置时间或已过重置时间（额度数据待刷新）时返回 null，窗口尚未开始时返回 "empty"。
 */
export function quotaWindowRange(window: QuotaWindow, nowUnixMs: number) {
  const end = Number(window.resetsAt) * 1000;
  const minutes = Number(window.windowMinutes);
  if (!Number.isFinite(end) || end <= nowUnixMs || !Number.isFinite(minutes) || minutes <= 0) return null;
  const fromUnixMs = Math.max(0, Math.floor(end - minutes * 60_000));
  const toUnixMs = Math.floor(nowUnixMs);
  if (fromUnixMs >= toUnixMs) return "empty" as const;
  return { fromUnixMs, toUnixMs };
}

export function windowUsageKey(accountId: string, windowMinutes: number) {
  return `${accountId}|${windowMinutes}`;
}

export function formatUsd(value: number) {
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

export function formatWindowTokens(summary: WindowUsageSummary, incomplete: boolean) {
  const prefix = incomplete || summary.missingUsageCalls > 0 ? "≥" : "";
  return prefix + formatCompactUsageNumber(summary.tokens);
}

export function formatWindowCost(summary: WindowUsageSummary, incomplete: boolean) {
  if (summary.costUsd === 0 && (summary.unpricedCalls > 0 || summary.missingUsageCalls > 0)) return "未计价";
  const prefix = incomplete || summary.unpricedCalls > 0 || summary.missingUsageCalls > 0 ? "≥" : "";
  return prefix + formatUsd(summary.costUsd);
}

export function windowUsageTitle(summary: WindowUsageSummary, incomplete: boolean, nativeCalls = 0, syncedAt?: number) {
  const priceSource = syncedAt ? `models.dev 标准价（${new Date(syncedAt).toLocaleString("zh-CN")} 同步），其余使用内置分档价`
    : `内置 OpenAI API 分档价（${API_PRICING_CHECKED}）`;
  const lines = [
    `本窗口本地记录 ${summary.calls.toLocaleString("en-US")} 次请求，共 ${summary.tokens.toLocaleString("en-US")} token`,
    `Codey 路由 ${Math.max(0, summary.calls - nativeCalls)} 次，原生会话补充 ${nativeCalls} 次`,
    `${formatWindowCost(summary, incomplete) === "未计价" ? "未计价" : `估算费用 $${summary.costUsd.toFixed(4)}`}，${priceSource}`,
    `输入超过 ${LONG_CONTEXT_NOTE} 用长上下文价，仅供参考，不等于订阅额度的实际消耗`,
  ];
  if (nativeCalls > 0) lines.push("原生会话未注明速度档位时按标准价估算。");
  if (summary.unpricedCalls > 0) lines.push(`${summary.unpricedCalls} 次请求缺少模型单价、档位价格或用量明细，未计入费用`);
  if (summary.missingUsageCalls > 0) lines.push(`${summary.missingUsageCalls} 次请求未记录用量`);
  if (incomplete) lines.push("请求日志或原生会话记录不完整，数字可能偏低");
  return lines.join("\n");
}
