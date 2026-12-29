import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { autoStubModule, collectElements, createModuleGraph, elementProps, elementType, textContent } from "./helpers/jsx-tree.mjs";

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
    "./OfficialAccountsPanel": autoStubModule(),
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

function modelProps() {
  return {
    config: {
      localRouterEnabled: true, miscModel: "", profiles: [{ id: "existing", name: "Existing", shortName: "ex", authMode: "apiKey", baseUrl: "https://existing.test", apiKey: "", upstreamProtocol: "openaiResponses" }],
      selectedModelsByProvider: {}, declaredOfficialModelsByProvider: {}, modelContextByProvider: {}, routeRequestLog: { enabled: false },
    },
    modelState: { officialModels: [], officialModelIds: [], thirdPartyModels: [] },
    currentProvider: null, officialAccountAvailable: true, isBusy: false, active: false,
  };
}

function routeHarness(context) {
  const reads = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { readText() { const read = deferred(); reads.push(read); return read.promise; } } } });
  const harness = componentHarness("ModelSection", modelProps(), { "./api": { invoke: async () => ({}) } });
  context.after(() => {
    harness.dispose();
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
  });
  return { ...harness, reads, get tree() { return harness.tree; }, get text() { return harness.text; } };
}

test("official WS badge follows the saved preference and SIWC default", () => {
  for (const [siwc, preference, expected] of [[true, false, 0], [true, true, 1], [true, undefined, 0], [false, undefined, 1]]) {
    const props = modelProps();
    Object.assign(props.config.profiles[0], { authMode: "officialAccount", officialAccount: true, officialSiwc: siwc, officialWebsockets: preference });
    const view = componentHarness("ModelSection", props);
    try {
      assert.equal(view.find(item => item.title?.startsWith?.("已开启 WS 优先")).length, expected);
    } finally {
      view.dispose();
    }
  }
});
const payload = (key = "new-key") => JSON.stringify({ _type: "newapi_channel_conn", key, url: "https://new.test" });
const value = (harness, id) => elementProps(harness.find(props => props.id === id)[0])?.value;

for (const change of ["close", "new-draft", "existing-route"]) {
  test(`delayed clipboard results are ignored after ${change}`, async context => {
    const h = routeHarness(context);
    h.click("新增线路");
    h.click("快速导入");
    if (change === "existing-route") {
      const edit = h.find(props => props["aria-label"] === "编辑线路 Existing")[0];
      assert.ok(edit);
      elementProps(edit).onClick(); h.render();
    } else {
      const dialog = h.find((_, node) => elementType(node) === h.ui.Dialog && elementProps(node).open)[0];
      elementProps(dialog).onOpenChange(false); h.render();
      if (change === "new-draft") h.click("新增线路");
    }
    h.reads[0].resolve(payload()); await flush(); h.render();
    assert.equal(value(h, "route-key-input"), change === "close" ? undefined : "");
    assert.doesNotMatch(h.text, /已从连接信息填入/);
  });
}

test("the latest clipboard request wins when reads complete in reverse order", async context => {
  const h = routeHarness(context);
  h.click("新增线路"); h.click("快速导入"); h.click("快速导入");
  h.reads[1].resolve(payload("latest-key")); await flush(); h.render();
  assert.equal(value(h, "route-key-input"), "latest-key");
  h.reads[0].resolve(payload("stale-key")); await flush(); h.render();
  assert.equal(value(h, "route-key-input"), "latest-key");
});

test("an old clipboard failure does not open the manual import panel in a new draft", async context => {
  const h = routeHarness(context);
  h.click("新增线路"); h.click("快速导入"); h.click("取消"); h.click("新增线路");
  h.reads[0].reject(new Error("denied")); await flush(); h.render();
  assert.equal(h.find(props => props.className === "route-import-panel").length, 0);
});

