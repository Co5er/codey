import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

import { flushMicrotasks } from "./helpers/flush.mjs";
import { autoStubModule, collectElements, createModuleGraph, elementProps, elementType, textContent } from "./helpers/jsx-tree.mjs";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const { retryOnRevisionConflict } = await loadTypeScriptModule(new URL("../src/settingsRevision.ts", import.meta.url));
const modelRoutes = await loadTypeScriptModule(new URL("../src/modelRoutes.ts", import.meta.url));
const modelIds = await loadTypeScriptModule(new URL("../src/modelIds.ts", import.meta.url));

const deferred = () => Promise.withResolvers();

// 钩子的会话号与放弃通知保存在 ref 里，这里的 hook 槽位在多次渲染间保持不变。
function modelSelectionHarness(options = {}) {
  const cells = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const cell = cells[cursor++] ??= { value: typeof initial === "function" ? initial() : initial };
      return [cell.value, (next) => { cell.value = typeof next === "function" ? next(cell.value) : next; }];
    },
    useRef(initial) { return cells[cursor++] ??= { current: initial }; },
    useCallback: (callback) => callback,
    useMemo: (factory) => factory(),
  };
  const calls = [];
  const graph = createModuleGraph(new URL("../src/useModelSelection.ts", import.meta.url), {
    stubs: {
      react,
      "./api": { invoke: async (command, args) => { calls.push({ command, args }); return options.respond(command, args); } },
    },
  });
  const notices = [];
  const render = () => {
    cursor = 0;
    return graph.exports.useModelSelection({
      config: options.config ?? null,
      currentProvider: null,
      officialAccountAvailable: false,
      runOperation: async (_name, action) => action(),
      applyConfigResult: () => true,
      setNotice: (notice) => notices.push(notice),
      ...options.hook,
    });
  };
  return { render, calls, notices };
}

const emptyState = { officialModels: [], officialModelIds: [], thirdPartyModels: [], manualThirdPartyModels: [], upstreamModels: [], defaultModel: "" };

test("closing the picker while models are loading abandons that load", async () => {
  const h = modelSelectionHarness();
  const request = deferred();
  const session = h.render().beginModelPickerLoad("route-a");
  assert.equal(h.render().modelPickerLoading, true);
  const waiting = h.render().awaitModelPickerLoad(session, request.promise);

  h.render().setModelPickerVisible(false);
  assert.equal(await waiting, null, "the operation can finish without the upstream response");
  assert.equal(h.render().modelPickerVisible, false);
  assert.equal(h.render().modelPickerLoading, false);

  // 迟到的结果按会话号丢弃，不会重新打开弹窗。
  request.resolve({ models: ["late"] });
  await flushMicrotasks();
  assert.equal(h.render().completeModelPickerLoad(session, { ...emptyState, thirdPartyModels: ["late"] }), false);
  assert.equal(h.render().modelPickerVisible, false);
});

test("a load that finishes normally is delivered to the picker", async () => {
  const h = modelSelectionHarness();
  const request = deferred();
  const session = h.render().beginModelPickerLoad("route-a");
  const waiting = h.render().awaitModelPickerLoad(session, request.promise);
  request.resolve("models");
  assert.deepEqual(await waiting, { value: "models" });
  assert.equal(h.render().completeModelPickerLoad(session, { ...emptyState, thirdPartyModels: ["m1"] }, "", "route-a"), true);
  assert.equal(h.render().modelPickerLoading, false);
  assert.equal(h.render().modelPickerVisible, true);
  assert.deepEqual([...h.render().draftModelSet], ["m1"]);

  // 弹窗在完成之后再关闭，不会被当成放弃了一次仍在进行的加载。
  h.render().setModelPickerVisible(false);
  assert.equal(await h.render().awaitModelPickerLoad(session, Promise.resolve("stale")), null);
});

