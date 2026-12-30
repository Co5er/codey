import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

import { mountRoutesPage } from "./helpers/routes-page.mjs";
import { elementProps, fakeEvent, fire, route, textContent, within } from "./helpers/routes-harness.mjs";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { readSource } from "./helpers/read-source.mjs";

const root = new URL("../", import.meta.url);

test("model order helpers keep the saved order and move one model onto another", async () => {
  const { orderModelIdsBy, moveModelId } = await loadTypeScriptModule(
    new URL("src/modelIds.ts", root),
  );
  assert.deepEqual(orderModelIdsBy(["a", "b", "c", "d"], ["C", "a"]), ["c", "a", "b", "d"]);
  assert.deepEqual(orderModelIdsBy(["a", "b"], []), ["a", "b"]);
  assert.deepEqual(moveModelId(["a", "b", "c"], "a", "c"), ["b", "c", "a"]);
  assert.deepEqual(moveModelId(["a", "b", "c"], "C", "a"), ["c", "a", "b"]);
  assert.equal(moveModelId(["a", "b"], "a", "a"), null);
  assert.equal(moveModelId(["a", "b"], "x", "a"), null);
});

test("official picker draft starts in the order saved on the route", async () => {
  const ids = await loadTypeScriptModule(new URL("src/modelIds.ts", root));
  const reasoningEfforts = await loadTypeScriptModule(
    new URL("src/modelReasoningEfforts.ts", root),
  );
  const state = [];
  let cursor = 0;
  const react = {
    useCallback: (callback) => callback,
    useMemo: (factory) => factory(),
    useRef: (initial) => ({ current: initial }),
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [
        state[index],
        (value) => {
          state[index] = typeof value === "function" ? value(state[index]) : value;
        },
      ];
    },
  };
  const source = await readFile(new URL("src/useModelSelection.ts", root), "utf8");
  const exports = {};
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText,
  )((name) => {
    if (name === "react") return react;
    if (name === "./modelIds") return ids;
    if (name === "./modelReasoningEfforts") return reasoningEfforts;
    if (name === "./modelRoutes") {
      return { routeProviderId: (profile) => profile.sourceProviderId || profile.id };
    }
    if (name === "./subagentModels") return { buildSubagentModelOptions: () => [] };
    return {};
  }, exports);
  const config = {
    activeProfileId: "official",
    profiles: [{ id: "official", authMode: "officialAccount", sourceProviderId: "openai" }],
    selectedModelsByProvider: { openai: ["gpt-5.6-luna", "gpt-6-astra"] },
  };
  const render = () => {
    cursor = 0;
    return exports.useModelSelection({ config, currentProvider: null });
  };
  const officialModels = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-luna"].map((slug) => ({
    slug,
    supported: true,
  }));
  render().openModelPicker(
    {
      officialModels,
      officialModelIds: officialModels.map((model) => model.slug),
      upstreamModels: [],
      thirdPartyModels: [],
      manualThirdPartyModels: [],
    },
    "",
    "official",
  );
  assert.deepEqual([...render().draftModelSet], ["gpt-5.6-luna", "gpt-6-astra", "gpt-5.6-sol"]);
});

// 线路页按生产路径渲染：展开线路后，每个已启用模型带独立的排序手柄，拖放与方向键都只在同一线路内换位。
const routeA = (overrides = {}) => route({ id: "route-a", name: "线路 A", shortName: "主", ...overrides });

async function orderPage(t, { profiles = [routeA()], models = { "route-a": ["k3", "kimi-for-coding", "k3-256k"] }, ...options } = {}) {
  return mountRoutesPage(t, {
    profiles,
    configOverrides: { defaultModel: "route-a/k3", selectedModelsByProvider: models, upstreamModelsByProvider: models },
    // 排序与额度、冷却无关：页面不显示时不读取这些数据。
    props: { active: false, ...options.props },
  });
}

const modelHandles = (h) => h.byLabelPrefix("调整模型 ");
const modelItems = (h) => h.byClass("rt-model-row").filter((row) => !elementProps(row).className.includes("is-head"));
const routeHandles = (h) => h.byLabelPrefix("调整线路 ");
const keyEvent = (key) => fakeEvent({ key });

