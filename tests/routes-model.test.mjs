import assert from "node:assert/strict";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { account, config, officialRoute, pluginRoute, route } from "./helpers/routes-harness.mjs";

const load = (name) => loadTypeScriptModule(new URL(`../src/features/routes/model/${name}.ts`, import.meta.url));
const [formatters, routeStatus, routeRows, coverage, modelWrites, routeDraft, modelRows] = await Promise.all(
  ["formatters", "routeStatus", "routeRows", "coverageMatrix", "modelWrites", "routeDraft", "modelRows"].map(load),
);

const NOW = new Date(2026, 11, 30, 10, 0, 0).getTime();
const nowSeconds = NOW / 1000;
const okUsage = (overrides = {}) => ({
  status: "ok",
  fetchedAt: nowSeconds,
  primary: { usedPercent: 28, windowMinutes: 300, resetsAt: nowSeconds + 3 * 3600 },
  secondary: { usedPercent: 60, windowMinutes: 10080, resetsAt: nowSeconds + 2 * 86400 },
  ...overrides,
});
const cooldownGroup = (until, { kind = "quota_exhausted", recheck = false } = {}) => {
  const time = { until, recheck, entries: [{ kind, until }] };
  return { visible: [time], hidden: [], all: [time], hiddenCount: 0 };
};
const NO_FAILOVER = { mode: "off", groups: {}, disabledAccountIds: [] };

/* ---------- formatters ---------- */

test("套餐名、Pro 别名与徽标类统一从 formatters 取", () => {
  const { formatPlan, isProPlan, planTagClass } = formatters;
  for (const [value, expected] of [
    ["prolite", "Pro 100"], ["pro", "Pro 200"], ["promax", "Pro 500"],
    [" PROLITE ", "Pro 100"], [" Pro ", "Pro 200"], [" PROMAX ", "Pro 500"],
    ["pro100", "Pro 100"], ["pro200", "Pro 200"], ["pro500", "Pro 500"],
    [" Pro $100 ", "Pro 100"], ["pro_200", "Pro 200"], ["PRO-500", "Pro 500"],
  ]) {
    assert.equal(formatPlan(value), expected, value);
    assert.equal(isProPlan(value), true, value);
    assert.equal(planTagClass(value), `rt-plan is-pro is-pro-${expected.slice(4)}`, value);
  }
  for (const [value, expected, tone] of [
    ["free", "Free", "default"], [" PLUS ", "Plus", "plus"],
    ["team", "Team", "team"], ["business", "Business", "team"],
    ["enterprise", "Enterprise", "team"], ["edu", "Edu", "default"],
    [undefined, "", "default"], ["", "", "default"], ["  ", "", "default"],
    ["business_prolite", "business_prolite", "default"],
    ["pro500_extra", "pro500_extra", "default"], ["pro50", "pro50", "default"],
    ["pro5x", "pro5x", "default"], ["pro20x", "pro20x", "default"],
    [" FuturePlan ", "FuturePlan", "default"],
    // 套餐名来自上游：不能命中对象原型上的属性。
    ["constructor", "constructor", "default"], ["__proto__", "__proto__", "default"],
  ]) {
    assert.equal(formatPlan(value), expected, String(value));
    assert.equal(isProPlan(value), false, String(value));
    assert.equal(planTagClass(value), `rt-plan is-${tone}`, String(value));
  }
});

test("额度窗口代码、剩余百分比与色调", () => {
  const { windowCode, windowLabel, remainingPercent, remainingLabel, quotaTone } = formatters;
  assert.deepEqual([300, 10080, 43200, 2880, 120, 45].map(windowCode), ["5H", "7D", "30D", "2D", "2H", "45M"]);
  assert.deepEqual([300, 10080, 2880, 120, 45].map(windowLabel), ["5 小时", "每周", "2 天", "2 小时", "45 分钟"]);
  assert.equal(remainingPercent(28), 72);
  assert.equal(remainingPercent(140), 0);
  assert.equal(remainingPercent(-5), 100);
  assert.equal(remainingPercent(Number.NaN), 0);
  assert.equal(remainingLabel(0.4), "<1%");
  assert.equal(remainingLabel(0), "0%");
  assert.equal(remainingLabel(71.6), "72%");
  assert.deepEqual([100, 31, 30, 11, 10, 0].map(quotaTone), ["normal", "normal", "warning", "warning", "danger", "danger"]);
});

test("冷却剩余时间只保留最大的两级单位", () => {
  const { formatCountdown } = formatters;
  assert.equal(formatCountdown(2 * 86400 + 5 * 3600 + 30), "2天5小时");
  assert.equal(formatCountdown(86400), "1天");
  assert.equal(formatCountdown(3 * 3600 + 12 * 60 + 5), "3小时12分");
  assert.equal(formatCountdown(3600), "1小时");
  assert.equal(formatCountdown(25 * 60 + 40), "25分钟");
  assert.equal(formatCountdown(44.2), "45秒");
  assert.equal(formatCountdown(0), "即将恢复");
  assert.equal(formatCountdown(Number.NaN), "即将恢复");
});

