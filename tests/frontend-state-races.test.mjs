import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { autoStubModule, collectElements, createModuleGraph, elementProps, elementType, textContent } from "./helpers/jsx-tree.mjs";
import { mountRoutesPage } from "./helpers/routes-page.mjs";
import { click, officialRoute, route, within } from "./helpers/routes-harness.mjs";

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const accountResult = (...ids) => ({ accounts: ids.map(id => ({ id, email: `${id}@example.test`, isDefault: false })) });

function accountRequests() {
  const calls = [];
  const module = createModuleGraph(new URL("../src/officialAccountsRequests.ts", import.meta.url), {
    stubs: { "./api": { invoke: () => { const call = deferred(); calls.push(call); return call.promise; } } },
  });
  return { ...module.exports, calls };
}

for (const completion of ["resolve", "reject"]) {
  test(`account mutation supersedes a pending list ${completion} for consumers and cache`, async () => {
    const requests = accountRequests();
    const first = requests.listOfficialAccounts();
    assert.equal(requests.listOfficialAccounts(), first, "in-flight reads are deduplicated");
    const latest = accountResult("new");
    requests.rememberOfficialAccounts(latest);
    requests.calls[0][completion](completion === "resolve" ? accountResult("old") : new Error("old failure"));
    assert.equal(await first, latest);
    assert.equal(await requests.listOfficialAccounts(), latest);
    assert.equal(requests.calls.length, 1);
  });
}

for (const olderFirst of [false, true]) {
  test(`forced account refresh wins with older response ${olderFirst ? "first" : "last"}`, async () => {
    const requests = accountRequests();
    const first = requests.listOfficialAccounts();
    const second = requests.listOfficialAccounts({ force: true });
    assert.equal(requests.listOfficialAccounts(), second);
    const latest = accountResult("latest");
    if (olderFirst) requests.calls[0].resolve(accountResult("old"));
    requests.calls[1].resolve(latest);
    assert.equal(await second, latest);
    if (!olderFirst) requests.calls[0].resolve(accountResult("old"));
    assert.equal(await first, latest);
    assert.equal(await requests.listOfficialAccounts(), latest);
  });
}

test("a failed list can be retried instead of leaving a rejected deduplication promise", async () => {
  const requests = accountRequests();
  const first = requests.listOfficialAccounts();
  requests.calls[0].reject(new Error("offline"));
  await assert.rejects(first, /offline/);
  const retry = requests.listOfficialAccounts();
  requests.calls[1].resolve(accountResult("ok"));
  assert.deepEqual((await retry).accounts.map(account => account.id), ["ok"]);
});

test("a forced account refresh also supersedes a still-fresh cached result for subsequent readers", async () => {
  const requests = accountRequests();
  requests.rememberOfficialAccounts(accountResult("cached"));
  const refresh = requests.listOfficialAccounts({ force: true });
  assert.equal(requests.listOfficialAccounts(), refresh);
  requests.calls[0].resolve(accountResult("refreshed"));
  assert.deepEqual((await refresh).accounts.map(account => account.id), ["refreshed"]);
  assert.equal(requests.calls.length, 1);
});

