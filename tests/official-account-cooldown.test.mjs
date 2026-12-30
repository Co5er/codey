import assert from "node:assert/strict";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { mountRoutesPage } from "./helpers/routes-page.mjs";
import {
  click,
  createLiveReact,
  elementProps,
  elementType,
  fakeEvent,
  renderProp,
  routesGraph,
  textContent,
  within,
} from "./helpers/routes-harness.mjs";

const cooldown = await loadTypeScriptModule(new URL("../src/officialAccountCooldown.ts", import.meta.url));

function makeEntry(overrides = {}) {
  return {
    accountId: "acct-1",
    channel: "codex",
    limitFamily: "default",
    kind: "quota_exhausted",
    until: 1_765_003_600,
    setAt: 1_764_999_900,
    source: "resets_at",
    upstreamType: "usage_limit_reached",
    upstreamCode: null,
    reachedType: null,
    models: ["gpt-5.5"],
    requestId: null,
    hits: 1,
    ...overrides,
  };
}

function makeCleared(overrides = {}) {
  return {
    accountId: "acct-2",
    channel: "codex",
    limitFamily: "default",
    kind: "rate_limited",
    plannedUntil: 1_765_000_060,
    clearedAt: 1_764_999_990,
    clearedBy: "success",
    ...overrides,
  };
}

test("模式归一化：识别 off、observe 与 switch，未知取值均按 off 处理", () => {
  assert.equal(cooldown.normalizeFailoverMode("off"), "off");
  assert.equal(cooldown.normalizeFailoverMode("observe"), "observe");
  assert.equal(cooldown.normalizeFailoverMode("switch"), "switch");
  assert.equal(cooldown.normalizeFailoverMode("failover"), "off");
  assert.equal(cooldown.normalizeFailoverMode("SWITCH"), "off");
  assert.equal(cooldown.normalizeFailoverMode(""), "off");
  assert.equal(cooldown.normalizeFailoverMode(null), "off");
  assert.equal(cooldown.normalizeFailoverMode(undefined), "off");
  assert.equal(cooldown.normalizeFailoverMode(42), "off");
});

test("是否触发自动换号判断与 switch 模式冷却详情项", () => {
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: null }), true);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "" }), true);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "primary" }), true);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "secondary" }), true);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "workspace_limit" }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "workspace_" }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "WORKSPACE_QUOTA" }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "  workspace_usage" }), false);
  const depleted = " Workspace_owner_credits_depleted ";
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: depleted }), true);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "rate_limited", reachedType: depleted }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "account_unavailable", reachedType: depleted }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "workspace_member_usage_limit_reached" }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "quota_exhausted", reachedType: "workspace_owner_credits_depleted_other" }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "rate_limited", reachedType: null }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "account_unavailable", reachedType: null }), false);
  assert.equal(cooldown.cooldownTriggersFailover({ kind: "future_kind", reachedType: null }), false);

  assert.deepEqual(cooldown.normalizeDisabledAccountIds([" b ", "a", "", "b", 123, null]), ["a", "b"]);
  assert.deepEqual(cooldown.normalizeDisabledAccountIds(undefined), []);
  assert.equal(cooldown.isAccountFailoverEnabled("acct-1", ["acct-2"]), true);
  assert.equal(cooldown.isAccountFailoverEnabled("acct-2", ["acct-2"]), false);

  const now = 1_765_000_000;
  const quotaEntry = makeEntry({ kind: "quota_exhausted", reachedType: "primary", until: now + 300 });
  const workspaceEntry = makeEntry({ kind: "quota_exhausted", reachedType: "workspace_limit", until: now + 300 });
  const teamEntry = makeEntry({ kind: "quota_exhausted", reachedType: depleted, until: now + 300 });
  const rateLimitEntry = makeEntry({ kind: "rate_limited", reachedType: null, until: now + 60 });

  assert.equal(
    cooldown.buildCooldownDetailItems(quotaEntry, "observe").some((item) => item.label === "触发自动换号"),
    false,
  );
  assert.equal(
    cooldown.buildCooldownDetailItems(quotaEntry, "switch").find((item) => item.label === "触发自动换号")?.value,
    "是",
  );
  assert.equal(
    cooldown.buildCooldownDetailItems(teamEntry, "switch").find((item) => item.label === "触发自动换号")?.value,
    "是",
  );
  assert.equal(
    cooldown.buildCooldownDetailItems(workspaceEntry, "switch").find((item) => item.label === "触发自动换号")?.value,
    "否",
  );
  assert.equal(
    cooldown.buildCooldownDetailItems(rateLimitEntry, "switch").find((item) => item.label === "触发自动换号")?.value,
    "否",
  );
});

test("三类文案映射与未知取值原样回退", () => {
  assert.equal(cooldown.formatCooldownKind("quota_exhausted"), "额度耗尽");
  assert.equal(cooldown.formatCooldownKind("account_unavailable"), "套餐或余额不可用");
  assert.equal(cooldown.formatCooldownKind("rate_limited"), "临时限流");
  assert.equal(cooldown.formatCooldownKind("future_kind"), "future_kind");

  assert.equal(cooldown.formatCooldownSource("resets_at"), "上游返回的恢复时间");
  assert.equal(cooldown.formatCooldownSource("resets_in_seconds"), "上游返回的恢复时间");
  assert.equal(cooldown.formatCooldownSource("rate_limit_headers"), "额度响应头");
  assert.equal(cooldown.formatCooldownSource("retry_after"), "Retry-After");
  assert.equal(cooldown.formatCooldownSource("usage_snapshot"), "额度查询");
  assert.equal(cooldown.formatCooldownSource("default"), "默认时长");
  assert.equal(cooldown.formatCooldownSource("custom_header"), "custom_header");

  assert.equal(cooldown.formatCooldownClearedBy("expired"), "到期");
  assert.equal(cooldown.formatCooldownClearedBy("success"), "请求成功");
  assert.equal(cooldown.formatCooldownClearedBy("usage"), "额度查询显示已恢复");
  assert.equal(cooldown.formatCooldownClearedBy("manual"), "手动解除");
  assert.equal(cooldown.formatCooldownClearedBy("future_reason"), "future_reason");
});

