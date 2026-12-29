import assert from "node:assert/strict";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { autoStubModule, collectElements, createModuleGraph, textContent } from "./helpers/jsx-tree.mjs";
import { flushMicrotasks } from "./helpers/flush.mjs";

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

function createPanelHarness(t, accounts, options = {}) {
  const NOW = new Date(2026, 11, 6, 14, 0, 0).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  globalThis.window = { setTimeout, clearTimeout, getSelection: () => null };
  const requests = [];
  const notices = [];
  const confirmations = [];
  const instances = [];
  let current;
  const slot = () => current.slots[current.cursor++] ??= {};
  const react = {
    memo: (component) => component,
    useState(initial) {
      const owner = current;
      const cell = slot();
      if (!cell.set) {
        cell.value = typeof initial === "function" ? initial() : initial;
        cell.set = (update) => {
          owner.writes += 1;
          const next = typeof update === "function" ? update(cell.value) : update;
          if (!Object.is(next, cell.value)) {
            owner.dirty = true;
            cell.value = next;
          }
        };
      }
      return [cell.value, cell.set];
    },
    useRef(initial) {
      const cell = slot();
      return cell.ref ??= { current: initial };
    },
    useMemo(create, deps) {
      const cell = slot();
      if (!cell.deps || deps.some((value, index) => !Object.is(value, cell.deps[index]))) {
        cell.value = create();
        cell.deps = deps;
      }
      return cell.value;
    },
    useCallback(callback, deps) {
      return react.useMemo(() => callback, deps);
    },
    useEffect(effect, deps) {
      const cell = slot();
      if (cell.deps && deps.every((value, index) => Object.is(value, cell.deps[index]))) return;
      cell.deps = deps;
      current.effects.push(() => {
        cell.cleanup?.();
        cell.cleanup = effect();
      });
    },
  };
  const ui = autoStubModule("ui");
  const store = {
    accounts,
    refreshRoutes() {},
    applyResult(result) {
      store.accounts = result.accounts ?? store.accounts;
    },
  };
  const graph = createModuleGraph(new URL("../src/OfficialAccountsPanel.tsx", import.meta.url), {
    autoStub: true,
    stubs: {
      react,
      "./components/ui": ui,
      "./useOfficialAccounts": { useOfficialAccounts: () => store },
      "./useOfficialAccountLoginPoll": { useOfficialAccountLoginPoll() {} },
      "./api": {
        invoke(command, args) {
          const request = { command, args, ...Promise.withResolvers() };
          requests.push(request);
          return request.promise;
        },
      },
    },
  });
  function mount(component, props) {
    const instance = {
      slots: [],
      effects: [],
      writes: 0,
      renders: 0,
      props,
      render(next = this.props) {
        this.props = next;
        current = this;
        this.cursor = 0;
        this.dirty = false;
        this.renders += 1;
        this.tree = component(next);
        this.effects.splice(0).forEach((effect) => effect());
      },
      flush() {
        while (this.dirty) this.render();
      },
      unmount() {
        this.slots.forEach((cell) => {
          cell.cleanup?.();
          cell.cleanup = undefined;
        });
      },
    };
    instances.push(instance);
    instance.render();
    instance.flush();
    return instance;
  }
  t.after(() => {
    instances.forEach((instance) => instance.unmount());
    delete globalThis.window;
  });
  const props = {
    active: true,
    isBusy: false,
    officialAccountAvailable: true,
    popupContainer: null,
    onNotice: (notice) => notices.push(notice),
    onRequestConfirmation: (confirmation) => confirmations.push(confirmation),
    ...options,
  };
  const panel = mount(graph.exports.OfficialAccountsPanel, props);
  return {
    NOW,
    panel,
    mount,
    ui,
    notices,
    confirmations,
    find: (predicate) => collectElements(panel.tree, predicate),
    calls: (command) => requests.filter((request) => request.command === command),
    setActive(active) {
      props.active = active;
      panel.render();
      panel.flush();
    },
    setBusy(isBusy) {
      props.isBusy = isBusy;
      panel.render();
      panel.flush();
    },
    async settle() {
      await flushMicrotasks();
      panel.flush();
    },
  };
}