// 保留 hook 状态和 effect 清理，直接调用真实组件的事件处理器。
function componentHarness(name, props, stubs = {}) {
  let cursor = 0, tree, mounted = true;
  const hooks = [], effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const react = {
    memo: value => value,
    useState(initial) {
      const index = cursor++;
      const cell = hooks[index] ??= { value: typeof initial === "function" ? initial() : initial };
      cell.set ??= next => { if (mounted) cell.value = typeof next === "function" ? next(cell.value) : next; };
      return [cell.value, cell.set];
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useMemo(factory, deps) {
      const index = cursor++, previous = hooks[index];
      if (!previous || !same(previous.deps, deps)) hooks[index] = { deps, value: factory() };
      return hooks[index].value;
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useEffect(effect, deps) {
      const index = cursor++, previous = hooks[index];
      if (previous && same(previous.deps, deps)) return;
      effects.push(() => { previous?.cleanup?.(); hooks[index] = { deps, cleanup: effect() }; });
    },
  };
  const ui = autoStubModule("ui");
  const module = createModuleGraph(new URL(`../src/${name}.tsx`, import.meta.url), { stubs: {
    react,
    "@tabler/icons-react": autoStubModule("icons"),
    "./components/ui": ui,
    "./components/ModelCombobox": autoStubModule(),
    "./components/ModelSettingsFields": autoStubModule(),
    "./SettingsPageHeader": autoStubModule(),
    "./overlayTheme": { readHostTheme: () => "light" },
    "./appUtils": { errorText: error => String(error.message ?? error) },
    ...stubs,
  } });
  const render = () => {
    cursor = 0;
    tree = module.exports[name](props);
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const find = predicate => collectElements(tree, node => predicate(elementProps(node), node));
  const button = label => find((_, node) => elementType(node) === ui.Button && textContent(node).trim() === label)[0];
  const click = label => {
    const node = button(label);
    assert.ok(node, `missing button: ${label}`);
    elementProps(node).onClick(); render();
  };
  render();
  return { render, find, click, ui, props, get tree() { return tree; }, get text() { return textContent(tree); },
    dispose() { hooks.forEach(hook => hook.cleanup?.()); mounted = false; },
  };
}

test("Olem stays inactive without scanning until the user chooses to enable it", async context => {
  const calls = [], choices = [];
  const props = {
    active: true, enabled: false, running: false, status: { available: false },
    local: null, savedLocal: null, runningLocal: null, busy: false, editingDisabled: false,
    onCheck: () => {}, onUpdate: () => {},
    onToggle: async (...args) => { choices.push(args); return true; },
  };
  const h = componentHarness("OlemFileTools", props, {
    "./OlemActions": autoStubModule(),
    "./api": { invoke: async name => { calls.push(name); return { paths: [], versions: {} }; } },
  });
  context.after(() => h.dispose());
  const control = () => elementProps(h.find(p => p["aria-label"] === "启用 Olem 文件工具")[0]);
  assert.equal(control().checked, false);
  assert.equal(control().disabled, false);
  assert.deepEqual(calls, []);
  for (const confirm of [false, true]) {
    control().onCheckedChange(true);
    h.render();
    await flush();
    h.render();
    assert.deepEqual(choices, []);
    assert.equal(calls.at(-1), "discover_local_olem");
    h.click(confirm ? "下载并启用" : "取消");
    await flush();
    h.render();
  }
  assert.deepEqual(choices, [[true, { localPath: null }]]);
  props.status.available = props.enabled = true;
  h.render();
  assert.equal(control().checked, true);
  control().onCheckedChange(false);
  assert.deepEqual(choices.at(-1), [false]);
  props.enabled = false;
  props.running = true;
  props.local = props.savedLocal = { path: "/test/olem", version: "0.1.20", sha256: "old" };
  h.render();
  assert.match(h.text, /下次启动 Codex 时关闭/);
  assert.deepEqual(calls, ["discover_local_olem", "discover_local_olem"]);
  assert.equal(h.find(p => p.onClick === props.onCheck || p.onClick === props.onUpdate).length, 0);
  control().onCheckedChange(true);
  h.render();
  assert.equal(calls.length, 3);
  assert.equal(choices.length, 2, "previously selected local programs still require verification");
});

const emails = (h) => (h.telemetry().accounts ?? []).map((entry) => entry.email);
const existingRoute = () => route({ id: "existing", name: "Existing", shortName: "ex", baseUrl: "https://existing.test", apiKeyConfigured: false });

// 线路编辑抽屉的「快速导入」先读剪贴板；这里控制每一次读取何时返回。
async function routeHarness(context) {
  const reads = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { readText() { const read = deferred(); reads.push(read); return read.promise; } } } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
  });
  const h = await mountRoutesPage(context, { profiles: [existingRoute()], props: { active: false } });
  return Object.assign(h, {
    reads,
    newRoute: () => h.selectMenu("添加线路或账号", "第三方线路"),
    quickImport: () => h.press(h.button("快速导入")),
    closeDrawer: () => h.press(h.byLabel("关闭")[0]),
    value: (id) => elementProps(h.byId(id))?.value,
  });
}

test("official WS switch follows the saved preference and SIWC default", async (context) => {
  for (const [siwc, preference, expected] of [[true, false, false], [true, true, true], [true, undefined, false], [false, undefined, true]]) {
    const h = await mountRoutesPage(context, {
      accounts: [{ id: "one", isDefault: true }],
      profiles: [officialRoute({ id: "official-one", name: "one", officialAccountId: "one", officialSiwc: siwc, officialWebsockets: preference })],
      props: { active: false },
    });
    h.toggleRow("one");
    const toggle = () => h.byLabel("线路 one WS 优先")[0];
    assert.equal(elementProps(toggle())["aria-checked"], expected, `siwc=${siwc} preference=${preference}`);
    // 切换即保存这一项，线路的其余字段原样带回。
    h.press(toggle());
    const [[saved]] = h.emitted("saveRoute");
    assert.equal(saved.officialWebsockets, !expected);
    assert.equal(saved.id, "official-one");
    assert.equal(saved.officialSiwc, siwc);
  }
});

const payload = (key = "new-key") => JSON.stringify({ _type: "newapi_channel_conn", key, url: "https://new.test" });

for (const change of ["close", "new-draft", "existing-route"]) {
  test(`delayed clipboard results are ignored after ${change}`, async (context) => {
    const h = await routeHarness(context);
    h.newRoute();
    h.quickImport();
    if (change === "existing-route") {
      h.selectMenu("线路 Existing 的更多操作", "编辑线路");
      assert.equal(textContent(h.byClass("rt-drawer-title")[0]), "编辑线路");
    } else {
      h.closeDrawer();
      if (change === "new-draft") h.newRoute();
    }
    h.reads[0].resolve(payload()); await h.settle();
    assert.equal(h.value("route-key-input"), change === "close" ? undefined : "");
    assert.doesNotMatch(h.text(), /已从连接信息填入/);
  });
}