test("24 小时统计的数字格式：没有数据时一律显示占位，不编造 0", () => {
  const { formatRequestCount, formatSuccessRate, formatLatency } = formatters;
  assert.equal(formatRequestCount(1204), "1,204");
  assert.equal(formatRequestCount(null), "—");
  assert.equal(formatSuccessRate(98.14), "98.1%");
  assert.equal(formatSuccessRate(100), "100%");
  assert.equal(formatSuccessRate(0), "0%");
  assert.equal(formatSuccessRate(null), "—");
  assert.equal(formatLatency(1240), "1.24 秒");
  assert.equal(formatLatency(430.4), "430 毫秒");
  assert.equal(formatLatency(null), "—");
  assert.equal(formatLatency(-1), "—");
});

test("重置时间、更新时间与模型设置摘要", () => {
  const { formatResetTime, formatFetchedAgo, formatContextWindow, formatEffortRange } = formatters;
  const reset = formatResetTime(nowSeconds + 3 * 3600 + 600, NOW);
  assert.equal(reset.relative, "3 小时后");
  assert.equal(reset.compact, "今天 13:10");
  assert.equal(formatResetTime(nowSeconds + 3 * 86400, NOW).relative, "3 天后");
  assert.equal(formatResetTime(nowSeconds - 5, NOW).relative, "即将重置");
  assert.equal(formatResetTime(undefined, NOW), null);
  assert.equal(formatFetchedAgo(nowSeconds - 20, NOW), "刚刚更新");
  assert.equal(formatFetchedAgo(nowSeconds - 600, NOW), "10 分钟前更新");
  assert.equal(formatFetchedAgo(undefined, NOW), "");
  assert.equal(formatContextWindow({ contextWindowTokens: 1_000_000 }), "1000K");
  assert.equal(formatContextWindow(undefined), "");
  const levels = (...names) => names.map((level) => ({ level, value: level }));
  assert.equal(formatEffortRange(levels("low", "medium", "high")), "low–high");
  assert.equal(formatEffortRange(levels("high", "low")), "low / high");
  assert.equal(formatEffortRange(levels("xhigh")), "xhigh");
  assert.equal(formatEffortRange([]), "");
});

test("线路标签、地址与头像色相", () => {
  const { routeLabel, formatRouteAddress, avatarHue, accountLabel, routePluginOwner, isPluginTransportRoute } = formatters;
  assert.equal(routeLabel(route()), "线路 A");
  assert.equal(routeLabel(route({ name: "  ", shortName: "主" })), "主");
  assert.equal(formatRouteAddress("https://api.example.com/v1", false), "api.example.com");
  assert.doesNotMatch(formatRouteAddress("https://api.example.com/v1", true), /api\.example/);
  assert.equal(formatRouteAddress("  ", false), "待填写 URL");
  assert.equal(avatarHue("official", "x"), avatarHue("official", "y"));
  assert.equal(avatarHue("custom", "route-a"), avatarHue("custom", "route-a"), "同一线路的色相不随渲染变化");
  assert.notEqual(avatarHue("official", "x"), avatarHue("invalid", "x"));
  assert.equal(accountLabel(account({ email: "user@example.com" })), "user@example.com");
  // 脱敏保留开头两位与域名，足以辨认是哪个账号。
  assert.equal(accountLabel(account({ email: "user@example.com" }), true), "us••@example.com");
  assert.equal(accountLabel(account({ email: undefined, accountId: "acct-1" })), "acct-1");
  assert.equal(routePluginOwner(pluginRoute()), "dev.example.gateway");
  assert.equal(routePluginOwner(route()), "");
  assert.equal(isPluginTransportRoute(pluginRoute()), false);
  assert.equal(isPluginTransportRoute(pluginRoute({
    pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, transport: { accountEmail: "a@example.com" } },
  })), true);
});

/* ---------- routeStatus ---------- */

test("一条线路只显示优先级最高的状态：凭据失效 > 已停用 > 冷却中 > 额度用尽 > 直连失效 > 正常", () => {
  const { resolveRouteStatus } = routeStatus;
  const everything = {
    enabled: false,
    account: account({ invalid: true, invalidReason: "凭据被撤销", siwcStatus: "invalid" }),
    usage: okUsage({ primary: { usedPercent: 100, windowMinutes: 300, resetsAt: nowSeconds + 3600 } }),
    cooldown: cooldownGroup(nowSeconds + 600),
    nowMs: NOW,
  };
  const all = resolveRouteStatus(everything);
  assert.equal(all.kind, "invalid");
  assert.equal(all.tone, "danger");
  assert.equal(all.label, "凭据失效");
  assert.equal(all.detail, "凭据被撤销");
  // 失效账号的直连状态不再单独提示，其余三项仍记入 issues。
  assert.deepEqual(all.issues.map((issue) => issue.kind), ["invalid", "disabled", "cooling", "exhausted"]);
  assert.equal(all.extraCount, 3);

  const valid = { ...everything, account: account({ siwcStatus: "invalid", siwcInvalidReason: "授权被撤销" }) };
  const disabled = resolveRouteStatus(valid);
  assert.deepEqual([disabled.kind, disabled.tone, disabled.label], ["disabled", "muted", "已停用"]);
  assert.equal(disabled.coolingUntil, undefined, "冷却被更高优先级的状态盖住时不带倒计时");

  const cooling = resolveRouteStatus({ ...valid, enabled: true });
  assert.deepEqual([cooling.kind, cooling.tone, cooling.label], ["cooling", "warning", "冷却中"]);
  assert.equal(cooling.coolingUntil, nowSeconds + 600);
  assert.equal(cooling.detail, "额度耗尽");
  assert.equal(cooling.extraCount, 2);

  const exhausted = resolveRouteStatus({ ...valid, enabled: true, cooldown: null });
  assert.deepEqual([exhausted.kind, exhausted.label], ["exhausted", "额度用尽"]);
  assert.match(exhausted.detail, /^5H 额度已用尽，1 小时后重置$/);

  const siwc = resolveRouteStatus({ ...valid, enabled: true, cooldown: null, usage: okUsage() });
  assert.deepEqual([siwc.kind, siwc.label, siwc.detail, siwc.extraCount], ["siwcInvalid", "直连失效", "授权被撤销", 0]);

  const ok = resolveRouteStatus({ enabled: true, account: account(), usage: okUsage(), cooldown: null, nowMs: NOW });
  assert.deepEqual([ok.kind, ok.tone, ok.label, ok.issues.length], ["ok", "success", "正常", 0]);
});

