import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";
import { mountRoutesPage } from "./helpers/routes-page.mjs";
import {
  click,
  elementProps,
  emptyModelState,
  fakeEvent,
  fire,
  officialRoute,
  pluginRoute,
  route,
  textContent,
  within,
} from "./helpers/routes-harness.mjs";

const NOW = new Date(2026, 11, 30, 14, 0, 0).getTime();
const nowSeconds = NOW / 1000;
const COOLDOWNS = "query_official_account_cooldowns";
const STATS = "query_route_request_log_stats";

const okUsage = (overrides = {}) => ({
  status: "ok",
  fetchedAt: nowSeconds,
  primary: { usedPercent: 28, windowMinutes: 300, resetsAt: nowSeconds + 3 * 3600 },
  secondary: { usedPercent: 60, windowMinutes: 10080, resetsAt: nowSeconds + 2 * 86400 },
  ...overrides,
});
const cooldownEntry = (overrides = {}) => ({
  accountId: "one",
  channel: "codex",
  limitFamily: "default",
  kind: "quota_exhausted",
  until: nowSeconds + 3 * 3600 + 12 * 60,
  setAt: nowSeconds - 60,
  source: "resets_at",
  upstreamType: "usage_limit_reached",
  upstreamCode: null,
  reachedType: null,
  models: ["gpt-6-astra"],
  requestId: null,
  hits: 1,
  ...overrides,
});
const cooldownSnapshot = (mode, cooldowns = [], extra = {}) => ({
  status: "ok", mode, now: nowSeconds, cooldowns, recentlyCleared: [], ...extra,
});

const OFFICIAL_MODELS = [
  { slug: "gpt-6-astra", displayName: "GPT-6-Astra", supported: true, supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
  { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", supported: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
];

const standardProfiles = () => [
  officialRoute({ id: "official-one", name: "官方线路", shortName: "官1", officialAccountId: "one" }),
  route({ id: "route-a", name: "线路 A", shortName: "主" }),
  pluginRoute(),
  route({ id: "route-off", name: "停用线路", shortName: "停", enabled: false, baseUrl: "https://off.example.com/v1" }),
];

/** 一张覆盖四类线路的标准页面：官方、第三方、插件、已停用，外加一个失效账号。 */
async function standardPage(t, { config = {}, props = {}, ...options } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: NOW });
  return mountRoutesPage(t, {
    accounts: [
      { id: "one", email: "one@example.com", isDefault: true, planType: "plus" },
      { id: "bad", email: "bad@example.com", invalid: true, invalidReason: "凭据被撤销" },
    ],
    profiles: standardProfiles(),
    configOverrides: {
      defaultModel: "route-a/model-b",
      selectedModelsByProvider: {
        "official-one": ["gpt-6-astra", "gpt-5.6-sol"],
        "route-a": ["model-a", "model-b"],
        "plugin-route": ["gpt-5.6-sol"],
        "route-off": ["claude-opus"],
      },
      upstreamModelsByProvider: {
        "official-one": ["gpt-6-astra", "gpt-5.6-sol"],
        "route-a": ["model-a", "model-b", "gpt-6-astra"],
      },
      ...config,
    },
    props: {
      modelState: { ...emptyModelState(), officialModels: OFFICIAL_MODELS, officialModelIds: OFFICIAL_MODELS.map((model) => model.slug) },
      ...props,
    },
    ...options,
  });
}

const rowIds = (h) => h.rows().map((row) => elementProps(row)["data-route-id"]);
const statusTexts = (h, routeId) => within(h.row(routeId)).byClass("rt-status").map((node) => textContent(node));
const header = (h) => elementProps(h.byId("route-title"));
const headerActions = (h) => within(header(h).actions);

test("统一线路表：四类线路与失效账号同表显示，官方线路直接给出额度条与冷却倒计时", async (t) => {
  const h = await standardPage(t);
  // 已启用线路按配置顺序排列，失效账号紧随其后，已停用线路归到末尾的分组。
  assert.deepEqual(rowIds(h), ["official-one", "route-a", "plugin-route", "account:bad", "route-off"]);
  assert.deepEqual(h.rows().map((row) => elementProps(row).className), [
    "rt-row is-official", "rt-row is-custom", "rt-row is-plugin", "rt-row is-invalid", "rt-row is-custom is-off",
  ]);
  assert.equal(textContent(h.byClass("rt-section")[0]), "已停用 1");
  assert.equal(textContent(header(h).badge), "4 条线路 · 5 个模型");

  // 额度读到之前给出原因，不留空白。
  assert.equal(textContent(within(h.row("official-one")).byClass("rt-c-metric")[0]), "正在读取额度…");
  // 失效账号不查询额度。
  assert.deepEqual(h.calls("query_official_account_usage").map((request) => request.args), [{ accountId: "one", forceRefresh: false }]);
  h.calls("query_official_account_usage")[0].resolve(okUsage({ planType: "pro" }));
  await h.settle();
  const official = within(h.row("official-one"));
  assert.deepEqual(official.byClass("rt-quota-item").map((item) => elementProps(item).title), ["5H 剩余 72%", "7D 剩余 40%"]);
  assert.deepEqual(official.byClass("rt-meter-fill").map((fill) => elementProps(fill).style.width), ["72%", "40%"]);
  // 套餐以额度接口返回的当前值为准。
  assert.equal(textContent(official.byClass("rt-plan")[0]), "Pro 200");
  assert.equal(elementProps(official.byClass("rt-plan")[0]).className, "rt-plan is-pro is-pro-200");
  assert.equal(textContent(official.byClass("rt-sub-text")[0]), "one@example.com");
  assert.equal(official.byClass("is-login").length, 1);
  assert.deepEqual(statusTexts(h, "official-one"), ["正常", "正常"]);

  // 冷却中的线路在状态列直接倒计时；窄屏用的行内徽标与状态列内容一致。
  h.calls(COOLDOWNS)[0].resolve(cooldownSnapshot("observe", [cooldownEntry()]));
  await h.settle();
  assert.deepEqual(statusTexts(h, "official-one"), ["冷却 3小时12分", "冷却 3小时12分"]);
  const cooling = within(h.row("official-one")).byClass("rt-status");
  assert.equal(elementProps(cooling[0]).className, "rt-status is-warning is-inline");
  assert.match(elementProps(cooling[1]).title, /^冷却中：额度耗尽/);

  // 第三方线路：地址、默认模型标记、模型预览；没有请求日志时如实说明，不编造数字。
  const custom = within(h.row("route-a"));
  assert.equal(textContent(custom.byClass("rt-title")[0]), "线路 A");
  assert.equal(textContent(custom.byClass("rt-sub-text")[0]), "a.example.com");
  assert.equal(custom.byLabel("包含全局默认模型").length, 1);
  assert.equal(textContent(custom.byClass("rt-c-models")[0]), "model-b共 2");
  assert.equal(textContent(custom.byClass("rt-c-metric")[0]), "未开启日志");
  assert.equal(textContent(within(h.row("plugin-route")).byClass("rt-tag")[0]), "插件");

  // 失效账号没有线路，仍在同一张表里给出重新登录与移除的入口。
  const invalid = within(h.row("account:bad"));
  assert.equal(textContent(invalid.byClass("rt-title")[0]), "bad@example.com");
  assert.equal(textContent(invalid.byClass("rt-sub-text")[0]), "凭据被撤销");
  assert.deepEqual(statusTexts(h, "account:bad"), ["凭据失效", "凭据失效"]);
  assert.deepEqual(invalid.byClass("rt-btn").map(textContent), ["重新登录", "移除"]);
  assert.equal(invalid.byClass("rt-switch").length, 0);
  assert.equal(invalid.byClass("rt-chevron")[0].props["aria-hidden"], "true", "失效账号没有可展开的内容");
  click(invalid.button("移除"));
  assert.deepEqual(h.confirmations.map((confirmation) => confirmation.action), ["delete-official-account"]);
  click(invalid.button("重新登录"));
  assert.equal(h.calls("start_official_account_login").length, 1);

  assert.deepEqual(statusTexts(h, "route-off"), ["已停用", "已停用"]);
});