test("剩余时间格式化覆盖天、小时、分钟、秒、已到期边界", () => {
  // 天档
  assert.equal(cooldown.formatCooldownRemaining(86_400), "约 1 天后");
  assert.equal(cooldown.formatCooldownRemaining(2 * 86_400 + 5 * 3_600 + 120), "约 2 天 5 小时后");
  assert.equal(cooldown.formatCooldownRemaining(86_400 + 3_600), "约 1 天 1 小时后");
  // 小时档与 1 天前边界
  assert.equal(cooldown.formatCooldownRemaining(86_399), "约 23 小时 59 分后");
  assert.equal(cooldown.formatCooldownRemaining(3 * 3_600 + 12 * 60), "约 3 小时 12 分后");
  assert.equal(cooldown.formatCooldownRemaining(3_600), "约 1 小时后");
  // 分钟档与 1 小时前边界
  assert.equal(cooldown.formatCooldownRemaining(3_599), "约 59 分后");
  assert.equal(cooldown.formatCooldownRemaining(25 * 60), "约 25 分后");
  assert.equal(cooldown.formatCooldownRemaining(60), "约 1 分后");
  // 秒档与 1 分钟前边界
  assert.equal(cooldown.formatCooldownRemaining(59), "59 秒后");
  assert.equal(cooldown.formatCooldownRemaining(48), "48 秒后");
  assert.equal(cooldown.formatCooldownRemaining(1), "1 秒后");
  assert.equal(cooldown.formatCooldownRemaining(15), "15 秒后");
  // 已到期
  assert.equal(cooldown.formatCooldownRemaining(0), "即将");
  assert.equal(cooldown.formatCooldownRemaining(-30), "即将");
  assert.equal(cooldown.formatCooldownRemaining(NaN), "即将");
});

test("恢复时间按本地日期显示，剩余不足一分钟时精确到秒，不把重新判断写成恢复", () => {
  const now = new Date(2026, 11, 29, 10, 21, 28).getTime() / 1000;
  const summary = (hour, minute, day = 29, recheck = false) => cooldown.formatCooldownSummary({
    until: new Date(2026, 11, day, hour, minute, 28).getTime() / 1000, recheck,
  }, now);
  assert.equal(summary(14, 29), "今天 14:29 恢复可用 · 约 4 小时 8 分后");
  assert.equal(summary(14, 29, 29, true), "今天 14:29 重新判断 · 约 4 小时 8 分后");
  assert.match(summary(1, 2, 30), /^明天 01:02 恢复可用/);
  assert.match(summary(12, 0, 31), /^12月31日 12:00 恢复可用/);
  assert.match(summary(9, 29, 36), /^2027年1月5日 09:29 恢复可用/);
  assert.equal(cooldown.formatCooldownSummary({ until: now + 48, recheck: false }, now), "今天 10:22:16 恢复可用 · 48 秒后");
  assert.equal(cooldown.formatCooldownSummary({ until: now, recheck: true }, now), "即将重新判断");
  assert.equal(cooldown.formatCooldownSummary({ until: now - 1, recheck: false }, now), "即将恢复可用");
});

test("按账号分组、按恢复时间升序排列，超过 3 条时截断并计数", () => {
  const now = 1_765_000_000;
  const grouped = cooldown.groupCooldownsByAccount([
    makeEntry({ accountId: "acct-a", limitFamily: "f5", until: now + 500 }),
    makeEntry({ accountId: "acct-b", limitFamily: "default", until: now + 120 }),
    makeEntry({ accountId: "acct-a", limitFamily: "f2", until: now + 200 }),
    makeEntry({ accountId: "acct-a", limitFamily: "f1", until: now + 100 }),
    makeEntry({ accountId: "acct-a", limitFamily: "f4", until: now + 400 }),
    makeEntry({ accountId: "acct-a", limitFamily: "f3", until: now + 300 }),
    makeEntry({ accountId: "acct-a", limitFamily: "default", until: now + 100, source: "usage_snapshot" }),
    makeEntry({ accountId: "acct-a", limitFamily: "f6", until: now + 500, kind: "account_unavailable" }),
  ]);
  assert.equal(Object.keys(grouped).length, 2);
  assert.equal(grouped["acct-b"].visible.length, 1);
  assert.equal(grouped["acct-b"].hiddenCount, 0);
  assert.equal(grouped["acct-a"].all.length, 5);
  assert.equal(grouped["acct-a"].visible.length, 3);
  assert.equal(grouped["acct-a"].hidden.length, 2);
  assert.equal(grouped["acct-a"].hiddenCount, 2);
  assert.deepEqual(grouped["acct-a"].visible[0].entries.map((entry) => entry.limitFamily), ["f1", "default"]);
  assert.equal(grouped["acct-a"].hidden[1].entries.length, 2);
  assert.equal(grouped["acct-a"].hidden[1].recheck, true);
  assert.deepEqual(
    grouped["acct-a"].visible.map((time) => time.entries[0].limitFamily),
    ["f1", "f2", "f3"],
  );
  assert.deepEqual(
    grouped["acct-a"].hidden.map((time) => time.entries[0].limitFamily),
    ["f4", "f5"],
  );
});