test("每个模型行带排序手柄，方向键在同一线路内换位并提交完整顺序", async (t) => {
  const h = await orderPage(t);
  assert.equal(routeHandles(h).length, 1, "线路排序手柄保持不变");
  assert.equal(modelHandles(h).length, 0, "线路默认折叠，首屏不堆叠所有模型");
  h.toggleRow("线路 A");
  const handles = modelHandles(h);
  assert.deepEqual(
    handles.map((handle) => elementProps(handle)["aria-label"]),
    ["调整模型 k3 的顺序", "调整模型 kimi-for-coding 的顺序", "调整模型 k3-256k 的顺序"],
  );
  assert.ok(handles.every((handle) => elementProps(handle).draggable === true));
  assert.ok(handles.every((handle) => elementProps(handle).disabled === false));
  assert.ok(handles.every((handle) => /方向键/.test(elementProps(handle).title)), "手柄说明键盘操作方式");

  fire(handles[2], "onKeyDown", keyEvent("ArrowLeft"));
  assert.deepEqual(h.emitted("reorderRouteModels"), [["route-a", ["k3", "k3-256k", "kimi-for-coding"]]]);
  fire(handles[0], "onKeyDown", keyEvent("ArrowLeft"));
  fire(handles[0], "onKeyDown", keyEvent("ArrowUp"));
  const enter = fire(handles[0], "onKeyDown", keyEvent("Enter")).event;
  assert.equal(h.emitted("reorderRouteModels").length, 1, "首个模型不能再往前，非方向键不触发");
  assert.equal(enter.defaultPrevented, false);
  fire(handles[0], "onKeyDown", keyEvent("ArrowRight"));
  assert.deepEqual(h.emitted("reorderRouteModels")[1], ["route-a", ["kimi-for-coding", "k3", "k3-256k"]]);
  // 纵向列表里上下方向键同样有效。
  const down = fire(handles[1], "onKeyDown", keyEvent("ArrowDown")).event;
  assert.equal(down.defaultPrevented, true);
  assert.deepEqual(h.emitted("reorderRouteModels")[2], ["route-a", ["k3", "k3-256k", "kimi-for-coding"]]);
});

test("拖动模型手柄到同线路另一行上会高亮目标并按落点重排", async (t) => {
  const h = await orderPage(t);
  h.toggleRow("线路 A");
  const dataTransfer = { setData() {}, effectAllowed: "", dropEffect: "" };
  fire(modelHandles(h)[0], "onDragStart", fakeEvent({ dataTransfer }));
  assert.equal(dataTransfer.effectAllowed, "move");
  h.flush();

  let items = modelItems(h);
  assert.equal(items.length, 3);
  assert.equal(fire(items[2], "onDragOver", fakeEvent({ dataTransfer })).event.defaultPrevented, true, "同线路的其他行接受拖放");
  assert.equal(dataTransfer.dropEffect, "move");
  assert.equal(fire(items[0], "onDragOver", fakeEvent({ dataTransfer })).event.defaultPrevented, false, "被拖动的行自身不是落点");
  h.flush();

  items = modelItems(h);
  assert.match(elementProps(items[2]).className, /\bis-drop\b/);
  assert.doesNotMatch(elementProps(items[1]).className, /\bis-drop\b/);
  fire(items[2], "onDrop", fakeEvent({ dataTransfer }));
  assert.deepEqual(h.emitted("reorderRouteModels"), [["route-a", ["kimi-for-coding", "k3-256k", "k3"]]]);
  h.flush();
  assert.ok(modelItems(h).every((item) => !/\bis-drop\b/.test(elementProps(item).className)));

  // 拖到一半放弃：松手后不留高亮，也不提交。
  fire(modelHandles(h)[1], "onDragStart", fakeEvent({ dataTransfer }));
  h.flush();
  fire(modelItems(h)[0], "onDragOver", fakeEvent({ dataTransfer }));
  h.flush();
  fire(modelHandles(h)[1], "onDragEnd", fakeEvent());
  h.flush();
  assert.ok(modelItems(h).every((item) => !/\bis-drop\b/.test(elementProps(item).className)));
  assert.equal(h.emitted("reorderRouteModels").length, 1);
});

test("操作进行中或筛选时模型手柄禁用；本地路由关闭时不渲染手柄", async (t) => {
  const busy = await orderPage(t, { props: { active: true, isBusy: true } });
  busy.toggleRow("线路 A");
  const handles = modelHandles(busy);
  assert.equal(handles.length, 3);
  assert.ok(handles.every((handle) => elementProps(handle).disabled === true));
  assert.ok(handles.every((handle) => elementProps(handle).draggable === false));
  assert.equal(fire(modelItems(busy)[1], "onDragOver", fakeEvent({ dataTransfer: {} })).event.defaultPrevented, false);
  fire(handles[1], "onKeyDown", keyEvent("ArrowDown"));
  assert.equal(busy.emitted("reorderRouteModels").length, 0);

  // 搜索命中后显示的只是部分线路，排序暂停。
  const filtering = await orderPage(t);
  filtering.toggleRow("线路 A");
  filtering.type(filtering.byLabel("搜索线路或模型")[0], "kimi");
  assert.ok(modelHandles(filtering).every((handle) => elementProps(handle).disabled === true));
  assert.ok(routeHandles(filtering).every((handle) => elementProps(handle).disabled === true));

  // 排序不受其他页面未保存更改的影响：线路页没有这样的状态可传。
  assert.equal("dirty" in filtering.props, false);

  const native = await mountRoutesPage(t, {
    profiles: [routeA({ sourceProviderId: "provider-a" })],
    configOverrides: { localRouterEnabled: false },
    props: { currentProvider: { id: "provider-a", name: "A", baseUrl: "https://a.example.com/v1", official: false }, modelState: { officialModels: [], officialModelIds: [], thirdPartyModels: ["k3"] } },
  });
  assert.equal(modelHandles(native).length, 0);
  assert.equal(routeHandles(native).length, 0);
});

