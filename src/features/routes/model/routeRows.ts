import type { Config, OfficialAccount, Profile } from "../../../App.types";
import { modelKey } from "../../../modelIds";
import { enabledModelsForRoute, globalDefaultForRoute, routeProviderId, sortRoutesByEnabled } from "../../../modelRoutes";
import { prefixedRouteName, routeDisplayPrefix } from "../../../routeShortNames";
import {
  accountLabel,
  avatarHue,
  displayEmail,
  displayUrl,
  formatPlan,
  formatRouteAddress,
  isPluginTransportRoute,
  planTagClass,
  quotaTone,
  remainingLabel,
  remainingPercent,
  routeLabel,
  routePluginOwner,
  routeProtocolLabel,
  windowCode,
  type QuotaTone,
} from "./formatters";
import { invalidCredentialText, resolveRouteStatus, statusNeedsAttention, type RouteStatus } from "./routeStatus";
import type { AccountUsageSnapshot, FailoverBrief, QuotaWindowSnapshot, RouteStats } from "./types";

export type RouteKind = "official" | "custom" | "plugin" | "invalid";
export type RouteFilter = "all" | "official" | "custom" | "plugin" | "attention";

export type RouteQuotaWindow = {
  code: string;
  windowMinutes: number;
  remaining: number;
  remainingLabel: string;
  tone: QuotaTone;
  resetsAt?: number;
};

export type RouteModel = { id: string; displayName: string };

/** 官方额度在列表行里的呈现：有窗口时画细条，其余情况给出一句原因。 */
export type RouteQuota =
  | { state: "ok"; windows: RouteQuotaWindow[]; stale: boolean }
  | { state: "loading" }
  | { state: "empty" }
  | { state: "error"; message: string };

export type RouteRow = {
  /** 线路 ID；已失效账号没有线路，用 `account:<账号 ID>`。 */
  id: string;
  kind: RouteKind;
  profile: Profile | null;
  providerId: string;
  account: OfficialAccount | null;
  enabled: boolean;
  /** 头像里的短名称。 */
  shortName: string;
  hue: number;
  title: string;
  /** 控件的无障碍标签用名；线路名为空时回退到短名称。 */
  label: string;
  subtitle: string;
  subtitleTitle: string;
  planLabel: string;
  planClass: string;
  isLoginAccount: boolean;
  defaultModel: string;
  models: RouteModel[];
  status: RouteStatus;
  needsAttention: boolean;
  quota: RouteQuota | null;
  stats: RouteStats | null;
  pluginId: string;
  pluginTransport: boolean;
  searchText: string;
};

export type RouteRowsInput = {
  config: Config;
  /** 已按可见性过滤的线路，保持配置里的顺序。 */
  profiles: readonly Profile[];
  /** null 表示账号列表尚未读到。 */
  accounts: readonly OfficialAccount[] | null;
  usages: Readonly<Record<string, AccountUsageSnapshot | null | undefined>>;
  failover: FailoverBrief;
  /** 按 providerId 索引的近 24 小时统计；null 表示没有可用统计。 */
  stats: Readonly<Record<string, RouteStats>> | null;
  officialCatalog: readonly string[];
  officialDisplayNames: ReadonlyMap<string, string>;
  maskSensitive: boolean;
  nowMs?: number;
};

export const INVALID_ACCOUNT_ROW_PREFIX = "account:";

/**
 * 本地路由开启时参与列表的线路：默认登录缺失时隐藏不带存储账号的官方线路，
 * 已停用的线路始终保留，便于重新启用。
 */
export function visibleRouteProfiles(
  config: Pick<Config, "profiles">,
  officialAccountAvailable: boolean,
  pendingToggle?: { id: string; enabled: boolean } | null,
) {
  return config.profiles
    .filter((profile) =>
      profile.enabled === false ||
      profile.authMode !== "officialAccount" ||
      officialAccountAvailable ||
      // 存储账号的官方线路自带凭据，默认登录缺失时仍由本地路由提供服务。
      Boolean(profile.officialAccountId))
    .map((profile) => pendingToggle && profile.id === pendingToggle.id
      ? { ...profile, enabled: pendingToggle.enabled }
      : profile);
}