test("最近解除记录选取遵循 24 小时窗口、有当前冷却时不显示，并正确处理跨天日期", () => {
  const localUnix = (year, month, day, hour, minute) =>
    Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000);
  const now = localUnix(2026, 12, 6, 14, 0);

  // 当前有冷却时不返回解除记录
  assert.equal(
    cooldown.selectRecentClearedForAccount(
      "acct-1",
      [makeEntry({ accountId: "acct-1" })],
      [makeCleared({ accountId: "acct-1", clearedAt: now - 60 })],
      now,
    ),
    null,
  );

  // 24 小时边界：恰好 86400 秒保留，86401 秒忽略；多条时取最近一条
  const exactBoundary = makeCleared({ accountId: "acct-2", clearedAt: now - 86_400, clearedBy: "expired" });
  const tooOld = makeCleared({ accountId: "acct-2", clearedAt: now - 86_401, clearedBy: "manual" });
  assert.equal(
    cooldown.selectRecentClearedForAccount("acct-2", [], [tooOld], now),
    null,
  );
  assert.equal(
    cooldown.selectRecentClearedForAccount("acct-2", [], [tooOld, exactBoundary], now),
    exactBoundary,
  );
  const newer = makeCleared({ accountId: "acct-2", clearedAt: now - 300, clearedBy: "usage" });
  assert.equal(
    cooldown.selectRecentClearedForAccount("acct-2", [], [exactBoundary, newer], now),
    newer,
  );

  // 同一天不带日期
  const sameDay = makeCleared({
    clearedAt: localUnix(2026, 12, 6, 10, 5),
    plannedUntil: localUnix(2026, 12, 6, 13, 30),
    clearedBy: "success",
  });
  assert.equal(
    cooldown.formatRecentlyClearedSummary(sameDay, now),
    "最近一次冷却已于 10:05 解除（请求成功，原定 13:30）",
  );

  // 跨天（昨天解除、今天原定恢复）带上日期
  const crossDay = makeCleared({
    clearedAt: localUnix(2026, 12, 5, 23, 40),
    plannedUntil: localUnix(2026, 12, 6, 2, 15),
    clearedBy: "manual",
  });
  assert.equal(
    cooldown.formatRecentlyClearedSummary(crossDay, now),
    "最近一次冷却已于 12月5日 23:40 解除（手动解除，原定 12月6日 02:15）",
  );

  // 跨天（今天解除、明天原定恢复）原定时间带日期
  const crossTomorrow = makeCleared({
    clearedAt: localUnix(2026, 12, 6, 13, 50),
    plannedUntil: localUnix(2026, 12, 7, 1, 0),
    clearedBy: "usage",
  });
  assert.equal(
    cooldown.formatRecentlyClearedSummary(crossTomorrow, now),
    "最近一次冷却已于 13:50 解除（额度查询显示已恢复，原定 12月7日 01:00）",
  );
});

test("冷却详情项与倒计时节拍按规则生成", () => {
  const now = 1_765_000_000;
  const minimal = cooldown.buildCooldownDetailItems(
    makeEntry({
      channel: "codex",
      limitFamily: "default",
      upstreamType: null,
      upstreamCode: null,
      models: [],
      hits: 1,
      until: now + 300,
    }),
  );
  assert.deepEqual(minimal.map((item) => item.label), ["原因", "依据"]);

  const detailed = cooldown.buildCooldownDetailItems(
    makeEntry({
      kind: "account_unavailable",
      channel: "siwc",
      limitFamily: "codex_spark",
      upstreamType: "insufficient_quota",
      upstreamCode: "billing_limit",
      models: ["gpt-5.6-sol", "gpt-6-astra"],
      hits: 4,
      until: now + 300,
    }),
  );
  assert.deepEqual(detailed.map((item) => item.label), [
    "原因",
    "依据",
    "触发模型",
    "上游错误",
    "通道",
    "额度族",
    "命中次数",
  ]);
  assert.equal(detailed.find((item) => item.label === "通道")?.value, "官方直连");
  assert.equal(detailed.find((item) => item.label === "额度族")?.value, "codex_spark");
  assert.equal(detailed.find((item) => item.label === "命中次数")?.value, "4 次");

  assert.equal(cooldown.nextCooldownTickDelayMs([{ until: now + 59 }], now), 1_000);
  assert.equal(cooldown.nextCooldownTickDelayMs([{ until: now + 60 }], now), 30_000);
  assert.equal(cooldown.nextCooldownTickDelayMs([{ until: now }], now), null);
  assert.equal(cooldown.nextCooldownTickDelayMs([{ until: now }, { until: now + 20 }], now), 1_000);
});

const NOW = new Date(2026, 11, 6, 14, 0, 0).getTime();
const QUERY = "query_official_account_cooldowns";
const MODE_MENU = "冷却与换号策略";

/** 挂载整页：每个账号对应一条以账号 ID 命名的官方线路。 */
async function cooldownPage(t, accounts, options = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: NOW });
  const h = await mountRoutesPage(t, { accounts, ...options });
  const notices = () => h.find(h.component("CooldownNotice"));
  return Object.assign(h, {
    NOW,
    cooldownNotices: notices,
    /** 当前展开线路里的冷却解除条。 */
    notice: () => notices()[0],
    noticeText: () => textContent(notices()[0]),
    statusText: (accountId) => textContent(within(h.row(`official-${accountId}`)).byClass("rt-status")[1]),
    modeItems: () => h.menuItems(MODE_MENU).map((item) => ({
      label: textContent(within(item).byClass("rt-menu-label")[0]),
      checked: elementProps(item)["aria-checked"],
      disabled: Boolean(elementProps(item).disabled),
    })),
    checkedMode: () => h.menuItems(MODE_MENU)
      .filter((item) => elementProps(item)["aria-checked"])
      .map((item) => textContent(within(item).byClass("rt-menu-label")[0])),
    modeLabel: () => textContent(h.byLabelPrefix("换号策略：")[0]),
    failoverSwitch: (label) => h.byLabel(`${label} 参与换号`)[0],
  });
}

