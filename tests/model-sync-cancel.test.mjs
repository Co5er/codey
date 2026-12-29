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

test("saving the model selection goes through the caller's revision retry", async () => {
  let attempts = 0;
  const wrapped = [];
  const h = modelSelectionHarness({
    config: {
      activeProfileId: "route-a", localRouterEnabled: true,
      profiles: [{ id: "route-a", name: "线路 A", shortName: "主", authMode: "apiKey", enabled: true }],
    },
    respond() {
      attempts += 1;
      if (attempts === 1) throw new Error("Codey 设置在保存模型期间已更新，请重新载入后再操作");
      return { config: { settingsRevision: 3 }, modelState: emptyState };
    },
    hook: {
      withRevisionRetry: (run) => {
        wrapped.push(run);
        return retryOnRevisionConflict(null, () => run(), async () => null);
      },
    },
  });
  h.render().openModelPicker({ ...emptyState, thirdPartyModels: ["m1"], upstreamModels: ["m1"] }, "", "route-a");
  await h.render().saveModelSelection();
  assert.equal(wrapped.length, 1);
  assert.deepEqual(h.calls.map((call) => call.command), ["save_selected_models", "save_selected_models"]);
  assert.deepEqual(h.calls[1].args, h.calls[0].args, "the retry resubmits the same selection");
  assert.equal(h.render().modelPickerVisible, false);
  assert.equal(h.notices.at(-1).tone, "success");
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
  const requests = [], notices = [], adopted = [];
  const state = { busy: null };
  const app = loadAppFunctions(
    ["thirdPartyRouteModelState", "applyRouteResult", "withLatestRevision", "settleAbandonedSync", "fetchRouteModels"],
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
      awaitModelPickerLoad: hook.awaitModelPickerLoad,
      applyCommandResult: (result) => { adopted.push(result.config); return true; },
      adoptRouteConfig: (incoming) => ({ config: incoming, dirty: false }),
      publicConfigSummary: (value) => ({ settingsRevision: value.settingsRevision }),
      window: { dispatchEvent() {} },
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
  return { app, route, picker, requests, notices, adopted, state, synced };
}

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
