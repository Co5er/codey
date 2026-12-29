import assert from "node:assert/strict";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { autoStubModule, collectElements, createModuleGraph, textContent } from "./helpers/jsx-tree.mjs";
import { FakeElementCore } from "./helpers/fake-element.mjs";
import { flushMicrotasks } from "./helpers/flush.mjs";

const usage = await loadTypeScriptModule(new URL("../src/officialAccountWindowUsage.ts", import.meta.url));

const NOW = Date.UTC(2026, 10, 23, 8);
const group = (overrides = {}) => ({
  model: "gpt-6.2-astra",
  serviceTier: null,
  requestedServiceTier: null,
  longContext: false,
  publicApi: true,
  calls: 1,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  missingUsage: 0,
  ...overrides,
});
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("按官方标准价计算输入、缓存读取、缓存写入与输出", () => {
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, outputTokens: 1_000_000 }), NOW), 8 + 40);
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, cachedInputTokens: 500_000 }), NOW), 4 + 0.2);
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000 }), NOW), 10);
  // 缓存读取与写入不能超过输入，畸形记录不会凭空增加费用。
  close(usage.groupCostUsd(group({ inputTokens: 100, cachedInputTokens: 999 }), NOW), 100 * 0.4 / 1_000_000);
  close(usage.groupCostUsd(group({ model: "gpt-6.1-terra", inputTokens: 2_000_000, outputTokens: 1_000_000 }), NOW), 2 + 5);
});

test("GPT-6.3 Astra 内置分档可离线使用，同步目录只覆盖标准档", () => {
  const standard = group({ model: "gpt-6.3-astra", inputTokens: 100_000,
    cachedInputTokens: 50_000, cacheCreationInputTokens: 25_000, outputTokens: 1_000 });
  const cost = (props, table) => usage.groupCostUsd({ ...standard, ...props }, NOW, table);
  close(cost({}), 0.51);
  close(cost({ longContext: true }), 1);
  const table = { syncedAt: NOW, models: { "gpt-6.3-astra": { short: [1, 0.1, 1.25, 5] },
    "gpt-future": { short: [8, 0.4, 10, 40], long: [16, 0.8, 20, 60] } } };
  close(cost({}, table), 0.06625);
  close(cost({ longContext: true }, table), 1);
  close(cost({ serviceTier: "fast" }, table), 1.02);
  close(cost({ serviceTier: "batch" }, table), 0.255);
  assert.equal(cost({ serviceTier: "ultrafast" }, table), null);
  assert.equal(cost({ serviceTier: "flex" }, table), null);
  close(cost({ model: "gpt-future", longContext: true }, table), 1);
  assert.equal(cost({ model: "gpt-future", serviceTier: "priority" }, table), null);
});

test("无价格保留 token，已知免费模型不误标为未计价", () => {
  const unpriced = group({ model: "unknown", inputTokens: 12, totalTokens: 12 });
  const summary = usage.summarizeWindowUsage([unpriced], NOW);
  assert.equal(usage.formatWindowTokens(summary, false), "12");
  assert.equal(usage.formatWindowCost(summary, false), "未计价");
  const free = usage.summarizeWindowUsage([{ ...unpriced, model: "codex-auto-review" }], NOW);
  assert.equal(usage.formatWindowCost(free, false), "$0.00");
  const mixed = usage.summarizeWindowUsage([unpriced, group({ inputTokens: 100_000, totalTokens: 100_000 })], NOW);
  assert.equal(usage.formatWindowCost(mixed, false), "≥$0.80");
  assert.match(usage.windowUsageTitle(mixed, false, 1, NOW), /Codey 路由 1 次，原生会话补充 1 次/);
});

test("超过 272K 的请求整次使用长上下文价格", () => {
  close(usage.groupCostUsd(group({ model: "gpt-6-astra", longContext: true, inputTokens: 1_000_000 }), NOW), 20);
  close(usage.groupCostUsd(group({ model: "gpt-6-astra", longContext: true, outputTokens: 1_000_000 }), NOW), 75);
  // 档位未公布长上下文价时不计价；模型本身不区分上下文时沿用统一价格。
  assert.equal(usage.groupCostUsd(group({
    model: "gpt-5.5", publicApi: false, requestedServiceTier: "priority", longContext: true, inputTokens: 1,
  }), NOW), null);
  close(usage.groupCostUsd(group({ model: "gpt-5.4-mini", longContext: true, inputTokens: 1_000_000 }), NOW), 0.75);
});