/** 单独挂载冷却解除条，直接控制它的 props。 */
function mountNotice(t, accountId, entries, overrides = {}) {
  const live = createLiveReact();
  const graph = routesGraph("detail/OfficialDetailCard.tsx", { react: live.react });
  t.after(() => live.unmountAll());
  const props = {
    accountId,
    accountLabel: accountId,
    active: true,
    mode: "observe",
    group: cooldown.groupCooldownsByAccount(entries)[accountId],
    recentCleared: null,
    syncedNowSeconds: Math.floor(NOW / 1000),
    syncedAtMs: NOW,
    disabled: false,
    clearing: false,
    onClear() {},
    onExpired() {},
    ...overrides,
  };
  return { live, props, notice: live.mount(graph.exports.CooldownNotice, props) };
}

test("同一恢复时间只显示一行，详情保留上游和额度查询两种依据，到期只刷新一次", async (t) => {
  const h = await cooldownPage(t, [{ id: "acct-1", email: "one@example.com", isDefault: true }]);
  const now = h.NOW / 1000;
  const until = now + 29 * 60 + 28;
  const cooldowns = [
    makeEntry({ until, limitFamily: "premium", models: ["gpt-6.3-astra"] }),
    makeEntry({ until, source: "usage_snapshot", upstreamType: null, models: [], hits: 0 }),
  ];
  h.calls(QUERY)[0].resolve({ status: "ok", mode: "switch", now, cooldowns, recentlyCleared: [] });
  await h.settle();
  // 列表行直接倒计时，不必展开。
  assert.equal(h.statusText("acct-1"), "冷却 29分钟");

  h.toggleRow("acct-1");
  const summaries = h.byClass("rt-cooldown-summary");
  assert.equal(summaries.length, 1);
  assert.equal(textContent(summaries[0]), "今天 14:29 恢复可用 · 约 29 分后");
  assert.doesNotMatch(h.noticeText(), /额度耗尽|触发模型|额度查询|另有/);
  const [tip] = within(h.notice()).byType(h.ui.Tooltip);
  const detail = textContent(renderProp(h.live, elementProps(tip).content));
  assert.match(detail, /预计恢复时间.*今天 14:29:28/);
  assert.equal(detail.match(/14:29:28/g)?.length, 1);
  assert.match(detail, /上游返回的恢复时间.*gpt-6.3-astra.*premium/);
  assert.match(detail, /额度查询/);
  assert.equal(within(h.notice()).buttons("解除").length, 1);

  t.mock.timers.tick((until - now) * 1000);
  const before = h.calls(QUERY).length;
  h.flush();
  await h.settle();
  assert.equal(h.calls(QUERY).length, before + 1, "到期后重新读取一次冷却");
  assert.equal(h.statusText("acct-1"), "即将恢复");
  // 服务端仍返回同一个到期时间：同一个到期点不重复通知。
  h.calls(QUERY).at(-1).resolve({ status: "ok", mode: "switch", now: until, cooldowns, recentlyCleared: [] });
  await h.settle(2);
  assert.equal(h.calls(QUERY).length, before + 1);
});