test("展开线路：左卡是已启用模型，右卡按线路类型给出额度、健康度或插件声明", async (t) => {
  const h = await standardPage(t);
  h.calls("query_official_account_usage")[0].resolve(okUsage());
  await h.settle();
  const panes = () => h.byClass("rt-pane").map((pane) => elementProps(pane)["aria-label"]);
  assert.deepEqual(panes(), []);

  h.toggleRow("线路 A");
  assert.deepEqual(panes(), ["线路 A 的模型", "线路 A 的健康度与连接"]);
  assert.equal(elementProps(h.row("route-a")).className, "rt-row is-custom is-open");
  assert.equal(elementProps(h.byLabel("收起线路 线路 A")[0])["aria-expanded"], true);
  assert.equal(elementProps(h.byLabel("收起线路 线路 A")[0])["aria-controls"], "rt-tray-route-a");
  const models = () => h.byClass("rt-model-id").map(textContent);
  assert.deepEqual(models(), ["model-a", "model-b"]);
  assert.equal(h.byClass("rt-model-row").filter((row) => elementProps(row).className.includes("is-default")).length, 1);

  // 同一时间只展开一条线路。
  h.toggleRow("官方线路");
  assert.deepEqual(panes(), ["官方线路 的模型", "官方线路 的额度与通道"]);
  assert.deepEqual(models(), ["GPT-6-Astra", "GPT-5.6-Sol"]);
  assert.deepEqual(h.byClass("rt-window-head").map(textContent), ["5H5 小时剩余 72%", "7D每周剩余 40%"]);
  // 官方模型的思考强度由官方目录决定：只读展示，不提供编辑浮层。
  assert.deepEqual(h.byClass("is-static").map(textContent), ["low–high", "low / high"]);
  assert.equal(h.byLabelPrefix("GPT-6-Astra 思考强度").length, 0);
  assert.deepEqual(
    h.byRole("switch").filter((node) => within(h.byClass("rt-side-opts")[0]).find((item) => item === node).length).map((node) => elementProps(node)["aria-label"]),
    ["启用官方直连", "线路 官方线路 WS 优先", "官方线路 参与换号"],
  );

  h.toggleRow("插件线路");
  assert.deepEqual(panes(), ["插件线路 的模型", "插件线路 的插件声明"]);
  assert.match(textContent(h.byClass("rt-plugin-note")[0]), /短名称、线路名、协议、地址与请求头由插件声明，在此只读/);

  h.toggleRow("插件线路");
  assert.deepEqual(panes(), []);

  // 已停用的线路可以展开查看，但模型表提示先启用。
  h.toggleRow("停用线路");
  assert.match(textContent(h.byClass("rt-pane-empty")[0]), /线路已停用，启用后可使用并调整模型/);
});

test("行末菜单按线路类型给出操作：插件线路不提供删除，最后一条线路不可删除", async (t) => {
  const h = await standardPage(t);
  const labels = (routeLabel) => h.menuItems(`线路 ${routeLabel} 的更多操作`)
    .map((item) => textContent(within(item).byClass("rt-menu-label")[0]));
  assert.deepEqual(labels("线路 A"), ["编辑线路", "模型目录", "同步上游模型", "删除线路"]);
  // 插件线路的生命周期属于插件：只能调整插件允许的字段，不能在这里删除。
  assert.deepEqual(labels("插件线路"), ["调整可编辑项", "模型目录", "同步上游模型"]);
  assert.deepEqual(labels("官方线路"), [
    "编辑线路", "模型目录", "同步上游模型", "刷新额度", "当前 Codex 登录身份", "导出账号文件", "移除账号",
  ]);
  assert.deepEqual(labels("bad@example.com"), ["重新登录", "导出账号文件", "移除账号"]);
  // 已停用的线路要先启用才能管理模型。
  assert.deepEqual(
    h.menuItems("线路 停用线路 的更多操作").map((item) => Boolean(elementProps(item).disabled)),
    [false, true, true, false],
  );
  assert.equal(elementProps(h.menuItem("线路 官方线路 的更多操作", "当前 Codex 登录身份")).disabled, true);

  h.selectMenu("线路 线路 A 的更多操作", "删除线路");
  assert.deepEqual(h.emitted("deleteRoute"), [["route-a"]]);
  assert.equal(h.isOpen("线路 线路 A 的更多操作"), false, "执行后菜单收起");
  h.selectMenu("线路 线路 A 的更多操作", "模型目录");
  assert.deepEqual(h.emitted("openRouteCatalog").map(([profile]) => profile.id), ["route-a"]);
  h.selectMenu("线路 线路 A 的更多操作", "同步上游模型");
  assert.deepEqual(h.emitted("fetchRouteModels").map(([profile]) => profile.id), ["route-a"]);
  h.selectMenu("线路 官方线路 的更多操作", "刷新额度");
  assert.deepEqual(h.calls("query_official_account_usage").at(-1).args, { accountId: "one", forceRefresh: true });
  h.selectMenu("线路 官方线路 的更多操作", "移除账号");
  assert.equal(h.confirmations.at(-1).title, "移除官方账号「one@example.com」？");
  assert.equal(h.calls("remove_official_account").length, 0, "确认之前不执行");

  const single = await mountRoutesPage(t, { profiles: [route()] });
  const remove = single.menuItem("线路 线路 A 的更多操作", "删除线路");
  assert.equal(elementProps(remove).disabled, true);
  assert.equal(elementProps(remove).title, "至少需要保留一条线路");
});