test("同一恢复时间只显示一行，详情保留上游和额度查询两种依据，到期只刷新一次", async (t) => {
  const h = createPanelHarness(t, [{ id: "acct-1", email: "one@example.com", isDefault: true }]);
  const now = h.NOW / 1000;
  const until = now + 29 * 60 + 28;
  h.calls("query_official_account_cooldowns")[0].resolve({
    status: "ok", mode: "switch", now,
    cooldowns: [
      makeEntry({ until, limitFamily: "premium", models: ["gpt-6.3-astra"] }),
      makeEntry({ until, source: "usage_snapshot", upstreamType: null, models: [], hits: 0 }),
    ],
    recentlyCleared: [],
  });
  await h.settle();
  const node = h.find((item) => "syncedNowSeconds" in item.props)[0];
  let expired = 0;
  const section = h.mount(node.type, { ...node.props, onExpired() { expired++; } });
  const summaries = collectElements(section.tree, (item) => item.props.className === "official-account-cooldown-summary");
  assert.equal(summaries.length, 1);
  assert.equal(textContent(summaries[0]), "今天 14:29 恢复可用 · 约 29 分后");
  assert.doesNotMatch(textContent(section.tree), /额度耗尽|触发模型|额度查询|另有/);
  const [tip] = collectElements(section.tree, (item) => item.type === h.ui.Tooltip);
  const detail = textContent(tip.props.content.type(tip.props.content.props));
  assert.match(detail, /预计恢复时间.*今天 14:29:28/);
  assert.equal(detail.match(/14:29:28/g)?.length, 1);
  assert.match(detail, /上游返回的恢复时间.*gpt-6.3-astra.*premium/);
  assert.match(detail, /额度查询/);
  assert.equal(collectElements(section.tree, (item) => item.type === h.ui.Button && textContent(item) === "解除").length, 1);
  t.mock.timers.tick((until - now) * 1000);
  section.flush();
  assert.equal(expired, 1);
  section.render({ ...section.props, group: { ...section.props.group } });
  assert.equal(expired, 1);
});

test("官方账号面板仅在 active 时轮询冷却、丢弃过期响应，并隔离倒计时渲染", async (t) => {
  const h = createPanelHarness(
    t,
    [
      { id: "acct-1", email: "one@example.com", isDefault: true },
      { id: "acct-2", email: "two@example.com", isDefault: false },
    ],
    { active: false },
  );
  // 菜单关闭时不发起冷却查询，卡片无冷却节点
  assert.equal(h.calls("query_official_account_cooldowns").length, 0);
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 0);

  // 打开菜单立即查一次；如果在返回前关闭菜单，旧响应会被丢弃
  h.setActive(true);
  assert.equal(h.calls("query_official_account_cooldowns").length, 1);
  const staleRequest = h.calls("query_official_account_cooldowns")[0];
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
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 0);

  // 重新打开并收到 observe 响应：acct-1 有 4 条冷却（截断展示 3 条 + 另有 1 个恢复时间），acct-2 有近期解除记录
  h.setActive(true);
  assert.equal(h.calls("query_official_account_cooldowns").length, 2);
  h.calls("query_official_account_cooldowns")[1].resolve({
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

  const sections = h.find((node) => "syncedNowSeconds" in node.props);
  assert.equal(sections.length, 2);
  const acct1Section = h.mount(sections[0].type, sections[0].props);
  const acct2Section = h.mount(sections[1].type, sections[1].props);
  assert.match(textContent(acct1Section.tree), /今天 14:00:02 部分限制到期 · 2 秒后/);
  assert.match(textContent(acct1Section.tree), /另有 1 个恢复时间/);
  assert.match(textContent(acct2Section.tree), /最近一次冷却已于 .* 解除（请求成功，原定 .*）/);

  // 倒计时每秒更新只重渲染冷却小组件，不重渲染面板；到期时触发重新获取
  const panelRendersBeforeTick = h.panel.renders;
  t.mock.timers.tick(1_000);
  acct1Section.flush();
  assert.equal(h.panel.renders, panelRendersBeforeTick);
  assert.match(textContent(acct1Section.tree), /今天 14:00:02 部分限制到期 · 1 秒后/);

  t.mock.timers.tick(1_000);
  acct1Section.flush();
  await h.settle();
  assert.equal(h.panel.renders, panelRendersBeforeTick);
  assert.match(textContent(acct1Section.tree), /部分限制即将到期/);
  assert.equal(h.calls("query_official_account_cooldowns").length, 3);

  // 点击解除按钮必须 stopPropagation，且只触发 clear_official_account_cooldown
  let stopped = false;
  const clearBtn = collectElements(acct1Section.tree, (node) => node.type === h.ui.Button && textContent(node) === "解除")[0];
  clearBtn.props.onClick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.calls("clear_official_account_cooldown").length, 1);
  assert.deepEqual(h.calls("clear_official_account_cooldown")[0].args, { accountId: "acct-1" });

  // 解除返回后更新界面；切模式失败时恢复原选项并报错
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

  const offOption = h.find((node) => node.props.role === "radio" && textContent(node) === "关闭")[0];
  offOption.props.onClick();
  h.panel.flush();
  assert.equal(h.calls("set_official_account_failover_mode").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_mode")[0].args, { mode: "off" });
  h.calls("set_official_account_failover_mode")[0].reject(new Error("保存失败"));
  await h.settle();

  const observeOption = h.find((node) => node.props.role === "radio" && textContent(node) === "仅记录")[0];
  assert.equal(observeOption.props["aria-checked"], true);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /保存失败/);
});