test("线路页仅在显示时轮询冷却、丢弃过期响应，倒计时只重渲染冷却小组件", async (t) => {
  const h = await cooldownPage(
    t,
    [
      { id: "acct-1", email: "one@example.com", isDefault: true },
      { id: "acct-2", email: "two@example.com", isDefault: false },
    ],
    { props: { active: false } },
  );
  // 页面未显示时不发起冷却查询，线路上没有冷却内容。
  assert.equal(h.calls(QUERY).length, 0);
  assert.equal(h.statusText("acct-1"), "正常");

  // 显示后立即查一次；返回前又被隐藏，旧响应被丢弃。
  h.setActive(true);
  assert.equal(h.calls(QUERY).length, 1);
  const staleRequest = h.calls(QUERY)[0];
  h.setActive(false);
  const nowSec = Math.floor(h.NOW / 1000);
  staleRequest.resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", until: nowSec + 10 })],
    recentlyCleared: [],
  });
  await h.settle();
  assert.equal(h.statusText("acct-1"), "正常");

  // 重新显示并收到 observe 响应：acct-1 有 4 条冷却（展示 3 条 + 另有 1 个恢复时间），acct-2 有近期解除记录。
  h.setActive(true);
  assert.equal(h.calls(QUERY).length, 2);
  h.calls(QUERY)[1].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [
      makeEntry({ accountId: "acct-1", limitFamily: "a", kind: "rate_limited", until: nowSec + 2 }),
      makeEntry({ accountId: "acct-1", limitFamily: "b", kind: "quota_exhausted", until: nowSec + 3_600 }),
      makeEntry({ accountId: "acct-1", limitFamily: "c", kind: "account_unavailable", until: nowSec + 7_200 }),
      makeEntry({ accountId: "acct-1", limitFamily: "d", kind: "rate_limited", until: nowSec + 9_000 }),
    ],
    recentlyCleared: [
      makeCleared({ accountId: "acct-2", clearedAt: nowSec - 600, plannedUntil: nowSec - 300, clearedBy: "success" }),
    ],
  });
  await h.settle();
  assert.equal(h.statusText("acct-1"), "冷却 2秒");
  assert.equal(h.statusText("acct-2"), "正常");
  assert.equal(h.modeLabel(), "换号策略仅记录");

  h.toggleRow("acct-2");
  assert.equal(h.cooldownNotices().length, 1);
  assert.match(h.noticeText(), /最近一次冷却已于 .* 解除（请求成功，原定 .*）/);
  h.toggleRow("acct-1");
  assert.match(h.noticeText(), /今天 14:00:02 部分限制到期 · 2 秒后/);
  assert.match(h.noticeText(), /另有 1 个恢复时间/);
  const [, overflow] = within(h.notice()).byType(h.ui.Tooltip).slice(-2);
  assert.match(textContent(renderProp(h.live, elementProps(overflow).content)), /其他恢复时间.*临时限流（上游返回的恢复时间）/);

  // 倒计时每秒更新只重渲染冷却小组件与行内的倒计时文字，不重渲染页面；到期时重新读取。
  const Notice = elementType(h.notice());
  const pageRenders = h.page.renders;
  const noticeRenders = h.page.rendersOf(Notice);
  t.mock.timers.tick(1_000);
  h.flush();
  assert.equal(h.page.renders, pageRenders);
  assert.equal(h.page.rendersOf(Notice), noticeRenders + 1);
  assert.match(h.noticeText(), /今天 14:00:02 部分限制到期 · 1 秒后/);
  assert.equal(h.statusText("acct-1"), "冷却 1秒");

  t.mock.timers.tick(1_000);
  h.flush();
  await h.settle();
  assert.equal(h.page.renders, pageRenders);
  assert.match(h.noticeText(), /部分限制即将到期/);
  assert.equal(h.calls(QUERY).length, 3);

  // 点击解除不冒泡到线路行，直接调用 clear_official_account_cooldown，不经过确认弹窗。
  const event = h.press(within(h.notice()).button("解除"));
  assert.equal(event.propagationStopped, true);
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.calls("clear_official_account_cooldown").length, 1);
  assert.deepEqual(h.calls("clear_official_account_cooldown")[0].args, { accountId: "acct-1" });
  assert.equal(elementProps(within(h.notice()).button("解除"))["aria-busy"], true);
  assert.equal(elementProps(within(h.notice()).button("解除")).disabled, true);

  // 解除返回后更新界面；切换模式失败时恢复原选项并报错。
  h.calls("clear_official_account_cooldown")[0].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec + 2,
    cooldowns: [],
    recentlyCleared: [
      makeCleared({ accountId: "acct-1", clearedAt: nowSec + 2, plannedUntil: nowSec + 3_600, clearedBy: "manual" }),
    ],
  });
  await h.settle();
  assert.equal(h.statusText("acct-1"), "正常");
  assert.match(h.noticeText(), /最近一次冷却已于 .* 解除（手动解除，原定 .*）/);

  h.selectMenu(MODE_MENU, "关闭");
  assert.equal(h.calls("set_official_account_failover_mode").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_mode")[0].args, { mode: "off" });
  h.calls("set_official_account_failover_mode")[0].reject(new Error("保存失败"));
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["仅记录"]);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /保存失败/);
});

test("冷却轮询每 30 秒触发一次、隐藏后停止，且关闭模式后线路上没有冷却内容", async (t) => {
  const h = await cooldownPage(t, [{ id: "acct-1", email: "one@example.com", isDefault: true }]);
  const nowSec = Math.floor(h.NOW / 1000);
  assert.equal(h.calls(QUERY).length, 1);
  h.calls(QUERY)[0].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();
  h.toggleRow("acct-1");
  const Notice = elementType(h.notice());
  const noticeRendersInitial = h.page.rendersOf(Notice);

  // 剩余 >= 60s 时不会每秒更新，也不提前发起 30s 轮询
  t.mock.timers.tick(29_999);
  h.flush();
  assert.equal(h.page.rendersOf(Notice), noticeRendersInitial);
  assert.equal(h.calls(QUERY).length, 1);

  // 到 30s 时触发倒计时更新与下一轮后端查询
  t.mock.timers.tick(1);
  h.flush();
  assert.equal(h.page.rendersOf(Notice), noticeRendersInitial + 1);
  assert.equal(h.calls(QUERY).length, 2);

  // 让第 2 轮查询完成，下一次 30s 定时器随之排入队列
  h.calls(QUERY)[1].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec + 30,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();

  // 解除失败时通过 onNotice 报错，按钮恢复可用
  h.press(within(h.notice()).button("解除"));
  h.calls("clear_official_account_cooldown")[0].reject(new Error("解除失败"));
  await h.settle();
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /解除失败/);
  assert.equal(elementProps(within(h.notice()).button("解除")).disabled, false);

  // 30s 定时器已排队时隐藏页面：90s 以上不再轮询，倒计时也随之暂停
  h.setActive(false);
  assert.equal(elementProps(h.notice()).active, false);
  const hiddenRenders = h.page.rendersOf(Notice);
  const callsAfterClose = h.calls(QUERY).length;
  t.mock.timers.tick(90_000);
  await h.settle();
  assert.equal(h.calls(QUERY).length, callsAfterClose);
  assert.equal(h.page.rendersOf(Notice), hiddenRenders);

  // 再推进 10s（非 30s 整数倍）后重新显示：若旧定时器未清理会在 +20s 处误触发
  t.mock.timers.tick(10_000);
  await h.settle();
  assert.equal(h.calls(QUERY).length, callsAfterClose);

  h.setActive(true);
  assert.equal(elementProps(h.notice()).active, true);
  assert.equal(h.calls(QUERY).length, callsAfterClose + 1);
  h.calls(QUERY)[2].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec + 130,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();
  t.mock.timers.tick(20_000);
  await h.settle();
  assert.equal(h.calls(QUERY).length, callsAfterClose + 1);

  // 切换为关闭成功后，线路上不再有任何冷却内容
  h.selectMenu(MODE_MENU, "关闭");
  h.calls("set_official_account_failover_mode")[0].resolve({
    status: "ok",
    mode: "off",
    now: nowSec + 150,
    cooldowns: [],
    recentlyCleared: [],
  });
  await h.settle();
  assert.equal(h.cooldownNotices().length, 0);
  assert.equal(h.statusText("acct-1"), "正常");
  assert.equal(h.modeLabel(), "换号策略关闭");
});