test("搜索与筛选：计数胶囊、清除筛选，筛选期间暂停排序", async (t) => {
  const h = await standardPage(t);
  const search = () => h.byLabel("搜索线路或模型")[0];
  const filters = () => within(h.byLabel("筛选线路")[0]).byClass("rt-seg-item");
  assert.deepEqual(filters().map(textContent), ["全部5", "官方2", "第三方2", "插件1", "需处理1"]);
  assert.equal(elementProps(search())["aria-keyshortcuts"], "/");

  h.type(search(), "MODEL-B");
  assert.deepEqual(rowIds(h), ["route-a"]);
  assert.match(textContent(h.byClass("rt-filter-note")[0]), /^匹配 1 条线路，筛选时排序已暂停/);
  assert.equal(elementProps(h.byLabel("调整线路 线路 A 的顺序")[0]).disabled, true);
  assert.equal(elementProps(h.byLabel("调整线路 线路 A 的顺序")[0]).title, "清除搜索与筛选后可调整顺序");
  // 搜索框里按 Esc 只清空关键词，不关闭设置窗口。
  const escape = fire(search(), "onKeyDown", fakeEvent({ key: "Escape" })).event;
  h.flush();
  assert.deepEqual([escape.defaultPrevented, escape.propagationStopped], [true, true]);
  assert.equal(rowIds(h).length, 5);
  assert.equal(elementProps(h.byLabel("调整线路 线路 A 的顺序")[0]).disabled, false);

  h.press(filters().find((item) => textContent(item) === "插件1"));
  assert.deepEqual(rowIds(h), ["plugin-route"]);
  assert.equal(elementProps(filters().find((item) => textContent(item) === "插件1"))["aria-pressed"], true);
  h.press(filters().find((item) => textContent(item) === "需处理1"));
  assert.deepEqual(rowIds(h), ["account:bad"]);
  h.press(filters().find((item) => textContent(item) === "官方2"));
  assert.deepEqual(rowIds(h), ["official-one", "account:bad"]);

  h.type(search(), "不存在的模型");
  assert.deepEqual(rowIds(h), []);
  assert.match(textContent(h.byClass("rt-empty")[0]), /没有匹配的线路或模型/);
  h.press(within(h.byClass("rt-empty")[0]).button("清除筛选"));
  assert.equal(rowIds(h).length, 5);
  assert.equal(elementProps(search()).value, "");

  // 没有插件线路、也没有待处理项时，对应的胶囊不占位置。
  const plain = await mountRoutesPage(t, { profiles: [route()] });
  assert.deepEqual(within(plain.byLabel("筛选线路")[0]).byClass("rt-seg-item").map(textContent), ["全部1", "第三方1"]);
});

test("「/」把焦点移到搜索框：监听挂在控制台外壳上，输入中或抽屉打开时不抢焦点", async (t) => {
  const h = await standardPage(t);
  const { isSearchShortcut } = h.graph.exports;
  const target = (blocked) => ({ closest: () => (blocked ? {} : null) });
  assert.equal(isSearchShortcut({ key: "/", target: target(false) }), true);
  assert.equal(isSearchShortcut({ key: "/", target: target(true) }), false, "正在输入或焦点在浮层里");
  assert.equal(isSearchShortcut({ key: "/", ctrlKey: true, target: target(false) }), false);
  assert.equal(isSearchShortcut({ key: "/", metaKey: true, target: target(false) }), false);
  assert.equal(isSearchShortcut({ key: "/", altKey: true, target: target(false) }), false);
  assert.equal(isSearchShortcut({ key: "a", target: target(false) }), false);
  assert.equal(isSearchShortcut({ key: "/", target: null }), true);

  // 页面嵌在 ShadowRoot 里：从页面自身的节点向上找到外壳，不经过 document。
  const listeners = new Map();
  const shell = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const queried = [];
  elementProps(h.byClass("rt-page")[0]).ref({ closest(selector) { queried.push(selector); return shell; } });
  h.flush();
  assert.deepEqual(queried, [".app-shell"]);
  assert.equal(typeof listeners.get("keydown"), "function");
  const focused = [];
  elementProps(h.byLabel("搜索线路或模型")[0]).ref.current = { focus: () => focused.push("focus"), select: () => focused.push("select") };
  const slash = fakeEvent({ key: "/", target: target(false) });
  listeners.get("keydown")(slash);
  assert.deepEqual(focused, ["focus", "select"]);
  assert.equal(slash.defaultPrevented, true);
  const typing = fakeEvent({ key: "/", target: target(true) });
  listeners.get("keydown")(typing);
  assert.equal(typing.defaultPrevented, false);

  // 抽屉打开时摘掉监听；抽屉挂载到同一个外壳。
  h.selectMenu("添加线路或账号", "第三方线路");
  assert.equal(listeners.has("keydown"), false);
  assert.equal(elementProps(h.find(h.component("RtDrawer"))[0]).container, shell);
  h.press(h.byLabel("关闭")[0]);
  assert.equal(typeof listeners.get("keydown"), "function");
  h.setActive(false);
  assert.equal(listeners.has("keydown"), false, "页面隐藏后不再响应");
});

test("启停线路立即提交：保存期间先按目标状态显示，完成后以配置为准", async (t) => {
  const pending = [];
  const h = await standardPage(t, {
    props: {
      onSetRouteEnabled: (routeId, enabled) => {
        const request = { routeId, enabled, ...Promise.withResolvers() };
        pending.push(request);
        return request.promise;
      },
    },
  });
  const toggle = (label) => h.byLabel(label)[0];
  assert.equal(elementProps(toggle("停用线路 线路 A"))["aria-checked"], true);
  const event = h.press(toggle("停用线路 线路 A"));
  assert.equal(event.propagationStopped, true, "点击开关不展开线路");
  assert.deepEqual(pending.map(({ routeId, enabled }) => [routeId, enabled]), [["route-a", false]]);
  // 保存期间这条线路先归入已停用分组，开关显示为保存中。
  assert.deepEqual(rowIds(h), ["official-one", "plugin-route", "account:bad", "route-a", "route-off"]);
  assert.equal(textContent(h.byClass("rt-section")[0]), "已停用 2");
  assert.equal(elementProps(toggle("启用线路 线路 A"))["aria-busy"], true);
  assert.equal(elementProps(toggle("启用线路 线路 A")).disabled, true);
  // 另一条线路的开关在这期间不重复提交。
  h.press(toggle("启用线路 停用线路"));
  assert.equal(pending.length, 1);

  pending[0].resolve(false);
  await h.settle();
  // 保存失败：显示恢复为后端配置。
  assert.deepEqual(rowIds(h), ["official-one", "route-a", "plugin-route", "account:bad", "route-off"]);
  assert.equal(elementProps(toggle("停用线路 线路 A"))["aria-busy"], undefined);

  h.press(toggle("启用线路 停用线路"));
  assert.deepEqual(pending.at(-1).routeId, "route-off");
  pending.at(-1).resolve(true);
  await h.settle();
  // 控制台其他操作进行中时开关不可用。
  h.update({ isBusy: true });
  assert.equal(elementProps(toggle("停用线路 线路 A")).disabled, true);
});

