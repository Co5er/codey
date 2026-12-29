import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const { isSettingsRevisionConflict, retryOnRevisionConflict } = await loadTypeScriptModule(
  new URL("../src/settingsRevision.ts", import.meta.url),
);
const { publicConfigSummary } = await loadTypeScriptModule(
  new URL("../src/publicConfigSummary.ts", import.meta.url),
);
const { prefixedRouteName } = await loadTypeScriptModule(
  new URL("../src/routeShortNames.ts", import.meta.url),
);

// 后端三处修订号检查各自的文案；前端只能靠文案识别冲突。
const ROUTE_CONFLICT = "Codey 设置已被其他操作更新，请重新载入后再操作线路";
const SAVE_CONFLICT = "Codey 设置已被其他操作更新，请关闭后重新打开设置页面再保存";
const SYNC_CONFLICT = "Codey 设置在同步模型期间已更新，请重新载入后再操作";
const SELECTION_CONFLICT = "Codey 设置在保存模型期间已更新，请重新载入后再操作";

test("only the backend's revision conflicts are treated as retryable", () => {
  for (const message of [ROUTE_CONFLICT, SAVE_CONFLICT, SYNC_CONFLICT, SELECTION_CONFLICT]) {
    assert.equal(isSettingsRevisionConflict(new Error(message)), true, message);
    assert.equal(isSettingsRevisionConflict(message), true, message);
  }
  for (const message of ["线路模型列表已变化，请重新载入后再调整顺序", "找不到要更新的线路", "请输入短名称", ""]) {
    assert.equal(isSettingsRevisionConflict(new Error(message)), false, message);
  }
});

test("a revision conflict reloads once and retries with the reloaded config", async () => {
  const attempts = [];
  let reloads = 0;
  const result = await retryOnRevisionConflict(
    { settingsRevision: 1 },
    async (config) => {
      attempts.push(config.settingsRevision);
      if (config.settingsRevision !== 4) throw new Error(ROUTE_CONFLICT);
      return "saved";
    },
    async () => { reloads += 1; return { settingsRevision: 4 }; },
  );
  assert.equal(result, "saved");
  assert.deepEqual(attempts, [1, 4]);
  assert.equal(reloads, 1);
});

test("an up-to-date operation neither reloads nor retries, and other failures pass through untouched", async () => {
  let reloads = 0;
  const reload = async () => { reloads += 1; return { settingsRevision: 9 }; };
  assert.equal(await retryOnRevisionConflict({ settingsRevision: 1 }, async () => "ok", reload), "ok");
  const failure = new Error("找不到要更新的线路");
  await assert.rejects(
    retryOnRevisionConflict({ settingsRevision: 1 }, async () => { throw failure; }, reload),
    (error) => error === failure,
  );
  assert.equal(reloads, 0);
});

test("a second conflict stops after one retry and says what was already tried", async () => {
  let attempts = 0;
  let reloads = 0;
  await assert.rejects(
    retryOnRevisionConflict(
      { settingsRevision: 1 },
      async () => { attempts += 1; throw new Error(SAVE_CONFLICT); },
      async () => { reloads += 1; return { settingsRevision: 2 }; },
    ),
    (error) => {
      assert.match(error.message, /已自动读取最新配置并重试一次/);
      // 关闭设置会丢弃草稿，不能再把用户引向「关闭后重新打开」。
      assert.doesNotMatch(error.message, /关闭后重新打开/);
      return true;
    },
  );
  assert.equal(attempts, 2);
  assert.equal(reloads, 1);
});

test("a failed reload is reported instead of retrying with the stale config", async () => {
  let attempts = 0;
  await assert.rejects(
    retryOnRevisionConflict(
      { settingsRevision: 1 },
      async () => { attempts += 1; throw new Error(ROUTE_CONFLICT); },
      async () => { throw new Error("bridge offline"); },
    ),
    /自动读取最新配置失败：bridge offline/,
  );
  assert.equal(attempts, 1);
});