test("the latest clipboard request wins when reads complete in reverse order", async (context) => {
  const h = await routeHarness(context);
  h.newRoute(); h.quickImport(); h.quickImport();
  h.reads[1].resolve(payload("latest-key")); await h.settle();
  assert.equal(h.value("route-key-input"), "latest-key");
  assert.equal(h.value("route-url-input"), "https://new.test");
  assert.match(h.text(), /已从连接信息填入 URL 与 Key，确认短名称后保存/);
  h.reads[0].resolve(payload("stale-key")); await h.settle();
  assert.equal(h.value("route-key-input"), "latest-key");
});

test("an old clipboard failure does not open the manual import panel in a new draft", async (context) => {
  const h = await routeHarness(context);
  h.newRoute(); h.quickImport(); h.press(h.button("取消")); h.newRoute();
  h.reads[0].reject(new Error("denied")); await h.settle();
  assert.equal(h.byClass("rt-import").length, 0);
  // 读不到剪贴板时，当前这张草稿自己的请求才展开手动粘贴面板。
  h.quickImport();
  h.reads[1].reject(new Error("denied")); await h.settle();
  assert.equal(h.byClass("rt-import").length, 1);
  h.type(h.byLabel("快捷导入连接信息")[0], payload("pasted-key"));
  assert.equal(h.value("route-key-input"), "pasted-key");
  assert.equal(h.byClass("rt-import").length, 0);
});

test("the routes page keeps mutation results when its earlier account refresh resolves or fails", async (context) => {
  for (const completion of ["resolve", "reject"]) {
    const list = deferred();
    const h = await mountRoutesPage(context, { listAccounts: () => list.promise, props: { active: false } });
    assert.equal(h.telemetry().accounts, null);
    h.selectMenu("添加线路或账号", "导入当前 Codex 登录");
    assert.equal(h.requests.at(-1).command, "import_current_codex_login");
    h.requests.at(-1).resolve(accountResult("added")); await h.settle();
    assert.deepEqual(emails(h), ["added@example.test"]);
    list[completion](completion === "resolve" ? accountResult("old") : new Error("stale error"));
    await h.settle();
    assert.deepEqual(emails(h), ["added@example.test"]);
    assert.equal(h.telemetry().loadError, "");
    assert.equal(h.changed.length, 1);
    // 回到页面：线路表按最新的账号与线路配置显示。
    h.setActive(true);
    assert.match(h.text(), /added@example.test/);
    assert.doesNotMatch(h.text(), /old@example.test|stale error/);
    h.unmount();
  }
});

async function accountPanelHarness(context, ids = ["old"], options = {}) {
  const h = await mountRoutesPage(context, {
    accounts: ids.map((id) => ({ id, email: `${id}@example.test`, isDefault: false })),
    props: { active: false },
    ...options,
  });
  const usageCalls = () => h.calls("query_official_account_usage");
  /** 手动刷新额度，返回这次发出的额度请求。 */
  const refresh = (id = ids[0]) => {
    h.selectMenu(`线路 ${id} 的更多操作`, "刷新额度");
    return usageCalls().at(-1);
  };
  const invalidateUsage = async (id = ids[0]) => {
    refresh(id).resolve({ status: "error", reason: "official_account_invalid" });
    await h.settle();
    assert.equal(h.requests.at(-1).command, "refresh_official_account_routes");
    return h.requests.at(-1);
  };
  return Object.assign(h, { ids, usageCalls, refresh, invalidateUsage, usage: (id = ids[0]) => h.telemetry().usages[id] });
}

test("额度窗口区只包含实际窗口，重置次数与旧数据提示各占一处", async (context) => {
  const h = await accountPanelHarness(context);
  h.toggleRow("old");
  const hourly = { windowMinutes: 300, usedPercent: 0 };
  const weekly = { windowMinutes: 10080, usedPercent: 9 };
  for (const [primary, secondary] of [[null, weekly], [hourly, null], [hourly, weekly]]) {
    h.refresh().resolve({ status: "ok", primary, secondary, resetCredits: { availableCount: 3 }, stale: true });
    await h.settle();
    const card = within(h.byLabel("old 的额度与通道")[0]);
    assert.equal(textContent(card.byClass("rt-side-meta")[0]), "主动重置 3 次");
    assert.equal(textContent(card.host((_props, node) => node.type === "small")[0]), "上次成功数据");
    const windows = within(card.byClass("rt-windows")[0]).byClass("rt-window");
    assert.equal(windows.length, [primary, secondary].filter(Boolean).length);
    assert.deepEqual(
      windows.map((node) => textContent(within(node).byClass("rt-window-code")[0])),
      [primary && "5H", secondary && "7D"].filter(Boolean),
    );
    // 列表行同样只画实际存在的窗口，并标出这是上次成功读取的数据。
    const quota = within(h.row("official-old")).byClass("rt-quota")[0];
    assert.equal(within(quota).byClass("rt-quota-item").length, windows.length);
    assert.equal(elementProps(quota)["data-stale"], true);
    assert.equal(elementProps(quota).title, "上次成功读取的额度");
  }
});

