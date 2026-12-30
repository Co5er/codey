import assert from "node:assert/strict";
import test from "node:test";

import { closedCatalog, interactions } from "./helpers/routes-page.mjs";
import {
  autoStubModule,
  click,
  createLiveReact,
  elementProps,
  everywhere,
  fakeEvent,
  fire,
  officialRoute,
  route,
  routesGraph,
  textContent,
  within,
} from "./helpers/routes-harness.mjs";

/* ---------- 模型目录抽屉 ---------- */

function mountCatalog(t, overrides = {}) {
  const live = createLiveReact();
  const settings = autoStubModule("model-settings");
  const graph = routesGraph("drawers/ModelCatalogDrawer.tsx", {
    react: live.react,
    stubs: everywhere({ "components/ModelSettingsFields": settings }),
  });
  t.after(() => live.unmountAll());
  const events = [];
  const record = (name) => (...args) => { events.push([name, ...args]); };
  const { routeId: _routeId, ...catalog } = closedCatalog({
    open: true,
    thirdPartyModelOptions: ["model-a", "model-b", "Manual-Model", "gpt-6-astra"],
    draftModelSet: new Set(["model-a", "manual-model"]),
    manualThirdPartyModelKeys: new Set(["manual-model"]),
    draftModelContexts: { "MODEL-A": { contextWindowTokens: 128_000 } },
    draftReasoningEfforts: { "model-a": [{ level: "high", value: "high" }] },
    reasoningEffortAutoByModel: { "model-a": [{ level: "low", value: "low" }] },
    reasoningEffortCapabilities: { "model-a": ["low", "high"] },
    draftModelUltrafast: { "gpt-6-astra": true },
    onOpenChange: record("openChange"),
    onCustomModelInputChange: record("input"),
    onAddCustomModel: record("add"),
    onToggleDraftModel: record("toggle"),
    onDeleteThirdPartyModel: record("delete"),
    onAutoReviewSupportedChange: record("autoReview"),
    onUpdateDraftModelContext: record("context"),
    onUpdateDraftReasoningEffort: record("reasoning"),
    onResetDraftReasoningEffort: record("resetReasoning"),
    onUpdateDraftModelUltrafast: record("ultrafast"),
    onSave: record("save"),
  });
  const props = {
    ...catalog,
    container: null,
    route: { title: "线路 A", shortName: "主", hue: 255 },
    onSync: record("sync"),
    ...overrides,
  };
  const drawer = live.mount(graph.exports.ModelCatalogDrawer, props);
  return Object.assign(drawer, {
    events,
    emitted: (name) => events.filter(([event]) => event === name).map(([, ...args]) => args),
    settings: () => drawer.byType(settings.ModelSettingsFields).map(elementProps),
    names: () => drawer.byClass("rt-catalog-name").map(textContent),
    scopes: () => within(drawer.byLabel("目录范围")[0]).byClass("rt-seg-item"),
    update: (patch) => drawer.render({ ...drawer.props, ...patch }),
    ...interactions(drawer),
  });
}