test("account panel keeps mutation results when its earlier refresh resolves or fails", async () => {
  for (const completion of ["resolve", "reject"]) {
    const list = deferred(), mutation = deferred(), loaded = [], changed = [];
    const h = componentHarness("OfficialAccountsPanel", {
      officialAccountAvailable: true, isBusy: false, active: false, popupContainer: null,
      onAccountsLoaded: accounts => loaded.push(accounts), onAccountsChanged: result => changed.push(result), onNotice() {},
    }, {
      "./officialAccountsRequests": { listOfficialAccounts: () => list.promise, rememberOfficialAccounts() {} },
      "./api": { invoke: command => { assert.equal(command, "import_current_codex_login"); return mutation.promise; } },
    });
    h.click("导入当前登录"); mutation.resolve(accountResult("added")); await flush(); h.render();
    assert.match(h.text, /added@example.test/);
    list[completion](completion === "resolve" ? accountResult("old") : new Error("stale error"));
    await flush(); h.render();
    assert.match(h.text, /added@example.test/);
    assert.doesNotMatch(h.text, /old@example.test|stale error/);
    assert.equal(loaded.length, 0);
    assert.equal(changed.length, 1);
    h.dispose();
  }
});

async function accountPanelHarness(context, ids = ["old"]) {
  const calls = [], loaded = [], changed = [], remembered = [], notices = [], downloads = [];
  const h = componentHarness("OfficialAccountsPanel", {
    officialAccountAvailable: true, isBusy: false, active: false, popupContainer: null,
    onAccountsLoaded: accounts => loaded.push(accounts), onAccountsChanged: result => changed.push(result),
    onNotice: notice => notices.push(notice),
  }, {
    "./officialAccountsRequests": {
      listOfficialAccounts: async () => accountResult(...ids),
      rememberOfficialAccounts: result => remembered.push(result),
    },
    "./api": { invoke: (command, args) => { const call = { command, args, ...deferred() }; calls.push(call); return call.promise; } },
    "./features/codex-extensions/download": {
      downloadResource: (...args) => downloads.push(args),
    },
  });
  context.after(() => h.dispose());
  await flush(); h.render();
  const invalidateUsage = async (index = 0) => {
    const button = h.find(props => props["aria-label"] === "刷新额度")[index];
    assert.ok(button);
    elementProps(button).onClick();
    calls.at(-1).resolve({ status: "error", reason: "official_account_invalid" });
    await flush(); h.render();
    assert.equal(calls.at(-1).command, "refresh_official_account_routes");
    return calls.at(-1);
  };
  return { h, calls, loaded, changed, remembered, notices, downloads, invalidateUsage };
}

test("额度卡片网格只包含实际窗口，重置次数与旧数据提示独占上下行", async context => {
  const { h } = await accountPanelHarness(context);
  const usage = h.find(props => props.accountId === "old" && "windowUsages" in props)[0];
  const renderUsage = elementType(usage);
  const hourly = { windowMinutes: 300, usedPercent: 0 };
  const weekly = { windowMinutes: 10080, usedPercent: 9 };
  for (const [primary, secondary] of [[null, weekly], [hourly, null], [hourly, weekly]]) {
    const view = renderUsage({
      ...elementProps(usage),
      snapshot: { status: "ok", primary, secondary, resetCredits: { availableCount: 3 }, stale: true },
    });
    const [credits, grid, stale] = elementProps(view).children;
    assert.ok(textContent(credits).includes("主动重置次数：3"));
    assert.equal(textContent(stale), "上次成功数据");
    assert.equal(elementProps(grid)?.className, "official-account-usage-grid", "提示之间应有独立的额度网格");
    const cards = elementProps(grid).children;
    assert.equal(cards.length, [primary, secondary].filter(Boolean).length);
    assert.ok(cards.every(card => elementProps(card).className === "official-account-usage-cell"));
  }
});

test("账号额度卡片区分实际耗尽与不足 1% 的余量", async context => {
  const { h } = await accountPanelHarness(context);
  const usage = h.find(props => props.accountId === "old" && "windowUsages" in props)[0];
  for (const [usedPercent, expected] of [[99.9, "<1%"], [100, "0%"], [99, "1%"], [16, "84%"]]) {
    const view = elementType(usage)({
      ...elementProps(usage),
      snapshot: { status: "ok", primary: { windowMinutes: 300, usedPercent } },
    });
    const grid = elementProps(view).children[1];
    const card = elementProps(grid).children[0];
    assert.ok(textContent(card).includes(expected));
    assert.equal(elementProps(card).title, `已消耗 ${usedPercent}%，剩余 ${expected}`);
  }
});