test("公开 API 以响应档位为准，ChatGPT 后端以请求档位为准", () => {
  // 官方直连发送前删除了 priority，响应回显的 default 就是实际档位。
  assert.equal(usage.billingTier(group({ publicApi: true, requestedServiceTier: "priority", serviceTier: "default" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "priority" })), "fast");
  // ChatGPT 后端对 Fast 请求仍回显 default。
  assert.equal(usage.billingTier(group({ publicApi: false, requestedServiceTier: "priority", serviceTier: "default" })), "fast");
  assert.equal(usage.billingTier(group({ publicApi: false, serviceTier: "flex" })), "flex");
  assert.equal(usage.billingTier(group({ publicApi: false, requestedServiceTier: " AUTO ", serviceTier: "priority" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: false })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "mystery" })), null);
  close(usage.groupCostUsd(group({
    publicApi: false, requestedServiceTier: "priority", serviceTier: "default", outputTokens: 1_000_000,
  }), NOW), 80);
  assert.equal(usage.groupCostUsd(group({ publicApi: true, serviceTier: "mystery", inputTokens: 1 }), NOW), null);
});

test("计价模型去掉线路前缀与日期后缀，未知模型不计价，自动审核免费", () => {
  assert.equal(usage.normalizePriceModel(" codey-official-account-a1/GPT-6.2-Astra "), "gpt-6.2-astra");
  assert.equal(usage.normalizePriceModel("gpt-5.6"), "gpt-5.6-sol");
  close(usage.groupCostUsd(group({ model: "gpt-5.6", outputTokens: 1_000_000 }), NOW), 30);
  assert.equal(usage.normalizePriceModel("gpt-5.4-2026-03-05"), "gpt-5.4");
  close(usage.groupCostUsd(group({ model: "codey-official-account-a1/gpt-6.2-astra", outputTokens: 1_000_000 }), NOW), 40);
  assert.equal(usage.groupCostUsd(group({ model: "gpt-image-2", inputTokens: 1 }), NOW), null);
  assert.equal(usage.groupCostUsd(group({ model: "codex-auto-review", inputTokens: 1_000_000 }), NOW), 0);
});

test("GPT-6.2 的 Ultrafast 在 2027-03-01 太平洋时间起改为 6 倍", () => {
  const ultrafast = group({ publicApi: false, requestedServiceTier: "ultrafast", outputTokens: 1_000_000 });
  close(usage.groupCostUsd(ultrafast, Date.UTC(2027, 2, 1, 7, 59)), 120);
  close(usage.groupCostUsd(ultrafast, Date.UTC(2027, 2, 1, 8)), 240);
  close(usage.groupCostUsd({ ...ultrafast, model: "gpt-6-astra" }, Date.UTC(2027, 5, 1)), 300);
  assert.equal(usage.groupCostUsd({ ...ultrafast, model: "gpt-6.1-terra" }, NOW), null);
});

test("窗口汇总累计 token 与费用，只把有用量的未知价格记为未计价", () => {
  const summary = usage.summarizeWindowUsage([
    group({ calls: 3, inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000, cachedInputTokens: 900_000 }),
    group({ model: "unknown-model", calls: 2, inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
    group({ model: "unknown-model", calls: 4, missingUsage: 4 }),
  ], NOW);
  assert.equal(summary.calls, 9);
  assert.equal(summary.tokens, 1_100_012);
  close(summary.costUsd, (100_000 * 8 + 900_000 * 0.4 + 100_000 * 40) / 1_000_000);
  assert.equal(summary.unpricedCalls, 2);
  assert.equal(summary.missingUsageCalls, 4);
  assert.deepEqual(usage.summarizeWindowUsage([], NOW), usage.emptyWindowUsage());
});

test("查询范围从重置时间往前推一个窗口长度，过期或缺少重置时间时不查询", () => {
  const resetsAt = Math.floor(NOW / 1000) + 2 * 3600;
  assert.deepEqual(usage.quotaWindowRange({ usedPercent: 28, windowMinutes: 300, resetsAt }, NOW), {
    fromUnixMs: resetsAt * 1000 - 300 * 60_000,
    toUnixMs: NOW,
  });
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 300 }, NOW), null);
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 300, resetsAt: Math.floor(NOW / 1000) }, NOW), null);
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 0, resetsAt }, NOW), null);
  // 重置时间超过一个窗口长度时窗口尚未开始，没有可统计的请求。
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 60, resetsAt: Math.floor(NOW / 1000) + 7200 }, NOW), "empty");
  assert.equal(usage.windowUsageKey("account-a", 10080), "account-a|10080");
});

test("请求日志关闭、采样或丢弃时提示统计可能偏低", () => {
  assert.equal(usage.recordingIncomplete(undefined), false);
  assert.equal(usage.recordingIncomplete({ enabled: true, active: true, sampleRatePerMillion: 1_000_000, droppedFull: 0 }), false);
  assert.equal(usage.recordingIncomplete({ enabled: true, active: false }), true);
  assert.equal(usage.recordingIncomplete({ active: true, sampleRatePerMillion: 500_000 }), true);
  assert.equal(usage.recordingIncomplete({ active: true, writeFailures: 1 }), true);
});