test("设为全局默认模型后给出撤销入口，8 秒后自动收起", async (t) => {
  const h = await standardPage(t);
  const adopt = () => {
    const [routeId, model] = h.emitted("setDefaultModel").at(-1);
    h.update({ config: { ...h.props.config, defaultModel: `${routeId}/${model}` } });
  };
  h.toggleRow("线路 A");
  assert.equal(elementProps(h.byLabel("model-b，当前全局默认模型")[0]).disabled, true);
  h.press(h.byLabel("设 model-a 为全局默认模型")[0]);
  assert.deepEqual(h.emitted("setDefaultModel"), [["route-a", "model-a"]]);
  assert.equal(h.byClass("rt-undo").length, 0, "配置生效之前不提示");
  adopt();
  assert.equal(textContent(h.byClass("rt-undo")[0]), "已设为全局默认模型撤销");
  assert.equal(elementProps(h.byClass("rt-undo")[0]).role, "status");
  h.press(within(h.byClass("rt-undo")[0]).button("撤销"));
  assert.deepEqual(h.emitted("setDefaultModel").at(-1), ["route-a", "model-b"], "撤销回到此前的默认模型");
  adopt();
  assert.equal(h.byClass("rt-undo").length, 0);

  // 顶部的默认模型选择器跨线路切换；撤销条出现在新的默认线路上。
  const picker = h.openPopover("切换全局默认模型");
  assert.deepEqual(picker.byRole("option").map((option) => [textContent(option), elementProps(option)["aria-selected"]]), [
    ["GPT-6-Astra", false], ["GPT-5.6-Sol", false], ["model-a", false], ["model-b", true], ["gpt-5.6-sol", false],
  ]);
  h.type(picker.byLabel("搜索默认模型或线路")[0], "官方");
  assert.deepEqual(h.openPopover("切换全局默认模型").byRole("option").map(textContent), ["GPT-6-Astra", "GPT-5.6-Sol"]);
  h.press(h.openPopover("切换全局默认模型").byRole("option")[0]);
  assert.deepEqual(h.emitted("setDefaultModel").at(-1), ["official-one", "gpt-6-astra"]);
  assert.equal(h.isOpen("切换全局默认模型"), false);
  adopt();
  assert.equal(h.byClass("rt-undo").length, 0, "撤销条只出现在默认模型所在线路的展开卡里");
  h.toggleRow("官方线路");
  assert.equal(h.byClass("rt-undo").length, 1);
  t.mock.timers.tick(7_999);
  h.flush();
  assert.equal(h.byClass("rt-undo").length, 1);
  t.mock.timers.tick(1);
  h.flush();
  assert.equal(h.byClass("rt-undo").length, 0);
  assert.equal(textContent(h.byLabelPrefix("切换全局默认模型，当前为 GPT-6-Astra")[0]), "默认GPT-6-Astra官1");
});

test("行内改上下文预算、思考强度与移除模型：每次只提交这一项，不需要先联网同步", async (t) => {
  const h = await standardPage(t);
  h.toggleRow("线路 A");
  const saved = () => h.emitted("saveRouteModel");

  const context = h.openPopover("model-a 上下文窗口");
  assert.deepEqual(context.byClass("rt-chip").map(textContent), ["默认", "32K", "64K", "128K", "200K", "256K", "400K", "512K", "1000K"]);
  assert.equal(elementProps(context.byClass("rt-chip")[0])["aria-pressed"], true);
  h.press(context.byClass("rt-chip").at(-1));
  assert.deepEqual(saved(), [["route-a", { kind: "context", model: "model-a", policy: { contextWindowTokens: 1_000_000 } }, "已保存 model-a 的上下文预算"]]);
  assert.equal(h.isOpen("model-a 上下文窗口"), false, "选中档位后浮层收起");
  assert.equal(h.calls("fetch_route_models").length, 0);

  // 自定义数值按 K 输入，越界时就地报错，不提交。
  const custom = () => h.openPopover("model-a 上下文窗口");
  const input = () => custom().byLabel("model-a 自定义上下文窗口（K Token）")[0];
  h.type(input(), "0.5");
  h.press(custom().button("应用"));
  assert.match(textContent(custom().byRole("alert")[0]), /请输入 .* 之间的数值（K）/);
  assert.equal(saved().length, 1);
  h.type(input(), "300");
  assert.equal(custom().byRole("alert").length, 0);
  fire(input(), "onKeyDown", fakeEvent({ key: "Enter" }));
  h.flush();
  assert.deepEqual(saved().at(-1)[1], { kind: "context", model: "model-a", policy: { contextWindowTokens: 300_000 } });
  // 「压缩阈值与输出预留…」转到模型目录抽屉。
  h.press(h.openPopover("model-a 上下文窗口").button("压缩阈值与输出预留…"));
  assert.deepEqual(h.emitted("openRouteCatalog").map(([profile]) => profile.id), ["route-a"]);

  const effort = () => h.openPopover("model-a 思考强度");
  const chips = () => effort().byClass("rt-chip");
  assert.deepEqual(chips().filter((chip) => elementProps(chip)["aria-pressed"]).map(textContent), ["low", "medium", "high", "xhigh"]);
  assert.equal(elementProps(effort().button("应用")).disabled, true, "没有改动时不能提交");
  h.press(chips().find((chip) => textContent(chip) === "xhigh"));
  h.press(effort().button("应用"));
  assert.deepEqual(saved().at(-1), [
    "route-a",
    { kind: "reasoning", model: "model-a", efforts: ["low", "medium", "high"].map((level) => ({ level, value: level })) },
    "已保存 model-a 的思考强度",
  ]);

  h.selectMenu("模型 model-a 的更多操作", "从线路移除");
  assert.deepEqual(saved().at(-1), ["route-a", { kind: "disable", model: "model-a" }, "已从线路移除模型 model-a"]);
  h.selectMenu("模型 model-a 的更多操作", "更多模型设置…");
  assert.equal(h.emitted("openRouteCatalog").length, 2);
  h.press(h.button("管理目录"));
  assert.equal(h.emitted("openRouteCatalog").length, 3);
  h.press(h.button("同步上游"));
  assert.deepEqual(h.emitted("fetchRouteModels").map(([profile]) => profile.id), ["route-a"]);
  // 同步进行中只有这条线路的按钮转圈。
  h.update({ busy: "fetch-route-models", isBusy: true });
  assert.equal(within(h.button("同步上游")).find((node) => elementProps(node).className === "rt-spin").length, 1);
  h.update({ busy: null, isBusy: false });
  assert.equal(within(h.button("同步上游")).find((node) => elementProps(node).className === "rt-spin").length, 0);

  // 官方线路至少保留一个模型。
  const single = await mountRoutesPage(t, {
    accounts: [{ id: "one", isDefault: true }],
    configOverrides: { selectedModelsByProvider: { "official-one": ["gpt-6-astra"] } },
  });
  single.toggleRow("one");
  const remove = single.menuItem("模型 gpt-6-astra 的更多操作", "从线路移除");
  assert.equal(elementProps(remove).disabled, true);
  assert.equal(elementProps(remove).title, "官方账号线路至少需要保留一个模型");
});