test("official account cards show their own renewal date below the account badges", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 12, 20, 0).getTime() });
  const { h, calls } = await accountPanelHarness(context, ["one", "two"]);
  for (const [index, date] of [[0, new Date(2026, 10, 18, 21, 38)], [1, new Date(2026, 10, 15, 21, 38)]]) {
    elementProps(h.find(props => props["aria-label"] === "刷新额度")[index]).onClick();
    assert.equal(calls.at(-1).args.accountId, index === 0 ? "one" : "two");
    calls.at(-1).resolve({ status: "ok", subscriptionActiveUntil: date.getTime() / 1000 });
    await flush(); h.render();
  }
  const identities = h.find(props => props.className === "official-account-main").map(textContent);
  assert.match(identities[0], /one@example.test[\s\S]*6天后续费（11月18日 21:38）/);
  assert.doesNotMatch(identities[0], /11月15日/);
  assert.match(identities[1], /two@example.test[\s\S]*3天后续费（11月15日 21:38）/);
  assert.doesNotMatch(identities[1], /11月18日/);
  assert.equal(h.find(props => props.className === "official-account-renewal").length, 2);
});

test("official account renewal handles short intervals and hides missing or invalid dates", async context => {
  const now = new Date(2026, 10, 12, 20, 0).getTime();
  context.mock.timers.enable({ apis: ["Date"], now });
  const { h, calls } = await accountPanelHarness(context);
  for (const [snapshot, expected] of [
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 86400 }, "1天后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 7200 }, "2小时后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 + 90 }, "2分钟后续费"],
    [{ status: "ok", subscriptionActiveUntil: now / 1000 - 1 }, "续费时间已过"],
    [{ status: "error", subscriptionActiveUntil: now / 1000 + 86400 }, null],
    ...[undefined, null, 0, -1, true, "1800000000", Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]
      .map(subscriptionActiveUntil => [{ status: "ok", subscriptionActiveUntil }, null]),
  ]) {
    elementProps(h.find(props => props["aria-label"] === "刷新额度")[0]).onClick();
    calls.at(-1).resolve(snapshot);
    await flush(); h.render();
    const rows = h.find(props => props.className === "official-account-renewal");
    assert.equal(rows.length, expected === null ? 0 : 1);
    if (expected !== null) assert.ok(textContent(rows[0]).includes(expected));
    assert.doesNotMatch(h.text, /Invalid Date|NaN/);
  }
});

test("deactivating a retained account page stops queued usage requests and reopening refreshes", async context => {
  const { h, calls } = await accountPanelHarness(context, ["one", "two", "three"]);
  // 本机用量和价格按面板查询，不能按账号重复发起。
  const usageCalls = () => calls.filter(call => call.command === "query_official_account_usage");
  const overviewCalls = () => calls.filter(call =>
    call.command === "query_native_quota_usage" || call.command === "query_quota_pricing");
  h.props.active = true;
  h.render();
  assert.equal(usageCalls().length, 1);
  assert.deepEqual(
    [...new Set(calls.map(call => call.command))].sort(),
    ["query_native_quota_usage", "query_official_account_cooldowns", "query_official_account_usage", "query_quota_pricing"],
  );
  assert.equal(overviewCalls().length, 2);
  h.props.active = false;
  h.render();
  usageCalls()[0].resolve({ status: "ok" });
  await flush();
  h.render();
  assert.equal(usageCalls().length, 1, "hidden pages must not query the remaining accounts");
  assert.equal(overviewCalls().length, 2);
  h.props.active = true;
  h.render();
  assert.equal(usageCalls().length, 2);
  assert.equal(overviewCalls().length, 4);
  assert.equal(usageCalls()[1].args.accountId, "one");
  h.props.active = false;
  h.render();
  usageCalls()[1].resolve({ status: "ok" });
  await flush();
});

// 本地版面板还并行读取冷却、价格和窗口用量，订阅队列断言只观察这两个接口。
async function subscriptionPanelHarness(context, ids) {
  const { h, calls } = await accountPanelHarness(context, ids);
  const requests = () => calls.filter(call => call.command === "query_official_account_usage" ||
    call.command === "query_official_account_subscription");
  return { h, requests };
}

