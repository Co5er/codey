import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";
import {
  autoStubModule,
  collectElements,
  createModuleGraph,
  elementProps,
  elementType,
  textContent,
} from "./helpers/jsx-tree.mjs";

const [modelSectionSource, accountsPanelSource, modelStyles] = await Promise.all([
  readSource("src/ModelSection.tsx"),
  readSource("src/OfficialAccountsPanel.tsx"),
  readSource("src/styles.models.css"),
]);

const ui = autoStubModule("ui");
const accountsPanel = autoStubModule("official-accounts");
const modelSection = createModuleGraph(new URL("../src/ModelSection.tsx", import.meta.url), {
  stubs: {
    "@heroui/react": autoStubModule("heroui"),
    "@tabler/icons-react": autoStubModule("icon"),
    "./api": { invoke: async () => ({}) },
    "./components/ModelCombobox": autoStubModule("combobox"),
    "./components/ui": ui,
    "./OfficialAccountsPanel": accountsPanel,
    "./overlayTheme": { readHostTheme: () => "light" },
    "./SettingsPageHeader": autoStubModule("settings-header"),
  },
});

const route = (overrides = {}) => ({
  apiKey: "",
  apiKeyConfigured: true,
  authMode: "apiKey",
  baseUrl: "https://a.example.com/v1",
  clearApiKey: false,
  enabled: true,
  id: "route-a",
  modelRequestHeaders: {},
  name: "线路 A",
  officialAccount: false,
  shortName: "主",
  supportsNativeWebSearch: false,
  supportsRemoteCompaction: false,
  supportsWebsockets: false,
  upstreamProtocol: "openaiResponses",
  upstreamProxy: "",
  ...overrides,
});

const pluginRoute = (overrides = {}) => route({
  id: "plugin-route",
  name: "插件线路",
  shortName: "插",
  baseUrl: "https://plugin.example.com/v1",
  apiKeyConfigured: false,
  modelRequestHeaders: { "x-plugin-channel": "stable" },
  pluginOwnerId: "dev.example.gateway",
  pluginRouteSpec: {
    name: "插件线路",
    baseUrl: "https://plugin.example.com/v1",
    upstreamProtocol: "openaiResponses",
    models: [],
    headers: { "x-plugin-channel": "stable" },
    shortName: "插",
  },
  ...overrides,
});

// 真实执行组件函数：首次渲染后用同一组 hook 状态重渲染，模拟一次交互后的界面。
function mount(profiles, overrides = {}) {
  modelSection.reset();
  const props = {
    active: true,
    busy: null,
    canSyncCurrentProvider: true,
    config: {
      activeProfileId: profiles[0].id,
      declaredOfficialModelsByProvider: {},
      defaultModel: "",
      localRouterEnabled: true,
      manualThirdPartyModelsByProvider: {},
      miscModel: "",
      modelContextByProvider: {},
      profiles,
      routeRequestLog: { enabled: false },
      selectedModelsByProvider: {},
      settingsRevision: 1,
      streamMaxRetries: 3,
      upstreamModelsByProvider: {},
    },
    currentProvider: null,
    dirty: false,
    isBusy: false,
    modelState: { defaultModel: "", officialModelIds: [], officialModels: [], thirdPartyModels: [] },
    officialAccountAvailable: true,
    onConfigChange() {},
    onDeleteRoute() {},
    onFetchRouteModels() {},
    onNotice() {},
    onOfficialAccountsChanged() {},
    onOpenUsageAnalysis() {},
    onReorderRoute: async () => {},
    onReorderRouteModels: async () => {},
    onRequestConfirmation() {},
    onSaveRoute: async () => true,
    onSetDefaultModel() {},
    onSetRouteEnabled: async () => true,
    onToggleLocalRouter() {},
    onToggleRouteRequestLog() {},
    popupContainer: null,
    showAccountUsageInHeader: false,
    subagentModelOptions: [],
    ...overrides,
  };
  let tree = modelSection.exports.ModelSection(props);
  const view = {
    props,
    get tree() { return tree; },
    render() { modelSection.restart(); tree = modelSection.exports.ModelSection(props); return view; },
    find: (predicate) => collectElements(tree, predicate),
    byLabel: (label) => collectElements(tree, (element) => elementProps(element)["aria-label"] === label),
    byId: (id) => collectElements(tree, (element) => elementProps(element).id === id)[0],
    button: (text) => collectElements(tree, (element) =>
      typeof elementProps(element).onClick === "function" && textContent(element) === text)[0],
    click(label) { elementProps(view.byLabel(label)[0]).onClick(); return view.render(); },
    text: (type) => collectElements(tree, (element) => elementType(element) === type).map(textContent).join("\n"),
  };
  return view;
}