test("a retry that fails for another reason surfaces that reason", async () => {
  const failure = new Error("线路「主」缺少第三方 API Key");
  let attempts = 0;
  await assert.rejects(
    retryOnRevisionConflict(
      { settingsRevision: 1 },
      async () => { attempts += 1; throw attempts === 1 ? new Error(ROUTE_CONFLICT) : failure; },
      async () => ({ settingsRevision: 2 }),
    ),
    (error) => error === failure,
  );
});

test("the config-changed summary carries only what the injected scripts read", () => {
  const config = {
    settingsRevision: 12,
    codeyUpdatePolicy: "off",
    // 已随安全提示屏蔽脚本一并裁掉的旧字段：即便旧配置里还带着，也不再进入事件。
    hideFullAccessWarning: true,
    localRouterEnabled: true,
    profiles: [{ id: "route-a", name: "线路 A", apiKey: "sk-route-secret", baseUrl: "https://private.example.com/v1" }],
    webhook: { channels: [{ id: "channel", url: "https://hooks.example.com/secret-path", botToken: "bot-secret" }] },
    promptOptimization: {
      enabled: true, mode: "manual", apiKey: "sk-prompt-secret", apiKeyConfigured: true,
      baseUrl: "https://prompt.example.com/v1", model: "gpt-5", instruction: "private instruction",
    },
    codexAppPath: "/Applications/Codex.app",
  };
  const summary = publicConfigSummary(config);
  assert.deepEqual(summary, {
    settingsRevision: 12,
    codeyUpdatePolicy: "off",
    promptOptimization: { enabled: true, mode: "manual", apiKeyConfigured: true },
  });
  const serialized = JSON.stringify(summary);
  for (const secret of ["sk-route-secret", "bot-secret", "secret-path", "sk-prompt-secret", "private", "Codex.app"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

// 以下用例执行 App.tsx 中真实的函数体，依赖边界换成内存替身。
const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const appTree = ts.createSourceFile("App.tsx", appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const appFunctions = new Map();
let reopenEffect;
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name) appFunctions.set(node.name.text, node.getText(appTree));
  if (
    ts.isCallExpression(node) && node.expression.getText(appTree) === "useEffect" &&
    node.arguments[0]?.getText(appTree).includes("overlayWasActiveRef")
  ) {
    reopenEffect = node.arguments[0].getText(appTree);
  }
  ts.forEachChild(node, visit);
})(appTree);

const transpile = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function loadAppFunctions(names, dependencies) {
  for (const name of names) assert.ok(appFunctions.has(name), `App.tsx must declare ${name}`);
  const code = transpile(names.map((name) => appFunctions.get(name)).join("\n"));
  return new Function(...Object.keys(dependencies), `${code}; return { ${names.join(", ")} };`)(
    ...Object.values(dependencies),
  );
}

const profile = (overrides = {}) => ({
  id: "route-a", name: "线路 A", shortName: "主", enabled: true, apiKey: "", apiKeyConfigured: true, ...overrides,
});
const appConfig = (overrides = {}) => ({
  settingsRevision: 1,
  codeyUpdatePolicy: "stable",
  localRouterEnabled: true,
  profiles: [profile()],
  webhook: { channels: [] },
  promptOptimization: { enabled: false, mode: "codeyRoute", apiKey: "", apiKeyConfigured: false },
  ...overrides,
});

// 与 App 相同的操作外壳：操作内抛出的错误变成一条错误提示。
function appHarness({ config = appConfig(), respond, functions = [], dependencies: extraDependencies = {} }) {
  const calls = [], notices = [], events = [], submittedDrafts = [];
  const dependencies = {
    config, dirty: false, isBusy: false,
    draftConfigRef: { current: config },
    retryOnRevisionConflict, publicConfigSummary, prefixedRouteName,
    errorText: (error) => error.message,
    invoke: async (command, args) => { calls.push({ command, args }); return respond(command, args); },
    adoptRouteConfig: (incoming) => ({ config: incoming, dirty: false }),
    adoptSavedConfig: (incoming, submitted) => { submittedDrafts.push(submitted); return { config: incoming, dirty: false }; },
    applyCommandResult: (result, adopt) => Boolean(adopt(result.config)),
    setDirty() {}, setProviderStatus() {}, setModelState() {}, setOlemStatus() {},
    UNKNOWN_OLEM_STATUS: {},
    refreshStatus: async () => ({}),
    notifyConfigApply: (apply) => notices.push({ tone: "apply", text: apply.state }),
    setNotice: (notice) => notices.push(notice),
    runOperation: async (_name, action) => {
      try { await action(); } catch (error) { notices.push({ tone: "error", text: error.message }); }
    },
    window: { dispatchEvent: (event) => events.push(event) },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    ...extraDependencies,
  };
  const app = loadAppFunctions(
    ["reloadMergedConfig", "persist", "persistLatest", "applyRouteResult", "withLatestRevision",
      "saveRoute", "setRouteEnabled", "reorderedProfiles", "reorderRoute", ...functions],
    dependencies,
  );
  const of = (command) => calls.filter((call) => call.command === command);
  return { app, calls, notices, events, submittedDrafts, of };
}

test("a stale route toggle reloads the latest revision and retries once", async () => {
  const latest = appConfig({ settingsRevision: 5 });
  const h = appHarness({
    respond(command, args) {
      if (command === "load_codey_config") return { config: latest };
      if (args.expectedRevision !== 5) throw new Error(ROUTE_CONFLICT);
      return { config: appConfig({ settingsRevision: 6, profiles: [profile({ enabled: false })] }), modelState: {} };
    },
  });
  assert.equal(await h.app.setRouteEnabled("route-a", false), true);
  assert.deepEqual(h.calls.map((call) => [call.command, call.args?.expectedRevision]), [
    ["set_route_enabled", 1],
    ["load_codey_config", undefined],
    ["set_route_enabled", 5],
  ]);
  assert.deepEqual(h.notices, [{ tone: "success", text: "线路「[主] 线路 A」已停用" }]);
  // 广播的是公开摘要，线路与通知渠道不随事件外泄。
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, "codey:config-changed");
  assert.deepEqual(h.events[0].detail, { config: publicConfigSummary(appConfig({ settingsRevision: 6 })) });
  assert.equal("profiles" in h.events[0].detail.config, false);
  assert.equal("webhook" in h.events[0].detail.config, false);
});

test("a route toggle that keeps conflicting stops after one retry with a clear message", async () => {
  const h = appHarness({
    respond(command) {
      if (command === "load_codey_config") return { config: appConfig({ settingsRevision: 5 }) };
      throw new Error(ROUTE_CONFLICT);
    },
  });
  assert.equal(await h.app.setRouteEnabled("route-a", false), false);
  assert.equal(h.of("set_route_enabled").length, 2);
  assert.equal(h.of("load_codey_config").length, 1);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].tone, "error");
  assert.match(h.notices[0].text, /已自动读取最新配置并重试一次/);
  assert.deepEqual(h.events, []);
});