test("控制台通过带版本号的排序命令保存模型顺序", async () => {
  const [app, api] = await Promise.all([readSource("src/App.tsx"), readSource("src/api.ts")]);
  assert.match(app, /onReorderRouteModels=\{handleReorderRouteModels\}/);
  // 修订号取自重载合并后的最新配置，冲突重试时不再沿用点击时的旧值。
  assert.match(
    app,
    /withLatestRevision\(config, \(latest\) => invoke<[\s\S]*?>\("reorder_route_models",\s*\{\s*routeId,\s*models,\s*expectedRevision: latest\.settingsRevision,\s*\}\)\)/,
  );
  // 排序是独立操作：只在控制台忙碌或本地路由关闭时不执行，不因别处的草稿而拒绝。
  assert.match(app, /if \(!config \|\| isBusy \|\| !config\.localRouterEnabled\) return;\s*const route = config\.profiles\.find\(\(profile\) => profile\.id === routeId\);/);
  assert.match(api, /"reorder_route_models",/);
});

test("多条线路默认折叠模型明细，点击可展开与收起，搜索筛选时暂停拖拽排序", async (t) => {
  const h = await orderPage(t, {
    profiles: [routeA(), routeA({ id: "route-b", name: "线路 B", shortName: "备", baseUrl: "https://b.example.com/v1" })],
    models: { "route-a": ["k3", "kimi-for-coding"], "route-b": ["claude-opus"] },
  });
  // 多条线路默认折叠，首屏不堆叠所有模型
  assert.equal(modelHandles(h).length, 0);
  assert.equal(routeHandles(h).length, 2);
  // 折叠时仍能看到首选模型与数量。
  assert.deepEqual(h.rows().map((row) => textContent(within(row).byClass("rt-c-models")[0])), ["k3共 2", "claude-opus共 1"]);

  // 展开第一条线路后出现它的模型与排序手柄；再点一次收起。
  h.toggleRow("线路 A");
  assert.equal(modelHandles(h).length, 2);
  h.toggleRow("线路 A");
  assert.equal(modelHandles(h).length, 0);
  // 点击行内的空白处同样展开；点在按钮、开关等控件上不触发。
  const main = () => within(h.row("route-a")).byClass("rt-row-main")[0];
  fire(main(), "onClick", fakeEvent({ target: { closest: () => ({}) } }));
  h.flush();
  assert.equal(modelHandles(h).length, 0);
  fire(main(), "onClick", fakeEvent({ target: { closest: () => null } }));
  h.flush();
  assert.equal(modelHandles(h).length, 2);

  // 输入筛选关键词后命中对应线路并暂停拖拽排序
  h.type(h.byLabel("搜索线路或模型")[0], "claude");
  assert.match(h.text(), /匹配 1 条线路，筛选时排序已暂停/);
  const filteredRouteHandles = routeHandles(h);
  assert.equal(filteredRouteHandles.length, 1);
  assert.equal(elementProps(filteredRouteHandles[0]).disabled, true);
  assert.equal(elementProps(filteredRouteHandles[0]).draggable, false);
});

test("顶部上下文条展示全局默认模型并可打开快速选择切换默认模型", async (t) => {
  const h = await orderPage(t);
  const [pickerTrigger] = h.byLabelPrefix("切换全局默认模型");
  assert.ok(pickerTrigger);
  assert.match(textContent(pickerTrigger), /k3/);
  assert.equal(elementProps(pickerTrigger)["aria-haspopup"], "dialog");

  const picker = h.openPopover("切换全局默认模型");
  assert.equal(elementProps(picker.byLabel("搜索默认模型或线路")[0])["data-autofocus"], true, "打开后直接可以输入");
  const target = picker.byClass("rt-picker-option").find((option) => textContent(option).includes("kimi-for-coding"));
  assert.ok(target);
  h.press(target);
  assert.deepEqual(h.emitted("setDefaultModel"), [["route-a", "kimi-for-coding"]]);
  // 当前默认模型标记为已选且不可重复选择。
  const current = h.openPopover("切换全局默认模型").byClass("rt-picker-option").find((option) => textContent(option) === "k3");
  assert.equal(elementProps(current)["aria-selected"], true);
  assert.equal(elementProps(current).disabled, true);

  // 没有任何可选模型时入口不可用，并提示尚未设置。
  const empty = await mountRoutesPage(t, { profiles: [routeA()], props: { active: false } });
  const [trigger] = empty.byLabel("选择全局默认模型");
  assert.equal(elementProps(trigger).disabled, true);
  assert.match(textContent(trigger), /尚未设置/);
});