test("隐藏时暂停冷却倒计时与到期回调，重新显示后按已流逝时间刷新并恢复调度", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const nowSec = Math.floor(NOW / 1000);
  let fastExpiredCalls = 0;
  let slowExpiredCalls = 0;
  const fast = mountNotice(t, "acct-1", [makeEntry({ accountId: "acct-1", kind: "rate_limited", until: nowSec + 10 })], {
    onExpired: () => { fastExpiredCalls += 1; },
  });
  const slow = mountNotice(t, "acct-2", [makeEntry({ accountId: "acct-2", kind: "quota_exhausted", until: nowSec + 240 })], {
    onExpired: () => { slowExpiredCalls += 1; },
  });
  const fastSection = fast.notice;
  const slowSection = slow.notice;
  const text = (section) => textContent(section.tree);
  assert.match(text(fastSection), /今天 14:00:10 恢复可用 · 10 秒后/);
  assert.match(text(slowSection), /今天 14:04 恢复可用 · 约 4 分后/);

  // active: true 下秒级倒计时正常推进
  const fastRendersInitial = fastSection.renders;
  const slowRendersInitial = slowSection.renders;
  t.mock.timers.tick(1_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersInitial + 1);
  assert.equal(slowSection.renders, slowRendersInitial);
  assert.match(text(fastSection), /今天 14:00:10 恢复可用 · 9 秒后/);
  assert.equal(fastExpiredCalls, 0);

  // 切换 active: false 后暂停秒级与 30 秒级定时器
  fastSection.render({ ...fast.props, active: false });
  slowSection.render({ ...slow.props, active: false });
  const fastRendersAfterHide = fastSection.renders;
  const slowRendersAfterHide = slowSection.renders;

  // 隐藏期间推进 4 秒：两个组件均不再重渲染
  t.mock.timers.tick(4_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterHide);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.equal(fastExpiredCalls, 0);

  // 未到期前切回 active: true：按已流逝 5 秒立即刷新显示，并恢复每秒调度
  fastSection.render({ ...fast.props, active: true });
  assert.match(text(fastSection), /今天 14:00:10 恢复可用 · 5 秒后/);
  assert.equal(fastExpiredCalls, 0);

  const fastRendersAfterResume = fastSection.renders;
  t.mock.timers.tick(1_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterResume + 1);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.match(text(fastSection), /今天 14:00:10 恢复可用 · 4 秒后/);

  // 再次切回 active: false 后推进 65 秒：acct-1 跨过 until，acct-2 跨过多个 30s 节拍
  fastSection.render({ ...fast.props, active: false });
  const fastRendersAfterSecondHide = fastSection.renders;

  t.mock.timers.tick(65_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterSecondHide);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.equal(fastExpiredCalls, 0);
  assert.equal(slowExpiredCalls, 0);

  // 隐藏期间即便因外部 props 变化发生重渲染，跨过 until 时也不应触发 onExpired 或记下已通知
  fastSection.render({ ...fast.props, active: false, disabled: true });
  assert.equal(fastExpiredCalls, 0);

  // 切回 active: true 后立即按已流逝时间刷新，并恢复到期通知与 30s 调度
  fastSection.render({ ...fast.props, active: true });
  slowSection.render({ ...slow.props, active: true });
  assert.match(text(fastSection), /即将恢复可用/);
  assert.equal(fastExpiredCalls, 1);
  assert.match(text(slowSection), /今天 14:04 恢复可用 · 约 2 分后/);

  // 已到期的 acct-1 不再排定时器且不重复触发 onExpired；acct-2 恢复 30s 节拍
  const fastRendersAfterExpiry = fastSection.renders;
  const slowRendersAfterResume = slowSection.renders;
  t.mock.timers.tick(29_999);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterExpiry);
  assert.equal(fastExpiredCalls, 1);
  assert.equal(slowSection.renders, slowRendersAfterResume);

  t.mock.timers.tick(1);
  slowSection.flush();
  assert.equal(slowSection.renders, slowRendersAfterResume + 1);

  // acct-2 再次隐藏并跨越 60s 阈值后重开：隐藏期间不重渲染，重开后立即切换到秒级展示与 1s 调度
  slowSection.render({ ...slow.props, active: false });
  const slowRendersAfterSecondHide = slowSection.renders;
  t.mock.timers.tick(90_000);
  slowSection.flush();
  assert.equal(slowSection.renders, slowRendersAfterSecondHide);

  slowSection.render({ ...slow.props, active: true });
  assert.match(text(slowSection), /今天 14:04:00 恢复可用 · 49 秒后/);
  const slowRendersInFastMode = slowSection.renders;
  t.mock.timers.tick(1_000);
  slowSection.flush();
  assert.equal(slowSection.renders, slowRendersInFastMode + 1);
  assert.match(text(slowSection), /今天 14:04:00 恢复可用 · 48 秒后/);
  assert.equal(slowExpiredCalls, 0);

  // 卸载后定时器随之清理。
  fastSection.unmount();
  slowSection.unmount();
  const renders = slowSection.renders;
  t.mock.timers.tick(5_000);
  assert.equal(slowSection.renders, renders);
});