test("a newer load supersedes the one still waiting, and upstream failures still surface", async () => {
  const h = modelSelectionHarness();
  const first = h.render().beginModelPickerLoad("route-a");
  const firstWait = h.render().awaitModelPickerLoad(first, deferred().promise);
  const second = h.render().beginModelPickerLoad("route-b");
  assert.equal(await firstWait, null);
  assert.equal(h.render().modelPickerLoading, true, "the newer load is still waiting");

  const failing = deferred();
  const secondWait = h.render().awaitModelPickerLoad(second, failing.promise);
  failing.reject(new Error("upstream timeout"));
  await assert.rejects(secondWait, /upstream timeout/);
});

const savingConfig = (settingsRevision) => ({
  settingsRevision, activeProfileId: "route-a", localRouterEnabled: true,
  profiles: [{ id: "route-a", name: "线路 A", shortName: "主", authMode: "apiKey", enabled: true }],
});

test("saving the model selection goes through the caller's revision retry", async () => {
  const wrapped = [];
  const h = modelSelectionHarness({
    config: savingConfig(4),
    // 后端按修订号拒绝基于旧配置的保存；这里只有重载得到的修订号才会被接受。
    respond(_command, args) {
      if (args.expectedRevision !== 7) throw new Error("Codey 设置已被其他操作更新，请重新载入后再操作线路");
      return { config: { settingsRevision: 8 }, modelState: emptyState };
    },
    hook: {
      withRevisionRetry: (run) => {
        wrapped.push(run);
        return retryOnRevisionConflict(savingConfig(4), run, async () => savingConfig(7));
      },
    },
  });
  h.render().openModelPicker({ ...emptyState, thirdPartyModels: ["m1"], upstreamModels: ["m1"] }, "", "route-a");
  await h.render().saveModelSelection();
  assert.equal(wrapped.length, 1);
  assert.deepEqual(h.calls.map((call) => [call.command, call.args.expectedRevision]), [
    ["save_selected_models", 4],
    ["save_selected_models", 7],
  ]);
  assert.deepEqual({ ...h.calls[1].args, expectedRevision: 4 }, h.calls[0].args, "the retry resubmits the same selection");
  assert.equal(h.render().modelPickerVisible, false);
  assert.equal(h.notices.at(-1).tone, "success");
});

test("a model save without a retry wrapper still submits the revision of the loaded config", async () => {
  const h = modelSelectionHarness({
    config: savingConfig(11),
    respond: () => ({ config: { settingsRevision: 12 }, modelState: emptyState }),
  });
  h.render().openModelPicker({ ...emptyState, thirdPartyModels: ["m1"], upstreamModels: ["m1"] }, "", "route-a");
  await h.render().saveModelSelection();
  assert.deepEqual(h.calls.map((call) => [call.command, call.args.expectedRevision]), [["save_selected_models", 11]]);
});

test("a model save before the config has loaded fails loudly instead of skipping the revision check", async () => {
  const h = modelSelectionHarness({ respond: () => assert.fail("nothing may be submitted without a revision") });
  h.render().openModelPicker({ ...emptyState, thirdPartyModels: ["m1"], upstreamModels: ["m1"] });
  await assert.rejects(h.render().saveModelSelection(), /设置尚未加载/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.render().modelPickerVisible, true);
});

test("discarding a load closes the picker only while it still waits for that load", () => {
  const h = modelSelectionHarness();
  const first = h.render().beginModelPickerLoad("route-a");
  const second = h.render().beginModelPickerLoad("route-b");
  // 已被新的加载取代：旧会话不能关掉正在等待的弹窗。
  assert.equal(h.render().discardModelPickerLoad(first), false);
  assert.equal(h.render().modelPickerVisible, true);
  assert.equal(h.render().modelPickerLoading, true);

  assert.equal(h.render().discardModelPickerLoad(second), true);
  assert.equal(h.render().modelPickerVisible, false);
  assert.equal(h.render().modelPickerLoading, false);
  // 关闭后这次加载即告结束，迟到的结果不会重新打开弹窗。
  assert.equal(h.render().discardModelPickerLoad(second), false);
  assert.equal(h.render().completeModelPickerLoad(second, { ...emptyState, thirdPartyModels: ["late"] }), false);
  assert.equal(h.render().modelPickerVisible, false);
});