test("冷却轮询每 30 秒触发一次、关闭后停止，且关闭模式后卡片无冷却内容", async (t) => {
  const h = createPanelHarness(
    t,
    [{ id: "acct-1", email: "one@example.com", isDefault: true }],
    { active: true },
  );
  const nowSec = Math.floor(h.NOW / 1000);
  assert.equal(h.calls("query_official_account_cooldowns").length, 1);
  h.calls("query_official_account_cooldowns")[0].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();

  const [sectionNode] = h.find((node) => "syncedNowSeconds" in node.props);
  const section = h.mount(sectionNode.type, sectionNode.props);
  const sectionRendersInitial = section.renders;

  // 剩余 >= 60s 时不会每秒更新，也不提前发起 30s 轮询
  t.mock.timers.tick(29_999);
  section.flush();
  assert.equal(section.renders, sectionRendersInitial);
  assert.equal(h.calls("query_official_account_cooldowns").length, 1);

  // 到 30s 时触发倒计时更新与下一轮后端查询
  t.mock.timers.tick(1);
  section.flush();
  assert.equal(section.renders, sectionRendersInitial + 1);
  assert.equal(h.calls("query_official_account_cooldowns").length, 2);

  // 让第 2 轮查询完成，确保 run() 执行到 schedule() 并将下一次 30s 定时器真实排入队列
  h.calls("query_official_account_cooldowns")[1].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec + 30,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();

  // 解除失败时通过 onNotice 报错
  const clearBtn = collectElements(section.tree, (node) => node.type === h.ui.Button && textContent(node) === "解除")[0];
  clearBtn.props.onClick({ stopPropagation() {} });
  h.calls("clear_official_account_cooldown")[0].reject(new Error("解除失败"));
  await h.settle();
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /解除失败/);

  // 在 observe 模式且 30s 定时器已排队时关闭菜单：90s 以上不再轮询，重开后也不会有遗留定时器提前触发
  h.setActive(false);
  const [hiddenSectionNode] = h.find((node) => "syncedNowSeconds" in node.props);
  section.render(hiddenSectionNode.props);
  section.flush();
  const callsAfterClose = h.calls("query_official_account_cooldowns").length;
  t.mock.timers.tick(90_000);
  await h.settle();
  assert.equal(h.calls("query_official_account_cooldowns").length, callsAfterClose);

  // 再推进 10s（非 30s 整数倍）后重新打开：若旧定时器未清理会在 +20s 处误触发
  t.mock.timers.tick(10_000);
  await h.settle();
  assert.equal(h.calls("query_official_account_cooldowns").length, callsAfterClose);

  h.setActive(true);
  assert.equal(h.calls("query_official_account_cooldowns").length, callsAfterClose + 1);
  h.calls("query_official_account_cooldowns")[2].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec + 130,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 180 })],
    recentlyCleared: [],
  });
  await h.settle();
  t.mock.timers.tick(20_000);
  await h.settle();
  assert.equal(h.calls("query_official_account_cooldowns").length, callsAfterClose + 1);

  // 切换为关闭成功后，卡片上不渲染任何冷却节点
  const offOption = h.find((node) => node.props.role === "radio" && textContent(node) === "关闭")[0];
  offOption.props.onClick();
  h.calls("set_official_account_failover_mode")[0].resolve({
    status: "ok",
    mode: "off",
    now: nowSec + 150,
    cooldowns: [],
    recentlyCleared: [],
  });
  await h.settle();
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 0);
});