test("模型目录抽屉基于已保存的目录打开：勾选、范围切换与全选都只改草稿", (t) => {
  const d = mountCatalog(t);
  assert.equal(textContent(d.byClass("rt-drawer-title")[0]), "模型目录");
  assert.equal(textContent(d.byClass("rt-drawer-sub")[0]), "线路 A · 同步到的与手动添加的模型");
  assert.equal(elementProps(d.byLabel("搜索或添加模型")[0]).autoFocus, true);
  assert.deepEqual(d.names(), ["model-a", "model-b", "Manual-Model", "gpt-6-astra"]);
  assert.deepEqual(d.byClass("rt-check").map((box) => elementProps(box).checked), [true, false, true, false]);
  assert.deepEqual(d.scopes().map(textContent), ["全部4", "已启用2", "手动添加1"]);
  assert.equal(textContent(d.byClass("rt-drawer-note")[0]), "已启用 2 个");

  // 勾选即改草稿，模型 ID 原样传回。
  fire(d.byLabel("当前线路支持 model-b")[0], "onChange", { target: { checked: true } });
  fire(d.byLabel("当前线路支持 model-a")[0], "onChange", { target: { checked: false } });
  assert.deepEqual(d.emitted("toggle"), [["model-b", true], ["model-a", false]]);

  d.press(d.button("全选"));
  assert.deepEqual(d.emitted("toggle").at(-1), [["model-a", "model-b", "Manual-Model", "gpt-6-astra"], true]);
  d.press(d.scopes()[1]);
  assert.deepEqual(d.names(), ["model-a", "Manual-Model"]);
  // 当前范围内已全部勾选时，按钮变成「全不选」。
  d.press(d.button("全不选"));
  assert.deepEqual(d.emitted("toggle").at(-1), [["model-a", "Manual-Model"], false]);
  d.press(d.scopes()[2]);
  assert.deepEqual(d.names(), ["Manual-Model"]);

  // 只有手动添加的模型可以从目录删除。
  d.press(d.scopes()[0]);
  assert.deepEqual(d.byLabelPrefix("删除其他模型 ").map((node) => elementProps(node)["aria-label"]), ["删除其他模型 Manual-Model"]);
  assert.equal(textContent(within(d.byClass("rt-catalog-row")[2]).byClass("rt-tag")[0]), "手动添加");
  d.press(d.byLabel("删除其他模型 Manual-Model")[0]);
  assert.deepEqual(d.emitted("delete"), [["Manual-Model"]]);

  d.press(d.byLabel("当前线路支持 auto-review")[0]);
  assert.deepEqual(d.emitted("autoReview"), [[true]]);
  click(d.button("保存"));
  assert.equal(d.emitted("save").length, 1);
  click(d.button("取消"));
  assert.deepEqual(d.emitted("openChange"), [[false]]);
});

test("模型目录抽屉：搜索框兼作手动添加入口，联网同步是显式动作", (t) => {
  const d = mountCatalog(t);
  const search = () => d.byLabel("搜索或添加模型")[0];
  const add = () => d.buttons("添加")[0];
  assert.equal(elementProps(add()).disabled, true, "没有输入时不能添加");
  fire(search(), "onKeyDown", fakeEvent({ key: "Enter" }));
  assert.equal(d.emitted("add").length, 0);

  fire(search(), "onChange", { target: { value: "MODEL" } });
  assert.deepEqual(d.emitted("input"), [["MODEL"]]);
  // 输入内容由控制台的模型选择钩子持有，抽屉按它过滤。
  d.update({ customModelInput: "MODEL" });
  assert.deepEqual(d.names(), ["model-a", "model-b", "Manual-Model"]);
  assert.deepEqual(d.scopes().map(textContent), ["全部3", "已启用2", "手动添加1"]);
  assert.equal(textContent(d.button("全选搜索结果")), "全选搜索结果");
  const enter = fire(search(), "onKeyDown", fakeEvent({ key: "Enter" })).event;
  assert.equal(enter.defaultPrevented, true);
  click(add());
  assert.equal(d.emitted("add").length, 2);
  d.press(d.byLabel("清空搜索")[0]);
  assert.deepEqual(d.emitted("input").at(-1), [""]);

  d.update({ customModelInput: "brand-new-model" });
  assert.match(textContent(d.byClass("rt-pane-empty")[0]), /没有匹配的模型，可直接回车把它作为模型 ID 添加/);
  d.update({ customModelInput: "", modelInputError: "模型 ID 已存在", modelSyncWarning: "上游返回了 3 个无法识别的模型" });
  assert.deepEqual(d.byRole("alert").map(textContent), ["上游返回了 3 个无法识别的模型", "模型 ID 已存在"]);
  assert.equal(elementProps(search())["aria-invalid"], true);

  // 抽屉本身不联网；「同步上游」才会重新读取目录。
  assert.equal(d.emitted("sync").length, 0);
  click(d.button("同步上游"));
  assert.equal(d.emitted("sync").length, 1);

  // 等待上游返回时：列表让位给进度说明，保存不可用，但随时可以取消。
  d.update({ modelInputError: "", modelSyncWarning: "", loading: true, isBusy: true, busy: "fetch-route-models" });
  assert.equal(textContent(d.button("同步中…")), "同步中…");
  assert.match(textContent(d.byClass("rt-pane-empty")[0]), /正在获取当前线路可用的模型/);
  assert.equal(elementProps(d.byClass("rt-catalog")[0])["aria-busy"], true);
  assert.equal(elementProps(d.button("保存")).disabled, true);
  assert.equal(elementProps(d.button("取消")).disabled, false);
  assert.equal(elementProps(d.byLabel("关闭")[0]).disabled, false);
  fire(d.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "Escape" }));
  assert.deepEqual(d.emitted("openChange").at(-1), [false]);
  // 保存进行中则不能关闭。
  d.update({ loading: false, isBusy: true, busy: "save-models" });
  assert.equal(textContent(d.button("保存中…")), "保存中…");
  assert.equal(elementProps(d.button("取消")).disabled, true);
  const before = d.emitted("openChange").length;
  d.press(d.byClass("rt-scrim")[0]);
  assert.equal(d.emitted("openChange").length, before);
});

