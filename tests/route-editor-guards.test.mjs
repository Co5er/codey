import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";
import { mountRoutesPage } from "./helpers/routes-page.mjs";
import {
  click,
  elementProps,
  fakeEvent,
  fire,
  officialRoute,
  pluginRoute,
  route,
  textContent,
  within,
} from "./helpers/routes-harness.mjs";

// 线路编辑抽屉的防护：插件托管的字段只读、保存不夹带无关改动、
// 校验后的聚焦不依赖 document（嵌入态渲染在 ShadowRoot 里）。

async function editorPage(t, profiles, options = {}) {
  // 编辑抽屉与额度、冷却无关：页面不显示时不读取这些数据，断言里只剩抽屉自己的请求。
  const h = await mountRoutesPage(t, { profiles, props: { active: false, ...options.props }, ...options, profiles });
  const drawer = () => within(h.byRole("dialog")[0]);
  return Object.assign(h, {
    drawer,
    /** 从线路的更多操作里打开编辑抽屉。 */
    edit(label, item = "编辑线路") {
      h.selectMenu(`线路 ${label} 的更多操作`, item);
      return h;
    },
    newRoute() {
      h.selectMenu("添加线路或账号", "第三方线路");
      return h;
    },
    field: (id) => elementProps(drawer().byId(id)),
    title: () => textContent(drawer().byClass("rt-drawer-title")[0]),
    subtitle: () => textContent(drawer().byClass("rt-drawer-sub")[0]),
    saveButton: () => drawer().button("保存线路"),
    /** 点击保存并等待保存回调返回。 */
    async save() {
      click(drawer().button("保存线路"));
      await h.settle();
      return h;
    },
    saved: () => h.emitted("saveRoute").map(([profile]) => profile),
  });
}

test("a plugin-managed route keeps its structure read-only and can be saved without a key", async (t) => {
  const profile = pluginRoute();
  const h = await editorPage(t, [profile, route()]);
  h.edit("插件线路", "调整可编辑项");

  assert.equal(h.title(), "插件线路");
  assert.match(h.subtitle(), /插件「dev\.example\.gateway」托管/);
  assert.match(h.subtitle(), /只读/);
  assert.equal(textContent(h.drawer().byClass("rt-tag")[0]), "插件托管");
  for (const id of ["route-short-name-input", "route-name-input", "route-url-input"]) {
    assert.equal(h.field(id).disabled, true, `${id} is managed by the plugin`);
  }
  assert.equal(elementProps(h.drawer().byLabel("上游协议")[0]).disabled, true);
  assert.equal(h.drawer().button("快速导入"), undefined, "quick import only applies to new routes");

  const key = h.field("route-key-input");
  assert.equal(key.disabled, false);
  assert.equal(key.required, false, "the backend accepts plugin routes without a key");
  assert.equal(h.field("route-proxy-input").disabled, false);
  assert.equal(elementProps(h.drawer().byLabel("原生远程压缩")[0]).disabled, false);

  await h.save();
  assert.equal(h.saved().length, 1, "a missing key must not block saving a plugin route");
  for (const field of ["name", "shortName", "baseUrl", "upstreamProtocol", "pluginOwnerId", "apiKey"]) {
    assert.equal(h.saved()[0][field], profile[field], field);
  }
  // 请求头属于插件声明：原样带回，不经过可能改写内容的重新解析。
  assert.equal(h.saved()[0].modelRequestHeaders, profile.modelRequestHeaders);
  assert.equal(h.byRole("dialog").length, 0, "the drawer closes after a successful save");
});

test("a plugin route keeps an empty short name instead of inventing one that detaches it", async (t) => {
  const h = await editorPage(t, [
    pluginRoute({ shortName: "", pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, shortName: "" } }),
    route({ shortName: "" }),
  ]);
  h.edit("插件线路", "调整可编辑项");
  assert.equal(h.field("route-short-name-input").value, "");
  await h.save();
  assert.equal(h.saved()[0].shortName, "");

  // 普通线路仍会补一个默认短名称。
  h.edit("线路 A");
  assert.equal(h.field("route-short-name-input").value, "线路");
});