test("a plugin-managed route keeps its structure read-only and can be saved without a key", async () => {
  const saved = [];
  const profile = pluginRoute();
  const view = mount([profile], { onSaveRoute: async (next) => { saved.push(next); return true; } });
  view.click("编辑线路 插件线路");

  assert.match(view.text(ui.DialogDescription), /插件「dev\.example\.gateway」托管/);
  assert.match(view.text(ui.DialogDescription), /只读/);
  assert.equal(view.text(ui.Badge).includes("插件托管"), true);
  for (const id of ["route-short-name-input", "route-name-input", "route-url-input"]) {
    assert.equal(elementProps(view.byId(id)).disabled, true, `${id} is managed by the plugin`);
  }
  assert.equal(elementProps(view.byLabel("上游协议")[0]).disabled, true);

  const key = view.byId("route-key-input");
  assert.equal(elementProps(key).disabled, false);
  assert.equal(elementProps(key).required, false, "the backend accepts plugin routes without a key");
  assert.equal(elementProps(view.byId("route-proxy-input")).disabled, false);
  assert.equal(elementProps(view.byLabel("原生远程压缩")[0]).disabled, false);

  await elementProps(view.button("保存线路")).onClick();
  assert.equal(saved.length, 1, "a missing key must not block saving a plugin route");
  for (const field of ["name", "shortName", "baseUrl", "upstreamProtocol", "pluginOwnerId", "apiKey"]) {
    assert.equal(saved[0][field], profile[field], field);
  }
  // 请求头属于插件声明：原样带回，不经过可能改写内容的重新解析。
  assert.equal(saved[0].modelRequestHeaders, profile.modelRequestHeaders);
});

test("a plugin route keeps an empty short name instead of inventing one that detaches it", async () => {
  const saved = [];
  const view = mount(
    [pluginRoute({ shortName: "", pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, shortName: "" } })],
    { onSaveRoute: async (next) => { saved.push(next); return true; } },
  );
  view.click("编辑线路 插件线路");
  assert.equal(elementProps(view.byId("route-short-name-input")).value, "");
  await elementProps(view.button("保存线路")).onClick();
  assert.equal(saved[0].shortName, "");

  // 普通线路仍会补一个默认短名称。
  const plain = mount([route({ shortName: "" })]);
  plain.click("编辑线路 线路 A");
  assert.equal(elementProps(plain.byId("route-short-name-input")).value, "线路");
});

test("a plugin transport route is view-only: no key, proxy, protocol switches or save", () => {
  const profile = pluginRoute({
    pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, transport: { accountEmail: "user@example.com" } },
  });
  let saves = 0;
  const view = mount([profile], { onSaveRoute: async () => { saves += 1; return true; } });
  view.click("编辑线路 插件线路");

  assert.match(view.text(ui.DialogDescription), /插件「dev\.example\.gateway」托管/);
  assert.match(view.text(ui.DialogDescription), /仅供查看/);
  for (const id of ["route-short-name-input", "route-name-input", "route-url-input", "route-key-input", "route-proxy-input"]) {
    assert.equal(elementProps(view.byId(id)).disabled, true, id);
  }
  assert.equal(elementProps(view.byId("route-key-input")).required, false);
  assert.equal(view.byLabel("原生远程压缩").length, 0, "the backend ignores these switches for transport routes");
  assert.equal(view.byLabel("WebSocket").length, 0);
  assert.equal(view.button("保存线路"), undefined);
  assert.ok(view.button("关闭"));
  assert.equal(saves, 0);
});

test("plugin request headers open read-only while ordinary routes stay editable", async () => {
  const saved = [];
  const view = mount([pluginRoute(), route()], { onSaveRoute: async (next) => { saved.push(next); return true; } });
  assert.equal(view.byLabel("编辑线路 插件线路 的请求头").length, 0);
  view.click("查看线路 插件线路 的请求头");
  const [headers] = view.byLabel("请求头（JSON）");
  assert.equal(elementProps(headers).readOnly, true);
  assert.match(elementProps(headers).value, /x-plugin-channel/);
  assert.equal(view.text(ui.DialogTitle).includes("查看上游请求头"), true);
  assert.match(view.text(ui.DialogDescription), /由插件「dev\.example\.gateway」管理/);
  assert.equal(view.button("保存请求头"), undefined);
  assert.ok(view.button("关闭"));

  const plain = mount([route()], { onSaveRoute: async (next) => { saved.push(next); return true; } });
  plain.click("编辑线路 线路 A 的请求头");
  assert.equal(elementProps(plain.byLabel("请求头（JSON）")[0]).readOnly, false);
  await elementProps(plain.button("保存请求头")).onClick();
  assert.equal(saved.length, 1);
});

