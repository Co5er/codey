import type {
  AccountCooldownGroup,
  OfficialAccountCooldownEntry,
  OfficialAccountFailoverMode,
  OfficialAccountRecentlyClearedEntry,
} from "../../../officialAccountCooldown";
import type { QuotaUsageGroup, WindowUsageSummary } from "../../../officialAccountWindowUsage";
import type { Subscription } from "./formatters";

export type QuotaWindowSnapshot = { usedPercent: number; windowMinutes: number; resetsAt?: number };

/** 官方额度接口的一次读取结果；status 不是 ok 时 message 说明原因。 */
export type AccountUsageSnapshot = {
  authGeneration?: number;
  subscription?: Subscription | "loading";
  status: string;
  message?: string;
  reason?: string;
  fetchedAt?: number;
  stale?: boolean;
  /** 官方额度接口随额度一起返回的当前套餐，比账号记录里添加账号时的快照新。 */
  planType?: string;
  subscriptionActiveUntil?: number;
  primary?: QuotaWindowSnapshot | null;
  secondary?: QuotaWindowSnapshot | null;
  resetCredits?: { availableCount?: number; nextExpiresAt?: number; expiresAt?: number[] } | null;
};

/** 缓存分组以便异步更新单价时重算，不重复请求官方额度或扫描会话。 */
export type WindowUsageState =
  | { status: "loading" }
  | {
      status: "ok";
      summary: WindowUsageSummary;
      incomplete: boolean;
      nativeCalls?: number;
      groups?: QuotaUsageGroup[];
      at?: number;
      syncedAt?: number;
    }
  | { status: "unavailable"; message: string };

export type CooldownState = {
  mode: OfficialAccountFailoverMode;
  cooldowns: OfficialAccountCooldownEntry[];
  recentlyCleared: OfficialAccountRecentlyClearedEntry[];
  disabledAccountIds: string[];
  syncedNowSeconds: number;
  syncedAtMs: number;
};

/** 线路列表判断状态所需的冷却摘要。 */
export type FailoverBrief = {
  mode: OfficialAccountFailoverMode;
  groups: Readonly<Record<string, AccountCooldownGroup>>;
  disabledAccountIds: readonly string[];
};

/** 近 24 小时请求统计；数值都来自本地请求日志。 */
export type RouteStats = {
  total: number;
  succeeded: number;
  successRate: number | null;
  avgTtftMs: number | null;
};