test("a plugin transport route is view-only: no key, proxy, protocol switches or save", async (t) => {
  const profile = pluginRoute({
    pluginRouteSpec: { ...pluginRoute().pluginRouteSpec, transport: { accountEmail: "user@example.com" } },
  });
  const h = await editorPage(t, [profile, route()]);
  // 菜单文案本身就说明这里只能查看。
  h.edit("插件线路", "查看连接");

  assert.match(h.subtitle(), /插件「dev\.example\.gateway」托管/);
  assert.match(h.subtitle(), /仅供查看/);
  for (const id of ["route-short-name-input", "route-name-input", "route-url-input", "route-key-input", "route-proxy-input"]) {
    assert.equal(h.field(id).disabled, true, id);
  }
  assert.equal(h.field("route-key-input").required, false);
  assert.equal(h.field("route-key-input").placeholder, "由插件处理认证，无需填写");
  assert.equal(h.drawer().byLabel("原生远程压缩").length, 0, "the backend ignores these switches for transport routes");
  assert.equal(h.drawer().byLabel("WebSocket").length, 0);
  assert.equal(h.saveButton(), undefined);
  assert.ok(h.drawer().button("关闭"));
  // 没有保存按钮，快捷键也不提交。
  fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "s", ctrlKey: true }));
  await h.settle();
  assert.equal(h.saved().length, 0);
});

test("plugin request headers are read-only while ordinary routes edit them as rows or JSON", async (t) => {
  const h = await editorPage(t, [pluginRoute(), route({ modelRequestHeaders: { "x-team": "codey" } })]);
  h.edit("插件线路", "调整可编辑项");
  const headerInputs = () => h.drawer().byLabelPrefix("请求头 ").map(elementProps);
  assert.deepEqual(headerInputs().map((input) => [input["aria-label"], input.value, input.readOnly]), [
    ["请求头 1 名称", "x-plugin-channel", true],
    ["请求头 1 的值", "stable", true],
  ]);
  assert.equal(h.drawer().button("添加请求头"), undefined);
  assert.equal(h.drawer().byLabelPrefix("删除请求头").length, 0);
  assert.match(textContent(h.drawer().byClass("rt-field-hint").at(-1)), /请求头由插件「dev\.example\.gateway」声明/);
  const modes = () => within(h.drawer().byLabel("请求头编辑方式")[0]).byClass("rt-seg-item");
  h.press(modes()[1]);
  const json = () => elementProps(h.drawer().byLabel("请求头（JSON）")[0]);
  assert.equal(json().readOnly, true);
  assert.match(json().value, /x-plugin-channel/);
  h.press(h.drawer().button("取消"));

  // 普通线路：键值行可增删改，保存时带上整理后的请求头。
  h.edit("线路 A");
  assert.deepEqual(headerInputs().map((input) => [input.value, input.readOnly]), [["x-team", false], ["codey", false]]);
  h.press(h.drawer().button("添加请求头"));
  h.type(h.drawer().byLabel("请求头 2 名称")[0], "X-Team");
  h.type(h.drawer().byLabel("请求头 2 的值")[0], "other");
  await h.save();
  assert.equal(h.saved().length, 0, "duplicate header names are rejected");
  assert.equal(textContent(h.drawer().byId("request-headers-error")), "请求头 x-team 重复，名称不区分大小写");
  assert.equal(h.frames.length, 1, "the invalid field is focused after the error renders");
  h.type(h.drawer().byLabel("请求头 2 名称")[0], "User-Agent");
  assert.equal(h.drawer().byId("request-headers-error"), undefined, "editing clears the error");
  h.type(h.drawer().byLabel("请求头 2 的值")[0], "");
  // 切到 JSON 后内容一致，空值写成 null（表示移除该请求头）。
  h.press(modes()[1]);
  assert.deepEqual(JSON.parse(json().value), { "x-team": "codey", "user-agent": null });
  h.type(h.drawer().byLabel("请求头（JSON）")[0], "{ not json");
  h.press(modes()[0]);
  assert.equal(elementProps(modes()[1])["aria-pressed"], true, "invalid JSON keeps the JSON editor open");
  assert.ok(h.drawer().byId("request-headers-error"));
  h.type(h.drawer().byLabel("请求头（JSON）")[0], "{\"X-Trace\": \"1\"}");
  await h.save();
  assert.deepEqual(h.saved().map((saved) => saved.modelRequestHeaders), [{ "x-trace": "1" }]);

  h.edit("线路 A");
  h.press(h.drawer().byLabel("删除请求头 x-team")[0]);
  assert.equal(textContent(h.drawer().byClass("rt-headers-empty")[0]), "未设置自定义请求头");
  await h.save();
  assert.deepEqual(h.saved().at(-1).modelRequestHeaders, {});
});