test("线路与模型排序：键盘和拖拽都只在同一启用分组内移动", async (t) => {
  const h = await standardPage(t);
  const grip = (label) => h.byLabel(`调整线路 ${label} 的顺序`)[0];
  const key = (label, name, extra = {}) => {
    const event = fire(grip(label), "onKeyDown", fakeEvent({ key: name, altKey: false, ...extra })).event;
    h.flush();
    return event;
  };
  assert.equal(elementProps(grip("线路 A")).draggable, true);
  assert.match(elementProps(grip("线路 A")).title, /Alt\+↑ \/ Alt\+↓/);
  assert.equal(h.byLabel("调整线路 bad@example.com 的顺序").length, 0, "失效账号不是线路，不参与排序");

  assert.equal(key("线路 A", "ArrowDown").defaultPrevented, true);
  assert.deepEqual(h.emitted("reorderRoute"), [["route-a", "plugin-route"]]);
  key("线路 A", "ArrowUp");
  assert.deepEqual(h.emitted("reorderRoute").at(-1), ["route-a", "official-one"]);
  // 第一条不能再上移；最后一条已启用线路的下一条属于已停用分组，不能跨组。
  key("官方线路", "ArrowUp");
  key("插件线路", "ArrowDown");
  key("停用线路", "ArrowUp");
  assert.equal(h.emitted("reorderRoute").length, 2);
  // 焦点在行内其他位置时用 Alt+方向键，避免与菜单、输入框的方向键冲突。
  const main = within(h.row("plugin-route")).byClass("rt-row-main")[0];
  fire(main, "onKeyDown", fakeEvent({ key: "ArrowUp", altKey: false }));
  assert.equal(h.emitted("reorderRoute").length, 2);
  fire(main, "onKeyDown", fakeEvent({ key: "ArrowUp", altKey: true }));
  assert.deepEqual(h.emitted("reorderRoute").at(-1), ["plugin-route", "route-a"]);

  // 拖拽：只有同组的线路接受放下。
  const transfer = () => ({ data: {}, setData(type, value) { this.data[type] = value; } });
  const drag = (source, target) => {
    fire(grip(source), "onDragStart", fakeEvent({ dataTransfer: transfer() }));
    h.flush();
    const row = h.host((props) => props["aria-labelledby"] === `rt-route-${target}`)[0];
    const over = fire(row, "onDragOver", fakeEvent({ dataTransfer: transfer() })).event;
    h.flush();
    const dropClass = elementProps(h.row(target)).className;
    fire(h.row(target), "onDrop", fakeEvent({ dataTransfer: transfer() }));
    h.flush();
    return { accepted: over.defaultPrevented, dropClass };
  };
  const same = drag("官方线路", "plugin-route");
  assert.equal(same.accepted, true);
  assert.match(same.dropClass, /\bis-drop\b/);
  assert.deepEqual(h.emitted("reorderRoute").at(-1), ["official-one", "plugin-route"]);
  assert.doesNotMatch(elementProps(h.row("plugin-route")).className, /is-drop/, "放下后清除高亮");
  const count = h.emitted("reorderRoute").length;
  const cross = drag("官方线路", "route-off");
  assert.equal(cross.accepted, false);
  assert.equal(h.emitted("reorderRoute").length, count);

  // 模型在同一线路内排序。
  h.toggleRow("线路 A");
  const modelGrip = h.byLabel("调整模型 model-a 的顺序")[0];
  fire(modelGrip, "onKeyDown", fakeEvent({ key: "ArrowDown" }));
  assert.deepEqual(h.emitted("reorderRouteModels"), [["route-a", ["model-b", "model-a"]]]);
  fire(modelGrip, "onKeyDown", fakeEvent({ key: "ArrowUp" }));
  assert.equal(h.emitted("reorderRouteModels").length, 1, "已在最前，不再移动");
  fire(modelGrip, "onDragStart", fakeEvent({ dataTransfer: transfer() }));
  h.flush();
  const targetRow = h.byClass("rt-model-row").find((row) => textContent(within(row).byClass("rt-model-id")[0]) === "model-b");
  assert.equal(fire(targetRow, "onDragOver", fakeEvent({ dataTransfer: transfer() })).event.defaultPrevented, true);
  h.flush();
  fire(h.byClass("rt-model-row").find((row) => elementProps(row).className.includes("is-drop")), "onDrop", fakeEvent({ dataTransfer: transfer() }));
  h.flush();
  assert.deepEqual(h.emitted("reorderRouteModels").at(-1), ["route-a", ["model-b", "model-a"]]);
});

test("模型目录视图：覆盖矩阵、点击启用、从线路头像回到线路并展开", async (t) => {
  const h = await standardPage(t);
  const views = () => within(h.byLabel("视图")[0]).byClass("rt-seg-item");
  h.press(views().find((item) => textContent(item) === "模型目录"));
  assert.equal(h.rows().length, 0);
  assert.equal(h.byLabel("筛选线路").length, 0, "矩阵视图没有线路筛选");
  assert.equal(elementProps(h.byLabel("搜索模型")[0]).placeholder, "搜索模型");

  const table = () => within(h.byLabel("模型覆盖矩阵")[0]);
  assert.deepEqual(table().byLabelPrefix("查看线路 ").map((node) => elementProps(node)["aria-label"]), [
    "查看线路 官方线路", "查看线路 线路 A", "查看线路 插件线路", "查看线路 停用线路",
  ]);
  const body = () => table().host((_props, node) => node.type === "tr").slice(1).map((row) => ({
    name: textContent(within(row).byClass("rt-matrix-model")[0]),
    cover: textContent(within(row).byClass("rt-matrix-cover")[0]),
    cells: within(row).byClass("rt-matrix-cell").map((cell) => elementProps(cell).className.match(/is-(default|enabled|available|none)/)[1]),
  }));
  assert.deepEqual(body(), [
    // 全局默认模型置顶，其后按启用线路数从多到少。
    { name: "model-b", cover: "—", cells: ["none", "default", "none", "none"] },
    { name: "GPT-5.6-Sol", cover: "1/1", cells: ["enabled", "none", "enabled", "none"] },
    { name: "GPT-6-Astra", cover: "1/1", cells: ["enabled", "available", "none", "none"] },
    { name: "model-a", cover: "—", cells: ["none", "enabled", "none", "none"] },
  ]);
  assert.match(textContent(h.byClass("rt-matrix-note")[0]), /参与自动换号的官方线路 1 条，换号覆盖完整（换号策略未开启，按参与设置估算）/);

  // 目录里有但未启用的格子可以直接点亮，按该线路目录里的拼写提交。
  h.press(table().byLabel("在 线路 A 启用 GPT-6-Astra")[0]);
  assert.deepEqual(h.emitted("saveRouteModel"), [["route-a", { kind: "enable", model: "gpt-6-astra" }, "已启用模型 gpt-6-astra"]]);

  h.type(h.byLabel("搜索模型")[0], "astra");
  assert.deepEqual(body().map((row) => row.name), ["GPT-6-Astra"]);
  h.type(h.byLabel("搜索模型")[0], "没有这个模型");
  assert.equal(textContent(table().byClass("rt-matrix-empty")[0]), "没有匹配的模型");

  // 点击列头回到线路视图：清掉搜索与筛选，展开这条线路并滚动到它。
  h.press(table().byLabel("查看线路 插件线路")[0]);
  assert.equal(elementProps(h.byLabel("搜索线路或模型")[0]).value, "");
  assert.equal(elementProps(h.row("plugin-route")).className, "rt-row is-plugin is-open");
  assert.equal(h.frames.length, 1);
  const scrolled = [];
  elementProps(h.byClass("rt-page")[0]).ref({
    closest: () => null,
    querySelectorAll: () => [
      { dataset: { routeId: "route-a" }, scrollIntoView: () => scrolled.push("route-a") },
      { dataset: { routeId: "plugin-route" }, scrollIntoView: (options) => scrolled.push(options) },
    ],
  });
  h.frames[0]();
  assert.deepEqual(scrolled, [{ block: "nearest" }]);

  // 自动换号开启后，覆盖不全的模型数直接写在说明里。
  h.calls(COOLDOWNS)[0].resolve(cooldownSnapshot("switch", [], { disabledAccountIds: ["one"] }));
  await h.settle();
  h.press(views().find((item) => textContent(item) === "模型目录"));
  assert.match(textContent(h.byClass("rt-matrix-note")[0]), /没有参与自动换号的官方线路/);
});