test("账号额度区分实际耗尽与不足 1% 的余量", async (context) => {
  const h = await accountPanelHarness(context);
  h.toggleRow("old");
  for (const [usedPercent, expected] of [[99.9, "<1%"], [100, "0%"], [99, "1%"], [16, "84%"]]) {
    h.refresh().resolve({ status: "ok", primary: { windowMinutes: 300, usedPercent } });
    await h.settle();
    const [window] = h.byClass("rt-window");
    assert.ok(textContent(window).includes(`剩余 ${expected}`));
    assert.equal(elementProps(window).title, `已消耗 ${usedPercent}%，剩余 ${expected}`);
    assert.equal(elementProps(within(h.row("official-old")).byClass("rt-quota-item")[0]).title, `5H 剩余 ${expected}`);
  }
  // 额度用尽直接体现在线路状态上，不必展开。
  h.refresh().resolve({ status: "ok", primary: { windowMinutes: 300, usedPercent: 100 } });
  await h.settle();
  assert.equal(textContent(within(h.row("official-old")).byClass("rt-status")[1]), "额度用尽");
});

test("official routes show their own renewal date in the expanded card", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 12, 20, 0).getTime() });
  const h = await accountPanelHarness(context, ["one", "two"]);
  for (const [id, date] of [["one", new Date(2026, 10, 18, 21, 38)], ["two", new Date(2026, 10, 15, 21, 38)]]) {
    const request = h.refresh(id);
    assert.equal(request.args.accountId, id);
    request.resolve({ status: "ok", subscriptionActiveUntil: date.getTime() / 1000 });
    await h.settle();
  }
  const meta = (id) => {
    h.toggleRow(id);
    return textContent(h.byClass("rt-side-meta")[0]);
  };
  assert.equal(meta("one"), "6天后续费（11月18日 21:38）");
  assert.equal(meta("two"), "3天后续费（11月15日 21:38）");
});

test("official route renewal handles short intervals and hides missing or invalid dates", async (context) => {
  const now = new Date(2026, 10, 12, 20, 0).getTime();
  context.mock.timers.enable({ apis: ["Date"], now });
  const h = await accountPanelHarness(context);
  h.toggleRow("old");
  for (const [snapshot, expected] of [
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 86400 }, "1天后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 7200 }, "2小时后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 90 }, "2分钟后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 - 1 }, "续费时间已过"],
    [{ status: "error", subscriptionActiveUntil: now / 1000 + 86400 }, null],
    ...[undefined, null, 0, -1, true, "1800000000", Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]
      .map((subscriptionActiveUntil) => [{ status: "ok", subscriptionActiveUntil }, null]),
  ]) {
    h.refresh().resolve(snapshot);
    await h.settle();
    const rows = h.byClass("rt-side-meta");
    assert.equal(rows.length, expected === null ? 0 : 1);
    if (expected !== null) assert.ok(textContent(rows[0]).includes(expected));
    assert.doesNotMatch(h.text(), /Invalid Date|NaN/);
  }
});

test("hiding a retained routes page stops queued usage requests and reopening refreshes", async (context) => {
  const h = await accountPanelHarness(context, ["one", "two", "three"]);
  // 本机用量和价格按页面查询，不能按账号重复发起。
  const overviewCalls = () => h.requests.filter((call) =>
    call.command === "query_native_quota_usage" || call.command === "query_quota_pricing");
  assert.deepEqual(h.requests, [], "a hidden page reads nothing");
  h.setActive(true);
  assert.equal(h.usageCalls().length, 1);
  assert.deepEqual(
    [...new Set(h.requests.map((call) => call.command))].sort(),
    ["query_native_quota_usage", "query_official_account_cooldowns", "query_official_account_usage", "query_quota_pricing"],
  );
  assert.equal(overviewCalls().length, 2);
  h.setActive(false);
  h.usageCalls()[0].resolve({ status: "ok" });
  await h.settle();
  assert.equal(h.usageCalls().length, 1, "hidden pages must not query the remaining accounts");
  assert.equal(overviewCalls().length, 2);
  h.setActive(true);
  assert.equal(h.usageCalls().length, 2);
  assert.equal(overviewCalls().length, 4);
  assert.equal(h.usageCalls()[1].args.accountId, "one");
  h.setActive(false);
  h.usageCalls()[1].resolve({ status: "ok" });
  await h.settle();
});

// 页面还并行读取冷却、价格和窗口用量，订阅队列断言只观察这两个接口。
async function subscriptionPanelHarness(context, ids) {
  const h = await accountPanelHarness(context, ids);
  const requests = () => h.requests.filter((call) => call.command === "query_official_account_usage" ||
    call.command === "query_official_account_subscription");
  return { h, requests };
}