test("额度查询刚发现凭据被拒时，账号记录尚未标记失效也按失效显示", () => {
  const { resolveRouteStatus, isAccountCredentialInvalid, statusNeedsAttention } = routeStatus;
  const rejected = resolveRouteStatus({
    enabled: true, account: account(), cooldown: null,
    usage: { status: "error", reason: "official_account_credential_rejected", message: "401" },
  });
  assert.equal(rejected.kind, "invalid");
  assert.equal(rejected.detail, "官方已拒绝该账号的凭据，需要重新添加");
  assert.equal(isAccountCredentialInvalid(account(), { reason: "official_account_invalid" }), true);
  assert.equal(isAccountCredentialInvalid(account(), { reason: "rate_limited" }), false);
  assert.equal(isAccountCredentialInvalid(null, null), false);
  // 第三方线路没有账号：只有已停用与正常两种状态。
  const custom = resolveRouteStatus({ enabled: true, account: null, usage: null, cooldown: null });
  assert.equal(custom.kind, "ok");
  // 「需处理」不统计主动停用的线路。
  assert.deepEqual(
    ["invalid", "disabled", "cooling", "exhausted", "siwcInvalid", "ok"].map((kind) => statusNeedsAttention({ kind })),
    [true, false, true, true, true, false],
  );
});

test("到期后需要重新判断的冷却带上 recheck 标记", () => {
  const status = routeStatus.resolveRouteStatus({
    enabled: true, account: account(), usage: okUsage(),
    cooldown: cooldownGroup(nowSeconds + 60, { kind: "account_unavailable", recheck: true }),
  });
  assert.equal(status.coolingRecheck, true);
  assert.equal(status.detail, "套餐或余额不可用");
});

/* ---------- routeRows ---------- */

function rowsInput(overrides = {}) {
  const profiles = [
    officialRoute(),
    route({ id: "route-a", name: "线路 A", shortName: "主", sourceProviderId: "provider-a" }),
    pluginRoute(),
    route({ id: "route-off", name: "停用线路", shortName: "停", enabled: false, baseUrl: "https://off.example.com/v1" }),
  ];
  return {
    config: config(profiles, {
      defaultModel: "provider-a/model-b",
      selectedModelsByProvider: {
        "official-a": ["gpt-6-astra", "gpt-5.6-sol"],
        "provider-a": ["model-a", "model-b"],
        "plugin-route": ["gpt-5.6-sol"],
        "route-off": ["claude-opus"],
      },
    }),
    profiles,
    accounts: [account(), account({ id: "account-bad", email: "bad@example.com", isDefault: false, invalid: true, invalidReason: "已撤销" })],
    usages: { "account-a": okUsage({ planType: "pro" }) },
    failover: NO_FAILOVER,
    stats: { "provider-a": { total: 312, succeeded: 310, successRate: 99.4, avgTtftMs: 1240 } },
    officialCatalog: ["gpt-6-astra", "gpt-5.6-sol"],
    officialDisplayNames: new Map([["gpt-6-astra", "GPT-6-Astra"], ["gpt-5.6-sol", "GPT-5.6-Sol"]]),
    maskSensitive: false,
    nowMs: NOW,
    ...overrides,
  };
}