test("账号面板按本地时间显示套餐到期日，重新打开复用结果，手动刷新重新查询", async context => {
  const { h, requests } = await subscriptionPanelHarness(context, ["personal"]);
  const open = async (planType, authGeneration = 1) => {
    h.props.active = false;
    h.render();
    h.props.active = true;
    h.render();
    assert.equal(requests().at(-1).command, "query_official_account_usage");
    requests().at(-1).resolve({ status: "ok", planType, authGeneration });
    await flush(); h.render();
  };
  await open("plus");
  assert.match(h.text, /正在查询到期时间/);
  assert.equal(requests()[1].command, "query_official_account_subscription");
  assert.equal(requests()[1].args.accountId, "personal");
  const expiresAt = new Date(2099, 0, 3, 5, 7).getTime() / 1000;
  requests()[1].resolve({ subscriptionExpiresAt: expiresAt });
  await flush(); h.render();
  assert.match(h.text, /套餐到期 2099-01-03 05:07/);

  await open("plus");
  assert.equal(requests().length, 3);
  assert.match(h.text, /套餐到期 2099-01-03 05:07/);
  elementProps(h.find(props => props["aria-label"] === "刷新额度")[0]).onClick();
  assert.equal(requests()[3].args.forceRefresh, true);
  requests()[3].resolve({ status: "ok", planType: "plus", authGeneration: 1 });
  await flush(); h.render();
  assert.equal(requests()[4].command, "query_official_account_subscription");
  requests()[4].resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  assert.match(h.text, /官方未提供到期时间/);
  assert.doesNotMatch(h.text, /2099-/);

  await open("plus", 2);
  assert.equal(requests().at(-1).command, "query_official_account_subscription");
  requests().at(-1).resolve({ subscriptionExpiresAt: expiresAt });
  await flush(); h.render();
  await open("free", 2);
  assert.equal(requests().at(-1).command, "query_official_account_usage");
  assert.doesNotMatch(h.text, /2099-|正在查询到期时间/);
});

test("订阅查询失败保留额度，切走后停止排队的订阅查询", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { h, requests } = await subscriptionPanelHarness(context, ["one", "two", "three"]);
  const usage = { status: "ok", planType: "pro", primary: { windowMinutes: 300, usedPercent: 12 } };
  h.props.active = true; h.render();
  requests()[0].resolve(usage);
  await flush(); h.render();
  assert.equal(requests()[1].command, "query_official_account_subscription");
  context.mock.timers.tick(200);
  await flush();
  assert.equal(requests()[2].args.accountId, "two", "等待订阅期间仍可查询其他账号的额度");
  requests()[2].resolve(usage);
  await flush(); h.render();
  requests()[1].reject(new Error("官方订阅接口返回 403"));
  await flush(); h.render();
  assert.match(h.text, /到期时间查询失败/);
  assert.equal(h.find(props => props.snapshot?.primary?.usedPercent === 12).length, 2);
  assert.equal(requests()[3].command, "query_official_account_subscription");
  assert.equal(requests()[3].args.accountId, "two");
  context.mock.timers.tick(200);
  await flush();
  requests()[4].resolve(usage);
  await flush(); h.render();
  h.props.active = false; h.render();
  requests()[3].resolve({ subscriptionExpiresAt: new Date(2099, 0, 3, 5, 7).getTime() / 1000 });
  await flush(); h.render();
  assert.equal(requests().length, 5, "不再查询第三个账号的订阅");
  assert.doesNotMatch(h.text, /2099-/);
});

