(() => {
  if (window.__codeySecurityWarningShieldInstalled) return;

  const configEventName = "codey:config-changed";
  const injectionStatusId = "security-warning-shield";
  const injectionStatusChangedEvent = "codey-injection-status-changed";
  const dismissedAttribute = "data-codey-security-warning-dismissed";
  const sessionActionPatterns = [
    /^dismiss full access warning for this session$/i,
    /^在此会话中关闭完整访问权限警告$/,
    /^關閉此工作階段的完整存取權限警告$/,
  ];
  const persistentActionPatterns = [
    /^don['’]t show again$/i,
    /^(?:不再显示|不要再顯示)$/,
  ];
  const actionPatterns = [
    ...sessionActionPatterns,
    ...persistentActionPatterns,
  ];
  const ultraTitlePatterns = [
    /\buse ultra with full access\?/i,
    /是否启用\s*ultra\s*搭配完整访问权限[?？]?/i,
    /要搭配完整存取權限使用\s*ultra\s*嗎[?？]?/i,
  ];
  const titlePatterns = [
    /\bfull access is on\b/i,
    /完整(?:访问权限已开启|存取權限已開啟)/,
    ...ultraTitlePatterns,
  ];
  const ultraActionPatterns = [
    /^use full access$/i,
    /^使用完整(?:访问权限|存取權限)$/,
  ];
  const riskPatterns = [
    /without your approval/i,
    /risk of data loss/i,
    /with ultra and full access on\b/i,
    /without asking/i,
    /(?:无需|未经)你的?批准|無須你的核准/,
    /数据丢失|資料遺失/,
    /(?:开启|啟用|開啟)\s*ultra\s*和完整(?:访问权限后|存取權限(?:時|後))/i,
  ];
  const {
    addedPositionedSurfaces, createElementContinuation: createContinuation,
    hasElementContinuation: hasContinuation, isPrunedWarningTurn,
    positionedSurfaceSelector, walkWarningElementsBudgeted, warningBoundaryInTurn, warningScanContains,
  } = window.__codeySharedRuntime || {};
  if (typeof positionedSurfaceSelector !== "string" || ![addedPositionedSurfaces, createContinuation, hasContinuation,
    isPrunedWarningTurn, walkWarningElementsBudgeted, warningBoundaryInTurn, warningScanContains,
  ].every((helper) => typeof helper === "function")) return;
  const warningSurfaceSelector = [
    positionedSurfaceSelector,
    ".ProseMirror",
    "[contenteditable='true']",
    "[role='textbox']",
    "[data-app-action-sidebar-section]",
    "[data-app-action-sidebar-thread-row]",
    "[data-app-action-sidebar-project-row]",
  ].join(", ");
  let enabled = false;
  let scanTimer = 0;
  let unsubscribeMutations = null;

  const publishInjectionStatus = () => {
    const status = enabled ? "effective" : "inactive";
    const detail = enabled
      ? "安全提示屏蔽已启用"
      : "控制器已就绪，当前屏蔽策略关闭";
    window.__codeySharedRuntime?.publishInjectionStatus?.(injectionStatusId, status, detail);
  };

  // innerText forces a layout flush. Read visible text and accessible labels
  // directly so icon-only controls remain layout-free as well.
  const normalizedValue = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const normalizedText = (element) => normalizedValue(element?.textContent);
  const normalizedControlLabels = (control) => [
    control?.getAttribute?.("aria-label"),
    control?.textContent,
  ].map(normalizedValue).filter(Boolean);
  const matchesAny = (value, patterns) => patterns.some((pattern) => pattern.test(value));

  const hasWarningControl = (root) => (
    [...(root.querySelectorAll?.("button, [role=button]") || [])]
      .some((control) => normalizedControlLabels(control).some((label) => (
        matchesAny(label, actionPatterns)
        || matchesAny(label, ultraActionPatterns)
      )))
  );

  const hasMountedWarning = (root) => (
    matchesAny(normalizedText(root), titlePatterns)
    || hasWarningControl(root)
  );

  const warningContainerFor = (control) => {
    if (isPrunedWarningTurn(warningBoundaryInTurn(control))) return null;
    let candidate = control?.parentElement || null;
    for (let depth = 0; candidate && depth < 8; depth += 1) {
      if (candidate === document.body || candidate === document.documentElement) break;
      if (isPrunedWarningTurn(candidate)) break;
      const text = normalizedText(candidate);
      if (matchesAny(text, titlePatterns) && matchesAny(text, riskPatterns)) {
        return candidate;
      }
      candidate = candidate.parentElement;
    }
    return null;
  };

  const controlsWithin = (
    root,
    { continuation = null, remaining = null } = {},
  ) => {
    const controls = [];
    const traversal = walkWarningElementsBudgeted(
      root,
      (element) => {
        if (element.matches?.("button, [role=button]")) controls.push(element);
      },
      { continuation, remaining },
    );
    scannedElements += traversal.visited;
    childExpansions += traversal.childExpansions;
    scanCount += 1;
    return {
      continuation: traversal.continuation,
      controls,
      visited: traversal.visited,
    };
  };

  let scheduleScan = () => {};
  let addPendingRoot = () => {};

  const findSessionControlInContainer = (container) => {
    const stack = [...(container?.children || [])];
    let visited = 0;
    while (stack.length && visited < 32) {
      const element = stack.shift();
      if (!(element instanceof Element)) continue;
      if (isPrunedWarningTurn(element)) continue;
      visited += 1;
      if (
        !element.disabled
        && element.getAttribute?.(dismissedAttribute) !== "true"
        && element.matches?.("button, [role=button]")
        && normalizedControlLabels(element).some((label) => matchesAny(label, sessionActionPatterns))
      ) {
        return element;
      }
      if (element.children?.length) {
        stack.push(...element.children);
      }
    }
    return null;
  };

  const dismissWarnings = (root = document, controls = null) => {
    if (!enabled) return 0;
    const traversal = controls
      ? { controls }
      : controlsWithin(root);
    let dismissed = 0;
    for (const control of traversal.controls) {
      if (control.disabled || control.getAttribute?.(dismissedAttribute) === "true") {
        continue;
      }
      const labels = normalizedControlLabels(control);
      const isGeneralAction = labels.some((label) => matchesAny(label, actionPatterns));
      const isUltraAction = labels.some((label) => matchesAny(label, ultraActionPatterns));
      if (!isGeneralAction && !isUltraAction) continue;
      const container = warningContainerFor(control);
      if (!container || container.getAttribute?.(dismissedAttribute) === "true") continue;
      const isUltraConfirmation = matchesAny(normalizedText(container), ultraTitlePatterns);
      if (isUltraConfirmation && !isUltraAction) continue;
      if (!isUltraConfirmation && !isGeneralAction) continue;
      const targetControl = !isUltraConfirmation
        && !labels.some((label) => matchesAny(label, sessionActionPatterns))
        ? (findSessionControlInContainer(container) || control)
        : control;
      control.setAttribute?.(dismissedAttribute, "true");
      targetControl.setAttribute?.(dismissedAttribute, "true");
      container.setAttribute?.(dismissedAttribute, "true");
      targetControl.click?.();
      if (isUltraConfirmation) container.remove?.();
      if (container.isConnected !== false) {
        container.style?.setProperty?.("display", "none", "important");
      }
      dismissed += 1;
    }
    if (!controls && hasContinuation(traversal.continuation)) {
      pendingRootStates.set(root, traversal.continuation);
      addPendingRoot(root);
      scheduleScan();
    }
    return dismissed;
  };

  const setEnabled = (next) => {
    const wasEnabled = enabled;
    enabled = next === true;
    if (!enabled) {
      if (scanTimer) {
        window.clearTimeout?.(scanTimer);
        scanTimer = 0;
      }
      pendingRoots.clear();
      unsubscribeMutations?.();
      unsubscribeMutations = null;
    } else if (!wasEnabled) {
      ensureObserver();
      addPendingRoot(document.documentElement);
      scheduleScan();
    }
    publishInjectionStatus();
    return enabled;
  };

  const refreshConfig = async () => {
    if (typeof window.__codexSessionDeleteBridge !== "function") {
      return setEnabled(false);
    }
    try {
      const config = await window.__codexSessionDeleteBridge("/settings/get", {});
      return setEnabled(config?.hideFullAccessWarning === true);
    } catch {
      return setEnabled(false);
    }
  };

  const pendingRoots = new Set();
  const pendingRootStates = new WeakMap();
  const pendingRootLimit = 32;
  const batchElementLimit = 160;
  let scanCount = 0;
  let scannedElements = 0;
  let childExpansions = 0;

  const mergeContinuations = (...continuations) => {
    const segments = [];
    const seenElements = new Set();
    for (const continuation of continuations) {
      for (const segment of continuation?.segments || []) {
        if (!segment.some((frame) => !seenElements.has(frame.element))) continue;
        for (const frame of segment) seenElements.add(frame.element);
        segments.push(segment);
      }
    }
    return { segments };
  };

  addPendingRoot = (root, continuation = pendingRootStates.get(root)) => {
    if (!(root instanceof Element) || root.isConnected === false) return;
    for (const pendingRoot of pendingRoots) {
      if (warningScanContains(pendingRoot, root)) {
        const rootState = pendingRootStates.get(root);
        const pendingState = pendingRootStates.get(pendingRoot);
        if (hasContinuation(pendingState)) {
          pendingRootStates.set(
            pendingRoot,
            mergeContinuations(
              pendingState,
              hasContinuation(rootState)
                ? rootState
                : createContinuation(root, pendingState),
            ),
          );
        }
        return;
      }
    }
    let mergedContinuation = pendingRootStates.get(root);
    for (const pendingRoot of [...pendingRoots]) {
      if (!warningScanContains(root, pendingRoot)) continue;
      if (hasContinuation(mergedContinuation)) {
        mergedContinuation = mergeContinuations(
          mergedContinuation,
          pendingRootStates.get(pendingRoot) || createContinuation(pendingRoot),
        );
      }
      pendingRoots.delete(pendingRoot);
      pendingRootStates.delete(pendingRoot);
    }
    // Keep the bounded set local. Under a long streaming burst, retain the
    // newest roots so a warning mounted later still gets scanned.
    if (pendingRoots.size >= pendingRootLimit) {
      const evicted = pendingRoots.values().next().value;
      pendingRoots.delete(evicted);
      pendingRootStates.delete(evicted);
    }
    pendingRoots.add(root);
    mergedContinuation = mergeContinuations(mergedContinuation, continuation);
    if (hasContinuation(mergedContinuation)) {
      pendingRootStates.set(root, mergedContinuation);
    }
  };

  scheduleScan = () => {
    if (!enabled || scanTimer || !pendingRoots.size) return;
    scanTimer = window.setTimeout(() => {
      scanTimer = 0;
      const roots = [...pendingRoots];
      pendingRoots.clear();
      const remaining = { value: batchElementLimit };
      const skippedRoots = [];
      while (roots.length && remaining.value > 0) {
        const root = roots.shift();
        const state = pendingRootStates.get(root);
        pendingRootStates.delete(root);
        if (root.isConnected !== false) {
          const continuation = state || createContinuation(root);
          const traversal = controlsWithin(root, {
            continuation,
            remaining,
          });
          if (traversal.controls.length) {
            dismissWarnings(root, traversal.controls);
          }
          if (hasContinuation(traversal.continuation)) {
            pendingRootStates.set(root, traversal.continuation);
            skippedRoots.push(root);
          }
        }
      }
      skippedRoots.push(...roots);
      skippedRoots.forEach((root) => {
        addPendingRoot(root, pendingRootStates.get(root));
      });
      scheduleScan();
    }, 40);
  };

  const ensureObserver = () => {
    if (
      unsubscribeMutations
      || !window.__codeyMutationDispatcher
      || !document.documentElement
    ) {
      return;
    }
    unsubscribeMutations = window.__codeyMutationDispatcher.subscribe((mutations) => {
      if (!enabled) return;
      const batchRoots = new Map();
      const addBatchRoot = (root, immediate) => {
        if (!(root instanceof Element)) return;
        for (const [candidate, candidateImmediate] of batchRoots) {
          if (warningScanContains(candidate, root)) {
            if (!immediate && candidateImmediate) batchRoots.set(candidate, false);
            return;
          }
        }
        for (const candidate of [...batchRoots.keys()]) {
          if (warningScanContains(root, candidate)) batchRoots.delete(candidate);
        }
        batchRoots.set(root, immediate);
      };
      for (const mutation of mutations) {
        if (!mutation.addedNodes?.length && mutation.type !== "characterData") continue;
        // The warning label often arrives as a text node inside an existing
        // button, so scan that button instead of its arbitrary parent subtree.
        const target = mutation.target instanceof Element
          ? mutation.target
          : mutation.target?.parentElement;
        const boundary = warningBoundaryInTurn(target);
        if (boundary && boundary.isConnected !== false && (isPrunedWarningTurn(boundary)
          || (boundary.matches("[data-radix-portal], [data-portal]") && !hasMountedWarning(boundary)))) {
          for (const surface of addedPositionedSurfaces(mutation.addedNodes)) addBatchRoot(surface, false);
          continue;
        }
        if (target) {
          const scanRoot = target.closest?.("button, [role=button]");
          if (scanRoot) addBatchRoot(scanRoot, true);
          const warningSurface = target.closest?.(warningSurfaceSelector);
          if (warningSurface) addBatchRoot(warningSurface, false);
        }
        for (const node of mutation.addedNodes || []) {
          if (!(node instanceof Element)) continue;
          // Check a direct control now. A wrapper can contain a large streaming
          // subtree, so defer that traversal to the next short batch.
          const roots = isPrunedWarningTurn(node) ? addedPositionedSurfaces([node]) : [node];
          for (const root of roots) addBatchRoot(root, root.matches?.("button, [role=button]") === true);
        }
      }
      const remaining = { value: batchElementLimit };
      for (const [root, immediate] of batchRoots) {
        if (!immediate) {
          addPendingRoot(root);
          continue;
        }
        if (root.isConnected === false) continue;
        if (remaining.value <= 0) {
          addPendingRoot(root);
          continue;
        }
        const traversal = controlsWithin(root, { remaining });
        // Unrelated streaming subtrees usually contain no action controls.
        // Drop them here so text updates never queue another button walk.
        if (!traversal.controls.length && !hasContinuation(traversal.continuation)) {
          continue;
        }
        dismissWarnings(root, traversal.controls);
        if (hasContinuation(traversal.continuation)) {
          pendingRootStates.set(root, traversal.continuation);
          addPendingRoot(root);
        }
      }
      scheduleScan();
    }, { childList: true, skipConversationTurn: "unlessWarningSurface" });
  };

  window.addEventListener?.(configEventName, (event) => {
    const config = event?.detail?.config || event?.detail;
    if (config && typeof config.hideFullAccessWarning === "boolean") {
      setEnabled(config.hideFullAccessWarning);
    } else {
      void refreshConfig();
    }
  });
  window.__codeySecurityWarningShield = {
    get enabled() {
      return enabled;
    },
    dismissWarnings,
    refreshConfig,
    setEnabled,
    snapshot: () => Object.freeze({
      batchElementLimit,
      childExpansions,
      pendingRoots: pendingRoots.size,
      scanCount,
      scannedElements,
    }),
  };

  void refreshConfig();
  window.__codeySecurityWarningShieldInstalled = true;
})();