test("金额与 token 的展示格式", () => {
  assert.equal(usage.formatUsd(0), "$0.00");
  assert.equal(usage.formatUsd(0.004), "<$0.01");
  assert.equal(usage.formatUsd(21.137), "$21.14");
  const summary = { calls: 5, tokens: 18_410_000, costUsd: 1.57, unpricedCalls: 0, missingUsageCalls: 0 };
  assert.equal(usage.formatWindowTokens(summary, false), "18.4M");
  assert.equal(usage.formatWindowCost(summary, false), "$1.57");
  assert.equal(usage.formatWindowCost({ ...summary, unpricedCalls: 1 }, false), "≥$1.57");
  assert.equal(usage.formatWindowTokens(summary, true), "≥18.4M");
  const title = usage.windowUsageTitle({ ...summary, unpricedCalls: 1, missingUsageCalls: 2 }, true);
  assert.match(title, /5 次请求，共 18,410,000 token/);
  assert.match(title, /仅供参考，不等于订阅额度的实际消耗/);
  assert.match(title, /1 次请求缺少模型单价、档位价格或用量明细，未计入费用/);
  assert.match(title, /2 次请求未记录用量/);
  assert.match(title, /数字可能偏低/);
});

// 每个挂载实例有独立的 hook 槽。分别记录 setter 调用和实际值变化，区分卡片与面板更新。
function panelHarness(t, accounts, options = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  globalThis.window = { setTimeout, clearTimeout, getSelection: () => null };
  const requests = [], instances = [];
  let current;
  const slot = () => current.slots[current.cursor++] ??= {};
  const react = {
    memo: component => component,
    useState(initial) {
      const owner = current, cell = slot();
      if (!cell.set) {
        cell.value = typeof initial === "function" ? initial() : initial;
        cell.calls = cell.changes = 0;
        cell.set = update => {
          owner.writes++;
          cell.calls++;
          const next = typeof update === "function" ? update(cell.value) : update;
          if (!Object.is(next, cell.value)) { cell.changes++; owner.dirty = true; cell.value = next; }
        };
      }
      return [cell.value, cell.set];
    },
    useRef(initial) { const cell = slot(); return cell.ref ??= { current: initial }; },
    useMemo(create, deps) {
      const cell = slot();
      if (!cell.deps || deps.some((value, i) => !Object.is(value, cell.deps[i]))) {
        cell.value = create(); cell.deps = deps;
      }
      return cell.value;
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useEffect(effect, deps) {
      const cell = slot();
      if (cell.deps && deps.every((value, i) => Object.is(value, cell.deps[i]))) return;
      cell.deps = deps;
      current.effects.push(() => { cell.cleanup?.(); cell.cleanup = effect(); });
    },
  };
  const ui = autoStubModule("ui");
  const store = { accounts, refreshRoutes() {}, applyResult(result) { store.accounts = result.accounts ?? store.accounts; } };
  const graph = createModuleGraph(new URL("../src/OfficialAccountsPanel.tsx", import.meta.url), { autoStub: true, stubs: {
    react, "./components/ui": ui, "./useOfficialAccounts": { useOfficialAccounts: () => store },
    "./useOfficialAccountLoginPoll": { useOfficialAccountLoginPoll() {} },
    "./api": { invoke(command, args) {
      const request = { command, args, ...Promise.withResolvers() };
      requests.push(request);
      return request.promise;
    } },
  } });
  function mount(component, props) {
    const instance = {
      slots: [], effects: [], writes: 0, renders: 0, props,
      render(next = this.props) {
        this.props = next;
        current = this; this.cursor = 0; this.dirty = false; this.renders++;
        this.tree = component(next);
        this.effects.splice(0).forEach(effect => effect());
      },
      flush() { if (this.dirty) this.render(); },
      unmount() { this.slots.forEach(cell => { cell.cleanup?.(); cell.cleanup = undefined; }); },
    };
    instances.push(instance);
    instance.render();
    instance.flush();
    return instance;
  }
  t.after(() => { instances.forEach(instance => instance.unmount()); delete globalThis.window; });
  // 切换默认账号、停用直连与移除账号都交给控制台的确认弹窗；这里记录请求，由用例决定是否确认。
  const confirmations = [];
  const props = {
    active: true, isBusy: false, officialAccountAvailable: true, popupContainer: null, onNotice() {},
    onRequestConfirmation(confirmation) { confirmations.push(confirmation); },
    ...options,
  };
  let panel = mount(graph.exports.OfficialAccountsPanel, props);
  const find = predicate => collectElements(panel.tree, predicate);
  const calls = command => requests.filter(request => request.command === command);
  const button = label => find(node => node.type === ui.Button && textContent(node) === label)[0].props;
  return {
    get panel() { return panel; }, mount, find, ui, button, calls, confirmations,
    remount() { panel.unmount(); panel = mount(graph.exports.OfficialAccountsPanel, props); },
    active(active) { props.active = active; panel.render(); panel.flush(); },
    async settle() { await flushMicrotasks(); panel.flush(); },
    usage() { return find(node => "windowUsages" in node.props)[0].props.windowUsages; },
    official: () => calls("query_official_account_usage"),
    windows: () => calls("query_route_request_log_quota_usage"),
    refresh(index = 0) { find(node => node.props["aria-label"] === "刷新额度")[index].props.onClick(); },
  };
}

test("the login, direct-access and manual dialogs retain their payload for the 150ms exit and then unmount", async (t) => {
  const h = panelHarness(t, [{ id: "one", isDefault: true, siwcStatus: "active" }, { id: "two" }], { active: false });
  const dialogs = () => h.find(node => node.type === h.ui.Dialog);
  const assertUnmounted = () => {
    assert.equal(dialogs().length, 0);
    assert.equal(h.find(node => node.type === h.ui.DialogContent).length, 0);
  };
  const checkClose = (title, checkPayload = () => {}) => {
    assert.equal(dialogs().length, 1);
    const [opened] = dialogs();
    assert.equal(opened.props.open, true);
    assert.equal(textContent(h.find(node => node.type === h.ui.DialogTitle)[0]), title);
    checkPayload(opened);
    opened.props.onOpenChange(false);
    h.panel.flush();
    const [exiting] = dialogs();
    assert.equal(exiting.props.open, false);
    assert.equal(textContent(exiting), textContent(opened));
    checkPayload(exiting);
    for (const button of collectElements(exiting, node => node.type === h.ui.Button)) {
      assert.equal(button.props.disabled, true, textContent(button));
    }
    exiting.props.onOpenChange(false);
    t.mock.timers.tick(149);
    h.panel.flush();
    assert.equal(dialogs().length, 1);
    assert.equal(dialogs()[0].props.open, false);
    t.mock.timers.tick(1);
    h.panel.flush();
    assertUnmounted();
  };
  const loginPayload = id => dialog => {
    assert.equal(collectElements(dialog, node => node.type === "code")[0].props.children, `https://example.test/${id}`);
    const [callback] = collectElements(dialog, node => "loginId" in node.props);
    assert.equal(callback.props.loginId, id);
    assert.equal(callback.props.disabled, !dialog.props.open);
  };
  assertUnmounted();
  h.button("添加账号").onClick();
  h.calls("start_official_account_login")[0].resolve({ loginId: "login", authUrl: "https://example.test/login", browserOpened: false });
  await h.settle();
  checkClose("添加官方账号", loginPayload("login"));
  assert.equal(h.calls("cancel_official_account_login").length, 1);
  const action = label => h.find(node => node.props["aria-label"] === label)[0].props;
  action("启用官方直连").onClick();
  h.calls("start_official_account_siwc")[0].resolve({ loginId: "siwc", authUrl: "https://example.test/siwc" });
  await h.settle();
  checkClose("启用官方直连", loginPayload("siwc"));
  assert.equal(h.calls("cancel_official_account_siwc").length, 1);
  h.button("手动输入").onClick(); h.panel.flush();
  action("Refresh Token 或 OAuth JSON").onChange({ target: { value: "test draft" } }); h.panel.flush();
  checkClose("手动添加官方账号", dialog => {
    assert.equal(collectElements(dialog, node => node.type === h.ui.TextArea)[0].props.value, "test draft");
  });
  // 切换默认账号、停用直连与移除账号由控制台统一的确认弹窗承接，面板自身不再渲染确认框。
  action("将 two 设为默认官方账号").onClick({ target: new FakeElementCore("li") }); h.panel.flush();
  action("停用官方直连").onClick(); h.panel.flush();
  action("移除官方账号 two").onClick({ stopPropagation() {} }); h.panel.flush();
  assertUnmounted();
  assert.deepEqual(h.confirmations.map(confirmation => [confirmation.action, confirmation.title]), [
    ["set-default-official-account", "切换默认官方账号为「two」？"],
    ["disable-official-account-siwc", "停用「one」的官方直连？"],
    ["delete-official-account", "移除官方账号「two」？"],
  ]);
  for (const command of ["set_default_official_account", "remove_official_account_siwc", "remove_official_account"]) {
    assert.equal(h.calls(command).length, 0, "nothing runs before the user confirms");
  }
  h.confirmations[2].run();
  assert.deepEqual(h.calls("remove_official_account").map(request => request.args), [{ accountId: "two" }]);
});

test("reopening an exiting dialog cancels unmount and only the new draft can be submitted", async (t) => {
  const h = panelHarness(t, [{ id: "one", isDefault: true }], { active: false });
  const dialog = () => h.find(node => node.type === h.ui.Dialog)[0];
  const editor = () => h.find(node => node.props["aria-label"] === "Refresh Token 或 OAuth JSON")[0].props;
  const openManual = () => { h.button("手动输入").onClick(); h.panel.flush(); };
  const type = value => { editor().onChange({ target: { value } }); h.panel.flush(); };
  openManual();
  type("first draft");
  dialog().props.onOpenChange(false);
  h.panel.flush();
  assert.equal(dialog().props.open, false);
  assert.equal(editor().value, "first draft", "the exiting dialog keeps what it was showing");
  t.mock.timers.tick(75);
  openManual();
  assert.equal(dialog().props.open, true);
  assert.equal(editor().value, "", "reopening starts from an empty draft");
  const writes = h.panel.writes;
  t.mock.timers.tick(150);
  assert.equal(h.panel.writes, writes);
  h.panel.flush();
  assert.equal(dialog().props.open, true);

  type("latest draft");
  h.button("添加").onClick();
  h.panel.flush();
  h.button("添加").onClick();
  assert.deepEqual(h.calls("import_official_account_credential").map(request => request.args), [{ credential: "latest draft" }]);
  h.calls("import_official_account_credential")[0].resolve({ accounts: [{ id: "one", isDefault: true }] });
  await h.settle();
  assert.equal(dialog().props.open, false);
  const exitingPanel = h.panel;
  h.remount();
  const writesAtUnmount = exitingPanel.writes;
  t.mock.timers.tick(150);
  assert.equal(exitingPanel.writes, writesAtUnmount);
  assert.equal(dialog(), undefined);
});

test("switch tooltips update only their own cards and cancel timers across all input paths", (t) => {
  const confirmations = [];
  const h = panelHarness(t, [{ id: "default", isDefault: true }, { id: "invalid", invalid: true }, { id: "a" }, { id: "b" }],
    { onRequestConfirmation: confirmation => {
      assert.equal(open(a), false, "the card closes before requesting confirmation");
      confirmations.push(confirmation);
    } });
  const list = h.find(node => node.type === "ul")[0];
  const [defaultCard, invalidCard, ...wrapped] = list.props.children;
  assert.deepEqual([defaultCard.type, invalidCard.type], ["li", "li"]);
  const [a, b] = wrapped.map(node => h.mount(node.type, node.props));
  const [first, second] = wrapped.map(node => node.props.children.props);
  const self = new FakeElementCore("li", { attributes: { "data-slot": "tooltip-trigger" } });
  const event = (target = self, pointerType = "mouse") => ({ target, currentTarget: self, pointerType });
  const over = (card, target, type) => card.onPointerOverCapture(event(target, type));
  const open = tip => { tip.flush(); return tip.tree.props.open; };
  const panelWrites = h.panel.writes, panelRenders = h.panel.renders;
  const tick = ms => t.mock.timers.tick(ms);
  over(first, self, "touch"); tick(400);
  assert.equal(a.writes, 0);
  over(first); tick(250); over(first); tick(149);
  assert.equal(open(a), false);
  tick(1); assert.equal(open(a), true);
  over(first); tick(400); assert.equal(a.writes, 1);
  for (const child of [new FakeElementCore("button"), new FakeElementCore("a"), new FakeElementCore("input"),
    new FakeElementCore("textarea"), new FakeElementCore("span", { attributes: { "data-slot": "tooltip-trigger" } })]) {
    self.append(child);
    over(first, child); assert.equal(open(a), false);
    const writes = a.writes;
    over(first, child); tick(400); assert.equal(a.writes, writes);
    over(first); tick(400); assert.equal(open(a), true);
  }
  over(second); assert.equal(open(a), false);
  first.onPointerLeave(); tick(400); assert.equal(open(b), true);
  second.onPointerLeave(); assert.equal(open(b), false);
  over(first); tick(200); over(second); tick(200); assert.equal(open(a), false);
  second.onPointerLeave(); tick(400); assert.equal(open(b), false);
  first.onFocusCapture(event()); assert.equal(open(a), true);
  first.onBlurCapture({ ...event(), relatedTarget: self.children[0] }); assert.equal(open(a), true);
  first.onFocusCapture(event(self.children[0])); assert.equal(open(a), false);
  first.onFocusCapture(event());
  first.onBlurCapture({ ...event(), relatedTarget: null }); assert.equal(open(a), false);
  for (const key of [null, "Enter", " "]) {
    first.onFocusCapture(event()); assert.equal(open(a), true);
    if (key === null) first.onClick(event());
    else {
      let prevented = false;
      first.onKeyDown({ ...event(), key, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
    }
    assert.equal(open(a), false);
  }
  assert.equal(confirmations.length, 3);
  h.panel.flush();
  assert.equal(h.panel.writes, panelWrites);
  assert.equal(h.panel.renders, panelRenders);

  for (const [prop, value] of [["isBusy", true], ["active", false]]) {
    first.onFocusCapture(event()); assert.equal(open(a), true);
    h.panel.render({ ...h.panel.props, [prop]: value });
    const wrapper = () => h.find(node => node.type === wrapped[0].type && node.props.accountId === "a")[0];
    a.render(wrapper().props);
    assert.equal(open(a), false);
    const writes = a.writes;
    over(first); first.onFocusCapture(event()); tick(400); assert.equal(a.writes, writes);
    h.panel.render({ ...h.panel.props, [prop]: !value });
    a.render(wrapper().props); assert.equal(open(a), false);
  }
  over(first); a.unmount(); const writes = a.writes;
  tick(400); over(first); tick(400); assert.equal(a.writes, writes);
});

const snapshot = (shift = 0) => ({
  status: "ok",
  primary: { windowMinutes: 300, usedPercent: 5, resetsAt: NOW / 1000 + 7200 + shift },
  secondary: { windowMinutes: 10080, usedPercent: 20, resetsAt: NOW / 1000 + 86400 + shift },
});
const localResult = tokens => ({ queryable: true, groups: [group({ totalTokens: tokens })] });

test("窗口区分空记录和缺价，未归属用量只在总览中展示", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  h.official()[0].resolve(snapshot()); await h.settle();
  h.windows()[0].resolve({ queryable: true, groups: [] }); await h.settle();
  const unknown = group({ model: "unlisted", inputTokens: 440, totalTokens: 440 });
  h.windows()[1].resolve({ queryable: true, groups: [unknown], nativeCalls: 1 });
  h.calls("query_native_quota_usage")[0].resolve({
    groups: [unknown], unassignedGroups: [group({ inputTokens: 100_000, totalTokens: 100_000 })], partial: false,
  });
  h.calls("query_quota_pricing")[0].resolve({ snapshot: null, stale: true });
  await h.settle();
  const [line] = h.find(node => "windowUsages" in node.props);
  const metrics = collectElements(line.type(line.props), node => "usage" in node.props);
  assert.deepEqual(metrics.map(node => textContent(node.type(node.props))), ["暂无本地记录", "440未计价"]);
  const [source] = h.find(node => "native" in node.props && "onSync" in node.props);
  const overview = textContent(source.type(source.props));
  assert.match(overview, /未归属 100K Token · \$0\.80/);
  assert.match(overview, /同步失败 · 内置价/);
  source.props.onSync();
  assert.deepEqual(h.calls("query_quota_pricing").map(r => r.args.force), [false, true]);
});

test("同步新单价时立即重算已显示的原生用量，不重新请求账号或统计窗口", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  assert.equal(h.calls("query_native_quota_usage").length, 1);
  h.official()[0].resolve({ ...snapshot(), secondary: null }); await h.settle();
  const item = group({ model: "gpt-future", inputTokens: 100_000, totalTokens: 100_000 });
  h.windows()[0].resolve({ queryable: true, groups: [item], nativeCalls: 1 }); await h.settle();
  assert.equal(h.usage()["a|300"].summary.unpricedCalls, 1);
  h.calls("query_quota_pricing")[0].resolve({ snapshot: {
    syncedAt: NOW, models: { "gpt-future": { short: [8, 0.4, 10, 40] } },
  }, stale: false }); await h.settle();
  const next = h.usage()["a|300"];
  assert.equal(next.nativeCalls, 1);
  assert.equal(next.summary.costUsd, 0.8);
  assert.equal(next.summary.unpricedCalls, 0);
  assert.equal(h.windows().length, 1);
  assert.equal(h.official().length, 1);
});

test("window updates batch by account, query in parallel after discovery and reuse fresh results", async (t) => {
  const h = panelHarness(t, [{ id: "a" }, { id: "b" }]);
  const state = h.panel.slots.find(cell => cell.value === h.usage());
  h.official()[0].resolve(snapshot()); await h.settle();
  assert.deepEqual(h.usage(), { "a|300": { status: "loading" }, "a|10080": { status: "loading" } });
  assert.equal(state.calls, 1);
  assert.equal(h.windows().length, 1);
  assert.deepEqual(h.windows()[0].args, { officialAccountId: "a", fromUnixMs: NOW - 3 * 3_600_000, toUnixMs: NOW });
  h.windows()[0].resolve(localResult(1)); await h.settle();
  assert.equal(state.calls, 1);
  assert.equal(h.usage()["a|300"].status, "loading");
  h.windows()[1].resolve(localResult(2)); await h.settle();
  assert.equal(state.calls, 2);
  assert.equal(h.usage()["a|300"].summary.tokens, 1);
  assert.equal(h.usage()["a|10080"].summary.tokens, 2);

  t.mock.timers.tick(200); await h.settle();
  h.official()[1].resolve(snapshot()); await h.settle();
  assert.deepEqual(h.windows().slice(2).map(call => call.args.officialAccountId), ["b", "b"]);
  h.windows()[3].resolve(localResult(4)); await h.settle();
  assert.equal(state.calls, 3);
  h.windows()[2].resolve(localResult(3)); await h.settle();
  assert.equal(state.calls, 4);
  const settled = h.usage();
  h.active(false); h.active(true);
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 4);
  assert.equal(h.usage(), settled);

  h.refresh(); assert.equal(h.official().at(-1).args.forceRefresh, true);
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 5);
  assert.equal(h.usage(), settled, "refresh keeps the previous values while loading");
  h.windows()[4].resolve(localResult(1)); await h.settle();
  h.windows()[5].resolve(localResult(2)); await h.settle();
  assert.equal(h.usage(), settled, "equal summaries preserve state identity even after a forced read");
  assert.equal(state.changes, 4);
  t.mock.timers.tick(200); await h.settle();
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 6, "refreshing a does not invalidate b");
});