const ui = autoStubModule("ui");
const picker = createModuleGraph(new URL("../src/AppDialogs.tsx", import.meta.url), {
  stubs: {
    "@tabler/icons-react": autoStubModule("icons"),
    "./components/ui": ui,
    "./components/ModelSettingsFields": autoStubModule("model settings"),
  },
});

function renderPicker(overrides) {
  picker.reset();
  const opens = [];
  const tree = picker.exports.ModelPickerDialog({
    open: true, routeConfigReadOnly: false, officialOnly: false, isBusy: false, busy: null, container: null,
    customModelInput: "", modelInputError: "", modelSyncWarning: "", autoReviewSupported: false,
    thirdPartyModelOptions: [], modelState: emptyState, draftModelSet: new Set(), draftModelContexts: {},
    draftModelUltrafast: {}, draftReasoningEfforts: {}, reasoningEffortAutoByModel: {},
    manualThirdPartyModelKeys: new Set(), onOpenChange: (open) => opens.push(open), ...overrides,
  });
  const [content] = collectElements(tree, (node) => elementType(node) === ui.DialogContent);
  const button = (label) => collectElements(tree, (node) =>
    elementType(node) === ui.Button && textContent(node) === label)[0];
  const dismissBlocked = (handler) => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    elementProps(content)[handler](event);
    return event.defaultPrevented;
  };
  return { opens, button, dismissBlocked };
}

test("the model picker can be cancelled while it waits for the upstream, but not while saving", () => {
  const waiting = renderPicker({ isBusy: true, busy: "fetch-route-models", loading: true });
  assert.equal(elementProps(waiting.button("取消")).disabled, false);
  assert.equal(waiting.dismissBlocked("onEscapeKeyDown"), false);
  assert.equal(waiting.dismissBlocked("onPointerDownOutside"), false);
  elementProps(waiting.button("取消")).onClick();
  assert.deepEqual(waiting.opens, [false]);
  // 列表还没回来，保存仍不可用。
  assert.equal(elementProps(waiting.button("保存模型声明")).disabled, true);

  const saving = renderPicker({ isBusy: true, busy: "save-models", loading: false });
  assert.equal(elementProps(saving.button("取消")).disabled, true);
  assert.equal(saving.dismissBlocked("onEscapeKeyDown"), true);
  assert.equal(saving.dismissBlocked("onPointerDownOutside"), true);

  const idle = renderPicker({});
  assert.equal(elementProps(idle.button("取消")).disabled, false);
  assert.equal(idle.dismissBlocked("onEscapeKeyDown"), false);
});

// 执行 App.tsx 中真实的同步流程，模型弹窗一侧接入真实的钩子。
const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const appTree = ts.createSourceFile("App.tsx", appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const appFunctions = new Map();
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name) appFunctions.set(node.name.text, node.getText(appTree));
  ts.forEachChild(node, visit);
})(appTree);