test("页头：线路与模型计数、请求日志与用量分析入口、路由设置状态与脱敏开关", async (t) => {
  const h = await standardPage(t);
  assert.equal(header(h).title, "线路与模型");
  const actions = () => headerActions(h);
  assert.deepEqual(actions().host((props) => "aria-label" in props && typeof props.onClick === "function").map((node) => elementProps(node)["aria-label"]), [
    "路由设置，本地路由已开启", "打开请求日志", "用量分析", "隐藏线路 URL 与邮箱",
  ]);
  assert.equal(textContent(actions().byLabel("路由设置，本地路由已开启")[0]), "路由设置");

  // 请求日志从页头直达，不必先进用量分析。
  click(actions().byLabel("打开请求日志")[0]);
  assert.equal(h.emitted("openRequestLogs").length, 1);
  class FakeHTMLElement {}
  globalThis.HTMLElement = FakeHTMLElement;
  t.after(() => { delete globalThis.HTMLElement; });
  const trigger = new FakeHTMLElement();
  click(actions().byLabel("用量分析")[0], fakeEvent({ currentTarget: trigger }));
  assert.deepEqual(h.emitted("openUsageAnalysis"), [[trigger]]);

  // 脱敏只影响显示：邮箱、地址与确认文案同步打码。
  h.press(actions().byLabel("隐藏线路 URL 与邮箱")[0]);
  assert.equal(elementProps(actions().byLabel("显示线路 URL 与邮箱")[0])["aria-pressed"], true);
  assert.match(textContent(within(h.row("official-one")).byClass("rt-sub-text")[0]), /^o•+@example\.com$/);
  assert.doesNotMatch(textContent(h.row("route-a")), /a\.example\.com/);
  assert.match(textContent(within(h.row("account:bad")).byClass("rt-title")[0]), /^b•+@example\.com$/);
  assert.match(elementProps(h.byLabelPrefix("Codex 登录身份：")[0])["aria-label"], /^Codex 登录身份：o•+@example\.com$/);
  h.selectMenu("线路 官方线路 的更多操作", "移除账号");
  assert.match(h.confirmations.at(-1).title, /^移除官方账号「o•+@example\.com」？$/);
  // 搜索仍按真实内容匹配。
  h.type(h.byLabel("搜索线路或模型")[0], "one@example.com");
  assert.deepEqual(rowIds(h), ["official-one"]);
});

test("路由设置抽屉独立保存四项设置，不依赖页面上的其他改动", async (t) => {
  const outcomes = [];
  const h = await standardPage(t, {
    config: { miscModel: "route-a/model-a", streamMaxRetries: 5 },
    props: {
      subagentModelOptions: [{ value: "route-a/model-a", label: "model-a" }, { value: "route-a/model-b", label: "model-b" }],
      onSaveRoutingSettings: (settings) => {
        const outcome = { settings, ...Promise.withResolvers() };
        outcomes.push(outcome);
        return outcome.promise;
      },
    },
  });
  click(headerActions(h).byLabel("路由设置，本地路由已开启")[0]);
  h.flush();
  const drawer = () => within(h.byRole("dialog")[0]);
  assert.equal(textContent(drawer().byClass("rt-drawer-title")[0]), "路由设置");
  const save = () => drawer().button("保存设置");
  assert.equal(elementProps(save()).disabled, true, "没有改动时不能保存");
  assert.equal(elementProps(drawer().byLabel("启用本地路由")[0]).autoFocus, true);
  assert.deepEqual(
    drawer().byRole("switch").map((node) => [elementProps(node)["aria-label"], elementProps(node)["aria-checked"]]),
    [["启用本地路由", true], ["开启请求日志记录", false]],
  );

  h.press(drawer().byLabel("开启请求日志记录")[0]);
  const retries = drawer().byLabel("会话错误重试次数")[0];
  elementProps(retries).onChange(101);
  elementProps(retries).onChange(2.5);
  h.flush();
  assert.equal(elementProps(drawer().byLabel("会话错误重试次数")[0]).value, 5, "越界与非整数的输入不进入草稿");
  elementProps(retries).onChange(8);
  h.flush();
  // 杂事模型只接受列表里的取值。
  elementProps(drawer().byLabel("杂事模型")[0]).onChange("unknown/model");
  elementProps(drawer().byLabel("杂事模型")[0]).onChange("route-a/model-b");
  h.flush();
  assert.equal(elementProps(drawer().byLabel("杂事模型")[0]).value, "route-a/model-b");
  assert.equal(elementProps(drawer().byLabel("杂事模型")[0]).preferredProviderId, "route-a");

  h.press(save());
  assert.deepEqual(outcomes.map((outcome) => outcome.settings), [{
    localRouterEnabled: true, routeRequestLogEnabled: true, miscModel: "route-a/model-b", streamMaxRetries: 8,
  }]);
  outcomes[0].resolve(false);
  await h.settle();
  assert.equal(h.byRole("dialog").length, 1, "保存失败时保留抽屉与草稿");
  assert.equal(elementProps(drawer().byLabel("会话错误重试次数")[0]).value, 8);

  // Ctrl/Cmd+S 保存；成功后收起。
  const shortcut = fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "s", ctrlKey: true })).event;
  assert.equal(shortcut.defaultPrevented, true);
  assert.equal(outcomes.length, 2);
  outcomes[1].resolve(true);
  await h.settle();
  assert.equal(h.byRole("dialog").length, 0);

  // 已保存的杂事模型不在可用列表里时给出提示，仍可恢复默认。
  h.update({ config: { ...h.props.config, miscModel: "gone/model" } });
  click(headerActions(h).byLabel("路由设置，本地路由已开启")[0]);
  h.flush();
  assert.match(textContent(drawer().byRole("alert")[0]), /当前选择不在可用模型列表中/);
  h.press(drawer().button("恢复默认"));
  assert.equal(elementProps(drawer().byLabel("杂事模型")[0]).value, "");
  // Esc 与遮罩都能关闭抽屉。
  const escape = fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "Escape" })).event;
  h.flush();
  assert.equal(escape.propagationStopped, true, "Esc 只关闭抽屉，不关闭整个设置窗口");
  assert.equal(h.byRole("dialog").length, 0);
  click(headerActions(h).byLabel("路由设置，本地路由已开启")[0]);
  h.flush();
  h.press(h.byClass("rt-scrim")[0]);
  assert.equal(h.byRole("dialog").length, 0);
  // 保存进行中不能关闭。
  click(headerActions(h).byLabel("路由设置，本地路由已开启")[0]);
  h.flush();
  h.update({ isBusy: true });
  h.press(h.byClass("rt-scrim")[0]);
  fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "Escape" }));
  h.flush();
  assert.equal(h.byRole("dialog").length, 1);
  assert.equal(elementProps(drawer().byLabel("关闭")[0]).disabled, true);
});