test("自动换号模式：三档切换回滚、账号级开关显示与调用、失败回滚", async (t) => {
  const h = await cooldownPage(t, [
    { id: "acct-1", email: "one@example.com", isDefault: true },
    { id: "acct-2", email: "two@example.com", isDefault: false },
    { id: "acct-3", email: "invalid@example.com", isDefault: false, invalid: true, invalidReason: "凭据失效" },
  ]);
  const nowSec = Math.floor(h.NOW / 1000);
  const switchProps = (label) => elementProps(h.failoverSwitch(label));
  const optionNote = () => textContent(h.byClass("rt-side-opts")[0]);

  // 策略菜单包含三档
  assert.deepEqual(h.modeItems().map((item) => item.label), ["关闭", "仅记录", "自动换号"]);

  // 初始响应里的未知模式按 off 处理，且保留 disabledAccountIds
  h.calls(QUERY)[0].resolve({
    status: "ok",
    mode: "unknown_future_mode",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", until: nowSec + 300 })],
    recentlyCleared: [],
    disabledAccountIds: ["acct-2"],
  });
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["关闭"]);
  assert.equal(h.statusText("acct-1"), "正常", "关闭时残留的冷却记录不影响线路状态");
  h.toggleRow("acct-1");
  assert.equal(h.cooldownNotices().length, 0);
  // 换号策略未开启时，账号级开关只读并说明原因。
  assert.equal(switchProps("acct-1").disabled, true);
  assert.equal(switchProps("acct-1").title, "换号策略设为「自动换号」后生效");
  assert.match(optionNote(), /参与自动换号换号策略未开启/);
  // 失效账号没有线路，也就没有账号级开关。
  assert.equal(h.byLabelPrefix("invalid@example.com 参与换号").length, 0);

  // off -> switch 失败时回滚回 off 并报错
  h.selectMenu(MODE_MENU, "自动换号");
  assert.equal(h.modeLabel(), "换号策略自动换号", "先按目标模式显示");
  assert.ok(h.modeItems().every((item) => item.disabled), "保存期间不能再次切换");
  assert.equal(h.calls("set_official_account_failover_mode").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_mode")[0].args, { mode: "switch" });
  h.calls("set_official_account_failover_mode")[0].reject(new Error("无法写入设置"));
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["关闭"]);
  assert.equal(switchProps("acct-1").disabled, true);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /无法写入设置/);

  // 切换到 observe 成功：显示冷却，账号级开关仍不可用
  h.selectMenu(MODE_MENU, "仅记录");
  h.calls("set_official_account_failover_mode")[1].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 300 })],
    recentlyCleared: [],
    disabledAccountIds: ["acct-2"],
  });
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["仅记录"]);
  assert.equal(switchProps("acct-1").disabled, true);
  assert.equal(h.cooldownNotices().length, 1);
  assert.equal(h.statusText("acct-1"), "冷却 5分钟");

  // observe -> switch 失败时回滚回 observe 并报错
  h.selectMenu(MODE_MENU, "自动换号");
  h.calls("set_official_account_failover_mode")[2].reject(new Error("切换换号失败"));
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["仅记录"]);
  assert.equal(switchProps("acct-1").disabled, true);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /切换换号失败/);

  // 切换到 switch 成功：显示冷却行、解除按钮、最近解除记录，有效账号的「参与换号」开关可用
  h.selectMenu(MODE_MENU, "自动换号");
  h.calls("set_official_account_failover_mode")[3].resolve({
    status: "ok",
    mode: "switch",
    now: nowSec,
    cooldowns: [
      makeEntry({ accountId: "acct-1", limitFamily: "default", kind: "quota_exhausted", reachedType: "primary", until: nowSec + 300 }),
      makeEntry({ accountId: "acct-1", limitFamily: "ws", kind: "quota_exhausted", reachedType: "workspace_limit", until: nowSec + 600 }),
      makeEntry({ accountId: "acct-1", limitFamily: "rl", kind: "rate_limited", reachedType: null, until: nowSec + 900 }),
    ],
    recentlyCleared: [
      makeCleared({ accountId: "acct-2", clearedAt: nowSec - 120, plannedUntil: nowSec - 60, clearedBy: "manual" }),
    ],
    disabledAccountIds: ["acct-2"],
  });
  await h.settle();

  assert.deepEqual(h.checkedMode(), ["自动换号"]);
  assert.equal(elementProps(h.notice()).mode, "switch");
  assert.equal(within(h.notice()).buttons("解除").length, 1);

  // 普通工作区限制和限流只记录。
  const rowTooltips = within(h.notice()).byType(h.ui.Tooltip).filter((tip) => elementProps(tip).content?.props?.time);
  assert.equal(rowTooltips.length, 3);
  const tooltipTexts = rowTooltips.map((tip) => textContent(renderProp(h.live, elementProps(tip).content)));
  assert.match(tooltipTexts[0], /触发自动换号.*是/);
  assert.match(tooltipTexts[1], /触发自动换号.*否/);
  assert.match(tooltipTexts[2], /触发自动换号.*否/);

  // 开关状态取自 disabledAccountIds
  assert.equal(switchProps("acct-1").disabled, false);
  assert.equal(switchProps("acct-1")["aria-checked"], true);
  assert.equal(switchProps("acct-1").title, "已参与自动换号；关闭后既不从此账号换出，也不作为候选换入");
  assert.doesNotMatch(optionNote(), /换号策略未开启/);
  h.toggleRow("acct-2");
  assert.match(h.noticeText(), /最近一次冷却已于 .* 解除（手动解除，原定 .*）/);
  assert.equal(switchProps("acct-2")["aria-checked"], false);
  assert.equal(switchProps("acct-2").title, "已排除出自动换号");

  // 点击开关不冒泡到线路行，也不会弹出切换登录身份的确认窗
  h.toggleRow("acct-1");
  const event = h.press(h.failoverSwitch("acct-1"));
  assert.equal(event.propagationStopped, true);
  assert.equal(h.confirmations.length, 0);

  // 关闭 acct-1：立即乐观更新、调用 set_official_account_failover_enabled，并用返回值更新界面
  assert.equal(switchProps("acct-1")["aria-checked"], false);
  assert.equal(switchProps("acct-1")["aria-busy"], true);
  assert.equal(h.calls("set_official_account_failover_enabled").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_enabled")[0].args, {
    accountId: "acct-1",
    enabled: false,
  });
  // 保存期间其他账号的开关与解除按钮暂不可用。
  assert.equal(elementProps(within(h.notice()).button("解除")).disabled, true);
  h.toggleRow("acct-2");
  assert.equal(switchProps("acct-2").disabled, true);
  h.calls("set_official_account_failover_enabled")[0].resolve({
    status: "ok",
    mode: "switch",
    now: nowSec + 1,
    cooldowns: [],
    recentlyCleared: [],
    disabledAccountIds: ["acct-1", "acct-2"],
  });
  await h.settle();
  assert.equal(switchProps("acct-2")["aria-checked"], false);
  assert.equal(switchProps("acct-2").disabled, false);

  // 开启 acct-2 失败：回滚回关闭并通过 onNotice 报错
  h.press(h.failoverSwitch("acct-2"));
  assert.equal(switchProps("acct-2")["aria-checked"], true);
  assert.equal(h.calls("set_official_account_failover_enabled").length, 2);
  assert.deepEqual(h.calls("set_official_account_failover_enabled")[1].args, {
    accountId: "acct-2",
    enabled: true,
  });
  h.calls("set_official_account_failover_enabled")[1].reject(new Error("保存账号开关失败"));
  await h.settle();
  assert.equal(switchProps("acct-2")["aria-checked"], false);
  assert.equal(switchProps("acct-2")["aria-busy"], undefined);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /保存账号开关失败/);
  h.toggleRow("acct-1");
  assert.equal(switchProps("acct-1")["aria-checked"], false);

  // 控制台忙碌时禁用账号级开关和模式菜单，直接触发回调也不发起请求
  h.update({ isBusy: true });
  assert.equal(switchProps("acct-1").disabled, true);
  assert.ok(h.modeItems().every((item) => item.disabled));
  click(h.failoverSwitch("acct-1"), fakeEvent());
  h.flush();
  assert.equal(h.calls("set_official_account_failover_enabled").length, 2);
  h.update({ isBusy: false });

  // switch -> off 失败时回滚回 switch 并保留 disabledAccountIds
  h.selectMenu(MODE_MENU, "关闭");
  h.calls("set_official_account_failover_mode")[4].reject(new Error("停用失败"));
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["自动换号"]);
  assert.equal(switchProps("acct-1").disabled, false);
  assert.equal(switchProps("acct-1")["aria-checked"], false);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /停用失败/);

  // switch -> off 成功后，线路上不再有冷却内容，账号级开关回到只读
  h.selectMenu(MODE_MENU, "关闭");
  h.calls("set_official_account_failover_mode")[5].resolve({
    status: "ok",
    mode: "off",
    now: nowSec + 5,
    cooldowns: [],
    recentlyCleared: [],
    disabledAccountIds: ["acct-1", "acct-2"],
  });
  await h.settle();
  assert.deepEqual(h.checkedMode(), ["关闭"]);
  assert.equal(switchProps("acct-1").disabled, true);
  assert.equal(h.cooldownNotices().length, 0);
});