test("a failed validation focuses the first invalid field through the form container, not the document", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  // 嵌入态的抽屉渲染在 ShadowRoot 里，从 document 查询找不到其中的输入框。
  globalThis.document = { querySelector() { throw new Error("document cannot see inside the ShadowRoot"); } };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });

  const h = await editorPage(t, [route(), officialRoute({ officialAccountId: undefined })]);
  h.newRoute();
  assert.equal(h.title(), "添加第三方线路");
  const form = () => h.drawer().host((props) => props["data-form"] === "route")[0];
  const queried = [];
  let focused = 0;
  elementProps(form()).ref.current = {
    querySelector(selector) { queried.push(selector); return { focus() { focused += 1; } }; },
  };
  // 还没尝试保存时不提前报错。
  assert.equal(h.field("route-url-input")["aria-invalid"], false);
  assert.equal(h.field("route-url-input")["aria-describedby"], undefined);
  assert.equal(h.drawer().byRole("alert").length, 0);
  await h.save();
  assert.equal(h.saved().length, 0);
  assert.equal(h.frames.length, 1, "focus waits for the error state to render");
  h.frames[0]();
  assert.deepEqual(queried, ["[aria-invalid='true']"]);
  assert.equal(focused, 1);
  assert.equal(h.field("route-url-input")["aria-invalid"], true);
  assert.equal(h.field("route-key-input")["aria-invalid"], true);
  // 每个出错的输入框都指向自己的错误说明，读屏聚焦时能读到原因。
  for (const [input, error] of [
    ["route-url-input", "route-url-error"], ["route-key-input", "route-key-error"], ["route-short-name-input", "route-short-name-error"],
  ]) {
    assert.equal(h.field(input)["aria-describedby"], error);
    assert.equal(elementProps(h.drawer().byId(error)).role, "alert");
    assert.match(textContent(h.drawer().byId(error)), /^请输入/);
  }
  assert.equal(h.field("route-name-input")["aria-describedby"], undefined, "没有错误的字段不指向任何说明");
  assert.deepEqual(h.drawer().byRole("alert").map(textContent).filter((text) => /请输入/.test(text)).length, 3);
  assert.equal(elementProps(h.saveButton()).disabled, true, "saving stays blocked until the errors are fixed");
  h.type(h.drawer().byId("route-url-input"), "https://api.relay.example/v1");
  h.type(h.drawer().byId("route-key-input"), "sk-test");
  h.type(h.drawer().byId("route-short-name-input"), "新");
  assert.equal(elementProps(h.saveButton()).disabled, false);
  await h.save();
  assert.deepEqual(h.saved().map((saved) => [saved.baseUrl, saved.apiKey, saved.shortName]), [["https://api.relay.example/v1", "sk-test", "新"]]);

  // 官方线路的设置表单挂在同一个容器引用上。
  h.edit("官方线路");
  const official = h.drawer().host((props) => props["data-form"] === "official-route")[0];
  assert.equal(typeof elementProps(official).ref, "object");
  assert.ok("current" in elementProps(official).ref);

  // 整个线路功能都不从 document 查询节点。
  const root = new URL("../src/features/routes/", import.meta.url);
  const files = (await readdir(root, { recursive: true })).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.length > 20);
  for (const name of files) {
    const source = await readSource(`src/features/routes/${name.replaceAll("\\", "/")}`);
    assert.doesNotMatch(source, /document\.(querySelector|getElementById|activeElement)/, name);
  }
});