test("订阅失败后一分钟内只刷新额度，更换凭据后立即重查订阅", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { h, requests } = await subscriptionPanelHarness(context);
  const reopen = async (authGeneration = 1) => {
    h.props.active = false; h.render();
    h.props.active = true; h.render();
    assert.equal(requests().at(-1).command, "query_official_account_usage");
    requests().at(-1).resolve({ status: "ok", planType: "plus", authGeneration });
    await flush(); h.render();
  };
  await reopen();
  requests()[1].reject(new Error("官方订阅接口返回 403"));
  await flush(); h.render();
  context.mock.timers.tick(59_999);
  await reopen();
  assert.equal(requests().length, 3);
  assert.match(h.text, /到期时间查询失败/);
  elementProps(h.find(props => props["aria-label"] === "刷新额度")[0]).onClick();
  assert.equal(requests()[3].args.forceRefresh, true);
  requests()[3].resolve({ status: "ok", planType: "plus", authGeneration: 1 });
  await flush(); h.render();
  assert.equal(requests().length, 4);
  context.mock.timers.tick(1);
  await reopen();
  assert.equal(requests()[5].command, "query_official_account_subscription");
  requests()[5].reject(new Error("官方订阅接口返回 403"));
  await flush();
  await reopen(2);
  assert.equal(requests()[7].command, "query_official_account_subscription");
  requests()[7].resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  assert.match(h.text, /官方未提供到期时间/);
});

test("排队中的账号可手动刷新，轮到原任务时不重复查询", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { h, requests } = await subscriptionPanelHarness(context, ["one", "two"]);
  const usage = { status: "ok", planType: "plus", authGeneration: 1 };
  h.props.active = true; h.render();
  requests()[0].resolve(usage);
  await flush();
  context.mock.timers.tick(200);
  await flush();
  requests()[2].resolve(usage);
  await flush(); h.render();
  const buttons = h.find(props => props.className === "official-account-usage-refresh-btn").map(elementProps);
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, false);
  buttons[1].onClick();
  assert.deepEqual(requests()[3].args, { accountId: "two", forceRefresh: true });
  requests()[3].resolve(usage);
  await flush(); h.render();
  assert.equal(requests()[4].command, "query_official_account_subscription");
  assert.equal(requests()[4].args.accountId, "two");
  requests()[4].resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  requests()[1].resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  assert.equal(requests().length, 5);
  assert.equal(h.find(props => props["aria-label"] === "刷新额度" && !props.disabled).length, 2);
});

test("重新打开面板时自动订阅队列不等待上次的慢请求", async context => {
  const { h, requests } = await subscriptionPanelHarness(context);
  for (let i = 0; i < 2; i++) {
    h.props.active = true; h.render();
    requests().at(-1).resolve({ status: "ok", planType: "plus" });
    await flush(); h.render();
    assert.equal(requests().at(-1).command, "query_official_account_subscription");
    if (i === 0) { h.props.active = false; h.render(); }
  }
  requests()[3].resolve({ subscriptionExpiresAt: null });
  await flush();
  requests()[1].reject(new Error("上次请求超时"));
  await flush(); h.render();
  assert.match(h.text, /官方未提供到期时间/);
  assert.equal(h.find(props => props["aria-label"] === "刷新额度" && !props.disabled).length, 1);
});

test("手动刷新后切走，旧请求不能覆盖重新打开后查到的订阅或缓存", async context => {
  const { h, requests } = await subscriptionPanelHarness(context);
  const usage = { status: "ok", planType: "plus", authGeneration: 1 };
  const reopen = async () => {
    h.props.active = false; h.render();
    h.props.active = true; h.render();
    requests().at(-1).resolve(usage);
    await flush(); h.render();
  };
  await reopen();
  requests().at(-1).resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  elementProps(h.find(props => props["aria-label"] === "刷新额度")[0]).onClick();
  requests().at(-1).resolve(usage);
  await flush(); h.render();
  const old = requests().at(-1);
  assert.equal(old.command, "query_official_account_subscription");
  await reopen();
  assert.notEqual(requests().at(-1), old);
  assert.equal(requests().at(-1).command, "query_official_account_subscription");
  requests().at(-1).resolve({ subscriptionExpiresAt: new Date(2099, 0, 3, 5, 7).getTime() / 1000 });
  await flush(); h.render();
  old.resolve({ subscriptionExpiresAt: null });
  await flush(); h.render();
  assert.match(h.text, /套餐到期 2099-/);
  await reopen();
  assert.equal(requests().at(-1).command, "query_official_account_usage");
  assert.match(h.text, /套餐到期 2099-/);
});