test("官方线路按本地时间显示套餐到期日，重新打开复用结果，手动刷新重新查询", async (context) => {
  const { h, requests } = await subscriptionPanelHarness(context, ["personal"]);
  h.toggleRow("personal");
  const open = async (planType, authGeneration = 1) => {
    h.setActive(false);
    h.setActive(true);
    assert.equal(requests().at(-1).command, "query_official_account_usage");
    requests().at(-1).resolve({ status: "ok", planType, authGeneration });
    await h.settle();
  };
  await open("plus");
  assert.match(h.text(), /正在查询到期时间/);
  assert.equal(requests()[1].command, "query_official_account_subscription");
  assert.equal(requests()[1].args.accountId, "personal");
  const expiresAt = new Date(2099, 0, 3, 5, 7).getTime() / 1000;
  requests()[1].resolve({ subscriptionExpiresAt: expiresAt });
  await h.settle();
  assert.match(h.text(), /套餐到期 2099-01-03 05:07/);

  await open("plus");
  assert.equal(requests().length, 3);
  assert.match(h.text(), /套餐到期 2099-01-03 05:07/);
  h.refresh("personal");
  assert.equal(requests()[3].args.forceRefresh, true);
  requests()[3].resolve({ status: "ok", planType: "plus", authGeneration: 1 });
  await h.settle();
  assert.equal(requests()[4].command, "query_official_account_subscription");
  requests()[4].resolve({ subscriptionExpiresAt: null });
  await h.settle();
  assert.match(h.text(), /官方未提供到期时间/);
  assert.doesNotMatch(h.text(), /2099-/);

  await open("plus", 2);
  assert.equal(requests().at(-1).command, "query_official_account_subscription");
  requests().at(-1).resolve({ subscriptionExpiresAt: expiresAt });
  await h.settle();
  await open("free", 2);
  assert.equal(requests().at(-1).command, "query_official_account_usage");
  assert.doesNotMatch(h.text(), /2099-|正在查询到期时间/);
});

test("订阅查询失败保留额度，切走后停止排队的订阅查询", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { h, requests } = await subscriptionPanelHarness(context, ["one", "two", "three"]);
  const usage = { status: "ok", planType: "pro", primary: { windowMinutes: 300, usedPercent: 12 } };
  h.setActive(true);
  requests()[0].resolve(usage);
  await h.settle();
  assert.equal(requests()[1].command, "query_official_account_subscription");
  context.mock.timers.tick(200);
  await h.settle();
  assert.equal(requests()[2].args.accountId, "two", "等待订阅期间仍可查询其他账号的额度");
  requests()[2].resolve(usage);
  await h.settle();
  requests()[1].reject(new Error("官方订阅接口返回 403"));
  await h.settle();
  h.toggleRow("one");
  assert.match(h.text(), /到期时间查询失败/);
  assert.equal(Object.values(h.telemetry().usages).filter((snapshot) => snapshot?.primary?.usedPercent === 12).length, 2);
  assert.deepEqual(within(h.row("official-one")).byClass("rt-quota-item").map((item) => elementProps(item).title), ["5H 剩余 88%"]);
  assert.equal(requests()[3].command, "query_official_account_subscription");
  assert.equal(requests()[3].args.accountId, "two");
  context.mock.timers.tick(200);
  await h.settle();
  requests()[4].resolve(usage);
  await h.settle();
  h.setActive(false);
  requests()[3].resolve({ subscriptionExpiresAt: new Date(2099, 0, 3, 5, 7).getTime() / 1000 });
  await h.settle();
  assert.equal(requests().length, 5, "不再查询第三个账号的订阅");
  assert.doesNotMatch(h.text(), /2099-/);
});

test("订阅失败后一分钟内只刷新额度，更换凭据后立即重查订阅", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { h, requests } = await subscriptionPanelHarness(context);
  h.toggleRow("old");
  const reopen = async (authGeneration = 1) => {
    h.setActive(false);
    h.setActive(true);
    assert.equal(requests().at(-1).command, "query_official_account_usage");
    requests().at(-1).resolve({ status: "ok", planType: "plus", authGeneration });
    await h.settle();
  };
  await reopen();
  requests()[1].reject(new Error("官方订阅接口返回 403"));
  await h.settle();
  context.mock.timers.tick(59_999);
  await reopen();
  assert.equal(requests().length, 3);
  assert.match(h.text(), /到期时间查询失败/);
  h.refresh();
  assert.equal(requests()[3].args.forceRefresh, true);
  requests()[3].resolve({ status: "ok", planType: "plus", authGeneration: 1 });
  await h.settle();
  assert.equal(requests().length, 4);
  context.mock.timers.tick(1);
  await reopen();
  assert.equal(requests()[5].command, "query_official_account_subscription");
  requests()[5].reject(new Error("官方订阅接口返回 403"));
  await h.settle();
  await reopen(2);
  assert.equal(requests()[7].command, "query_official_account_subscription");
  requests()[7].resolve({ subscriptionExpiresAt: null });
  await h.settle();
  assert.match(h.text(), /官方未提供到期时间/);
});