test("线路、官方账号、额度与 24 小时统计合并成同一张列表，失效账号也占一行", () => {
  const rows = routeRows.buildRouteRows(rowsInput());
  assert.deepEqual(rows.map((row) => [row.id, row.kind, row.enabled]), [
    ["official-a", "official", true],
    ["route-a", "custom", true],
    ["plugin-route", "plugin", true],
    // 失效账号排在已启用线路之后、已停用线路之前。
    ["account:account-bad", "invalid", true],
    ["route-off", "custom", false],
  ]);

  const [official, custom, plugin, invalid, off] = rows;
  assert.equal(official.title, "官方线路");
  assert.equal(official.shortName, "官1");
  assert.equal(official.subtitle, "a@example.com");
  assert.equal(official.account.id, "account-a");
  assert.equal(official.isLoginAccount, true);
  // 额度接口返回的当前套餐优先于账号记录里添加时的快照。
  assert.equal(official.planLabel, "Pro 200");
  assert.equal(official.planClass, "rt-plan is-pro is-pro-200");
  assert.deepEqual(official.quota.windows.map((window) => [window.code, window.remainingLabel, window.tone]), [
    ["5H", "72%", "normal"], ["7D", "40%", "normal"],
  ]);
  assert.deepEqual(official.models, [
    { id: "gpt-6-astra", displayName: "GPT-6-Astra" },
    { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" },
  ]);
  assert.equal(official.status.kind, "ok");

  assert.equal(custom.providerId, "provider-a");
  assert.equal(custom.subtitle, "a.example.com");
  assert.equal(custom.quota, null);
  assert.deepEqual(custom.stats, { total: 312, succeeded: 310, successRate: 99.4, avgTtftMs: 1240 });
  assert.equal(custom.defaultModel, "model-b", "全局默认模型落在这条线路上");
  assert.equal(official.defaultModel, "");

  assert.equal(plugin.pluginId, "dev.example.gateway");
  assert.equal(plugin.subtitle, "插件 dev.example.gateway 托管");
  assert.equal(plugin.stats, null, "没有请求记录的线路不带统计");

  assert.equal(invalid.profile, null);
  assert.equal(invalid.title, "bad@example.com");
  assert.equal(invalid.subtitle, "已撤销");
  assert.equal(invalid.status.kind, "invalid");
  assert.equal(invalid.needsAttention, true);

  assert.equal(off.status.kind, "disabled");
  assert.equal(off.defaultModel, "", "已停用的线路不承载默认模型");
  assert.equal(off.needsAttention, false);
});

test("冷却、额度用尽与读取状态直接体现在官方线路行上", () => {
  const cooling = routeRows.buildRouteRows(rowsInput({
    failover: { mode: "observe", groups: { "account-a": cooldownGroup(nowSeconds + 300) }, disabledAccountIds: [] },
  }))[0];
  assert.equal(cooling.status.kind, "cooling");
  assert.equal(cooling.needsAttention, true);
  // 冷却与换号关闭后，残留的冷却记录不再影响状态。
  const off = routeRows.buildRouteRows(rowsInput({
    failover: { mode: "off", groups: { "account-a": cooldownGroup(nowSeconds + 300) }, disabledAccountIds: [] },
  }))[0];
  assert.equal(off.status.kind, "ok");

  const loading = routeRows.buildRouteRows(rowsInput({ usages: {} }))[0];
  assert.deepEqual(loading.quota, { state: "loading" });
  const failed = routeRows.buildRouteRows(rowsInput({ usages: { "account-a": { status: "error", message: "官方接口超时" } } }))[0];
  assert.deepEqual(failed.quota, { state: "error", message: "官方接口超时" });
  const empty = routeRows.buildRouteRows(rowsInput({ usages: { "account-a": { status: "ok" } } }))[0];
  assert.deepEqual(empty.quota, { state: "empty" });
  const stale = routeRows.buildRouteRows(rowsInput({ usages: { "account-a": okUsage({ stale: true }) } }))[0];
  assert.equal(stale.quota.stale, true);
});

test("账号列表尚未读到时官方线路仍然成行，脱敏只影响显示", () => {
  const pending = routeRows.buildRouteRows(rowsInput({ accounts: null }));
  assert.deepEqual(pending.map((row) => row.id), ["official-a", "route-a", "plugin-route", "route-off"]);
  assert.equal(pending[0].account, null);
  assert.equal(pending[0].subtitle, "官方账号登录");
  assert.equal(pending[0].quota, null);

  const masked = routeRows.buildRouteRows(rowsInput({ maskSensitive: true }));
  assert.match(masked[0].subtitle, /^a•*@example\.com$|^•+@example\.com$/);
  assert.doesNotMatch(masked[1].subtitle, /a\.example\.com/);
  // 搜索仍按真实内容匹配。
  assert.equal(routeRows.filterRouteRows(masked, "a.example.com", "all").length, 1);
});

test("搜索、筛选与计数", () => {
  const rows = routeRows.buildRouteRows(rowsInput({
    failover: { mode: "switch", groups: { "account-a": cooldownGroup(nowSeconds + 300) }, disabledAccountIds: [] },
  }));
  const ids = (list) => list.map((row) => row.id);
  assert.deepEqual(routeRows.countRouteRows(rows), { all: 5, official: 2, custom: 2, plugin: 1, attention: 2 });
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "", "official")), ["official-a", "account:account-bad"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "", "custom")), ["route-a", "route-off"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "", "plugin")), ["plugin-route"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "", "attention")), ["official-a", "account:account-bad"]);
  // 模型名、显示名、邮箱、套餐、协议与插件 ID 都能搜到。
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "MODEL-B", "all")), ["route-a"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "gpt-6-astra", "all")), ["official-a"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "pro 200", "all")), ["official-a"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "dev.example", "all")), ["plugin-route"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "bad@", "official")), ["account:account-bad"]);
  assert.deepEqual(ids(routeRows.filterRouteRows(rows, "不存在", "all")), []);

  assert.deepEqual(routeRows.summarizeRouteRows(rows), { routeCount: 4, modelCount: 5 });
  const selection = routeRows.findDefaultSelection(rows);
  assert.deepEqual([selection.row.id, selection.model.id], ["route-a", "model-b"]);
  assert.equal(routeRows.findDefaultSelection(rows.filter((row) => row.id !== "route-a")), null);
});