test("模型目录抽屉把每个模型的上下文、思考强度与速度档位交给统一的设置字段", (t) => {
  const d = mountCatalog(t);
  const [modelA, , , astra] = d.settings();
  assert.equal(modelA.model, "model-a");
  // 设置按模型 ID 不区分大小写取用。
  assert.deepEqual(modelA.policy, { contextWindowTokens: 128_000 });
  assert.deepEqual(modelA.reasoning.efforts, [{ level: "high", value: "high" }]);
  assert.deepEqual(modelA.reasoning.autoEfforts, [{ level: "low", value: "low" }]);
  assert.deepEqual(modelA.reasoning.supportedLevels, ["low", "high"]);
  assert.equal(modelA.ultrafast, undefined, "只有支持的模型才提供速度档位");
  assert.deepEqual([astra.ultrafast.synced, astra.ultrafast.override], [false, true]);

  modelA.onChange({ contextWindowTokens: 256_000 });
  modelA.reasoning.onChange([{ level: "low", value: "low" }]);
  modelA.reasoning.onReset();
  astra.ultrafast.onChange(undefined);
  assert.deepEqual(d.emitted("context"), [["model-a", { contextWindowTokens: 256_000 }]]);
  assert.deepEqual(d.emitted("reasoning"), [["model-a", [{ level: "low", value: "low" }]]]);
  assert.deepEqual(d.emitted("resetReasoning"), [["model-a"]]);
  assert.deepEqual(d.emitted("ultrafast"), [["gpt-6-astra", undefined]]);
});

test("官方线路的目录只列该账号可用的官方模型，不提供手动添加", (t) => {
  const officialModels = [
    { slug: "gpt-6-astra", displayName: "GPT-6-Astra", supported: true, supportedReasoningEfforts: ["low"], defaultReasoningEffort: "low" },
  ];
  const d = mountCatalog(t, {
    officialOnly: true,
    thirdPartyModelOptions: [],
    draftModelSet: new Set(["gpt-6-astra"]),
    modelState: { officialModels, officialModelIds: ["gpt-6-astra", "GPT-6-ASTRA", "gpt-5.5"], thirdPartyModels: [], syncedUltrafastModels: ["gpt-6-astra"] },
  });
  assert.equal(textContent(d.byClass("rt-drawer-sub")[0]), "线路 A · 该官方账号可用的模型");
  // 目录按 ID 去重；官方目录里没有详情的模型仍然列出。
  assert.deepEqual(d.names(), ["GPT-6-Astra", "gpt-5.5"]);
  assert.equal(elementProps(d.byLabel("搜索模型")[0]).placeholder, "搜索模型");
  assert.equal(d.buttons("添加").length, 0);
  assert.deepEqual(d.scopes().map(textContent), ["全部2", "已启用1"]);
  assert.equal(d.byLabel("当前线路支持 auto-review").length, 0);
  assert.equal(d.byLabelPrefix("删除其他模型 ").length, 0);
  const [astra] = d.settings();
  assert.deepEqual(astra.ultrafast, { synced: true });
  assert.equal(astra.reasoning, undefined, "官方模型的思考强度由官方目录决定");

  d.update({ customModelInput: "不存在" });
  assert.equal(textContent(d.byClass("rt-pane-empty")[0]), "没有匹配的官方模型");
  // 还没读到账号可用的模型时不能保存一份空目录。
  d.update({ customModelInput: "", modelState: { officialModels: [], officialModelIds: [], thirdPartyModels: [] }, draftModelSet: new Set() });
  assert.match(textContent(d.byClass("rt-pane-empty")[0]), /尚未读取到该账号可用的模型，请点击「同步上游」/);
  assert.equal(elementProps(d.button("保存")).disabled, true);
});