test("排队中的账号可手动刷新，轮到原任务时不重复查询", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { h, requests } = await subscriptionPanelHarness(context, ["one", "two"]);
  const usage = { status: "ok", planType: "plus", authGeneration: 1 };
  h.setActive(true);
  requests()[0].resolve(usage);
  await h.settle();
  context.mock.timers.tick(200);
  await h.settle();
  requests()[2].resolve(usage);
  await h.settle();
  // 只有正在查询订阅的账号禁用刷新；排队中的账号仍可手动刷新。
  assert.deepEqual(Object.keys(h.telemetry().usagePending), ["one"]);
  h.toggleRow("one");
  assert.equal(elementProps(h.byLabel("正在刷新额度")[0]).disabled, true);
  h.toggleRow("two");
  assert.equal(elementProps(h.byLabel("刷新额度")[0]).disabled, false);
  h.press(h.byLabel("刷新额度")[0]);
  assert.deepEqual(requests()[3].args, { accountId: "two", forceRefresh: true });
  requests()[3].resolve(usage);
  await h.settle();
  assert.equal(requests()[4].command, "query_official_account_subscription");
  assert.equal(requests()[4].args.accountId, "two");
  requests()[4].resolve({ subscriptionExpiresAt: null });
  await h.settle();
  requests()[1].resolve({ subscriptionExpiresAt: null });
  await h.settle();
  assert.equal(requests().length, 5);
  assert.deepEqual(h.telemetry().usagePending, {});
  assert.equal(elementProps(h.byLabel("刷新额度")[0]).disabled, false);
});

test("重新打开页面时自动订阅队列不等待上次的慢请求", async (context) => {
  const { h, requests } = await subscriptionPanelHarness(context);
  h.toggleRow("old");
  for (let i = 0; i < 2; i++) {
    h.setActive(true);
    requests().at(-1).resolve({ status: "ok", planType: "plus" });
    await h.settle();
    assert.equal(requests().at(-1).command, "query_official_account_subscription");
    if (i === 0) h.setActive(false);
  }
  requests()[3].resolve({ subscriptionExpiresAt: null });
  await h.settle();
  requests()[1].reject(new Error("上次请求超时"));
  await h.settle();
  assert.match(h.text(), /官方未提供到期时间/);
  assert.equal(elementProps(h.byLabel("刷新额度")[0]).disabled, false);
});

test("手动刷新后切走，旧请求不能覆盖重新打开后查到的订阅或缓存", async (context) => {
  const { h, requests } = await subscriptionPanelHarness(context);
  h.toggleRow("old");
  const usage = { status: "ok", planType: "plus", authGeneration: 1 };
  const reopen = async () => {
    h.setActive(false);
    h.setActive(true);
    requests().at(-1).resolve(usage);
    await h.settle();
  };
  await reopen();
  requests().at(-1).resolve({ subscriptionExpiresAt: null });
  await h.settle();
  h.refresh();
  requests().at(-1).resolve(usage);
  await h.settle();
  const old = requests().at(-1);
  assert.equal(old.command, "query_official_account_subscription");
  await reopen();
  assert.notEqual(requests().at(-1), old);
  assert.equal(requests().at(-1).command, "query_official_account_subscription");
  requests().at(-1).resolve({ subscriptionExpiresAt: new Date(2099, 0, 3, 5, 7).getTime() / 1000 });
  await h.settle();
  old.resolve({ subscriptionExpiresAt: null });
  await h.settle();
  assert.match(h.text(), /套餐到期 2099-/);
  await reopen();
  assert.equal(requests().at(-1).command, "query_official_account_usage");
  assert.match(h.text(), /套餐到期 2099-/);
});

for (const completion of ["resolve", "reject"]) {
  test(`account mutation supersedes an earlier route refresh ${completion}`, async (context) => {
    const h = await accountPanelHarness(context);
    const refresh = await h.invalidateUsage();
    h.selectMenu("添加线路或账号", "导入当前 Codex 登录");
    const latest = accountResult("added");
    h.requests.at(-1).resolve(latest); await h.settle();
    refresh[completion](completion === "resolve" ? accountResult("old") : new Error("stale route failure"));
    await h.settle();
    assert.deepEqual(emails(h), ["added@example.test"]);
    h.setActive(true);
    assert.match(h.text(), /added@example.test/);
    assert.doesNotMatch(h.text(), /old@example.test|stale route failure/);
    assert.deepEqual(h.changed, [latest]);
    assert.deepEqual(h.remembered, [latest]);
  });

  test(`the newest route refresh wins over an older ${completion}`, async (context) => {
    const h = await accountPanelHarness(context, ["first", "second"]);
    const first = await h.invalidateUsage("first");
    const second = await h.invalidateUsage("second");
    const latest = accountResult("latest");
    second.resolve(latest); await h.settle();
    first[completion](completion === "resolve" ? accountResult("stale") : new Error("stale failure"));
    await h.settle();
    assert.deepEqual(emails(h), ["latest@example.test"]);
    h.setActive(true);
    assert.match(h.text(), /latest@example.test/);
    assert.doesNotMatch(h.text(), /stale/);
    assert.deepEqual(h.changed, [latest]);
    assert.deepEqual(h.remembered, [latest]);
  });

  test(`an unmounted routes page ignores a route refresh ${completion}`, async (context) => {
    const h = await accountPanelHarness(context);
    const refresh = await h.invalidateUsage();
    h.unmount();
    refresh[completion](completion === "resolve" ? accountResult("stale") : new Error("stale failure"));
    await flush();
    assert.deepEqual(h.changed, []);
    assert.deepEqual(h.remembered, []);
  });
}