test("默认登录缺失时隐藏不带存储账号的官方线路，启停保存期间先按目标状态显示", () => {
  const legacy = officialRoute({ id: "official-legacy", officialAccountId: undefined });
  const stored = officialRoute();
  const profiles = [legacy, stored, route(), officialRoute({ id: "official-off", officialAccountId: undefined, enabled: false })];
  const visible = (available, pending) => routeRows.visibleRouteProfiles({ profiles }, available, pending).map((profile) => profile.id);
  assert.deepEqual(visible(true), ["official-legacy", "official-a", "route-a", "official-off"]);
  // 存储账号的线路自带凭据；已停用的线路始终保留，便于重新启用。
  assert.deepEqual(visible(false), ["official-a", "route-a", "official-off"]);
  const pending = routeRows.visibleRouteProfiles({ profiles }, true, { id: "route-a", enabled: false });
  assert.equal(pending.find((profile) => profile.id === "route-a").enabled, false);
  assert.equal(profiles[2].enabled, true, "不改动传入的配置");
});

/* ---------- coverageMatrix ---------- */

function coverageFixture({ mode = "switch", disabledAccountIds = [] } = {}) {
  const profiles = [
    officialRoute(),
    officialRoute({ id: "official-b", shortName: "官2", officialAccountId: "account-b" }),
    officialRoute({ id: "official-c", shortName: "官3", officialAccountId: "account-c" }),
    route({ id: "route-a", sourceProviderId: "provider-a" }),
    route({ id: "route-off", shortName: "停", enabled: false }),
  ];
  const cfg = config(profiles, {
    defaultModel: "official-a/gpt-6-astra",
    selectedModelsByProvider: {
      "official-a": ["gpt-6-astra", "gpt-5.6-sol"],
      "official-b": ["gpt-6-astra"],
      "official-c": ["gpt-5.6-sol"],
      "provider-a": ["GPT-5.6-Sol", "local-coder"],
      "route-off": ["gpt-6-astra"],
    },
    upstreamModelsByProvider: {
      "official-b": ["gpt-6-astra", "gpt-5.6-sol"],
      "official-c": ["gpt-5.6-sol"],
      "provider-a": ["gpt-5.6-sol", "local-coder", "GPT-6-ASTRA"],
    },
  });
  const failover = { mode, groups: {}, disabledAccountIds };
  const officialCatalog = ["gpt-6-astra", "gpt-5.6-sol"];
  const officialDisplayNames = new Map([["gpt-6-astra", "GPT-6-Astra"], ["gpt-5.6-sol", "GPT-5.6-Sol"]]);
  const rows = routeRows.buildRouteRows({
    config: cfg, profiles,
    accounts: [account(), account({ id: "account-b", isDefault: false }), account({ id: "account-c", isDefault: false })],
    usages: {}, failover, stats: null, officialCatalog, officialDisplayNames, maskSensitive: false, nowMs: NOW,
  });
  return coverage.buildCoverageMatrix({ config: cfg, rows, failover, officialCatalog, officialDisplayNames });
}

test("覆盖矩阵：行是已启用的模型，格子区分默认、已启用、目录可用与不提供", () => {
  const matrix = coverageFixture();
  assert.deepEqual(matrix.columns.map((column) => column.routeId), ["official-a", "official-b", "official-c", "route-a", "route-off"]);
  // 全局默认置顶，其后按启用线路数从多到少。
  assert.deepEqual(matrix.models.map((model) => model.id), ["gpt-6-astra", "gpt-5.6-sol", "local-coder"]);
  const states = Object.fromEntries(matrix.models.map((model) => [model.id, model.cells.map((cell) => cell.state)]));
  assert.deepEqual(states["gpt-6-astra"], ["default", "enabled", "none", "available", "none"]);
  // 模型 ID 不区分大小写，同一模型在不同线路的拼写合并成一行。
  assert.deepEqual(states["gpt-5.6-sol"], ["enabled", "available", "enabled", "enabled", "none"]);
  assert.deepEqual(states["local-coder"], ["none", "none", "none", "enabled", "none"]);
  assert.equal(matrix.models[0].displayName, "GPT-6-Astra");
  assert.equal(matrix.models[0].isDefault, true);
  // 已停用的线路不贡献模型行，也不提供可启用的格子。
  assert.equal(matrix.models.some((model) => model.cells[4].state !== "none"), false);
  // 启用时按该线路目录里的拼写提交，而不是别的线路上的写法。
  assert.equal(matrix.models[1].cells[1].model, "gpt-5.6-sol");
  assert.equal(matrix.models[0].cells[3].model, "GPT-6-ASTRA");
  // 这条线路不提供的模型没有目录拼写可用，格子也不可点。
  assert.deepEqual(matrix.models[2].cells[0], { routeId: "official-a", state: "none", model: "local-coder" });
});

test("自动换号覆盖率只统计参与换号的官方线路", () => {
  const matrix = coverageFixture();
  assert.equal(matrix.failoverTotal, 3);
  assert.equal(matrix.failoverActive, true);
  const cover = Object.fromEntries(matrix.models.map((model) => [model.id, model.failover]));
  assert.deepEqual(cover["gpt-6-astra"], { covered: 2, total: 3 });
  assert.deepEqual(cover["gpt-5.6-sol"], { covered: 2, total: 3 });
  // 只有第三方线路提供的模型不参与换号。
  assert.equal(cover["local-coder"], null);
  assert.equal(matrix.gapCount, 2);

  // 排除一个账号后，分母与分子都不再计入它。
  const excluded = coverageFixture({ disabledAccountIds: ["account-c"] });
  assert.equal(excluded.failoverTotal, 2);
  assert.deepEqual(excluded.columns.map((column) => column.participating), [true, true, false, false, false]);
  assert.deepEqual(excluded.models.find((model) => model.id === "gpt-6-astra").failover, { covered: 2, total: 2 });
  assert.deepEqual(excluded.models.find((model) => model.id === "gpt-5.6-sol").failover, { covered: 1, total: 2 });
  assert.equal(excluded.gapCount, 1);

  // 换号策略未开启时仍给出覆盖率，但标明只是估算。
  assert.equal(coverageFixture({ mode: "observe" }).failoverActive, false);
});