test("a new third-party route leads with URL, key and protocol; responses-only options follow the protocol", async (t) => {
  const h = await editorPage(t, [route()]);
  h.newRoute();
  assert.equal(h.subtitle(), "保存后在线路的模型目录里同步或添加模型");
  const ids = h.drawer().host((props) => typeof props.id === "string" && props.id.startsWith("route-") && props.id.endsWith("-input"))
    .map((node) => elementProps(node).id);
  assert.deepEqual(ids, ["route-url-input", "route-key-input", "route-short-name-input", "route-name-input", "route-proxy-input"]);
  assert.equal(h.field("route-url-input").autoFocus, true, "the drawer opens on the first field to fill in");
  assert.deepEqual(h.drawer().byClass("rt-form-section").map(textContent), ["连接", "显示", "协议特性", "高级"]);
  const protocol = () => elementProps(h.drawer().byLabel("上游协议")[0]);
  assert.deepEqual(protocol().optionList.map((option) => option.value), ["openaiResponses", "openaiChatCompletions", "anthropicMessages"]);

  h.press(h.drawer().byLabel("原生远程压缩")[0]);
  assert.equal(h.drawer().byClass("rt-opt-sub").length, 1, "the compaction endpoint choice appears with the switch");
  h.press(h.drawer().byLabel("WebSocket")[0]);
  // 换成不支持这些特性的协议时，一并清除已打开的开关。
  protocol().onChange("anthropicMessages");
  h.flush();
  assert.deepEqual(h.drawer().byClass("rt-form-section").map(textContent), ["连接", "显示", "高级"]);
  assert.equal(h.field("route-url-input").placeholder, "https://api.anthropic.com");
  assert.equal(h.field("route-key-input").placeholder, "sk-ant-...");
  h.type(h.drawer().byId("route-url-input"), "https://api.anthropic.com");
  h.type(h.drawer().byId("route-key-input"), "sk-ant-test");
  h.type(h.drawer().byId("route-short-name-input"), "克");
  // Ctrl/Cmd+S 等同于点击保存。
  const shortcut = fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "S", metaKey: true })).event;
  assert.equal(shortcut.defaultPrevented, true);
  await h.settle();
  const [saved] = h.saved();
  assert.deepEqual(
    [saved.upstreamProtocol, saved.supportsRemoteCompaction, saved.supportsWebsockets, saved.supportsNativeWebSearch],
    ["anthropicMessages", false, false, false],
  );

  // 上游代理只接受受支持的协议，错误就地提示。
  h.newRoute();
  h.type(h.drawer().byId("route-proxy-input"), "ftp://127.0.0.1:21");
  assert.equal(h.field("route-proxy-input")["aria-invalid"], true);
  assert.match(textContent(h.drawer().byId("route-proxy-error")), /必须是 http/);
});

test("a failed save keeps the drawer and its draft; busy state blocks dismissal", async (t) => {
  const outcomes = [];
  const h = await editorPage(t, [route()], {
    props: {
      // 抽屉只会在页面显示时打开；隐藏的页面不随控制台状态重渲染。
      active: true,
      onSaveRoute: (profile) => {
        const outcome = { profile, ...Promise.withResolvers() };
        outcomes.push(outcome);
        return outcome.promise;
      },
    },
  });
  h.edit("线路 A");
  assert.equal(h.title(), "编辑线路");
  assert.equal(h.subtitle(), "线路 A · 第三方");
  h.type(h.drawer().byId("route-name-input"), "改名后的线路");
  click(h.saveButton());
  assert.equal(outcomes[0].profile.name, "改名后的线路");
  outcomes[0].resolve(false);
  await h.settle();
  assert.equal(h.byRole("dialog").length, 1);
  assert.equal(h.field("route-name-input").value, "改名后的线路");

  h.update({ isBusy: true });
  assert.equal(elementProps(h.saveButton()).disabled, true);
  assert.equal(elementProps(h.drawer().byLabel("关闭")[0]).disabled, true);
  h.press(h.byClass("rt-scrim")[0]);
  fire(h.byClass("rt-layer")[0], "onKeyDown", fakeEvent({ key: "Escape" }));
  h.flush();
  assert.equal(h.byRole("dialog").length, 1, "a save in progress cannot be dismissed");
  click(h.saveButton());
  assert.equal(outcomes.length, 1, "and cannot be submitted twice");
  h.update({ isBusy: false });
  h.press(h.drawer().button("取消"));
  assert.equal(h.byRole("dialog").length, 0);
  // 重新打开是一份新的草稿，不带上次放弃的修改。
  h.edit("线路 A");
  assert.equal(h.field("route-name-input").value, "线路 A");
});