test("近 24 小时统计只展示请求日志里的真实数字：未开启时给出原因与一键开启", async (t) => {
  const off = await standardPage(t);
  assert.equal(off.calls(STATS).length, 0, "请求日志未开启时不查询");
  off.toggleRow("线路 A");
  const empty = off.byClass("rt-health-empty")[0];
  assert.match(textContent(empty), /开启请求日志后，这里显示该线路近 24 小时的请求数、成功率与首字延迟/);
  off.press(within(empty).button("开启请求日志"));
  assert.deepEqual(off.emitted("saveRoutingSettings"), [[{
    localRouterEnabled: true, routeRequestLogEnabled: true, miscModel: "", streamMaxRetries: 3,
  }]]);
  assert.equal(off.button("请求日志"), undefined, "没有日志时不提供日志入口");

  const h = await mountRoutesPage(t, {
    profiles: standardProfiles().slice(1),
    configOverrides: {
      routeRequestLog: { enabled: true, backend: "sqlite" },
      selectedModelsByProvider: { "route-a": ["model-a"], "plugin-route": ["gpt-5.6-sol"] },
    },
  });
  assert.deepEqual(h.calls(STATS).map((request) => request.args), [{ groupBy: "provider" }]);
  const metric = (routeId) => textContent(within(h.row(routeId)).byClass("rt-c-metric")[0]);
  assert.equal(metric("route-a"), "统计中…");
  h.calls(STATS)[0].resolve({
    queryable: true,
    groups: [{ key: "route-a", total: 1204, succeededCount: 1090, successRate: 90.53, avgTtft: 1240 }],
  });
  await h.settle();
  assert.equal(metric("route-a"), "请求1,204成功率90.5%");
  assert.equal(elementProps(within(h.row("route-a")).byClass("rt-stat")[0]).title, "近 24 小时 1,204 次请求，成功 1,090 次");
  assert.equal(metric("plugin-route"), "近 24 小时无请求", "没有记录的线路不显示 0 次或 0%");
  assert.equal(metric("route-off"), "—");

  // 展开时再读取这条线路的小时分布。
  h.toggleRow("线路 A");
  assert.deepEqual(h.calls(STATS).at(-1).args, { provider: "route-a" });
  assert.equal(h.byClass("is-pending").length, 1, "分布读到之前先用列表里的摘要");
  assert.deepEqual(h.byClass("rt-kpi").map(textContent), ["请求1,204", "成功率90.5%", "首字延迟1.24 秒"]);
  const hour = 3_600_000;
  const toUnixMs = NOW;
  const lastBucket = Math.floor((toUnixMs - 1) / hour) * hour;
  h.calls(STATS).at(-1).resolve({
    queryable: true, bucketMs: hour, toUnixMs,
    total: 1210, succeededCount: 1100, successRate: 90.9, avgTtft: 980,
    trend: [{ timestampUnixMs: lastBucket, total: 40 }, { timestampUnixMs: lastBucket - 3 * hour, total: 10 }],
  });
  await h.settle();
  const bars = h.byClass("rt-spark-bar");
  assert.equal(bars.length, 24);
  assert.deepEqual(bars.slice(-4).map((bar) => elementProps(bar).style.height), ["25%", "0%", "0%", "100%"]);
  assert.equal(elementProps(bars.at(-1)).title, "最近 1 小时：40 次");
  assert.equal(elementProps(h.byClass("rt-spark")[0])["aria-label"], "近 24 小时每小时请求数，共 50 次");
  assert.deepEqual(h.byClass("rt-kpi").map(textContent), ["请求1,210", "成功率90.9%", "首字延迟980 毫秒"]);
  h.press(h.button("请求日志"));
  assert.equal(h.emitted("openRequestLogs").length, 1);

  // 每分钟刷新一次整表；刷新结果到达后，展开着的线路跟着重读小时分布。
  const groupCalls = () => h.calls(STATS).filter((request) => request.args.groupBy);
  const trendCalls = () => h.calls(STATS).filter((request) => request.args.provider);
  t.mock.timers.tick(60_000);
  assert.equal(groupCalls().length, 2);
  assert.equal(trendCalls().length, 1);
  groupCalls()[1].resolve({
    queryable: true,
    groups: [{ key: "route-a", total: 1300, succeededCount: 1200, successRate: 92.31, avgTtft: 900 }],
  });
  await h.settle();
  assert.equal(metric("route-a"), "请求1,300成功率92.3%");
  assert.deepEqual(trendCalls().map((request) => request.args), [{ provider: "route-a" }, { provider: "route-a" }]);
  // 读取期间保留上一份分布，不闪回占位。
  assert.equal(h.byClass("rt-spark-bar").length, 24);
  // 收起再展开时，新鲜的分布直接复用。
  trendCalls()[1].resolve({ queryable: true, bucketMs: hour, toUnixMs, total: 1300, succeededCount: 1200, successRate: 92.3, avgTtft: 900, trend: [] });
  await h.settle();
  h.toggleRow("线路 A");
  h.toggleRow("线路 A");
  assert.equal(trendCalls().length, 2);

  // 页面隐藏后停止刷新，在途的响应不再写回。
  t.mock.timers.tick(60_000);
  assert.equal(groupCalls().length, 3);
  h.setActive(false);
  groupCalls()[2].resolve({ queryable: true, groups: [] });
  await h.settle();
  const before = h.calls(STATS).length;
  t.mock.timers.tick(180_000);
  assert.equal(h.calls(STATS).length, before);
  h.setActive(true);
  assert.equal(metric("route-a"), "请求1,300成功率92.3%", "隐藏期间返回的结果被丢弃");
  assert.equal(groupCalls().length, 4, "重新显示时立即刷新");

  // NDJSON 日志不支持在线统计：如实说明，不显示数字。
  groupCalls().at(-1).resolve({ queryable: false, reason: "ndjson_not_queryable", groups: [] });
  await h.settle();
  assert.equal(metric("route-a"), "—");
  assert.equal(textContent(h.byClass("rt-side-main")[0]), "当前日志格式不支持在线统计");
});