test("reopening or remounting shares in-flight windows while a forced read supersedes them", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  h.official()[0].resolve(snapshot()); await h.settle();
  h.active(false); h.active(true);
  h.official()[1].resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 1);
  h.windows()[0].resolve(localResult(10)); await h.settle();
  assert.equal(h.windows().length, 2);
  h.remount();
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 2);

  h.refresh();
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 3);
  h.windows()[2].resolve(localResult(30)); await h.settle();
  h.windows()[3].resolve(localResult(40)); await h.settle();
  const latest = h.usage();
  assert.equal(latest["a|300"].summary.tokens, 30);
  assert.equal(latest["a|10080"].summary.tokens, 40);
  h.windows()[1].resolve(localResult(20)); await h.settle();
  assert.equal(h.usage(), latest);
  h.remount();
  h.official().at(-1).resolve(snapshot()); await h.settle();
  assert.equal(h.windows().length, 4);
  assert.deepEqual(h.usage(), latest, "a late completion cannot repopulate the cache");
});

test("window cache keys follow reset boundaries and expire; account mutations invalidate fresh results", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  const reopen = async value => {
    h.active(false); h.active(true);
    h.official().at(-1).resolve(value); await h.settle();
  };
  const onlyPrimary = { ...snapshot(), secondary: null };
  h.official()[0].resolve(onlyPrimary); await h.settle();
  h.windows()[0].resolve(localResult(1)); await h.settle();
  t.mock.timers.tick(14_999);
  await reopen(onlyPrimary);
  assert.equal(h.windows().length, 1);
  t.mock.timers.tick(1);
  await reopen(onlyPrimary);
  assert.equal(h.windows().length, 2);
  h.windows()[1].resolve(localResult(2)); await h.settle();
  const shifted = { ...snapshot(60), secondary: null };
  await reopen(shifted);
  assert.equal(h.windows()[2].args.fromUnixMs - h.windows()[1].args.fromUnixMs, 60_000);
  h.windows()[2].resolve(localResult(3)); await h.settle();
  h.button("导入当前登录").onClick();
  h.calls("import_current_codex_login")[0].resolve({ accountId: "a", accounts: [{ id: "a" }] });
  await h.settle();
  await reopen(shifted);
  assert.equal(h.windows().length, 4);
  h.windows()[3].resolve(localResult(4)); await h.settle();
  h.find(node => node.props["aria-label"] === "移除官方账号 a")[0].props.onClick({ stopPropagation() {} });
  h.panel.flush();
  h.confirmations.at(-1).run();
  h.calls("remove_official_account")[0].resolve({ accounts: [] }); await h.settle();
  assert.equal(h.find(node => node.type === "li").length, 0);
  h.button("导入当前登录").onClick();
  h.calls("import_current_codex_login")[1].resolve({ accountId: "new", accounts: [{ id: "a" }, { id: "new" }] });
  await h.settle();
  h.official().at(-1).resolve(shifted); await h.settle();
  assert.equal(h.windows().length, 5, "a removed and reintroduced ID cannot reuse its old entry");
});