function loadAppFunctions(names, dependencies) {
  for (const name of names) assert.ok(appFunctions.has(name), `App.tsx must declare ${name}`);
  const code = ts.transpileModule(names.map((name) => appFunctions.get(name)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(dependencies), `${code}; return { ${names.join(", ")} };`)(
    ...Object.values(dependencies),
  );
}

function syncHarness() {
  const route = { id: "route-a", name: "线路 A", shortName: "主", authMode: "apiKey", enabled: true };
  const config = {
    settingsRevision: 1, localRouterEnabled: true, activeProfileId: route.id, profiles: [route],
    selectedModelsByProvider: { [route.id]: ["saved-model"] }, upstreamModelsByProvider: {},
    manualThirdPartyModelsByProvider: {}, defaultModel: "",
  };
  const picker = modelSelectionHarness({ config });
  const hook = picker.render();
  const requests = [], notices = [], adopted = [], events = [];
  // acceptResults 为 false 时模拟配置版本检查拒绝了过期响应。
  const state = { busy: null, acceptResults: true };
  const app = loadAppFunctions(
    ["thirdPartyRouteModelState", "savedRouteModelState", "applyRouteResult", "withLatestRevision", "settleAbandonedSync",
      "dismissStaleModelSync", "fetchRouteModels"],
    {
      ...modelRoutes, ...modelIds,
      config, modelState: emptyState,
      retryOnRevisionConflict,
      reloadMergedConfig: async () => config,
      errorText: (error) => error.message,
      invoke: (command, args) => {
        const request = { command, args, ...deferred() };
        requests.push(request);
        return request.promise;
      },
      beginModelPickerLoad: hook.beginModelPickerLoad,
      completeModelPickerLoad: (...args) => picker.render().completeModelPickerLoad(...args),
      discardModelPickerLoad: (...args) => picker.render().discardModelPickerLoad(...args),
      awaitModelPickerLoad: hook.awaitModelPickerLoad,
      applyCommandResult: (result) => {
        if (!state.acceptResults) return false;
        adopted.push(result.config);
        return true;
      },
      adoptRouteConfig: (incoming) => ({ config: incoming, dirty: false }),
      publicConfigSummary: (value) => ({ settingsRevision: value.settingsRevision }),
      window: { dispatchEvent: (event) => events.push(event) },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
      syncCurrentProvider: async () => assert.fail("local routing syncs the route itself"),
      setNotice: (notice) => notices.push(notice),
      runOperation: async (name, action) => {
        state.busy = name;
        try { await action(); } catch (error) { notices.push({ tone: "error", text: error.message }); } finally { state.busy = null; }
      },
    },
  );
  const synced = { config: { ...config, settingsRevision: 2 }, routeModelState: { ...emptyState, thirdPartyModels: ["fresh-model"] } };
  return { app, route, picker, requests, notices, adopted, events, state, synced };
}

const STALE_SYNC_NOTICE = { tone: "info", text: "设置已被其他操作更新，本次同步结果已失效，请重新同步" };

test("cancelling a model sync releases the settings window before the upstream answers", async () => {
  const h = syncHarness();
  const operation = h.app.fetchRouteModels(h.route);
  await flushMicrotasks();
  assert.equal(h.state.busy, "fetch-route-models");
  assert.equal(h.picker.render().modelPickerLoading, true);
  assert.equal(h.requests.length, 1);

  h.picker.render().setModelPickerVisible(false);
  await operation;
  assert.equal(h.state.busy, null, "nothing stays locked while the upstream is still silent");
  assert.deepEqual(h.notices, []);

  // 后端稍后仍完成了同步：接纳其配置让修订号保持一致，但不再打开弹窗或提示。
  h.requests[0].resolve(h.synced);
  await flushMicrotasks();
  assert.deepEqual(h.adopted, [h.synced.config]);
  assert.equal(h.picker.render().modelPickerVisible, false);
  assert.deepEqual(h.notices, []);
});

test("a cancelled sync that later fails stays silent", async () => {
  const h = syncHarness();
  const operation = h.app.fetchRouteModels(h.route);
  await flushMicrotasks();
  h.picker.render().setModelPickerVisible(false);
  await operation;
  h.requests[0].reject(new Error("upstream timeout"));
  await flushMicrotasks();
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.adopted, []);
  assert.equal(h.picker.render().modelPickerVisible, false);
});

test("an uninterrupted sync still fills the picker, and a failure still opens manual entry", async () => {
  const done = syncHarness();
  const finished = done.app.fetchRouteModels(done.route);
  await flushMicrotasks();
  done.requests[0].resolve(done.synced);
  await finished;
  assert.equal(done.state.busy, null);
  assert.deepEqual(done.adopted, [done.synced.config]);
  assert.equal(done.picker.render().modelPickerLoading, false);
  assert.equal(done.picker.render().modelPickerVisible, true);
  assert.deepEqual([...done.picker.render().draftModelSet], ["fresh-model"]);

  const failed = syncHarness();
  const failing = failed.app.fetchRouteModels(failed.route);
  await flushMicrotasks();
  failed.requests[0].reject(new Error("upstream timeout"));
  await failing;
  assert.equal(failed.picker.render().modelPickerVisible, true);
  assert.match(failed.picker.render().modelSyncWarning, /自动同步失败：upstream timeout/);
  assert.deepEqual([...failed.picker.render().draftModelSet], ["saved-model"]);
  assert.deepEqual(failed.notices, [{ tone: "error", text: "模型同步失败，已打开手动配置" }]);
});