for (const kind of ["login", "siwc"]) {
  const start = (h) => {
    if (kind === "login") h.selectMenu("添加线路或账号", "官方账号");
    else {
      h.toggleRow("old");
      h.press(h.byLabel("启用官方直连")[0]);
    }
    assert.equal(h.requests.at(-1).command, `start_official_account_${kind}`);
    h.requests.at(-1).resolve({ loginId: "session", authUrl: "https://auth.test" });
  };
  const polls = (h) => h.calls(`poll_official_account_${kind}`);
  const openDialog = (h) => h.byType(h.ui.Dialog).filter((node) => elementProps(node).open);

  test(`${kind} polling waits between requests and clears the retry timer on close`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const h = await accountPanelHarness(context);
    start(h);
    await h.settle();
    assert.deepEqual(polls(h).map((call) => call.args), [{ loginId: "session" }]);
    polls(h)[0].resolve({ status: "wait" }); await h.settle();
    assert.equal(polls(h).length, 1);
    context.mock.timers.tick(1499);
    assert.equal(polls(h).length, 1);
    context.mock.timers.tick(1);
    assert.equal(polls(h).length, 2);
    polls(h)[1].resolve({ status: "wait" }); await h.settle();
    elementProps(openDialog(h)[0]).onOpenChange(false); h.flush(); h.requests.at(-1).resolve({});
    context.mock.timers.tick(1500);
    assert.equal(polls(h).length, 2);
  });

  test(`${kind} polling stops after cancellation or unmount`, async (context) => {
    for (const finish of ["cancel", "unmount"]) {
      const h = await accountPanelHarness(context);
      start(h);
      await h.settle();
      const poll = h.requests.at(-1);
      assert.equal(poll.command, `poll_official_account_${kind}`);
      if (finish === "cancel") {
        elementProps(openDialog(h)[0]).onOpenChange(false); h.flush();
        assert.equal(h.requests.at(-1).command, `cancel_official_account_${kind}`);
        assert.deepEqual(h.requests.at(-1).args, { loginId: "session" });
        h.requests.at(-1).resolve({});
      } else h.unmount();
      poll.resolve({ ...accountResult("added"), status: "ok" }); await flush();
      assert.deepEqual(h.changed, []);
      assert.deepEqual(h.notices, []);
    }
  });

  test(`${kind} polling commits a successful authorization once`, async (context) => {
    const h = await accountPanelHarness(context);
    start(h);
    await h.settle();
    h.requests.at(-1).resolve({ ...accountResult("added"), status: "ok" });
    await h.settle();
    assert.deepEqual(emails(h), ["added@example.test"]);
    assert.equal(h.changed.length, 1);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].tone, "success");
    assert.equal(openDialog(h).length, 0);
  });

  test(`${kind} polling reports a failed or expired authorization inside the dialog`, async (context) => {
    const h = await accountPanelHarness(context);
    start(h);
    await h.settle();
    h.requests.at(-1).resolve({ status: "expired" });
    await h.settle();
    const [dialog] = openDialog(h);
    assert.equal(textContent(within(dialog).byRole("alert")[0]), kind === "login" ? "登录已过期，请重新开始" : "授权已过期，请重新开始");
    assert.equal(h.notices.length, 0);
    // 「重新开始」发起新的会话。
    click(within(dialog).button("重新开始"));
    h.flush();
    assert.equal(h.calls(`start_official_account_${kind}`).length, 2);
  });
}

test("account export downloads the server-named file without account mutations", async (context) => {
  const h = await accountPanelHarness(context);
  h.toggleRow("old");
  const exportButton = () => h.byLabel("导出官方账号 old")[0];
  assert.ok(exportButton());
  h.press(exportButton());
  assert.equal(h.requests.at(-1).command, "export_official_account_credential");
  assert.deepEqual(h.requests.at(-1).args, { accountId: "old" });
  assert.equal(elementProps(exportButton())["aria-busy"], true);
  h.requests.at(-1).resolve({
    status: "ok",
    fileName: "served-account.json",
    content: "{\"refresh_token\":\"secret\"}",
  });
  await h.settle();
  assert.deepEqual(h.downloads, [[
    "served-account.json",
    "{\"refresh_token\":\"secret\"}",
    "application/json;charset=utf-8",
  ]]);
  assert.deepEqual(h.notices, [{ tone: "success", text: "账号文件已导出，请妥善保管，不要分享给他人" }]);
  assert.equal(h.requests.some((call) => call.command === "set_default_official_account"
    || call.command === "remove_official_account"), false);
  // 行末菜单里也能导出，走同一条路径。
  h.selectMenu("线路 old 的更多操作", "导出账号文件");
  assert.equal(h.calls("export_official_account_credential").length, 2);
});