/* ---------- modelWrites ---------- */

function writeConfig() {
  const profiles = [officialRoute(), route({ id: "route-a", sourceProviderId: "provider-a" })];
  return config(profiles, {
    settingsRevision: 7,
    selectedModelsByProvider: { "official-a": ["gpt-6-astra", "gpt-5.6-sol"], "provider-a": ["model-a", "Manual-Model"] },
    upstreamModelsByProvider: { "official-a": ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"], "provider-a": ["model-a", "model-b", "Manual-Model"] },
    manualThirdPartyModelsByProvider: { "provider-a": ["Manual-Model", "stale-manual"] },
    modelContextByProvider: {
      "provider-a": { "MODEL-A": { contextWindowTokens: 128_000 }, "gone-model": { contextWindowTokens: 64_000 } },
      "official-a": { "gpt-6-astra": { contextWindowTokens: 400_000 } },
    },
    modelReasoningEffortsByProvider: {
      "provider-a": { "model-b": [{ level: "high", value: "high" }], "gone-model": [{ level: "low", value: "low" }] },
    },
  });
}
const OFFICIAL_CATALOG = ["gpt-6-astra", "gpt-5.6-sol"];

test("离线改上下文预算：以已保存的目录为基准，只带上下文这一类设置", () => {
  const cfg = writeConfig();
  const write = modelWrites.buildRouteModelWrite(cfg, "route-a", {
    kind: "context", model: "model-a", policy: { contextWindowTokens: 1_000_000 },
  }, OFFICIAL_CATALOG);
  assert.equal(write.command, "save_selected_models");
  assert.deepEqual(write.args, {
    officialModels: [],
    thirdPartyModels: ["model-a", "Manual-Model"],
    // 手动添加的标记原样带回；已不在勾选里的不再提交。
    manualThirdPartyModels: ["Manual-Model"],
    deletedThirdPartyModels: [],
    routeId: "route-a",
    expectedRevision: 7,
    // 同一模型的旧条目按不区分大小写替换；目录里已不存在的条目一并剔除，否则后端会拒绝整次保存。
    modelContexts: { "model-a": { contextWindowTokens: 1_000_000 } },
  });
  assert.equal("reasoningEfforts" in write.args, false, "未传的思考强度由后端保持现状");
  assert.equal("modelUltrafast" in write.args, false);
  assert.equal("supportsAutoReview" in write.args, false);

  const reset = modelWrites.buildRouteModelWrite(cfg, "route-a", { kind: "context", model: "MODEL-A", policy: undefined }, OFFICIAL_CATALOG);
  assert.deepEqual(reset.args.modelContexts, {});
  // 目录里有但未启用的模型也能预先设置。
  const preset = modelWrites.buildRouteModelWrite(cfg, "route-a", {
    kind: "context", model: "model-b", policy: { contextWindowTokens: 256_000 },
  }, OFFICIAL_CATALOG);
  assert.deepEqual(preset.args.modelContexts, {
    "MODEL-A": { contextWindowTokens: 128_000 }, "model-b": { contextWindowTokens: 256_000 },
  });
});

test("离线改思考强度：null 恢复自动适配，其余声明原样保留", () => {
  const cfg = writeConfig();
  const custom = modelWrites.buildRouteModelWrite(cfg, "route-a", {
    kind: "reasoning", model: "model-a", efforts: [{ level: "high", value: "" }, { level: "low", value: "low" }],
  }, OFFICIAL_CATALOG);
  assert.equal(custom.command, "save_selected_models");
  assert.deepEqual(custom.args.reasoningEfforts, {
    "model-b": [{ level: "high", value: "high" }],
    // 档位按界面顺序整理，空取值补成档位名。
    "model-a": [{ level: "low", value: "low" }, { level: "high", value: "high" }],
  });
  assert.equal("modelContexts" in custom.args, false);

  const restored = modelWrites.buildRouteModelWrite(cfg, "route-a", { kind: "reasoning", model: "MODEL-B", efforts: null }, OFFICIAL_CATALOG);
  assert.deepEqual(restored.args.reasoningEfforts, {});
});

test("启用与移除模型：第三方线路提交完整勾选，官方线路至少保留一个", () => {
  const cfg = writeConfig();
  const enable = modelWrites.buildRouteModelWrite(cfg, "route-a", { kind: "enable", model: "MODEL-B" }, OFFICIAL_CATALOG);
  assert.deepEqual(enable.args.thirdPartyModels, ["model-a", "Manual-Model", "model-b"]);
  const again = modelWrites.buildRouteModelWrite(cfg, "route-a", { kind: "enable", model: "model-a" }, OFFICIAL_CATALOG);
  assert.deepEqual(again.args.thirdPartyModels, ["model-a", "Manual-Model"]);
  const disable = modelWrites.buildRouteModelWrite(cfg, "route-a", { kind: "disable", model: "manual-model" }, OFFICIAL_CATALOG);
  assert.deepEqual(disable.args.thirdPartyModels, ["model-a"]);
  assert.deepEqual(disable.args.manualThirdPartyModels, []);

  const official = modelWrites.buildRouteModelWrite(cfg, "official-a", { kind: "enable", model: "GPT-5.5" }, OFFICIAL_CATALOG);
  assert.equal(official.command, "save_official_route_models");
  assert.deepEqual(official.args, { routeId: "official-a", models: ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"], expectedRevision: 7 });
  const officialContext = modelWrites.buildRouteModelWrite(cfg, "official-a", {
    kind: "context", model: "gpt-5.6-sol", policy: { contextWindowTokens: 256_000 },
  }, OFFICIAL_CATALOG);
  assert.deepEqual(officialContext.args.modelContexts, {
    "gpt-6-astra": { contextWindowTokens: 400_000 }, "gpt-5.6-sol": { contextWindowTokens: 256_000 },
  });

  const single = config([officialRoute()], { selectedModelsByProvider: { "official-a": ["gpt-6-astra"] } });
  assert.throws(
    () => modelWrites.buildRouteModelWrite(single, "official-a", { kind: "disable", model: "gpt-6-astra" }, OFFICIAL_CATALOG),
    /官方账号线路至少需要保留一个模型/,
  );
});

test("无法提交的改动明确报错，不发出注定被拒的请求", () => {
  const cfg = writeConfig();
  const build = (routeId, patch) => () => modelWrites.buildRouteModelWrite(cfg, routeId, patch, OFFICIAL_CATALOG);
  assert.throws(build("missing", { kind: "enable", model: "model-a" }), /找不到要更新模型的线路/);
  assert.throws(build("official-a", { kind: "reasoning", model: "gpt-6-astra", efforts: [] }), /官方线路的思考强度由官方模型目录决定/);
  assert.throws(build("route-a", { kind: "enable", model: "unknown-model" }), /不在该线路的模型目录中/);
  assert.throws(build("official-a", { kind: "enable", model: "unknown-model" }), /不在该账号的可用模型列表中/);
  assert.throws(build("route-a", { kind: "context", model: "unknown-model", policy: undefined }), /不在该线路的模型目录中/);
  assert.throws(build("route-a", { kind: "enable", model: "  " }), /模型 ID 不能为空/);
});

test("每项模型改动都有对应的成功提示", () => {
  const { describeRouteModelPatch } = modelWrites;
  assert.equal(describeRouteModelPatch({ kind: "enable", model: "m" }, "M"), "已启用模型 M");
  assert.equal(describeRouteModelPatch({ kind: "disable", model: "m" }, "M"), "已从线路移除模型 M");
  assert.equal(describeRouteModelPatch({ kind: "context", model: "m", policy: { contextWindowTokens: 1 } }, "M"), "已保存 M 的上下文预算");
  assert.equal(describeRouteModelPatch({ kind: "context", model: "m", policy: undefined }, "M"), "M 的上下文预算已恢复默认");
  assert.equal(describeRouteModelPatch({ kind: "reasoning", model: "m", efforts: [] }, "M"), "已保存 M 的思考强度");
  assert.equal(describeRouteModelPatch({ kind: "reasoning", model: "m", efforts: null }, "M"), "M 的思考强度已恢复自动适配");
});

/* ---------- modelRows ---------- */

test("已启用模型的行内视图取自已保存的配置，不依赖联网同步", () => {
  const profiles = [officialRoute(), route({ id: "route-a", sourceProviderId: "provider-a" }), pluginRoute()];
  const cfg = config(profiles, {
    defaultModel: "provider-a/model-b",
    selectedModelsByProvider: { "official-a": ["gpt-6-astra"], "provider-a": ["model-a", "model-b"], "plugin-route": ["plugin-model"] },
    modelContextByProvider: { "provider-a": { "MODEL-A": { contextWindowTokens: 1_000_000 } } },
    modelReasoningEffortsByProvider: {
      "provider-a": {
        "model-a": ["low", "medium", "high"].map((level) => ({ level, value: level })),
        // 与自动适配一致的声明不算自定义。
        "model-b": ["low", "medium", "high", "xhigh"].map((level) => ({ level, value: level })),
      },
    },
  });
  profiles[2].pluginRouteSpec.modelReasoningEfforts = { "Plugin-Model": ["low", "high"] };
  const rows = routeRows.buildRouteRows({
    config: cfg, profiles, accounts: [account()], usages: {}, failover: NO_FAILOVER, stats: null,
    officialCatalog: ["gpt-6-astra"], officialDisplayNames: new Map([["gpt-6-astra", "GPT-6-Astra"]]), maskSensitive: false,
  });
  const modelState = {
    officialModels: [{ slug: "gpt-6-astra", displayName: "GPT-6-Astra", supported: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium" }],
  };
  const [official, custom, plugin] = rows.map((row) => modelRows.buildModelRows(cfg, row, modelState));

  assert.deepEqual(custom.map((model) => [model.id, model.isDefault, model.contextLabel, model.effortsCustom, model.effortLabel]), [
    ["model-a", false, "1000K", true, "low–high"],
    ["model-b", true, "", false, ""],
  ]);
  assert.deepEqual(custom[1].autoEfforts.map((effort) => effort.level), ["low", "medium", "high", "xhigh"]);
  // 官方模型的思考强度来自官方目录，只读展示。
  assert.deepEqual([official[0].effortsCustom, official[0].effortLabel], [false, "low–max"]);
  // 插件声明决定可选档位的范围。
  assert.deepEqual(plugin[0].supportedLevels, ["low", "high"]);
  assert.deepEqual(plugin[0].efforts.map((effort) => effort.level), ["low", "high"]);
});

/* ---------- routeDraft ---------- */

test("线路草稿校验：插件托管的结构字段不阻止保存，传输类线路不校验代理", () => {
  const { validateRouteDraft, routeDraftFrom, createRoute } = routeDraft;
  const blank = validateRouteDraft(createRoute(), []);
  assert.equal(blank.shortName, "请输入短名称");
  assert.match(blank.baseUrl, /请输入/);
  assert.equal(blank.apiKey, "请输入 API Key");
  assert.deepEqual(Object.values(validateRouteDraft(route(), [route()])).filter(Boolean), []);
  assert.match(validateRouteDraft(route({ upstreamProxy: "ftp://x" }), []).upstreamProxy, /必须是 http/);

  const plugin = pluginRoute({ shortName: "", baseUrl: "", upstreamProxy: "ftp://x" });
  const pluginErrors = validateRouteDraft(plugin, []);
  assert.deepEqual([pluginErrors.shortName, pluginErrors.baseUrl, pluginErrors.apiKey], ["", "", ""]);
  assert.match(pluginErrors.upstreamProxy, /必须是 http/);
  const transport = pluginRoute({ upstreamProxy: "ftp://x", pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, transport: { accountEmail: "a@b.c" } } });
  assert.equal(validateRouteDraft(transport, []).upstreamProxy, "");

  // 普通线路补默认短名称；插件线路的短名称属于插件声明，补默认值会让线路脱离插件。
  assert.equal(routeDraftFrom(route({ shortName: "" })).shortName, "线路");
  assert.equal(routeDraftFrom(pluginRoute({ shortName: "" })).shortName, "");
});

test("请求头键值编辑与 JSON 编辑共用同一套校验", () => {
  const { parseHeaderRows, headerRowsFromMap, summarizeHeaders } = routeDraft;
  assert.deepEqual(parseHeaderRows([
    { name: "X-Team", value: "codey" },
    // 空值表示移除该请求头。
    { name: "User-Agent", value: "" },
    // 名称和值都为空的行忽略。
    { name: "  ", value: "" },
  ]), { "x-team": "codey", "user-agent": "" });
  assert.throws(() => parseHeaderRows([{ name: "", value: "orphan" }]), /请填写请求头名称/);
  assert.throws(() => parseHeaderRows([{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }]), /请求头 x-a 重复/);
  assert.throws(() => parseHeaderRows([{ name: "bad name", value: "1" }]), /请求头名称只能包含/);
  assert.throws(() => parseHeaderRows([{ name: "X-A", value: "   " }]), /不能只包含空白/);

  const rows = headerRowsFromMap({ "x-team": "codey", "user-agent": "" });
  assert.deepEqual(rows.map((row) => [row.name, row.value]), [["x-team", "codey"], ["user-agent", ""]]);
  assert.equal(new Set(rows.map((row) => row.id)).size, 2, "每一行有稳定的标识");
  assert.deepEqual(parseHeaderRows(rows), { "x-team": "codey", "user-agent": "" });

  assert.equal(summarizeHeaders(undefined), "未设置");
  assert.equal(summarizeHeaders({ a: "1", b: "2" }), "2 项覆盖");
  assert.equal(summarizeHeaders({ a: "1", b: "" }), "1 项覆盖 · 1 项移除");
});

test("快捷导入与协议切换对草稿的影响", () => {
  const { applyConnectionInfo, withUpstreamProtocol, createRoute, officialRouteDraftFrom } = routeDraft;
  const existing = [route({ id: "other", shortName: "rela" })];
  const filled = applyConnectionInfo(createRoute(), { key: "sk-1", url: "https://api.relay.example/v1" }, []);
  assert.deepEqual([filled.baseUrl, filled.apiKey, filled.shortName], ["https://api.relay.example/v1", "sk-1", "rela"]);
  // 建议的短名称已被占用时留空，由用户填写。
  assert.equal(applyConnectionInfo(createRoute(), { key: "k", url: "https://api.relay.example/v1" }, existing).shortName, "");
  // 已填写的名称不被覆盖。
  const kept = applyConnectionInfo({ ...createRoute(), name: "我的线路", shortName: "我" }, { key: "k", url: "https://x.example/v1" }, []);
  assert.deepEqual([kept.name, kept.shortName], ["我的线路", "我"]);

  const responses = { ...createRoute(), supportsRemoteCompaction: true, supportsWebsockets: true, supportsNativeWebSearch: true };
  const chat = withUpstreamProtocol(responses, "openaiChatCompletions");
  assert.deepEqual([chat.supportsRemoteCompaction, chat.supportsWebsockets, chat.supportsNativeWebSearch], [false, false, false]);
  assert.equal(withUpstreamProtocol(responses, "openaiResponses").supportsWebsockets, true);

  const official = officialRouteDraftFrom(
    officialRoute({ upstreamProxy: "http://127.0.0.1:7890", maxConcurrency: 3 }),
    account({ routeName: "账号线路", routeShortName: "号", baseUrl: "https://gateway.example/codex" }),
  );
  assert.deepEqual(official, {
    routeName: "账号线路", routeShortName: "号", baseUrl: "https://gateway.example/codex",
    upstreamProxy: "http://127.0.0.1:7890", maxConcurrency: "3",
  });
  assert.equal(officialRouteDraftFrom(officialRoute(), null).routeShortName, "官1");
});