test("a sync result older than the adopted config never reaches the picker", async () => {
  const h = syncHarness();
  const operation = h.app.fetchRouteModels(h.route);
  await flushMicrotasks();
  assert.equal(h.picker.render().modelPickerLoading, true);

  // 响应返回时，另一处操作已经把配置推进到更新的修订号：这份结果被配置版本检查拒绝。
  h.state.acceptResults = false;
  h.requests[0].resolve(h.synced);
  await operation;

  assert.equal(h.state.busy, null);
  assert.deepEqual(h.adopted, [], "the stale config is not adopted");
  assert.deepEqual(h.events, [], "and is not broadcast either");
  // 过期的模型列表不进入选择器：等待结束、弹窗关闭，并提示重新同步。
  assert.equal(h.picker.render().modelPickerLoading, false);
  assert.equal(h.picker.render().modelPickerVisible, false);
  assert.equal(h.picker.render().draftModelSet.has("fresh-model"), false);
  assert.deepEqual(h.notices, [STALE_SYNC_NOTICE]);
  // 这次加载已经结束，同一份结果之后也无法再填进弹窗。
  assert.equal(h.picker.render().completeModelPickerLoad(1, h.synced.routeModelState, "", h.route.id), false);
});

test("an accepted sync result still broadcasts the config and fills the picker", async () => {
  const h = syncHarness();
  const operation = h.app.fetchRouteModels(h.route);
  await flushMicrotasks();
  h.requests[0].resolve(h.synced);
  await operation;
  assert.deepEqual(h.events.map((event) => [event.type, event.detail.config]), [
    ["codey:config-changed", { settingsRevision: 2 }],
  ]);
  assert.deepEqual([...h.picker.render().draftModelSet], ["fresh-model"]);
  assert.deepEqual(h.notices, []);
});

test("a stale result stays silent once the picker has moved on, and a sync without a picker still explains itself", () => {
  const run = (session, stillWaiting) => {
    const notices = [], discarded = [];
    const { dismissStaleModelSync } = loadAppFunctions(["dismissStaleModelSync"], {
      discardModelPickerLoad: (value) => { discarded.push(value); return stillWaiting; },
      setNotice: (notice) => notices.push(notice),
    });
    dismissStaleModelSync(session);
    return { notices, discarded };
  };
  assert.deepEqual(run(3, true), { notices: [STALE_SYNC_NOTICE], discarded: [3] });
  // 弹窗已被关闭或被新的同步取代：过期结果与当前界面无关。
  assert.deepEqual(run(3, false), { notices: [], discarded: [3] });
  // 本地路由开启时的「同步当前线路」不打开弹窗，仍要说明这次结果被丢弃。
  assert.deepEqual(run(null, false), { notices: [STALE_SYNC_NOTICE], discarded: [] });
});