// 模型写操作与线路操作共用同一套乐观并发：提交时带上所依据的修订号，冲突后用重载得到的修订号重试。
const officialRoute = profile({ id: "official-a", name: "官方甲", shortName: "官", authMode: "officialAccount" });
const modelWriteHarness = (respond) => appHarness({
  config: appConfig({ settingsRevision: 3, profiles: [profile(), officialRoute] }),
  respond,
  functions: ["setRouteDefaultModel", "saveOfficialRouteSettings"],
  dependencies: {
    modelState: { officialModelIds: ["gpt-5.6-sol"] },
    enabledModelsForRoute: () => ["gpt-5.6-sol", "provider-model"],
    includesModelId: (models, model) => models.includes(model),
    handleOfficialAccountsChanged() {},
    customContextRestoredNote: () => "",
  },
});
const modelWrites = [
  ["save_default_model", (app) => app.setRouteDefaultModel("route-a", "provider-model"), "已将全局默认模型设为「[主] 线路 A / provider-model」"],
  ["save_official_route_models", (app) => app.saveOfficialRouteSettings("official-a", ["gpt-5.6-sol"], true, true, undefined),
    "官方账号设置已保存，模型与额度展示已更新"],
];

for (const [command, run, savedText] of modelWrites) {
  test(`${command} carries the revision it was based on`, async () => {
    const h = modelWriteHarness((invoked, args) => {
      assert.equal(invoked, command);
      return { config: appConfig({ settingsRevision: 4, profiles: [profile(), officialRoute] }), modelState: {} };
    });
    await run(h.app);
    assert.deepEqual(h.calls.map((call) => [call.command, call.args.expectedRevision]), [[command, 3]]);
    assert.deepEqual(h.notices, [{ tone: "success", text: savedText }]);
    assert.deepEqual(h.events.map((event) => event.detail.config.settingsRevision), [4]);
  });

  test(`a stale ${command} reloads the latest revision and resubmits the same change once`, async () => {
    const latest = appConfig({ settingsRevision: 8, profiles: [profile(), officialRoute] });
    const h = modelWriteHarness((invoked, args) => {
      if (invoked === "load_codey_config") return { config: latest };
      if (args.expectedRevision !== 8) throw new Error(ROUTE_CONFLICT);
      return { config: { ...latest, settingsRevision: 9 }, modelState: {} };
    });
    await run(h.app);
    assert.deepEqual(h.calls.map((call) => [call.command, call.args?.expectedRevision]), [
      [command, 3],
      ["load_codey_config", undefined],
      [command, 8],
    ]);
    const [first, , retried] = h.calls;
    assert.deepEqual({ ...retried.args, expectedRevision: 3 }, first.args, "only the revision changes on the retry");
    assert.deepEqual(h.notices, [{ tone: "success", text: savedText }]);
  });

  test(`a ${command} that keeps conflicting stops after one retry`, async () => {
    const h = modelWriteHarness((invoked) => {
      if (invoked === "load_codey_config") return { config: appConfig({ settingsRevision: 8, profiles: [profile(), officialRoute] }) };
      throw new Error(ROUTE_CONFLICT);
    });
    await run(h.app);
    assert.equal(h.of(command).length, 2);
    assert.equal(h.of("load_codey_config").length, 1);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].tone, "error");
    assert.match(h.notices[0].text, /已自动读取最新配置并重试一次/);
    assert.deepEqual(h.events, []);
  });
}