test("面板隐藏时暂停冷却倒计时与到期回调，重新激活后按已流逝时间刷新并恢复调度", async (t) => {
  const h = createPanelHarness(
    t,
    [
      { id: "acct-1", email: "one@example.com", isDefault: true },
      { id: "acct-2", email: "two@example.com", isDefault: false },
    ],
    { active: true },
  );
  const nowSec = Math.floor(h.NOW / 1000);
  h.calls("query_official_account_cooldowns")[0].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [
      makeEntry({ accountId: "acct-1", kind: "rate_limited", until: nowSec + 10 }),
      makeEntry({ accountId: "acct-2", kind: "quota_exhausted", until: nowSec + 240 }),
    ],
    recentlyCleared: [],
  });
  await h.settle();

  const findSectionNode = (accountId) =>
    h.find((node) => "syncedNowSeconds" in node.props && node.props.accountId === accountId)[0];

  const fastNode = findSectionNode("acct-1");
  const slowNode = findSectionNode("acct-2");
  assert.equal(fastNode.props.active, true);
  assert.equal(slowNode.props.active, true);

  let fastExpiredCalls = 0;
  let slowExpiredCalls = 0;
  const onFastExpired = () => {
    fastExpiredCalls += 1;
  };
  const onSlowExpired = () => {
    slowExpiredCalls += 1;
  };

  const fastSection = h.mount(fastNode.type, { ...fastNode.props, onExpired: onFastExpired });
  const slowSection = h.mount(slowNode.type, { ...slowNode.props, onExpired: onSlowExpired });
  assert.match(textContent(fastSection.tree), /今天 14:00:10 恢复可用 · 10 秒后/);
  assert.match(textContent(slowSection.tree), /今天 14:04 恢复可用 · 约 4 分后/);

  // active: true 下秒级倒计时正常推进
  const fastRendersInitial = fastSection.renders;
  const slowRendersInitial = slowSection.renders;
  t.mock.timers.tick(1_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersInitial + 1);
  assert.equal(slowSection.renders, slowRendersInitial);
  assert.match(textContent(fastSection.tree), /今天 14:00:10 恢复可用 · 9 秒后/);
  assert.equal(fastExpiredCalls, 0);

  // 面板切换 active: false 后，向子组件传入 active: false 并暂停秒级与 30 秒级定时器
  h.setActive(false);
  const hiddenFastNode = findSectionNode("acct-1");
  const hiddenSlowNode = findSectionNode("acct-2");
  assert.equal(hiddenFastNode.props.active, false);
  assert.equal(hiddenSlowNode.props.active, false);

  fastSection.render({ ...hiddenFastNode.props, onExpired: onFastExpired });
  fastSection.flush();
  slowSection.render({ ...hiddenSlowNode.props, onExpired: onSlowExpired });
  slowSection.flush();

  const fastRendersAfterHide = fastSection.renders;
  const slowRendersAfterHide = slowSection.renders;

  // 隐藏期间推进 4 秒：秒级与 30 秒级子组件均不再重渲染
  t.mock.timers.tick(4_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterHide);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.equal(fastExpiredCalls, 0);

  // 未到期前切回 active: true：按已流逝 5 秒立即刷新显示，并恢复每秒调度
  fastSection.render({ ...hiddenFastNode.props, active: true, onExpired: onFastExpired });
  fastSection.flush();
  assert.match(textContent(fastSection.tree), /今天 14:00:10 恢复可用 · 5 秒后/);
  assert.equal(fastExpiredCalls, 0);

  const fastRendersAfterResume = fastSection.renders;
  t.mock.timers.tick(1_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterResume + 1);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.match(textContent(fastSection.tree), /今天 14:00:10 恢复可用 · 4 秒后/);

  // 再次切回 active: false 后推进 65 秒：acct-1 跨过 until，acct-2 跨过多个 30s 节拍
  fastSection.render({ ...hiddenFastNode.props, active: false, onExpired: onFastExpired });
  fastSection.flush();
  const fastRendersAfterSecondHide = fastSection.renders;

  t.mock.timers.tick(65_000);
  fastSection.flush();
  slowSection.flush();
  assert.equal(fastSection.renders, fastRendersAfterSecondHide);
  assert.equal(slowSection.renders, slowRendersAfterHide);
  assert.equal(fastExpiredCalls, 0);
  assert.equal(slowExpiredCalls, 0);

  // 隐藏期间即便因外部 props 变化发生重渲染，跨过 until 时也不应触发 onExpired 或写入 notifiedExpiry
  fastSection.render({ ...hiddenFastNode.props, active: false, disabled: true, onExpired: onFastExpired });
  fastSection.flush();
  assert.equal(fastExpiredCalls, 0);

  // 面板切回 active: true 后，子组件收到 active: true，立即按已流逝时间刷新并恢复到期通知与 30s 调度
  h.setActive(true);
  const resumedFastNode = findSectionNode("acct-1");
  const resumedSlowNode = findSectionNode("acct-2");
  assert.equal(resumedFastNode.props.active, true);
  assert.equal(resumedSlowNode.props.active, true);

  fastSection.render({ ...resumedFastNode.props, onExpired: onFastExpired });
  fastSection.flush();
  slowSection.render({ ...resumedSlowNode.props, onExpired: onSlowExpired });
  slowSection.flush();

  assert.match(textContent(fastSection.tree), /即将恢复可用/);
  assert.equal(fastExpiredCalls, 1);
  assert.match(textContent(slowSection.tree), /今天 14:04 恢复可用 · 约 2 分后/);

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
  slowSection.render({ ...resumedSlowNode.props, active: false, onExpired: onSlowExpired });
  slowSection.flush();
  const slowRendersAfterSecondHide = slowSection.renders;
  t.mock.timers.tick(90_000);
  slowSection.flush();
  assert.equal(slowSection.renders, slowRendersAfterSecondHide);

  slowSection.render({ ...resumedSlowNode.props, active: true, onExpired: onSlowExpired });
  slowSection.flush();
  assert.match(textContent(slowSection.tree), /今天 14:04:00 恢复可用 · 49 秒后/);
  const slowRendersInFastMode = slowSection.renders;
  t.mock.timers.tick(1_000);
  slowSection.flush();
  assert.equal(slowSection.renders, slowRendersInFastMode + 1);
  assert.match(textContent(slowSection.tree), /今天 14:04:00 恢复可用 · 48 秒后/);
  assert.equal(slowExpiredCalls, 0);
});