test("默认模型所在账号未参与自动换号时，在顶部给出提示并可直达该线路", async (t) => {
  const h = await cooldownPage(
    t,
    [
      { id: "acct-1", email: "one@example.com", isDefault: true },
      { id: "acct-2", email: "two@example.com", isDefault: false },
    ],
    { configOverrides: { defaultModel: "official-acct-1/gpt-6-astra", selectedModelsByProvider: { "official-acct-1": ["gpt-6-astra"] } } },
  );
  const nowSec = Math.floor(h.NOW / 1000);
  const note = () => h.byLabel("默认模型所在账号未参与自动换号，点击查看该线路");
  h.calls(QUERY)[0].resolve({ status: "ok", mode: "observe", now: nowSec, cooldowns: [], recentlyCleared: [], disabledAccountIds: ["acct-1"] });
  await h.settle();
  assert.equal(note().length, 0, "只有自动换号开启时才需要提示");
  h.selectMenu(MODE_MENU, "自动换号");
  h.calls("set_official_account_failover_mode")[0].resolve({
    status: "ok", mode: "switch", now: nowSec, cooldowns: [], recentlyCleared: [], disabledAccountIds: ["acct-1"],
  });
  await h.settle();
  assert.equal(textContent(note()[0]), "未参与换号");
  h.press(note()[0]);
  assert.equal(elementProps(h.row("official-acct-1")).className, "rt-row is-official is-open");
  h.press(h.failoverSwitch("acct-1"));
  h.calls("set_official_account_failover_enabled")[0].resolve({
    status: "ok", mode: "switch", now: nowSec, cooldowns: [], recentlyCleared: [], disabledAccountIds: [],
  });
  await h.settle();
  assert.equal(note().length, 0);
});