test("目录很长时分页显示；关闭的抽屉不渲染任何内容", (t) => {
  const many = Array.from({ length: 450 }, (_, index) => `model-${String(index).padStart(3, "0")}`);
  const d = mountCatalog(t, { thirdPartyModelOptions: many, draftModelSet: new Set(), manualThirdPartyModelKeys: new Set() });
  assert.equal(d.names().length, 200);
  d.press(d.button("再显示 200 个"));
  assert.equal(d.names().length, 400);
  d.press(d.button("再显示 50 个"));
  assert.equal(d.names().length, 450);
  assert.equal(d.buttons("再显示 50 个").length, 0);
  // 换一个搜索词后回到第一页。
  d.update({ customModelInput: "model-" });
  assert.equal(d.names().length, 200);

  d.update({ open: false });
  assert.equal(d.byRole("dialog").length, 0);
  assert.equal(d.settings().length, 0);
});

/* ---------- 浮层与菜单 ---------- */

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

function mountPopover(t, { align, role, panel = rect(700, 110, 200, 300), anchor = rect(700, 80, 60, 26), boundary = rect(0, 0, 1000, 600), ...props } = {}) {
  const focused = [];
  const listeners = new Map();
  const root = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const anchorNode = {
    getRootNode: () => root,
    contains: (node) => node === "inside",
    closest: () => ({ getBoundingClientRect: () => boundary }),
    getBoundingClientRect: () => anchor,
  };
  const menuItems = [{ focus: () => focused.push("item-0") }, { focus: () => focused.push("item-1") }];
  const panelNode = {
    getBoundingClientRect: () => panel,
    querySelector: (selector) => (selector === "[data-autofocus]" ? null : menuItems[0]),
  };
  const live = createLiveReact({
    refs(element) {
      const className = String(elementProps(element).className ?? "");
      if (className.startsWith("rt-pop-panel")) return panelNode;
      if (className.startsWith("rt-pop")) return anchorNode;
      if (elementProps(element)["aria-haspopup"]) return { focus: () => focused.push("trigger") };
      return undefined;
    },
  });
  const graph = routesGraph("ui/RtPopover.tsx", { react: live.react });
  t.after(() => live.unmountAll());
  const changes = [];
  const popover = live.mount(graph.exports.RtPopover, {
    label: "示例浮层",
    align,
    role,
    onOpenChange: (open) => changes.push(open),
    trigger: (triggerProps, state) => live.react.createElement("button", { type: "button", "data-open": state.open, ...triggerProps }, "打开"),
    children: (close) => live.react.createElement("button", { type: "button", onClick: () => close() }, "完成"),
    ...props,
  });
  const trigger = () => popover.host((item) => "aria-haspopup" in item)[0];
  const panelElement = () => popover.byLabel("示例浮层")[0];
  return { popover, graph, live, focused, listeners, changes, menuItems, trigger, panel: panelElement, open() { click(trigger()); popover.flush(); } };
}