test("a failed validation focuses the first invalid field through the form container, not the document", async (t) => {
  const frames = [];
  const previous = { raf: globalThis.requestAnimationFrame, document: globalThis.document };
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  // 嵌入态的弹窗渲染在 ShadowRoot 里，从 document 查询找不到其中的输入框。
  globalThis.document = { querySelector() { throw new Error("document cannot see inside the ShadowRoot"); } };
  t.after(() => {
    globalThis.requestAnimationFrame = previous.raf;
    globalThis.document = previous.document;
  });

  const view = mount([route()]);
  elementProps(view.button("新增线路")).onClick();
  view.render();
  const [form] = view.find((element) => elementProps(element).className === "route-editor-form");
  const queried = [];
  let focused = 0;
  elementProps(form).ref.current = {
    querySelector(selector) { queried.push(selector); return { focus() { focused += 1; } }; },
  };
  await elementProps(view.button("保存线路")).onClick();
  assert.equal(frames.length, 1, "focus waits for the error state to render");
  frames[0]();
  assert.deepEqual(queried, ["[aria-invalid='true']"]);
  assert.equal(focused, 1);
  assert.doesNotMatch(modelSectionSource, /document\.querySelector/);

  // 官方线路的设置表单挂在同一个容器引用上。
  const official = mount([route({ authMode: "officialAccount", officialAccount: true })]);
  official.click("编辑线路 线路 A");
  const [editor] = official.find((element) => elementProps(element).className === "official-route-editor");
  assert.equal(typeof elementProps(editor).ref, "object");
  assert.ok("current" in elementProps(editor).ref);
});

test("controls for an unnamed route are labelled with its short name", () => {
  const view = mount([route({ name: "", shortName: "主" }), route({ id: "route-b", name: "线路 B", shortName: "备" })]);
  for (const label of ["编辑线路 主", "同步 主 模型", "调整线路 主 的顺序", "编辑线路 主 的请求头", "停用线路 主"]) {
    assert.equal(view.byLabel(label).length, 1, label);
  }
  // 有线路名时保持原样，不带短名称前缀。
  assert.equal(view.byLabel("编辑线路 线路 B").length, 1);
  const labels = view.find(() => true).flatMap((element) =>
    [elementProps(element)["aria-label"], elementProps(element).title].filter((value) => typeof value === "string"));
  for (const label of labels) {
    assert.doesNotMatch(label, /「」|线路 {2}|线路 $|同步 {2}模型/, label);
  }
});

test("official quota and cooldowns load with the page, not only on the accounts tab", () => {
  const account = { id: "account-a", email: "a@example.com", addedAt: 1, isDefault: true };
  const official = route({
    id: "official-a", name: "官方线路", shortName: "官", authMode: "officialAccount",
    officialAccount: true, officialAccountId: account.id, upstreamProtocol: "official",
  });
  const view = mount([official, route()]);
  const panel = () => view.find((element) => elementType(element) === accountsPanel.OfficialAccountsPanel)[0];
  // 默认停在「供应商线路」页签，账号面板不可见，但仍随整页加载额度与冷却。
  assert.equal(view.find((element) => elementProps(element).id === "route-panel-accounts")[0].props.hidden, true);
  assert.equal(elementProps(panel()).active, true);
  assert.equal(view.find((element) => elementProps(element).className === "route-quota-link").length, 1);

  elementProps(panel()).onAccountsLoaded([account]);
  elementProps(panel()).onUsagesChange({
    [account.id]: {
      status: "ok",
      primary: { usedPercent: 28, windowMinutes: 300, resetsAt: 1 },
      secondary: { usedPercent: 60, windowMinutes: 10080, resetsAt: 2 },
    },
  });
  elementProps(panel()).onFailoverStateChange({
    mode: "observe", coolingAccountIds: new Set([account.id]), disabledAccountIds: [],
  });
  view.render();
  const rows = view.find((element) => elementProps(element).className === "route-quota-row");
  assert.deepEqual(rows.map((row) => elementProps(row).title), ["5H 剩余 72%", "7D 剩余 40%"]);
  assert.equal(view.find((element) => elementProps(element).className === "route-quota-link").length, 0);
  assert.equal(
    view.find((element) => elementProps(element).className === "route-status-pill is-warn")
      .some((element) => textContent(element).includes("冷却中")),
    true,
  );

  // 离开「线路与模型」页后不再加载。
  const hidden = mount([official], { active: false });
  assert.equal(
    elementProps(hidden.find((element) => elementType(element) === accountsPanel.OfficialAccountsPanel)[0]).active,
    false,
  );
});

test("the unreachable official model editor and local confirmation dialogs are gone", () => {
  assert.doesNotMatch(modelSectionSource, /officialDialogScope|OfficialRouteDialogScope|officialModelDraft|同步官方模型/);
  assert.doesNotMatch(modelStyles, /\.official-model-/);
  assert.doesNotMatch(accountsPanelSource, /confirmDefaultAccount|confirmSiwcAccount|confirmAccount\b/);
  // 确认回调是必填的：面板不再保留一套只在缺少回调时才出现的确认弹窗。
  assert.match(accountsPanelSource, /\n  onRequestConfirmation: \(confirmation: Confirmation\) => void;/);
  assert.match(modelSectionSource, /\n  onRequestConfirmation: \(confirmation: Confirmation\) => void;/);
});