test("one non-SQLite response stops all remaining window IPC until reopen, force or TTL expiry", async (t) => {
  const h = panelHarness(t, [{ id: "a" }, { id: "b" }, { id: "c" }]);
  const unavailable = { queryable: false, groups: [] };
  const finishSnapshot = async () => { h.official().at(-1).resolve(snapshot()); await h.settle(); };
  const nextAccount = async () => { t.mock.timers.tick(200); await h.settle(); await finishSnapshot(); };
  await finishSnapshot();
  await nextAccount(); await nextAccount();
  assert.equal(h.windows().length, 1, "all accounts share the still-pending SQLite probe");
  h.windows()[0].resolve(unavailable); await h.settle();
  assert.equal(h.windows().length, 1);
  assert.equal(Object.keys(h.usage()).length, 6);
  for (const state of Object.values(h.usage())) assert.deepEqual(state, {
    status: "unavailable", message: "请求日志未使用 SQLite 记录，无法按窗口统计用量",
  });
  h.active(false); h.active(true); await finishSnapshot();
  assert.equal(h.windows().length, 2);
  h.windows()[1].resolve(unavailable); await h.settle();
  h.refresh(); await finishSnapshot();
  assert.equal(h.windows().length, 3);
  h.windows()[2].resolve(unavailable); await h.settle();
  await nextAccount();
  assert.equal(h.windows().length, 3);
  t.mock.timers.tick(15_000); await h.settle();
  await finishSnapshot();
  assert.equal(h.windows().length, 4);
  h.windows()[3].resolve(localResult(12)); await h.settle();
  h.windows()[4].resolve(localResult(34)); await h.settle();
  assert.equal(h.usage()["c|10080"].summary.tokens, 34);
});