function quotaWindows(usage: AccountUsageSnapshot): RouteQuotaWindow[] {
  return [usage.primary, usage.secondary]
    .filter((window): window is QuotaWindowSnapshot => Boolean(window))
    .map((window) => {
      const remaining = remainingPercent(window.usedPercent);
      return {
        code: windowCode(window.windowMinutes),
        windowMinutes: window.windowMinutes,
        remaining,
        remainingLabel: remainingLabel(remaining),
        tone: quotaTone(remaining),
        resetsAt: window.resetsAt,
      };
    });
}

function routeQuota(account: OfficialAccount | null, usage: AccountUsageSnapshot | null | undefined): RouteQuota | null {
  if (!account) return null;
  if (!usage) return { state: "loading" };
  if (usage.status !== "ok") return { state: "error", message: usage.message || "额度暂不可用" };
  const windows = quotaWindows(usage);
  return windows.length > 0 ? { state: "ok", windows, stale: usage.stale === true } : { state: "empty" };
}

function statsFor(stats: RouteRowsInput["stats"], providerId: string) {
  if (!stats) return null;
  return Object.prototype.hasOwnProperty.call(stats, providerId) ? stats[providerId] : null;
}

/**
 * 把线路配置、官方账号、额度、冷却与 24 小时统计合并成列表行。
 * 行的顺序是：已启用线路（配置顺序）、已失效账号、已停用线路。
 */
export function buildRouteRows(input: RouteRowsInput): RouteRow[] {
  const { config, accounts, usages, failover, stats, officialCatalog, officialDisplayNames, maskSensitive, nowMs } = input;
  const accountList = accounts ?? [];
  const accountsById = new Map(accountList.map((account) => [account.id, account]));
  const defaultAccount = accountList.find((account) => account.isDefault) ?? null;
  const cooldownFor = (accountId: string) =>
    failover.mode !== "off" && Object.prototype.hasOwnProperty.call(failover.groups, accountId)
      ? failover.groups[accountId]
      : null;
  const routedAccountIds = new Set<string>();
  const rows: RouteRow[] = [];

  for (const profile of sortRoutesByEnabled(input.profiles)) {
    const official = profile.authMode === "officialAccount";
    const pluginId = routePluginOwner(profile);
    const kind: RouteKind = official ? "official" : pluginId ? "plugin" : "custom";
    const providerId = routeProviderId(profile);
    const account = official
      ? (profile.officialAccountId ? accountsById.get(profile.officialAccountId) ?? null : defaultAccount)
      : null;
    if (account) routedAccountIds.add(account.id);
    const usage = account ? usages[account.id] : null;
    const enabled = profile.enabled !== false;
    const modelIds = enabledModelsForRoute(config, profile, officialCatalog);
    const models = modelIds.map((id) => ({
      id,
      displayName: official ? officialDisplayNames.get(modelKey(id)) || id : id,
    }));
    const planType = (usage?.status === "ok" ? usage.planType : undefined) || account?.planType;
    const planLabel = official ? formatPlan(planType) : "";
    const email = displayEmail(account, maskSensitive);
    const address = profile.baseUrl ? displayUrl(profile.baseUrl, maskSensitive) : "待填写 URL";
    const subtitle = official
      ? email || "官方账号登录"
      : pluginId
        ? `插件 ${pluginId} 托管`
        : formatRouteAddress(profile.baseUrl, maskSensitive);
    const status = resolveRouteStatus({
      enabled,
      account,
      usage,
      cooldown: account ? cooldownFor(account.id) : null,
      nowMs,
    });
    rows.push({
      id: profile.id,
      kind,
      profile,
      providerId,
      account,
      enabled,
      shortName: routeDisplayPrefix(profile) || "?",
      hue: avatarHue(kind, profile.id),
      title: profile.name.trim() || routeDisplayPrefix(profile) || "未命名线路",
      label: routeLabel(profile),
      subtitle,
      subtitleTitle: official ? (email ? `官方账号登录 · ${email}` : "官方账号登录") : pluginId ? `${subtitle} · ${address}` : address,
      planLabel,
      planClass: planTagClass(planType),
      isLoginAccount: Boolean(account?.isDefault),
      defaultModel: enabled ? globalDefaultForRoute(config, profile, modelIds) : "",
      models,
      status,
      needsAttention: statusNeedsAttention(status),
      quota: official ? routeQuota(account, usage) : null,
      stats: statsFor(stats, providerId),
      pluginId,
      pluginTransport: isPluginTransportRoute(profile),
      searchText: [
        prefixedRouteName(profile),
        profile.name,
        profile.shortName,
        official ? account?.email ?? "" : profile.baseUrl,
        official ? planLabel : routeProtocolLabel(profile.upstreamProtocol),
        pluginId,
        ...modelIds,
        ...(official ? models.map((model) => model.displayName) : []),
      ].join(" ").toLowerCase(),
    });
  }

  // 失效账号的线路已被后端从配置里移除，仍要在同一张列表里给出重新登录的入口。
  const invalidRows: RouteRow[] = [];
  for (const account of accountList) {
    if (!account.invalid || routedAccountIds.has(account.id)) continue;
    const usage = usages[account.id];
    const status = resolveRouteStatus({ enabled: true, account, usage, cooldown: null, nowMs });
    const label = accountLabel(account, maskSensitive);
    const planLabel = formatPlan(account.planType);
    const reason = invalidCredentialText(account, usage);
    invalidRows.push({
      id: `${INVALID_ACCOUNT_ROW_PREFIX}${account.id}`,
      kind: "invalid",
      profile: null,
      providerId: "",
      account,
      enabled: true,
      shortName: "!",
      hue: avatarHue("invalid", account.id),
      title: label,
      label,
      subtitle: reason,
      subtitleTitle: reason,
      planLabel,
      planClass: planTagClass(account.planType),
      isLoginAccount: account.isDefault,
      defaultModel: "",
      models: [],
      status,
      needsAttention: true,
      quota: null,
      stats: null,
      pluginId: "",
      pluginTransport: false,
      searchText: [account.email ?? "", account.routeName ?? "", account.routeShortName ?? "", account.accountId ?? "", planLabel]
        .join(" ").toLowerCase(),
    });
  }
  const firstDisabled = rows.findIndex((row) => !row.enabled);
  if (firstDisabled < 0) rows.push(...invalidRows);
  else rows.splice(firstDisabled, 0, ...invalidRows);
  return rows;
}