test("自动换号模式：三档切换回滚、账号级开关显示与调用、失败回滚与 stopPropagation", async (t) => {
  const h = createPanelHarness(
    t,
    [
      { id: "acct-1", email: "one@example.com", isDefault: true },
      { id: "acct-2", email: "two@example.com", isDefault: false },
      { id: "acct-3", email: "invalid@example.com", isDefault: false, invalid: true, invalidReason: "凭据失效" },
    ],
    { active: true },
  );
  const nowSec = Math.floor(h.NOW / 1000);
  const findRadio = (label) => h.find((node) => node.props.role === "radio" && textContent(node) === label)[0];
  const findSwitches = () => h.find((node) => node.type === h.ui.Switch);

  // 分段控件包含三档
  assert.deepEqual(
    h.find((node) => node.props.role === "radio").map((node) => textContent(node)),
    ["关闭", "仅记录", "自动换号"],
  );

  // 初始 off 响应（含未知模式归一化测试：未知值视为 off，且保留 disabledAccountIds）
  h.calls("query_official_account_cooldowns")[0].resolve({
    status: "ok",
    mode: "unknown_future_mode",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", until: nowSec + 300 })],
    recentlyCleared: [],
    disabledAccountIds: ["acct-2"],
  });
  await h.settle();
  assert.equal(findRadio("关闭").props["aria-checked"], true);
  assert.equal(findSwitches().length, 0);
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 0);

  // off -> switch 失败时回滚回 off 并报错
  findRadio("自动换号").props.onClick();
  h.panel.flush();
  assert.equal(findRadio("自动换号").props["aria-checked"], true);
  assert.equal(h.calls("set_official_account_failover_mode").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_mode")[0].args, { mode: "switch" });
  h.calls("set_official_account_failover_mode")[0].reject(new Error("无法写入设置"));
  await h.settle();
  assert.equal(findRadio("关闭").props["aria-checked"], true);
  assert.equal(findSwitches().length, 0);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /无法写入设置/);

  // 切换到 observe 成功：显示冷却但不显示账号级开关
  findRadio("仅记录").props.onClick();
  h.panel.flush();
  h.calls("set_official_account_failover_mode")[1].resolve({
    status: "ok",
    mode: "observe",
    now: nowSec,
    cooldowns: [makeEntry({ accountId: "acct-1", kind: "quota_exhausted", until: nowSec + 300 })],
    recentlyCleared: [],
    disabledAccountIds: ["acct-2"],
  });
  await h.settle();
  assert.equal(findRadio("仅记录").props["aria-checked"], true);
  assert.equal(findSwitches().length, 0);
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 1);

  // observe -> switch 失败时回滚回 observe 并报错
  findRadio("自动换号").props.onClick();
  h.panel.flush();
  h.calls("set_official_account_failover_mode")[2].reject(new Error("切换换号失败"));
  await h.settle();
  assert.equal(findRadio("仅记录").props["aria-checked"], true);
  assert.equal(findSwitches().length, 0);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /切换换号失败/);

  // 切换到 switch 成功：显示冷却行、解除按钮、最近解除记录，且仅有效账号显示「参与换号」开关
  findRadio("自动换号").props.onClick();
  h.panel.flush();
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

  assert.equal(findRadio("自动换号").props["aria-checked"], true);
  const sections = h.find((node) => "syncedNowSeconds" in node.props);
  assert.equal(sections.length, 2);
  assert.equal(sections[0].props.mode, "switch");
  const acct1Section = h.mount(sections[0].type, sections[0].props);
  const acct2Section = h.mount(sections[1].type, sections[1].props);
  assert.equal(
    collectElements(acct1Section.tree, (node) => node.type === h.ui.Button && textContent(node) === "解除").length,
    1,
  );
  assert.match(textContent(acct2Section.tree), /最近一次冷却已于 .* 解除（手动解除，原定 .*）/);

  // 普通工作区限制和限流只记录。
  const rowTooltips = collectElements(acct1Section.tree, (node) => node.type === h.ui.Tooltip && node.props.content?.props?.time);
  assert.equal(rowTooltips.length, 3);
  const tooltipTexts = rowTooltips.map((tip) => textContent(tip.props.content.type(tip.props.content.props)));
  assert.match(tooltipTexts[0], /触发自动换号.*是/);
  assert.match(tooltipTexts[1], /触发自动换号.*否/);
  assert.match(tooltipTexts[2], /触发自动换号.*否/);

  // 仅有效账号（acct-1、acct-2）显示开关，失效账号（acct-3）不显示；状态取自 disabledAccountIds
  const switches = findSwitches();
  assert.equal(switches.length, 2);
  assert.equal(switches[0].props.label, "参与换号");
  assert.equal(switches[0].props["aria-label"], "one@example.com 参与换号");
  assert.equal(switches[0].props.checked, true);
  assert.equal(switches[1].props["aria-label"], "two@example.com 参与换号");
  assert.equal(switches[1].props.checked, false);

  // 点击开关容器必须 stopPropagation，且不会弹出切换默认账号确认窗
  const toggleWrappers = h.find((node) => node.props.className === "official-account-failover-toggle");
  assert.equal(toggleWrappers.length, 2);
  let stopped = false;
  toggleWrappers[1].props.onClick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(h.confirmations.length, 0);

  // 非默认卡片自身的 onClick 也忽略来自开关区域的事件
  const switchableCard = h.find((node) => node.type === "li" && node.props["aria-label"] === "将 two@example.com 设为默认官方账号")[0];
  switchableCard.props.onClick({
    target: { closest: (selector) => (selector.includes("[role='switch']") ? {} : null) },
  });
  assert.equal(h.confirmations.length, 0);

  // 点击关闭 acct-1：立即乐观更新、调用 set_official_account_failover_enabled，并用返回值更新界面
  switches[0].props.onCheckedChange(false);
  h.panel.flush();
  assert.equal(findSwitches()[0].props.checked, false);
  assert.equal(findSwitches()[0].props.loading, true);
  assert.equal(findSwitches()[1].props.disabled, true);
  assert.equal(h.calls("set_official_account_failover_enabled").length, 1);
  assert.deepEqual(h.calls("set_official_account_failover_enabled")[0].args, {
    accountId: "acct-1",
    enabled: false,
  });
  h.calls("set_official_account_failover_enabled")[0].resolve({
    status: "ok",
    mode: "switch",
    now: nowSec + 1,
    cooldowns: [],
    recentlyCleared: [],
    disabledAccountIds: ["acct-1", "acct-2"],
  });
  await h.settle();
  assert.equal(findSwitches()[0].props.checked, false);
  assert.equal(findSwitches()[1].props.checked, false);
  assert.equal(findSwitches()[0].props.loading, false);

  // 点击开启 acct-2 失败：回滚回关闭并通过 onNotice 报错
  findSwitches()[1].props.onCheckedChange(true);
  h.panel.flush();
  assert.equal(findSwitches()[1].props.checked, true);
  assert.equal(h.calls("set_official_account_failover_enabled").length, 2);
  assert.deepEqual(h.calls("set_official_account_failover_enabled")[1].args, {
    accountId: "acct-2",
    enabled: true,
  });
  h.calls("set_official_account_failover_enabled")[1].reject(new Error("保存账号开关失败"));
  await h.settle();
  assert.equal(findSwitches()[0].props.checked, false);
  assert.equal(findSwitches()[1].props.checked, false);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /保存账号开关失败/);

  // 面板忙碌时禁用账号级开关和模式按钮，直接触发回调也不发起请求
  h.setBusy(true);
  assert.equal(findSwitches()[0].props.disabled, true);
  assert.equal(findSwitches()[1].props.disabled, true);
  assert.equal(findRadio("关闭").props.disabled, true);
  findSwitches()[0].props.onCheckedChange(true);
  h.panel.flush();
  assert.equal(h.calls("set_official_account_failover_enabled").length, 2);
  h.setBusy(false);

  // switch -> off 失败时回滚回 switch 并保留 disabledAccountIds
  findRadio("关闭").props.onClick();
  h.panel.flush();
  h.calls("set_official_account_failover_mode")[4].reject(new Error("停用失败"));
  await h.settle();
  assert.equal(findRadio("自动换号").props["aria-checked"], true);
  assert.equal(findSwitches().length, 2);
  assert.equal(findSwitches()[0].props.checked, false);
  assert.equal(findSwitches()[1].props.checked, false);
  assert.equal(h.notices.at(-1)?.tone, "error");
  assert.match(h.notices.at(-1)?.text ?? "", /停用失败/);

  // switch -> off 成功后，卡片不再渲染冷却与账号级开关
  findRadio("关闭").props.onClick();
  h.panel.flush();
  h.calls("set_official_account_failover_mode")[5].resolve({
    status: "ok",
    mode: "off",
    now: nowSec + 5,
    cooldowns: [],
    recentlyCleared: [],
    disabledAccountIds: ["acct-1", "acct-2"],
  });
  await h.settle();
  assert.equal(findRadio("关闭").props["aria-checked"], true);
  assert.equal(findSwitches().length, 0);
  assert.equal(h.find((node) => "syncedNowSeconds" in node.props).length, 0);
});