test("the official route editor saves display, concurrency, gateway and proxy through the account settings", async (t) => {
  const profile = officialRoute({ id: "official-one", name: "", shortName: "官1", officialAccountId: "one", maxConcurrency: 2 });
  const h = await editorPage(t, [profile, route()], {
    accounts: [{ id: "one", email: "one@example.com", isDefault: true, routeShortName: "官1", maxConcurrency: 2 }],
    configOverrides: { selectedModelsByProvider: { "official-one": ["gpt-6-astra"] }, showAccountUsageInHeader: true },
  });
  // 线路名留空时，控件标签用短名称。
  h.edit("官1");
  assert.equal(h.title(), "编辑官方线路");
  assert.equal(h.subtitle(), "one@example.com · 模型在线路的模型目录里管理");
  const fields = h.drawer().host((props) => ["official-route-short-name-input", "official-route-name-input"].includes(props.id));
  assert.deepEqual(fields.map((field) => elementProps(field).id), ["official-route-short-name-input", "official-route-name-input"]);
  assert.equal(elementProps(fields[0]).required, true);
  assert.equal(elementProps(fields[0])["aria-required"], "true");
  assert.equal(elementProps(fields[0]).autoFocus, true);
  assert.equal(elementProps(fields[1]).required, undefined);
  assert.equal(elementProps(fields[1]).value, "");
  assert.equal(h.field("official-route-max-concurrency-input").value, "2");

  h.type(h.drawer().byId("official-route-short-name-input"), "");
  h.type(h.drawer().byId("official-route-max-concurrency-input"), "abc");
  await h.save();
  assert.equal(h.emitted("saveOfficialRouteSettings").length, 0);
  assert.equal(h.field("official-route-short-name-input").error, true);
  assert.equal(h.field("official-route-max-concurrency-input")["aria-invalid"], true);
  assert.equal(elementProps(h.saveButton()).disabled, true);

  h.type(h.drawer().byId("official-route-short-name-input"), " 主号 ");
  h.type(h.drawer().byId("official-route-name-input"), " 工作账号 ");
  h.type(h.drawer().byId("official-route-max-concurrency-input"), "4");
  h.type(h.drawer().byId("official-route-base-url-input"), " https://gateway.example/codex ");
  h.type(h.drawer().byId("official-route-proxy-input"), "http://127.0.0.1:7890");
  await h.save();
  assert.deepEqual(h.emitted("saveOfficialRouteSettings"), [[
    "official-one",
    // 只保存连接设置：模型沿用已保存的勾选，不带上下文更新。
    ["gpt-6-astra"],
    true,
    true,
    undefined,
    "http://127.0.0.1:7890",
    { accountId: "one", routeName: "工作账号", routeShortName: "主号", baseUrl: "https://gateway.example/codex", maxConcurrency: 4 },
  ]]);
  assert.equal(h.byRole("dialog").length, 0);
  assert.equal(h.saved().length, 0, "official routes never go through the third-party save path");
});

test("controls for an unnamed route are labelled with its short name", async (t) => {
  const h = await editorPage(t, [route({ name: "", shortName: "主" }), route({ id: "route-b", name: "线路 B", shortName: "备" })]);
  for (const label of ["展开线路 主", "调整线路 主 的顺序", "停用线路 主", "线路 主 的更多操作"]) {
    assert.ok(h.byLabel(label).length >= 1, label);
  }
  // 有线路名时保持原样，不带短名称前缀。
  assert.equal(h.byLabel("展开线路 线路 B").length, 1);
  h.toggleRow("主");
  h.edit("主");
  assert.equal(h.subtitle(), "主 · 第三方");
  const labels = h.find(() => true).flatMap((element) =>
    [elementProps(element)["aria-label"], elementProps(element).title].filter((value) => typeof value === "string"));
  assert.ok(labels.length > 20);
  for (const label of labels) {
    assert.doesNotMatch(label, /「」|线路 {2}|线路 $|同步 {2}模型/, label);
  }
});

test("destructive account actions always go through the console's confirmation dialog", async () => {
  const [page, auth] = await Promise.all([
    readSource("src/features/routes/RoutesPage.tsx"),
    readSource("src/features/routes/drawers/AccountAuthDialogs.tsx"),
  ]);
  // 确认回调是必填的：线路页不保留一套只在缺少回调时才出现的确认弹窗。
  assert.match(page, /\n  onRequestConfirmation: \(confirmation: Confirmation\) => void;/);
  assert.match(auth, /\n  onRequestConfirmation: \(confirmation: Confirmation\) => void;/);
  assert.doesNotMatch(page + auth, /window\.confirm|\bconfirm\(/);
  for (const action of ["set-default-official-account", "disable-official-account-siwc", "delete-official-account"]) {
    assert.match(auth, new RegExp(`action: "${action}"`));
  }
});