test("浮层贴着触发器展开：Esc、点击外部与焦点移出都会收起，窗口失焦时保持原样", (t) => {
  const h = mountPopover(t);
  assert.deepEqual(
    [elementProps(h.trigger())["aria-haspopup"], elementProps(h.trigger())["aria-expanded"], elementProps(h.trigger())["aria-controls"]],
    ["dialog", false, undefined],
  );
  assert.equal(h.panel(), undefined);
  h.open();
  assert.equal(elementProps(h.trigger())["aria-expanded"], true);
  assert.equal(elementProps(h.trigger())["aria-controls"], elementProps(h.panel()).id);
  assert.equal(elementProps(h.panel()).role, "dialog");
  assert.deepEqual(h.changes, [true]);
  // 点击浮层内部不冒泡到所在的线路行。
  assert.equal(fire(h.panel(), "onClick").event.propagationStopped, true);

  // Esc 只关闭浮层，并把焦点交还触发器。
  const escape = fire(h.panel(), "onKeyDown", fakeEvent({ key: "Escape" })).event;
  h.popover.flush();
  assert.deepEqual([escape.defaultPrevented, escape.propagationStopped], [true, true]);
  assert.equal(h.panel(), undefined);
  assert.deepEqual(h.focused, ["trigger"]);

  // 点击外部：监听挂在触发器所在的根节点上（ShadowRoot 内同样有效），收起后摘除。
  h.open();
  h.listeners.get("pointerdown")({ target: "inside" });
  h.popover.flush();
  assert.ok(h.panel(), "点在浮层或触发器内部不收起");
  h.listeners.get("pointerdown")({ target: "outside" });
  h.popover.flush();
  assert.equal(h.panel(), undefined);
  assert.equal(h.listeners.has("pointerdown"), false);

  // 焦点移到别的控件时收起；没有下一个焦点（窗口失焦）时保持展开。
  h.open();
  const anchor = h.popover.byClass("rt-pop")[0];
  fire(anchor, "onBlur", { relatedTarget: null, currentTarget: { contains: () => false } });
  h.popover.flush();
  assert.ok(h.panel());
  fire(h.popover.byClass("rt-pop")[0], "onBlur", { relatedTarget: {}, currentTarget: { contains: () => true } });
  h.popover.flush();
  assert.ok(h.panel(), "焦点仍在浮层内");
  fire(h.popover.byClass("rt-pop")[0], "onBlur", { relatedTarget: {}, currentTarget: { contains: () => false } });
  h.popover.flush();
  assert.equal(h.panel(), undefined);

  // 方向键向下打开；内容通过 close 回调收起自己。
  const down = fire(h.trigger(), "onKeyDown", fakeEvent({ key: "ArrowDown" })).event;
  h.popover.flush();
  assert.equal(down.defaultPrevented, true);
  // 浮层自身也带点击处理（阻止冒泡），这里取它里面的按钮。
  click(within(h.panel()).host((_props, node) => node.type === "button")[0]);
  h.popover.flush();
  assert.equal(h.panel(), undefined);
  assert.deepEqual(h.changes, [true, false, true, false, true, false, true, false]);
});

test("浮层放不下时翻转方向，不撑出横向滚动条", (t) => {
  const classes = (h) => elementProps(h.panel()).className;
  // 默认向下、右对齐，空间充足时不翻转。
  const roomy = mountPopover(t);
  roomy.open();
  assert.equal(classes(roomy), "rt-pop-panel is-end");

  // 左对齐的浮层越过右边界，而右对齐放得下：换到右侧对齐。
  const right = mountPopover(t, { align: "start", anchor: rect(880, 80, 60, 26), panel: rect(880, 110, 200, 120) });
  right.open();
  assert.equal(classes(right), "rt-pop-panel is-end");
  // 右对齐的浮层越过左边界：换到左侧对齐。
  const left = mountPopover(t, { align: "end", anchor: rect(20, 80, 60, 26), panel: rect(-120, 110, 200, 120) });
  left.open();
  assert.equal(classes(left), "rt-pop-panel is-start");
  // 两侧都放不下时保持原样，不来回翻转。
  const tight = mountPopover(t, { align: "start", anchor: rect(100, 80, 60, 26), panel: rect(100, 110, 950, 120) });
  tight.open();
  assert.equal(classes(tight), "rt-pop-panel is-start");

  // 下方放不下而上方放得下：向上展开。
  const up = mountPopover(t, { anchor: rect(700, 520, 60, 26), panel: rect(560, 550, 200, 160) });
  up.open();
  assert.equal(classes(up), "rt-pop-panel is-end is-up");
  // 上方也放不下时仍向下，交给容器滚动。
  const stuck = mountPopover(t, { anchor: rect(700, 100, 60, 26), panel: rect(560, 130, 200, 520) });
  stuck.open();
  assert.equal(classes(stuck), "rt-pop-panel is-end");
  // 收起后清除翻转状态，下次按实际空间重新判断。
  fire(up.panel(), "onKeyDown", fakeEvent({ key: "Escape" }));
  up.popover.flush();
  assert.equal(up.panel(), undefined);

  // 禁用的浮层不响应触发。
  const disabled = mountPopover(t, { disabled: true });
  disabled.open();
  assert.equal(disabled.panel(), undefined);
  assert.deepEqual(disabled.changes, []);
});