test("a conflicting route save is rebuilt on top of the reloaded config", async () => {
  const other = profile({ id: "route-b", name: "线路 B", shortName: "备" });
  // 期间另一处操作新增了线路 B，并把修订号推进到 7。
  const latest = appConfig({ settingsRevision: 7, profiles: [profile(), other] });
  const edited = profile({ name: "", shortName: "新" });
  const h = appHarness({
    respond(command, args) {
      if (command === "load_codey_config") return { config: latest };
      if (args.config.settingsRevision !== 7) throw new Error(SAVE_CONFLICT);
      return { config: { ...args.config, settingsRevision: 8 } };
    },
  });
  assert.equal(await h.app.saveRoute(edited), true);
  const saves = h.of("save_codey_config");
  assert.equal(saves.length, 2);
  assert.equal(saves[0].args.config.settingsRevision, 1);
  assert.deepEqual(saves[0].args.config.profiles, [edited]);
  assert.equal(saves[1].args.config.settingsRevision, 7);
  assert.deepEqual(saves[1].args.config.profiles, [edited, other], "the concurrent route survives the retry");
  // 重试的基准是重载合并后的草稿，保存期间的后续编辑才能正确保留。
  assert.deepEqual(h.submittedDrafts, [latest]);
  // 线路名留空时提示回退到短名称，不再出现空的「」。
  assert.deepEqual(h.notices, [{ tone: "success", text: "线路「新」已保存，模型选择器已刷新" }]);
  assert.deepEqual(h.events.map((event) => event.detail.config.settingsRevision), [8]);
});