for (const completion of ["resolve", "reject"]) {
  test(`account mutation supersedes an earlier route refresh ${completion}`, async context => {
    const { h, calls, changed, remembered, invalidateUsage } = await accountPanelHarness(context);
    const refresh = await invalidateUsage();
    h.click("导入当前登录");
    const latest = accountResult("added");
    calls.at(-1).resolve(latest); await flush(); h.render();
    refresh[completion](completion === "resolve" ? accountResult("old") : new Error("stale route failure"));
    await flush(); h.render();
    assert.match(h.text, /added@example.test/);
    assert.doesNotMatch(h.text, /old@example.test|stale route failure/);
    assert.deepEqual(changed, [latest]);
    assert.deepEqual(remembered, [latest]);
  });

  test(`the newest route refresh wins over an older ${completion}`, async context => {
    const { h, changed, remembered, invalidateUsage } = await accountPanelHarness(context, ["first", "second"]);
    const first = await invalidateUsage();
    const second = await invalidateUsage();
    const latest = accountResult("latest");
    second.resolve(latest); await flush(); h.render();
    first[completion](completion === "resolve" ? accountResult("stale") : new Error("stale failure"));
    await flush(); h.render();
    assert.match(h.text, /latest@example.test/);
    assert.doesNotMatch(h.text, /stale/);
    assert.deepEqual(changed, [latest]);
    assert.deepEqual(remembered, [latest]);
  });

  test(`unmounted account panel ignores a route refresh ${completion}`, async context => {
    const { h, changed, remembered, invalidateUsage } = await accountPanelHarness(context);
    const refresh = await invalidateUsage();
    h.dispose();
    refresh[completion](completion === "resolve" ? accountResult("stale") : new Error("stale failure"));
    await flush();
    assert.deepEqual(changed, []);
    assert.deepEqual(remembered, []);
  });
}

for (const kind of ["login", "siwc"]) {
  test(`${kind} polling waits between requests and clears the retry timer on close`, async context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const { h, calls } = await accountPanelHarness(context);
    if (kind === "login") h.click("添加账号");
    else elementProps(h.find(props => props["aria-label"] === "启用官方直连")[0]).onClick();
    calls.at(-1).resolve({ loginId: "session", authUrl: "https://auth.test" });
    await flush(); h.render();
    calls.at(-1).resolve({ status: "wait" }); await flush(); h.render();
    assert.equal(calls.filter(call => call.command === `poll_official_account_${kind}`).length, 1);
    context.mock.timers.tick(1499);
    assert.equal(calls.filter(call => call.command === `poll_official_account_${kind}`).length, 1);
    context.mock.timers.tick(1);
    assert.equal(calls.filter(call => call.command === `poll_official_account_${kind}`).length, 2);
    calls.at(-1).resolve({ status: "wait" }); await flush();
    const dialog = h.find((props, node) => elementType(node) === h.ui.Dialog && props.open)[0];
    elementProps(dialog).onOpenChange(false); h.render(); calls.at(-1).resolve({});
    context.mock.timers.tick(1500);
    assert.equal(calls.filter(call => call.command === `poll_official_account_${kind}`).length, 2);
  });

  test(`${kind} polling stops after cancellation or unmount`, async context => {
    for (const finish of ["cancel", "unmount"]) {
      const { h, calls, changed, notices } = await accountPanelHarness(context);
      if (kind === "login") h.click("添加账号");
      else elementProps(h.find(props => props["aria-label"] === "启用官方直连")[0]).onClick();
      calls.at(-1).resolve({ loginId: "session", authUrl: "https://auth.test" });
      await flush(); h.render();
      const poll = calls.at(-1);
      assert.equal(poll.command, `poll_official_account_${kind}`);
      if (finish === "cancel") {
        const dialog = h.find((props, node) => elementType(node) === h.ui.Dialog && props.open)[0];
        elementProps(dialog).onOpenChange(false); h.render();
        assert.equal(calls.at(-1).command, `cancel_official_account_${kind}`);
        calls.at(-1).resolve({});
      } else h.dispose();
      poll.resolve({ ...accountResult("added"), status: "ok" }); await flush();
      assert.deepEqual(changed, []);
      assert.deepEqual(notices, []);
    }
  });

  test(`${kind} polling commits a successful authorization once`, async context => {
    const { h, calls, changed, notices } = await accountPanelHarness(context);
    if (kind === "login") h.click("添加账号");
    else elementProps(h.find(props => props["aria-label"] === "启用官方直连")[0]).onClick();
    calls.at(-1).resolve({ loginId: "session", authUrl: "https://auth.test" });
    await flush(); h.render();
    calls.at(-1).resolve({ ...accountResult("added"), status: "ok" });
    await flush(); h.render();
    assert.match(h.text, /added@example.test/);
    assert.equal(changed.length, 1);
    assert.equal(notices.length, 1);
    assert.equal(h.find((props, node) => elementType(node) === h.ui.Dialog && props.open).length, 0);
  });
}