test("菜单：展开后焦点落在第一项，方向键循环移动，执行后收起", (t) => {
  const live = createLiveReact();
  const graph = routesGraph("ui/RtPopover.tsx", { react: live.react });
  t.after(() => live.unmountAll());
  const selected = [];
  const menu = live.mount(graph.exports.RtMenu, {
    label: "示例菜单",
    items: [
      { kind: "heading", key: "h", label: "分组" },
      { key: "a", label: "第一项", description: "说明文字", hint: "提示", onSelect: () => selected.push("a") },
      { key: "b", label: "第二项", checked: true, onSelect: () => selected.push("b") },
      { kind: "separator", key: "s" },
      { key: "c", label: "删除", tone: "danger", disabled: true, title: "不可删除", onSelect: () => selected.push("c") },
    ],
    trigger: (props) => live.react.createElement("button", { type: "button", ...props }, "更多"),
  });
  const view = interactions(menu);
  const items = view.menuItems("示例菜单");
  assert.deepEqual(items.map((item) => [elementProps(item).role, elementProps(item)["aria-checked"], Boolean(elementProps(item).disabled)]), [
    ["menuitem", undefined, false], ["menuitemradio", true, false], ["menuitem", undefined, true],
  ]);
  assert.equal(elementProps(items[2]).className, "rt-menu-item is-danger");
  assert.equal(elementProps(items[2]).title, "不可删除");
  assert.equal(textContent(items[0]), "第一项说明文字提示");
  assert.equal(menu.byRole("separator").length, 1);
  assert.equal(textContent(menu.byClass("rt-menu-head")[0]), "分组");
  const panel = () => menu.byRole("menu")[0];
  assert.equal(elementProps(panel())["aria-label"], "示例菜单");

  // 方向键在可用项之间循环，Home / End 跳到两端。
  const focused = [];
  const nodes = [0, 1].map((index) => ({ focus: () => focused.push(index) }));
  const key = (name, target) => fire(panel(), "onKeyDown", fakeEvent({ key: name, target, currentTarget: { querySelectorAll: () => nodes } })).event;
  assert.equal(key("ArrowDown", nodes[0]).defaultPrevented, true);
  key("ArrowDown", nodes[1]);
  key("ArrowUp", nodes[0]);
  key("Home", nodes[1]);
  key("End", nodes[0]);
  assert.deepEqual(focused, [1, 0, 1, 0, 1]);
  assert.equal(key("a", nodes[0]).defaultPrevented, false, "其他按键不拦截");

  view.selectMenu("示例菜单", "第二项");
  assert.deepEqual(selected, ["b"]);
  assert.equal(view.isOpen("示例菜单"), false);
});

/* ---------- 统计、排序与只读视图的纯函数 ---------- */

test("近 24 小时统计：按供应商整理摘要，小时分布对齐成 24 根柱子", () => {
  const { routeStatsFromAnalytics, trendBars } = routesGraph("data/useRoute24hStats.ts", { stubs: everywhere({ api: { invoke: async () => ({}) } }) }).exports;
  const stats = routeStatsFromAnalytics({ groups: [
    { key: "route-a", total: 40, succeededCount: 38, successRate: 95, avgTtft: 820 },
    { key: "", total: 3, succeededCount: 3, successRate: 100, avgTtft: 100 },
    { key: "constructor", total: 1, succeededCount: 0, successRate: 0, avgTtft: null },
  ] });
  assert.deepEqual(stats["route-a"], { total: 40, succeeded: 38, successRate: 95, avgTtftMs: 820 });
  assert.equal("" in stats, false, "没有归属的请求不算到任何线路上");
  // 供应商 ID 来自配置：与对象原型上的属性同名时也能正常统计。
  assert.deepEqual(stats.constructor, { total: 1, succeeded: 0, successRate: 0, avgTtftMs: null });
  assert.equal(stats.toString, undefined);

  const hour = 3_600_000;
  const toUnixMs = Date.UTC(2026, 11, 30, 6, 20);
  const last = Date.UTC(2026, 11, 30, 6);
  const bars = trendBars({ bucketMs: hour, toUnixMs, trend: [
    { timestampUnixMs: last, total: 7 },
    { timestampUnixMs: last - 5 * hour, total: 2 },
    // 24 小时之外的分桶不计入。
    { timestampUnixMs: last - 24 * hour, total: 99 },
  ] });
  assert.equal(bars.length, 24);
  assert.equal(bars.at(-1), 7);
  assert.equal(bars.at(-6), 2);
  assert.equal(bars.reduce((sum, value) => sum + value, 0), 9);
  // 查询窗口正好落在整点上时，最后一根柱子是刚结束的那个小时。
  assert.equal(trendBars({ bucketMs: hour, toUnixMs: last, trend: [{ timestampUnixMs: last - hour, total: 4 }] }).at(-1), 4);
  assert.deepEqual(trendBars({ bucketMs: 0, toUnixMs, trend: [] }), Array.from({ length: 24 }, () => 0));
  assert.equal(trendBars({ bucketMs: hour, toUnixMs, trend: [] }, 6).length, 6);
});