function providerSyncHarness({ nativeMode }) {
  const provider = { id: "primary", name: "主力线路", official: false };
  const config = {
    settingsRevision: 5, localRouterEnabled: !nativeMode, activeProfileId: "route-a",
    profiles: [{ id: "route-a", name: "线路 A", shortName: "主", authMode: "apiKey", enabled: true }],
  };
  const picker = modelSelectionHarness({ config });
  const hook = picker.render();
  const requests = [], notices = [], events = [];
  const state = { acceptResults: true };
  const app = loadAppFunctions(
    ["applyRouteResult", "settleAbandonedSync", "dismissStaleModelSync", "syncCurrentProvider"],
    {
      config, provider, dirty: false, isBusy: false, modelState: emptyState,
      isOnlyNativeRouterToggle: () => false,
      persistLatest: async () => assert.fail("nothing is pending to save"),
      savedOfficialModelState: () => emptyState,
      errorText: (error) => error.message,
      invoke: (command, args) => {
        const request = { command, args, ...deferred() };
        requests.push(request);
        return request.promise;
      },
      beginModelPickerLoad: hook.beginModelPickerLoad,
      completeModelPickerLoad: (...args) => picker.render().completeModelPickerLoad(...args),
      discardModelPickerLoad: (...args) => picker.render().discardModelPickerLoad(...args),
      awaitModelPickerLoad: hook.awaitModelPickerLoad,
      applyCommandResult: () => state.acceptResults,
      adoptRouteConfig: (incoming) => ({ config: incoming, dirty: false }),
      publicConfigSummary: (value) => ({ settingsRevision: value.settingsRevision }),
      window: { dispatchEvent: (event) => events.push(event) },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
      setNotice: (notice) => notices.push(notice),
      runOperation: async (_name, action) => {
        try { await action(); } catch (error) { notices.push({ tone: "error", text: error.message }); }
      },
    },
  );
  const synced = {
    config: { ...config, settingsRevision: 4 },
    providerStatus: { provider },
    modelState: { ...emptyState, thirdPartyModels: ["fresh-model"] },
  };
  return { app, picker, requests, notices, events, state, synced };
}

test("syncing the current provider applies the same stale-result guard in both routing modes", async () => {
  for (const nativeMode of [true, false]) {
    const stale = providerSyncHarness({ nativeMode });
    const rejected = stale.app.syncCurrentProvider();
    await flushMicrotasks();
    assert.equal(stale.requests[0].command, "sync_current_provider");
    assert.equal(stale.picker.render().modelPickerLoading, nativeMode, "only native mode waits in the picker");
    stale.state.acceptResults = false;
    stale.requests[0].resolve(stale.synced);
    await rejected;
    assert.deepEqual(stale.notices, [STALE_SYNC_NOTICE], `nativeMode=${nativeMode}`);
    assert.deepEqual(stale.events, []);
    assert.equal(stale.picker.render().modelPickerVisible, false);
    assert.equal(stale.picker.render().modelPickerLoading, false);
    assert.equal(stale.picker.render().draftModelSet.has("fresh-model"), false);

    const fresh = providerSyncHarness({ nativeMode });
    const accepted = fresh.app.syncCurrentProvider();
    await flushMicrotasks();
    fresh.requests[0].resolve(fresh.synced);
    await accepted;
    assert.equal(fresh.events.length, 1);
    assert.equal(fresh.picker.render().modelPickerVisible, nativeMode);
    assert.equal(fresh.picker.render().draftModelSet.has("fresh-model"), nativeMode);
    assert.equal(fresh.notices.length, 1);
    assert.match(fresh.notices[0].text, nativeMode ? /已同步当前线路「主力线路」/ : /已重新读取 Codex 配置/);
  }
});

test("only a pending model sync leaves the close controls enabled while busy", () => {
  assert.match(appSource, /const modelSyncPending = modelPickerLoading \|\| busy === "fetch-route-models";/);
  assert.match(appSource, /const closeLocked = isBusy && !modelSyncPending;/);
  assert.match(appSource, /className="settings-close-button"\s+disabled=\{closeLocked\}/);
  assert.match(appSource, /if \(open \|\| !isBusy \|\| modelSyncPending\) setModelPickerVisible\(open\);/);

  const run = (closeLocked) => {
    const effects = [];
    const { closeSettings } = loadAppFunctions(["discardSettings", "closeSettings"], {
      closeLocked,
      olemDraftGeneration: { current: 0 },
      discardDraft: () => effects.push("discard"),
      setModelPickerVisible: (open) => effects.push(`picker:${open}`),
      setUsageAnalysisOpen() {}, usageReturn: { current: null }, setConfirmation() {},
      onClose: () => effects.push("close"),
    });
    closeSettings();
    return effects;
  };
  assert.deepEqual(run(true), []);
  // 关闭设置窗口会同时关闭模型弹窗，也就放弃了仍在等待的同步。
  assert.deepEqual(run(false), ["discard", "picker:false", "close"]);
});