export function matchesRouteFilter(row: RouteRow, filter: RouteFilter) {
  if (filter === "official") return row.kind === "official" || row.kind === "invalid";
  if (filter === "custom") return row.kind === "custom";
  if (filter === "plugin") return row.kind === "plugin";
  if (filter === "attention") return row.needsAttention;
  return true;
}

export function filterRouteRows(rows: readonly RouteRow[], query: string, filter: RouteFilter) {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => matchesRouteFilter(row, filter) && (!needle || row.searchText.includes(needle)));
}

export function countRouteRows(rows: readonly RouteRow[]): Record<RouteFilter, number> {
  const counts: Record<RouteFilter, number> = { all: rows.length, official: 0, custom: 0, plugin: 0, attention: 0 };
  for (const row of rows) {
    if (row.kind === "official" || row.kind === "invalid") counts.official += 1;
    else if (row.kind === "custom") counts.custom += 1;
    else counts.plugin += 1;
    if (row.needsAttention) counts.attention += 1;
  }
  return counts;
}

/** 页头与工具条里的线路数、模型数：只统计真实线路里已启用的部分。 */
export function summarizeRouteRows(rows: readonly RouteRow[]) {
  const routes = rows.filter((row) => row.profile !== null);
  return {
    routeCount: routes.length,
    modelCount: routes.reduce((total, row) => total + (row.enabled ? row.models.length : 0), 0),
  };
}

/** 全局默认模型所在的线路与模型；没有任何线路命中时返回 null。 */
export function findDefaultSelection(rows: readonly RouteRow[]) {
  for (const row of rows) {
    if (!row.profile || !row.defaultModel) continue;
    const model = row.models.find((candidate) => modelKey(candidate.id) === modelKey(row.defaultModel));
    return { row, model: model ?? { id: row.defaultModel, displayName: row.defaultModel } };
  }
  return null;
}