test("线路排序的相邻目标：只在同一启用分组的真实线路之间", () => {
  const { canReorder, reorderNeighbor } = routesGraph("list/RouteList.tsx").exports;
  const row = (id, enabled = true, profile = {}) => ({ id, enabled, profile });
  const rows = [row("a"), row("b"), { id: "account:x", enabled: true, profile: null }, row("c", false), row("d", false)];
  assert.equal(reorderNeighbor(rows, "a", 1).id, "b");
  assert.equal(reorderNeighbor(rows, "b", -1).id, "a");
  assert.equal(reorderNeighbor(rows, "a", -1), null);
  // 失效账号不是线路，跳过它；跨过启用分组的边界则不移动。
  assert.equal(reorderNeighbor(rows, "b", 1), null);
  assert.equal(reorderNeighbor(rows, "c", -1), null);
  assert.equal(reorderNeighbor(rows, "c", 1).id, "d");
  assert.equal(reorderNeighbor(rows, "missing", 1), null);
  assert.equal(canReorder(rows[0], rows[1]), true);
  assert.equal(canReorder(rows[0], rows[0]), false);
  assert.equal(canReorder(rows[0], rows[2]), false);
  assert.equal(canReorder(rows[1], rows[3]), false);
  assert.equal(canReorder(undefined, rows[1]), false);
});

test("只读视图的当前线路取自 Codex 的 Provider，连接字段以它为准", () => {
  const { nativeRouteProfile, nativeRouteModels } = routesGraph("NativeRouteView.tsx").exports;
  const saved = route({ id: "route-a", sourceProviderId: "provider-a", name: " 线路 A ", supportsWebsockets: true });
  const provider = { id: "provider-a", name: "Provider A", baseUrl: "https://live.example.com/v1", official: false };
  const profile = nativeRouteProfile({ profiles: [saved] }, provider);
  assert.deepEqual(
    [profile.id, profile.name, profile.baseUrl, profile.authMode, profile.sourceProviderId, profile.supportsWebsockets, profile.apiKey],
    ["route-a", "线路 A", "https://live.example.com/v1", "apiKey", "provider-a", true, ""],
  );
  // Codex 里有、Codey 配置里没有的 Provider 也能展示。
  const unknown = nativeRouteProfile({ profiles: [saved] }, { id: "other", name: "", baseUrl: "", official: true });
  assert.deepEqual([unknown.id, unknown.name, unknown.authMode, unknown.upstreamProtocol], ["other", "other", "officialAccount", "official"]);
  // 对应线路已停用，或还没读到 Provider 时不显示。
  assert.equal(nativeRouteProfile({ profiles: [{ ...saved, enabled: false }] }, provider), null);
  assert.equal(nativeRouteProfile({ profiles: [saved] }, null), null);

  const modelState = {
    officialModels: [{ slug: "gpt-6-astra", supported: true }, { slug: "gpt-5.5", supported: false }],
    officialModelIds: ["gpt-6-astra", "gpt-5.5"],
    thirdPartyModels: ["model-a"],
  };
  assert.deepEqual(nativeRouteModels(profile, modelState), ["model-a"]);
  assert.deepEqual(nativeRouteModels(officialRoute(), modelState), ["gpt-6-astra"]);
  // 官方目录还没有支持信息时，退回到模型 ID 列表。
  assert.deepEqual(nativeRouteModels(officialRoute(), { ...modelState, officialModels: [] }), ["gpt-6-astra", "gpt-5.5"]);
});