test("account export reports failures and leaves the account idle", async (context) => {
  const h = await accountPanelHarness(context);
  h.toggleRow("old");
  h.press(h.byLabel("导出官方账号 old")[0]);
  h.requests.at(-1).reject(new Error("export denied"));
  await h.settle();
  assert.equal(h.downloads.length, 0);
  assert.deepEqual(h.notices, [{ tone: "error", text: "export denied" }]);
  assert.equal(elementProps(h.byLabel("导出官方账号 old")[0])["aria-busy"], undefined);
  assert.equal(elementProps(h.byLabel("导出官方账号 old")[0]).disabled, false);
  // 服务端返回空内容时同样按失败处理，不下载空文件。
  h.press(h.byLabel("导出官方账号 old")[0]);
  h.requests.at(-1).resolve({ status: "ok", fileName: "a.json", content: "  " });
  await h.settle();
  assert.equal(h.downloads.length, 0);
  assert.deepEqual(h.notices.at(-1), { tone: "error", text: "账号文件内容无效，请重试" });
});

test("manual account file content uses the existing import path and stale reads are ignored", async (context) => {
  const h = await accountPanelHarness(context);
  const openManual = () => h.selectMenu("添加线路或账号", "粘贴 Token 或导入文件");
  const dialog = () => h.byType(h.ui.Dialog)[0];
  openManual();
  const input = () => h.byLabel("选择 Codey 导出的账号文件")[0];
  const firstText = deferred();
  elementProps(input()).onChange({
    target: { value: "chosen", files: [{ name: "first.json", size: 10, text: () => firstText.promise }] },
  });
  h.flush();
  assert.equal(textContent(within(dialog()).byType(h.ui.Button)[0]), "正在读取");
  h.press(within(dialog()).button("取消"));
  openManual();
  const secondText = deferred();
  elementProps(input()).onChange({
    target: { value: "chosen", files: [{ name: "second.json", size: 10, text: () => secondText.promise }] },
  });
  secondText.resolve("{\"refresh_token\":\"latest\"}"); await h.settle();
  firstText.resolve("{\"refresh_token\":\"stale\"}"); await h.settle();
  const editor = h.byLabel("Refresh Token 或 OAuth JSON")[0];
  assert.equal(elementProps(editor).value, "{\"refresh_token\":\"latest\"}");
  assert.match(h.text(), /已载入 second\.json/);
  assert.doesNotMatch(h.text(), /已载入 first\.json/);
  h.press(within(dialog()).button("添加"));
  assert.deepEqual(h.requests.at(-1).args, { credential: "{\"refresh_token\":\"latest\"}" });
  h.requests.at(-1).resolve(accountResult("imported"));
  await h.settle();
  assert.deepEqual(emails(h), ["imported@example.test"]);
  h.setActive(true);
  assert.match(h.text(), /imported@example.test/);
});

test("plugin route refresh reports failures without changing the completed plugin operation", async () => {
  // 执行 App 中实际注册的刷新回调，依赖边界使用内存替身。
  const source = ts.createSourceFile("App.tsx", readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback, reload;
  const visit = node => {
    if (ts.isBinaryExpression(node) && node.left.getText(source) === "refreshPluginRoutesRef.current") callback = node.right;
    // 刷新回调与弹窗重开、冲突重试共用同一段重载合并流程。
    if (ts.isFunctionDeclaration(node) && node.name?.text === "reloadMergedConfig") reload = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(callback);
  assert.ok(reload);
  const compiled = ts.transpileModule(`${reload.getText(source)}\nconst callback = ${callback.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const notices = [], applied = [];
  let result = deferred();
  const refresh = new Function("invoke", "adoptRouteConfig", "setDirty", "setProviderStatus", "setModelState", "setNotice", "errorText", "draftConfigRef", `${compiled}; return callback;`)(
    () => result.promise, config => { applied.push(config); return { dirty: false }; }, () => {}, () => {}, () => {}, notice => notices.push(notice), error => error.message, { current: null },
  );
  refresh(); result.reject(new Error("offline")); await flush();
  assert.equal(applied.length, 0);
  assert.equal(notices[0].tone, "error");
  assert.match(notices[0].text, /offline/);
  assert.match(notices[0].text, /已完成的插件操作无需重复/);
  result = deferred(); refresh(); result.resolve({ config: { settingsRevision: 2 } }); await flush();
  assert.deepEqual(applied, [{ settingsRevision: 2 }]);
});
