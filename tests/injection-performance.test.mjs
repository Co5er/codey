import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { readSource } from "./helpers/read-source.mjs";

test("renderer core loads session tools after idle time or sidebar use", async () => {
  const [
    inject,
    sessionTools,
    bridge,
    petShield,
    securityShield,
    quotaDismiss,
    promptOptimize,
  ] = await Promise.all([
    readSource("public/renderer-inject.js"),
    readSource("public/codey-inject.js"),
    readSource("public/codey-bridge.js"),
    readSource("public/pet-control-shield.js"),
    readSource("public/security-warning-shield.js"),
    readSource("public/quota-notice-dismiss.js"),
    readSource("public/prompt-optimize.js"),
  ]);

  assert.match(inject, /const queryWithin = \(root, selector\)/);
  assert.match(inject, /const sessionToolsLoadPath = "\/internal\/codey\/session-tools\/load"/);
  assert.match(inject, /const sidebarSelector = \[/);
  assert.match(inject, /const loadSessionTools = \(\) =>/);
  assert.ok(
    inject.lastIndexOf("window.__codeyRendererCoreLoaded = true")
      > inject.indexOf("bootstrapObserver.observe"),
    "renderer loaded state must be committed only after bootstrap succeeds",
  );
  assert.match(
    inject,
    /armSessionToolsInteraction\(\);\s*scheduleSessionToolsIdleLoad\(\);\s*scan\(\);\s*void hydrateUpdateAvailability\(\)/,
  );
  assert.match(inject, /const backendStatusPath = "\/backend\/status"/);
  assert.doesNotMatch(inject, /showUpdateDialog|codey-update-check-status/);
  assert.match(inject, /document\.addEventListener\("pointerover", loadSessionToolsFromInteraction/);
  assert.match(inject, /document\.addEventListener\("focusin", loadSessionToolsFromInteraction/);
  assert.match(inject, /const sessionToolsIdleLoadTimeoutMs = 5_000/);
  assert.match(inject, /const scheduleSessionToolsIdleLoad = \(\) =>/);
  assert.match(
    inject,
    /window\.requestIdleCallback\(run, \{ timeout: sessionToolsIdleLoadTimeoutMs \}\)/,
  );
  assert.match(inject, /window\.setTimeout\(run, 1_000\)/);
  const rendererFocus = inject.match(/window\.addEventListener\?\.\("focus", \(\) => \{([\s\S]*?)\n  \}\);/)?.[1] ?? "";
  assert.match(inject, /const focusCooldownMs = 1_500/);
  assert.match(rendererFocus, /if \(now >= lastFocusAt && now - lastFocusAt < focusCooldownMs\) return;\s*lastFocusAt = now;/);
  assert.match(rendererFocus, /void loadSessionTools\(\);\s*scheduleScan\(\);\s*scheduleRuntimeHealthCheck\(300\);\s*scheduleAccountUsageCheck\(600\)/);
  assert.doesNotMatch(inject, /SessionToolsRunningProbe|loadSessionToolsForRunningTask|__codeyNativeTaskRunning/);
  assert.match(inject, /disarmSessionToolsInteraction\(\);\s*bootstrapObserver\?\.disconnect/);
  assert.match(inject, /bootstrapObserver\?\.disconnect\(\)/);
  assert.match(inject, /mutationDispatcher\.subscribe\(\s*handleBootstrapMutations/);
  assert.match(inject, /new MutationObserver\(handleBootstrapMutations\)/);
  assert.match(inject, /scheduleScan\(element\)/);
  assert.match(inject, /const mountedButtonIsUsable = \(button\) =>/);
  assert.match(inject, /if \(mountedButtonIsUsable\(existingButton\)\) return;/);
  assert.match(inject, /button\.nextElementSibling === button\.__codeyRailAnchor/);
  assert.doesNotMatch(inject, /const isTopChromeMountTarget = \(element\) =>/);
  assert.match(inject, /const visibleMountRect = \(element\) =>/);
  assert.doesNotMatch(inject, /querySelector\("main"\)/);
  assert.match(inject, /headerMountDirty = true/);
  assert.match(inject, /window\.__codeyRendererInvalidateHeaderMount = invalidateHeaderMount/);
  assert.doesNotMatch(inject, /new MutationObserver\(\(\) => \{[\s\S]*setTimeout\(scan,/);
  assert.doesNotMatch(inject, /characterData:\s*true/);
  assert.doesNotMatch(inject, /mutation\.type === "characterData"/);
  assert.doesNotMatch(inject, /const sidebarTitleCache = new Map\(\)/);
  assert.doesNotMatch(inject, /callBridge\("\/session\/wake-watcher"\)/);
  assert.match(sessionTools, /const sidebarTitleCache = new Map\(\)/);
  assert.match(sessionTools, /syncSidebarTitles\(root\)/);
  assert.match(sessionTools, /callBridge\("\/session\/wake-watcher"\)/);
  assert.match(sessionTools, /document\.addEventListener\("pointerdown", wakeSessionWatcher/);
  assert.match(sessionTools, /document\.addEventListener\("keydown", wakeSessionWatcherFromKey/);
  assert.doesNotMatch(sessionTools, /const mountedButtonIsUsable = \(button\) =>/);
  assert.doesNotMatch(sessionTools, /const isTopChromeMountTarget = \(element\) =>/);
  assert.doesNotMatch(sessionTools, /const mountButton = \(\) =>/);
  assert.doesNotMatch(sessionTools, /const settingsIcon = `/);
  assert.doesNotMatch(sessionTools, /querySelector\("main"\)/);
  assert.match(sessionTools, /fallbackSessionExportMaxBytes = 64 \* 1024 \* 1024/);
  assert.match(sessionTools, /exportSize > fallbackSessionExportMaxBytes/);
  assert.match(sessionTools, /watcherWakeTimer = window\.setTimeout\(\(\) => \{[\s\S]*\}, 30_000\)/);
  assert.match(sessionTools, /const completedTaskReconcileIntervalMs = 15_000/);
  assert.match(sessionTools, /const reconcileStaleCompletedTask = async \(\) =>/);
  assert.match(sessionTools, /controller\.reconcileCompletedConversation\(\{/);
  assert.match(
    sessionTools,
    /loadCodexSessionController\(\{ requireCompletionReconcile: true \}\)/,
  );
  assert.match(sessionTools, /feature === "mcpReload"/);
  assert.match(sessionTools, /window\.__codeyAppServerRequestClients/);
  assert.match(sessionTools, /sendRequest\("config\/mcpServer\/reload", \{\}\)/);
  assert.match(sessionTools, /capabilityProbes\.delete\("mcpReload"\)/);
  assert.match(bridge, /window\.__codeyAppServerRequestClients/);
  assert.match(inject, /appServerRequestClient/);
  assert.match(inject, /bootstrapReloadMcpServers/);
  assert.doesNotMatch(
    sessionTools,
    /stuckCompletion|stuckRunning|activityRevision|currentTurnRenderFingerprint|rehydrateRunningConversation|\/session\/completion-state/,
  );
  assert.doesNotMatch(sessionTools, /characterData:\s*true/);
  assert.doesNotMatch(sessionTools, /mutation\.type === "characterData"/);
  assert.match(
    sessionTools,
    /window\.setInterval\(\(\) => \{\s*void reconcileStaleCompletedTask\(\);\s*\}, completedTaskReconcileIntervalMs\)/,
  );
  assert.match(sessionTools, /window\.addEventListener\("focus", handleWindowFocus\)/);
  assert.match(sessionTools, /window\.addEventListener\("pageshow", reconcileStaleCompletedTask\)/);
  const reconcileBody = sessionTools.match(
    /const reconcileStaleCompletedTask = async \(\) => \{([\s\S]*?)\n  \};/,
  )?.[1] ?? "";
  assert.ok(reconcileBody.length > 0);
  assert.match(reconcileBody, /const candidateSessionId = sessionIdentityCandidate\(\)/);
  assert.match(reconcileBody, /const sessionId = candidateSessionId \|\| getSessionId\(\)/);
  assert.doesNotMatch(
    reconcileBody,
    /querySelector|data-turn-key|textContent|discardConversation|unsubscribe|interrupt|turn\/start/,
  );
  assert.match(sessionTools, /const visibleSessionIdentityValue = \(\) => \{/);
  assert.match(sessionTools, /candidates\.filter\(isRenderedSessionElement\)/);
  assert.match(sessionTools, /window\.__codeyRendererInvalidateHeaderMount\?\.\(root\)/);
  assert.doesNotMatch(sessionTools, /headerMountDirty/);
  assert.match(sessionTools, /const threadUpdatedAtRows = new Set\(\)/);
  assert.match(sessionTools, /window\.__codeySessionToolsInjectLoading = true/);
  assert.match(sessionTools, /if \(window\.__codeySessionToolsInjectLoading\) return/);
  assert.match(sessionTools, /const scheduleInitialScan = \(\) =>/);
  assert.match(sessionTools, /window\.requestIdleCallback\(run\)/);
  assert.match(
    sessionTools,
    /window\.__codeySessionToolsInjectLoaded = true;\s*window\.__codeySessionToolsInjectLoading = false;\s*void reconcileStaleCompletedTask\(\);\s*scheduleInitialScan\(\)/,
  );
  // 顺序要求：先复位 loading、再回收安装、最后重新抛出；允许中间有额外清理。
  assert.match(
    sessionTools,
    /catch \(error\) \{\s*window\.__codeySessionToolsInjectLoading = false;[\s\S]{0,400}?disposeInstall\?\.\(\);[\s\S]{0,400}?throw error;/,
  );
  assert.match(
    promptOptimize,
    /const bridgeCall = Promise\.resolve\(\)\.then\(\(\) => callBridge\(optimizePath, \{ text \}\)\)/,
  );
  assert.doesNotMatch(sessionTools, /addStyle\(\);\s*scan\(\)/);
  assert.doesNotMatch(sessionTools, /installThreadUpdatedTimes\(document(?:, true)?\)/);
  assert.doesNotMatch(sessionTools, /pendingScanRoots\.add\(document\.documentElement\)/);
  const addPendingScanRootBody = sessionTools.match(
    /const addPendingScanRoot = \(root\) => \{([\s\S]*?)\n  \};/,
  )?.[1] ?? "";
  assert.ok(addPendingScanRootBody.length > 0);
  assert.ok(
    addPendingScanRootBody.indexOf("__codeyRendererInvalidateHeaderMount")
      < addPendingScanRootBody.indexOf("maxPendingScanRoots"),
    "header mount invalidation must run before the pending-root budget check",
  );
  const sessionObserverFilter = sessionTools.match(
    /attributeFilter:\s*\[([\s\S]*?)\],\s*childList:\s*true/,
  )?.[1] ?? "";
  assert.match(sessionObserverFilter, /"class"/);
  assert.doesNotMatch(sessionObserverFilter, /"style"/);
  assert.doesNotMatch(
    sessionTools,
    /flushThreadUpdatedAtFetch[\s\S]*queryWithin\(document, "\[data-app-action-sidebar-thread-row\]"\)/,
  );
  const sessionObserverBody = sessionTools.match(
    /const handleSessionToolMutationsImpl = \(mutations[^)]*\) => \{([\s\S]*?)\n  \};\n  const sessionToolMutationOptions/,
  )?.[1] ?? "";
  assert.match(sessionObserverBody, /addPendingScanRoot\(threadRow\)/);
  assert.match(sessionObserverBody, /reconcileStaleCompletedTask/);
  assert.match(
    sessionObserverBody,
    /const targetContext = contextForTarget\(target\);[\s\S]*?if \(targetContext\.conversationTurn\) continue;/,
  );
  // getSessionId() reads layout; it must not run synchronously per mutation batch.
  assert.doesNotMatch(sessionObserverBody, /getSessionId\(\)/);
  assert.match(
    sessionObserverBody,
    /completionReconcileCheckTimer = window\.setTimeout\(\(\) => \{[\s\S]*?void reconcileStaleCompletedTask\(\);[\s\S]*?\}, completionReconcileMutationDelayMs\)/,
  );
  assert.match(
    sessionTools,
    /const conversationOnlyWrapper = \([\s\S]*?installMessageSelection\(root\);\s*return;/,
  );
  assert.match(sessionTools, /mutationDispatcher\.subscribe\(\s*handleSessionToolMutations/);
  assert.match(sessionTools, /new MutationObserver\(handleSessionToolMutations\)/);
  assert.match(promptOptimize, /mutationDispatcher\.subscribe\(\s*handleComposerMutations/);
  const modelWhitelist = await readSource("public/model-whitelist-inject.js");
  assert.match(modelWhitelist, /const maxKnownModelQueryClients = 8/);
  assert.match(modelWhitelist, /knownModelQueryClientAnchors\.delete\(client\)/);
  assert.match(modelWhitelist, /dispatcher\.subscribe\(handleGroupedMenuMutations/);
  assert.match(modelWhitelist, /groupedMenuObserver\.observe\(document\.body, \{/);
  assert.doesNotMatch(
    modelWhitelist,
    /groupedMenuObserver\.observe\(document\.body, \{[\s\S]*?characterData:\s*true/,
  );
  assert.match(modelWhitelist, /characterData:\s*true/);
  assert.doesNotMatch(inject, /__codeyBlockNativePetControls/);
  assert.match(petShield, /const block = \(root = document, options = \{\}\)/);
  assert.match(petShield, /if \(!enabled\) \{/);
  assert.match(bridge, /window\.__codeyMutationDispatcher = Object\.freeze/);
  assert.match(bridge, /const createShieldLifecycle = \(\{/);
  assert.doesNotMatch(bridge, /const controlsWithin = \(root, selector\) =>/);
  assert.doesNotMatch(petShield, /const controlsWithin = \(root, selector\) =>/);
  assert.match(petShield, /__codeyMutationDispatcher\?\.createShieldLifecycle/);
  assert.match(bridge, /const conversationTurnSelector = "\[data-turn-key\]"/);
  assert.match(bridge, /const isPrunedWarningTurn = \(node\) => isConversationTurn\(node\) && !isPositionedWarningSurface\(node\)/);
  assert.match(inject, /const openStateMutationOptions = \{[^}]*skipConversationTurn: true/);
  assert.match(inject, /const bootstrapMutationOptions = \{[^}]*skipConversationTurn: true/);
  assert.match(promptOptimize, /const globalComposerMutationOptions = \{[^}]*skipConversationTurn: true/);
  assert.match(modelWhitelist, /dispatcher\.subscribe\(handleGroupedMenuMutations, \{[^}]*skipConversationTurn: true/);
  for (const script of [quotaDismiss, securityShield]) {
    assert.match(script, /__codeyMutationDispatcher\.subscribe/);
    assert.match(script, /skipConversationTurn: "unlessWarningSurface"/);
    assert.match(script, /walkWarningElementsBudgeted\(\s*root,/);
    assert.match(script, /addedPositionedSurfaces\(mutation\.addedNodes\)/);
    assert.doesNotMatch(script, /child\.querySelector\??\.?\(warningSurfaceSelector\)/);
    assert.match(script, /pendingRoots\.values\(\)\.next\(\)\.value/);
    assert.doesNotMatch(script, /pendingRoots\.add\(document\.documentElement\)/);
  }
  assert.doesNotMatch(securityShield, /ultraTitlePatterns|ultraActionPatterns|isUltraAction|isUltraConfirmation/);
  assert.match(sessionTools, /const conversationTurnSelector = "\[data-turn-key\]"/);
  assert.doesNotMatch(
    sessionTools,
    /eligibleFallbackRows|eligibleFallbackSet|fallbackRows|canonicalConversationTurnSelector|modelRouting/,
  );
  assert.doesNotMatch(petShield, /new MutationObserver/);
  assert.doesNotMatch(securityShield, /new MutationObserver/);
});

test("shared bridge leaves native window.fetch untouched without wrapping overhead", async () => {
  const bridgeSource = await readSource("public/codey-bridge.js");
  const nativeResponse = {
    headers: {
      get() {
        throw new Error("unrelated response headers must not be inspected");
      },
    },
  };
  const nativePromise = Promise.resolve(nativeResponse);
  const fetchCalls = [];
  const nativeFetch = (...args) => {
    fetchCalls.push(args);
    return nativePromise;
  };
  const window = {
    clearTimeout() {},
    dispatchEvent() {},
    fetch: nativeFetch,
    setTimeout() {
      return 1;
    },
  };
  window.window = window;
  const sandbox = {
    CustomEvent: class {},
    console,
    globalThis: window,
    window,
  };
  vm.runInNewContext(bridgeSource, sandbox);
  assert.equal(window.fetch, nativeFetch);

  const result = window.fetch("https://api.example/conversation", {
    body: JSON.stringify({ message: "hello" }),
    method: "POST",
  });
  assert.equal(result, nativePromise);
  assert.equal(await result, nativeResponse);
  assert.equal(fetchCalls.length, 1);
});

test("adjacent selected turns render as one continuous outline", async () => {
  const source = await readSource("public/codey-inject.js");
  assert.match(
    source,
    /\.\$\{selectedClass\}::before \{[^}]*border: 3px solid #7c8cff;/s,
  );
  assert.match(
    source,
    /data-codey-selected-previous="true"[^}]*border-top: 0;/s,
  );
  assert.match(
    source,
    /data-codey-selected-next="true"[^}]*border-bottom: 0;/s,
  );
  assert.doesNotMatch(source, /outline-offset:\s*12px/);
});

test("selection changes resynchronize adjacent-turn grouping", async () => {
  const source = await readSource("public/codey-inject.js");
  assert.match(source, /const syncSelectionGroups = \(\) => \{/);
  assert.match(source, /lastSelectedRow = anchor;\s*syncMessageSelection\(sessionId\);/);
  assert.match(source, /setSelectionEdge\(row, "codeySelectedPrevious", active && selected\.has\(visible\[index - 1\]\)\)/);
  assert.match(source, /setSelectionEdge\(row, "codeySelectedNext", active && selected\.has\(visible\[index \+ 1\]\)\)/);
});

test("main-window layout, scroll and focus paths keep their bounded work contracts", async () => {
  const [stats, prompt, session] = await Promise.all([
    readSource("public/conversation-stats-inject.js"), readSource("public/prompt-optimize.js"), readSource("public/codey-inject.js"),
  ]);
  assert.doesNotMatch(stats, /layoutMutationObserver|attributeFilter:\s*\["style", "class"\]/);
  assert.match(stats, /listen\(document, "scroll", schedulePanelPosition, \{ capture: true, passive: true \}\)/);
  assert.match(stats, /const FOCUS_COOLDOWN_MS = 1_500/);
  assert.match(stats, /if \(now >= lastFocusAt && now - lastFocusAt < FOCUS_COOLDOWN_MS\) return;\s*lastFocusAt = now;\s*wake\(FOCUS_STAGGER_MS\)/);
  assert.doesNotMatch(prompt, /\.innerText\b(?!\s*=(?!=))/);
  assert.match(prompt, /const scrollListenerOptions = \{ capture: true, passive: true \}/);
  for (const method of ["addEventListener", "removeEventListener"]) {
    assert.ok(prompt.includes(`window.${method}?.("scroll", handleScrollReposition, scrollListenerOptions)`));
  }
  assert.match(session, /if \(isTurnInternalMutation\(mutation, turnTargetCache\)\) continue;\s*relevantMutations\.push/);
  assert.match(session, /selectionSyncFrame = window\.requestAnimationFrame\([\s\S]*?syncMessageSelection\(\)/);
  assert.match(session, /findActiveDictationSubmitButton\(focusTarget\)/);
  assert.doesNotMatch(session, /collectMatchingElements\("button\[aria-label\]/);
  assert.match(session, /const focusCooldownMs = 1_500/);
  assert.match(session, /now >= lastFocusAt && now - lastFocusAt < focusCooldownMs\) return/);
  assert.match(session, /\[100, wakeSessionWatcher\], \[400, refreshThreadUpdatedTimesOnReturn\], \[500, reconcileStaleCompletedTask\]/);
});

test("adjacent message rows are collected from live sibling collections", async () => {
  const source = await readSource("public/codey-inject.js");
  const start = source.indexOf("  const adjacentMessageSelectionRows = (root) => {");
  const end = source.indexOf("\n  };\n", start) + "\n  };\n".length;
  assert.ok(start >= 0 && end > start);
  const { FakeElementCore, useLiveChildren } = await import("./helpers/fake-element.mjs");
  const parent = new FakeElementCore("div");
  const rows = Array.from({ length: 25 }, (_, index) => {
    const row = parent.appendChild(new FakeElementCore("div"));
    row.dataset.row = String(index);
    return row;
  });
  useLiveChildren(parent);
  const context = {
    HTMLElement: FakeElementCore,
    hasCanonicalTurnAncestor: () => false,
    isRenderedSessionElement: () => true,
    maxAdjacentMessageSelectionRows: 9,
    messageSelectionRowsWithin: (element) => [element],
  };
  vm.runInNewContext(`${source.slice(start, end)}; this.adjacent = adjacentMessageSelectionRows;`, context);

  const collected = context.adjacent(rows[12]);

  assert.deepEqual(
    Array.from(collected, (row) => Number(row.dataset.row)).sort((a, b) => a - b),
    rows.slice(3, 22).map((row) => Number(row.dataset.row)),
  );
});

async function createInjectionRuntime() {
  const { FakeElementCore } = await import("./helpers/fake-element.mjs");
  class FakeHTMLElement extends FakeElementCore {}
  const documentElement = new FakeHTMLElement("html", { connected: true });
  const rootObserveCalls = [];
  let deliver;
  class RecordingMutationObserver {
    constructor(callback) {
      this.callback = callback;
    }

    disconnect() {}

    observe(target, options) {
      if (target === documentElement) {
        deliver = this.callback;
        rootObserveCalls.push(options);
      }
    }
  }
  const document = {
    body: documentElement.appendChild(new FakeHTMLElement("body")),
    documentElement,
    head: documentElement.appendChild(new FakeHTMLElement("head")),
    visibilityState: "visible",
    addEventListener() {},
    createElement: (tag) => new FakeHTMLElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener() {},
  };
  const window = {
    addEventListener() {},
    clearInterval() {},
    clearTimeout() {},
    dispatchEvent() {},
    getComputedStyle: () => ({ display: "flex", visibility: "visible" }),
    localStorage: { getItem: () => null, key: () => null, length: 0, setItem() {} },
    removeEventListener() {},
    setInterval: () => 1,
    setTimeout: () => 1,
  };
  window.window = window;
  const context = vm.createContext({
    clearInterval() {},
    clearTimeout() {},
    console,
    CustomEvent: class {},
    document,
    Element: FakeHTMLElement,
    HTMLElement: FakeHTMLElement,
    location: { pathname: "/", search: "" },
    MutationObserver: RecordingMutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    setInterval: () => 1,
    setTimeout: () => 1,
    URLSearchParams,
    window,
  });
  vm.runInContext(await readSource("public/codey-bridge.js"), context);
  vm.runInContext(await readSource("public/renderer-inject.js"), context);
  return { context, document, window, rootObserveCalls, emit: (records) => deliver(records) };
}

test("warning scripts can be installed after an absent or incomplete shared runtime", async () => {
  const { context, window } = await createInjectionRuntime();
  const complete = window.__codeySharedRuntime;
  for (const [name, marker] of [
    ["quota-notice-dismiss", "__codeyQuotaNoticeDismissInstalled"],
    ["security-warning-shield", "__codeySecurityWarningShieldInstalled"],
  ]) {
    const script = await readSource(`public/${name}.js`);
    for (const partial of [undefined, { ...complete, walkWarningElementsBudgeted: undefined }]) {
      window.__codeySharedRuntime = partial;
      vm.runInContext(script, context);
      assert.equal(window[marker], undefined);
    }
    window.__codeySharedRuntime = complete;
    vm.runInContext(script, context);
    assert.equal(window[marker], true);
  }
});

test("renderer syncs pre-opened controls on turn and session mounts and skips turn-internal streaming deliveries", async () => {
  const { document, window, emit } = await createInjectionRuntime();
  const change = (target, node) => ({ type: "childList", target, addedNodes: [node], removedNodes: [] });
  for (const phase of ["bootstrap", "openState"]) {
    if (phase === "openState") {
      window.__codeySessionToolsInjectLoaded = true;
      assert.equal(await window.__codeyLoadSessionTools(), true);
    }
    const thread = document.body.appendChild(document.createElement("section"));
    const turn = thread.appendChild(document.createElement("article"));
    turn.setAttribute("data-turn-key", phase);
    const group = turn.appendChild(document.createElement("div"));
    group.setAttribute("class", "group");
    group.appendChild(document.createElement("button")).setAttribute("data-state", "open");
    emit([phase === "bootstrap" ? change(thread, turn) : change(document.body, thread)]);
    assert.ok(group.hasAttribute("data-codey-open-within"), phase);
    const timing = window.__codeyObserverStats[`renderer-inject.${phase}Mutations`];
    const before = timing.calls;
    const streamed = turn.appendChild(document.createElement("div"));
    streamed.setAttribute("class", "group");
    streamed.appendChild(document.createElement("button")).setAttribute("data-state", "open");
    emit([change(turn, streamed)]);
    assert.equal(timing.calls, before);
    assert.equal(streamed.hasAttribute("data-codey-open-within"), false);
  }
});

test("integrated scripts keep global mutation dispatcher free of class, style, attributeOldValue and characterData", async () => {
  const { loadInjectAppIconDataUrl } = await import("../scripts/build-output.mjs");
  const [sessionToolsSource, promptOptimizeSource] = await Promise.all([
    readSource("public/codey-inject.js"),
    readSource("public/prompt-optimize.js"),
  ]);
  const iconUrl = loadInjectAppIconDataUrl(process.cwd());
  const pngBytes = Buffer.from(iconUrl.replace(/^data:image\/png;base64,/, ""), "base64");
  assert.ok(iconUrl.startsWith("data:image/png;base64,"));
  assert.ok(pngBytes.length > 0 && pngBytes.length < 8192);
  assert.equal(pngBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  const { window, context, rootObserveCalls } = await createInjectionRuntime();
  vm.runInContext(sessionToolsSource, context);
  vm.runInContext(
    promptOptimizeSource.replace(
      'const defaultEnabled = "__CODEY_PROMPT_OPTIMIZE_ENABLED__" === "true";',
      "const defaultEnabled = true;",
    ),
    context,
  );

  const snapshot = window.__codeyMutationDispatcher.snapshot();
  assert.equal(snapshot.observerInstalled, true);
  assert.equal(snapshot.attributeOldValue, false);
  assert.ok(Array.isArray(snapshot.attributeFilter));
  assert.equal(snapshot.attributeFilter.includes("class"), false);
  assert.equal(snapshot.attributeFilter.includes("style"), false);
  assert.ok(rootObserveCalls.length > 0);
  assert.equal(
    rootObserveCalls.some((options) => options.characterData === true),
    false,
  );
  assert.equal(
    rootObserveCalls.some((options) => options.attributeOldValue === true),
    false,
  );
  window.__codeySessionToolsInstall?.dispose?.();
});