test("添加入口四合一：第三方线路、官方账号、导入当前登录、粘贴凭据", async (t) => {
  const h = await standardPage(t);
  const items = h.menuItems("添加线路或账号");
  assert.deepEqual(items.map((item) => textContent(within(item).byClass("rt-menu-label")[0])), [
    "第三方线路", "官方账号", "导入当前 Codex 登录", "粘贴 Token 或导入文件",
  ]);
  assert.ok(items.every((item) => textContent(within(item).byClass("rt-menu-desc")[0]).length > 0), "每一项都说明用途");
  const trigger = h.host((props) => props["aria-haspopup"] === "menu" && props["aria-expanded"] === true)[0];
  assert.equal(textContent(trigger), "添加");
  assert.equal(typeof elementProps(trigger)["aria-controls"], "string");

  h.selectMenu("添加线路或账号", "第三方线路");
  assert.equal(textContent(h.byClass("rt-drawer-title")[0]), "添加第三方线路");
  h.press(h.byLabel("关闭")[0]);
  assert.equal(h.byRole("dialog").length, 0);

  h.selectMenu("添加线路或账号", "官方账号");
  assert.equal(h.calls("start_official_account_login").length, 1);
  // 账号操作进行中，添加入口暂不可用。
  assert.ok(h.menuItems("添加线路或账号").every((item) => elementProps(item).disabled));
  h.calls("start_official_account_login")[0].reject(new Error("无法启动登录"));
  await h.settle();
  assert.deepEqual(h.notices.at(-1), { tone: "error", text: "无法启动登录" });

  h.selectMenu("添加线路或账号", "导入当前 Codex 登录");
  assert.equal(h.calls("import_current_codex_login").length, 1);
  h.calls("import_current_codex_login")[0].reject(new Error("当前没有登录"));
  await h.settle();

  h.selectMenu("添加线路或账号", "粘贴 Token 或导入文件");
  const [dialog] = h.byType(h.ui.Dialog);
  assert.equal(elementProps(dialog).open, true);
  assert.equal(textContent(h.byType(h.ui.DialogTitle)[0]), "手动添加官方账号");

  // 空列表也提供添加入口。
  const empty = await mountRoutesPage(t, { profiles: [] });
  assert.match(textContent(empty.byClass("rt-empty")[0]), /还没有线路/);
  empty.press(within(empty.byClass("rt-empty")[0]).button("添加线路"));
  assert.equal(textContent(empty.byClass("rt-drawer-title")[0]), "添加第三方线路");
});

test("本地路由关闭时只展示 Codex 当前线路，不读取官方额度、冷却与统计", async (t) => {
  const h = await mountRoutesPage(t, {
    accounts: [{ id: "one", email: "one@example.com", isDefault: true }],
    profiles: [route({ id: "route-a", sourceProviderId: "provider-a" })],
    configOverrides: { localRouterEnabled: false, routeRequestLog: { enabled: true, backend: "sqlite" } },
    props: {
      currentProvider: { id: "provider-a", name: "Provider A", baseUrl: "https://a.example.com/v1", official: false },
      modelState: { ...emptyModelState(), thirdPartyModels: ["model-a", "model-b"] },
    },
  });
  assert.deepEqual(h.requests.map((request) => request.command), [], "只读模式不发起任何额度、冷却或统计查询");
  assert.equal(h.byClass("rt-ctx").length, 0);
  assert.equal(h.byClass("rt-bar").length, 0);
  assert.equal(header(h).badge, undefined);
  assert.deepEqual(headerActions(h).host((props) => "aria-label" in props).map((node) => elementProps(node)["aria-label"]), [
    "路由设置，本地路由已关闭", "隐藏线路 URL 与邮箱",
  ]);
  assert.equal(textContent(headerActions(h).byLabel("路由设置，本地路由已关闭")[0]), "本地路由已关闭");

  const native = within(h.byClass("rt-native")[0]);
  assert.match(textContent(native.byClass("rt-native-note")[0]), /本地路由已关闭：模型请求由 Codex 当前 Provider 直接处理/);
  assert.equal(textContent(native.byId("rt-native-title")), "线路 A");
  assert.deepEqual(native.host((_props, node) => node.type === "li").map(textContent), ["model-a", "model-b"]);
  assert.deepEqual(native.byClass("rt-pane").map((pane) => elementProps(pane)["aria-label"]), ["线路 A 的模型", "线路 A 的连接"]);
  // 地址、密钥与协议保持只读：没有开关、菜单、编辑入口。
  assert.equal(h.byRole("switch").length, 0);
  assert.equal(h.find(h.component("RtMenu")).length, 0);
  assert.equal(h.button("编辑连接"), undefined);

  h.press(native.byLabel("同步 线路 A 模型")[0]);
  assert.deepEqual(h.emitted("fetchRouteModels").map(([profile]) => [profile.id, profile.sourceProviderId]), [["route-a", "provider-a"]]);
  h.update({ canSyncCurrentProvider: false });
  assert.equal(elementProps(h.byLabel("同步 线路 A 模型")[0]).disabled, true);
  assert.equal(elementProps(h.byLabel("同步 线路 A 模型")[0]).title, "请先保存或放弃其他页面的更改");

  // 「开启本地路由」直达路由设置抽屉。
  h.press(h.button("开启本地路由"));
  assert.equal(textContent(h.byClass("rt-drawer-title")[0]), "路由设置");
  assert.equal(elementProps(h.byLabel("启用本地路由")[0])["aria-checked"], false);

  // Codex 当前线路已停用或尚未读到时给出说明。
  h.update({ currentProvider: null });
  assert.match(textContent(h.byClass("rt-empty")[0]), /尚未读取到 Codex 当前线路/);

  // 开启本地路由后切到完整列表，并开始读取数据。
  h.update({ config: { ...h.props.config, localRouterEnabled: true } });
  await h.settle();
  assert.equal(h.byClass("rt-native").length, 0);
  assert.equal(h.rows().length, 1);
  assert.ok(h.calls(COOLDOWNS).length > 0);
  assert.ok(h.calls(STATS).length > 0);
});

test("页面不在显示时不随控制台的其他状态重渲染，也不读取数据", async (t) => {
  const h = await standardPage(t, { props: { active: false } });
  assert.deepEqual(h.requests.map((request) => request.command), []);
  const renders = h.page.renders;
  h.update({ busy: "save", isBusy: true });
  h.update({ config: { ...h.props.config, miscModel: "x" } });
  assert.equal(h.page.renders, renders, "隐藏期间的 props 变化被跳过");
  h.update({ active: true, busy: null, isBusy: false });
  assert.equal(h.page.renders > renders, true);
  assert.ok(h.calls(COOLDOWNS).length > 0);
  assert.ok(h.calls("query_official_account_usage").length > 0);
  const shown = h.page.renders;
  h.update({ busy: "save" });
  assert.equal(h.page.renders, shown + 1, "显示期间照常响应");
});

test("线路页不再有整页的未保存状态：没有 dirty 入参，也没有因草稿而禁用的控件", async () => {
  const source = await readSource("src/features/routes/RoutesPage.tsx");
  assert.doesNotMatch(source, /\bdirty\b/);
  const app = await readSource("src/App.tsx");
  const usage = app.slice(app.indexOf("<RoutesPage"), app.indexOf("/>", app.indexOf("<RoutesPage")));
  assert.doesNotMatch(usage, /\bdirty\b/, "控制台不把草稿状态传给线路页");
  assert.match(usage, /onOpenRequestLogs=\{/);
  assert.match(usage, /onSaveRoutingSettings=\{/);
  assert.match(usage, /onSaveRouteModel=\{/);
});