test("missing, future and expired ranges share a single update without querying SQLite", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  const state = h.panel.slots.find(cell => cell.value === h.usage());
  const future = { windowMinutes: 30, usedPercent: 0, resetsAt: NOW / 1000 + 3600 };
  const missing = { ...snapshot().primary, resetsAt: undefined };
  const update = async value => { h.official().at(-1).resolve(value); await h.settle(); };
  await update({ status: "ok", primary: missing, secondary: future });
  assert.deepEqual(h.usage(), { "a|30": { status: "ok", summary: usage.emptyWindowUsage(), incomplete: false } });
  h.refresh(); await update({ status: "ok", primary: missing, secondary: future });
  assert.equal(state.changes, 1);
  h.refresh(); await update({ status: "ok", primary: missing, secondary: { ...future, resetsAt: NOW / 1000 } });
  assert.deepEqual(h.usage(), {});
  assert.equal(state.changes, 2);
  assert.equal(h.windows().length, 0);
});

for (const interrupted of ["official snapshot", "first SQLite window"]) {
  test(`an account mutation replaces an interrupted ${interrupted} without leaving its card loading`, async (t) => {
    const h = panelHarness(t, [{ id: "a" }]);
    const value = { ...snapshot(), secondary: null };
    const first = h.official()[0];
    if (interrupted === "first SQLite window") { first.resolve(value); await h.settle(); }
    const oldWindow = h.windows()[0];
    h.button("导入当前登录").onClick();
    h.calls("import_current_codex_login")[0].resolve({ accountId: "a", accounts: [{ id: "a", planType: "plus" }] });
    await h.settle();
    assert.equal(h.official().length, 2);
    h.official()[1].resolve(value); await h.settle();
    const freshWindow = h.windows().at(-1);
    assert.ok(freshWindow && freshWindow !== oldWindow);
    freshWindow.resolve(localResult(42)); await h.settle();
    const latest = h.usage();
    assert.equal(latest["a|300"].summary.tokens, 42);
    if (oldWindow) oldWindow.resolve(localResult(1));
    else first.resolve(snapshot(60));
    await h.settle();
    assert.equal(h.windows().at(-1), freshWindow);
    assert.equal(h.usage(), latest);
  });
}

test("the short-lived cache evicts old window starts even before TTL expiry", async (t) => {
  const h = panelHarness(t, [{ id: "a" }]);
  for (let index = 0; index <= 128; index++) {
    h.official().at(-1).resolve({ ...snapshot(index), secondary: null }); await h.settle();
    h.windows().at(-1).resolve(localResult(index)); await h.settle();
    h.active(false); h.active(true);
  }
  assert.equal(h.windows().length, 129);
  h.official().at(-1).resolve({ ...snapshot(), secondary: null }); await h.settle();
  assert.equal(h.windows().length, 130);
  assert.deepEqual(h.windows().at(-1).args, h.windows()[0].args);
});