test("account export downloads the server-named file without account mutations", async context => {
  const { h, calls, downloads, notices } = await accountPanelHarness(context);
  const exportButton = h.find(props => props["aria-label"] === "导出官方账号 old@example.test")[0];
  assert.ok(exportButton);
  let stopped = 0;
  elementProps(exportButton).onClick({ stopPropagation: () => { stopped += 1; } });
  assert.equal(stopped, 1);
  assert.equal(calls.at(-1).command, "export_official_account_credential");
  assert.deepEqual(calls.at(-1).args, { accountId: "old" });
  calls.at(-1).resolve({
    status: "ok",
    fileName: "served-account.json",
    content: "{\"refresh_token\":\"secret\"}",
  });
  await flush(); h.render();
  assert.deepEqual(downloads, [[
    "served-account.json",
    "{\"refresh_token\":\"secret\"}",
    "application/json;charset=utf-8",
  ]]);
  assert.deepEqual(notices, [{ tone: "success", text: "账号文件已导出，请妥善保管，不要分享给他人" }]);
  assert.equal(calls.some(call => call.command === "set_default_official_account"
    || call.command === "remove_official_account"), false);
});

test("account export reports failures and leaves the account idle", async context => {
  const { h, calls, downloads, notices } = await accountPanelHarness(context);
  const exportButton = h.find(props => props["aria-label"] === "导出官方账号 old@example.test")[0];
  elementProps(exportButton).onClick({ stopPropagation() {} });
  calls.at(-1).reject(new Error("export denied"));
  await flush(); h.render();
  assert.equal(downloads.length, 0);
  assert.deepEqual(notices, [{ tone: "error", text: "export denied" }]);
  const rerendered = h.find(props => props["aria-label"] === "导出官方账号 old@example.test")[0];
  assert.equal(elementProps(rerendered).loading, false);
});

test("manual account file content uses the existing import path and stale reads are ignored", async context => {
  const { h, calls } = await accountPanelHarness(context);
  h.click("手动输入");
  const input = () => h.find(props => props["aria-label"] === "选择 Codey 导出的账号文件")[0];
  const firstText = deferred();
  elementProps(input()).onChange({
    target: { value: "chosen", files: [{ name: "first.json", size: 10, text: () => firstText.promise }] },
  });
  h.render();
  h.click("取消");
  h.click("手动输入");
  const secondText = deferred();
  elementProps(input()).onChange({
    target: { value: "chosen", files: [{ name: "second.json", size: 10, text: () => secondText.promise }] },
  });
  secondText.resolve("{\"refresh_token\":\"latest\"}"); await flush(); h.render();
  firstText.resolve("{\"refresh_token\":\"stale\"}"); await flush(); h.render();
  const editor = h.find(props => props["aria-label"] === "Refresh Token 或 OAuth JSON")[0];
  assert.equal(elementProps(editor).value, "{\"refresh_token\":\"latest\"}");
  assert.match(h.text, /已载入 second\.json/);
  assert.doesNotMatch(h.text, /已载入 first\.json/);
  h.click("添加");
  assert.deepEqual(calls.at(-1).args, { credential: "{\"refresh_token\":\"latest\"}" });
  calls.at(-1).resolve(accountResult("imported"));
  await flush(); h.render();
  assert.match(h.text, /imported@example.test/);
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