test("a reorder retried after a conflict refuses to guess when the route is gone", async () => {
  const second = profile({ id: "route-b", shortName: "备" });
  const h = appHarness({
    config: appConfig({ profiles: [profile(), second] }),
    respond(command) {
      if (command === "load_codey_config") return { config: appConfig({ settingsRevision: 3, profiles: [profile()] }) };
      throw new Error(SAVE_CONFLICT);
    },
  });
  await h.app.reorderRoute("route-b", "route-a");
  assert.equal(h.of("save_codey_config").length, 1, "nothing is saved for a list that no longer matches");
  assert.deepEqual(h.notices, [{ tone: "error", text: "线路列表已变化，请重新调整顺序" }]);
});

test("reopening the settings window reloads and merges the saved config", async () => {
  assert.ok(reopenEffect, "App must refresh the config when the overlay becomes active again");
  const overlayWasActiveRef = { current: true };
  const persistedConfigRef = { current: appConfig() };
  const notices = [];
  let reloads = 0;
  let reloadResult = async () => appConfig({ settingsRevision: 2 });
  const render = (overlayActive) => new Function(
    "overlayWasActiveRef", "overlayActive", "persistedConfigRef", "reloadMergedConfig", "setNotice", "errorText",
    `return (${transpile(`(${reopenEffect});`).trim().replace(/;$/, "")});`,
  )(
    overlayWasActiveRef, overlayActive, persistedConfigRef,
    () => { reloads += 1; return reloadResult(); },
    (notice) => notices.push(notice), (error) => error.message,
  )();
  render(true);
  assert.equal(reloads, 0, "the first mount is covered by the initial load");
  render(false);
  assert.equal(reloads, 0);
  render(true);
  assert.equal(reloads, 1);
  render(true);
  assert.equal(reloads, 1, "staying open does not reload again");

  render(false);
  reloadResult = async () => { throw new Error("bridge offline"); };
  render(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reloads, 2);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].tone, "error");
  assert.match(notices[0].text, /未能读取最新设置：bridge offline/);

  // 初次加载尚未完成时由加载流程负责，重开不抢先读取。
  render(false);
  persistedConfigRef.current = null;
  render(true);
  assert.equal(reloads, 2);
});

test("every config-changed broadcast from the console sends the public summary", () => {
  const dispatches = appSource.match(/new CustomEvent\("codey:config-changed",[\s\S]*?\}\)/g) ?? [];
  assert.equal(dispatches.length, 2, "the save path and the route path each broadcast once");
  for (const dispatch of dispatches) {
    assert.match(dispatch, /detail: \{ config: publicConfigSummary\(result\.config\) \}/);
  }
  assert.doesNotMatch(appSource, /detail: \{ config: result\.config \}/);
});

test("every revision-guarded write goes through the conflict retry", () => {
  for (const command of [
    "set_route_enabled", "reorder_route_models", "delete_route", "fetch_route_models",
    "save_official_route_models", "save_default_model",
  ]) {
    assert.match(
      appSource,
      new RegExp(`withLatestRevision\\([\\s\\S]*?"${command}",[\\s\\S]*?expectedRevision: latest\\.settingsRevision`),
      command,
    );
  }
  // 不再有按渲染时的旧修订号直接提交的写操作，也没有绕过修订号的写操作。
  assert.doesNotMatch(appSource, /expectedRevision: (?:config|savedConfig)\.settingsRevision/);
  assert.doesNotMatch(appSource, /withLatestRevision\(\w+, \(\) =>/, "every retried write must use the revision it is given");
  // 模型弹窗的保存由钩子提交，App 只负责把重试外壳交给它。
  assert.match(appSource, /withRevisionRetry: config \? \(run\) => withLatestRevision\(config, run\) : undefined/);
  assert.doesNotMatch(appSource, /await persist\(/, "draft saves must use persistLatest");
});
