(() => {
  if (
    window.__codeyBridgeHelpersInstalled
    && window.__codeyMutationDispatcher?.createShieldLifecycle
    && window.__codeyMutationDispatcher?.controlDescriptor
    && window.__codeySharedRuntime?.addedPositionedSurfaces
    && window.__codeySharedRuntime?.appServerRequestClient
    && window.__codeySharedRuntime?.callBridge
    && window.__codeySharedRuntime?.codeyTimed
    && window.__codeySharedRuntime?.createElementContinuation
    && window.__codeySharedRuntime?.hasElementContinuation
    && window.__codeySharedRuntime?.isConversationTurn
    && window.__codeySharedRuntime?.isPositionedWarningSurface
    && window.__codeySharedRuntime?.isPrunedWarningTurn
    && window.__codeySharedRuntime?.positionedSurfaceSelector
    && window.__codeySharedRuntime?.publishInjectionStatus
    && window.__codeySharedRuntime?.queryOutsideConversationTurns
    && window.__codeySharedRuntime?.reactFiberFor
    && window.__codeySharedRuntime?.reactInternalGraphIncludes
    && window.__codeySharedRuntime?.reactInternalKeys
    && window.__codeySharedRuntime?.registerFetchInterceptor
    && window.__codeySharedRuntime?.showRuntimeToast
    && window.__codeySharedRuntime?.statsigClients
    && window.__codeySharedRuntime?.walkElementsBudgeted
    && window.__codeySharedRuntime?.walkWarningElementsBudgeted
    && window.__codeySharedRuntime?.warningBoundaryInTurn
    && window.__codeySharedRuntime?.warningScanContains
  ) return;
  window.__codeyBridgeHelpersInstalled = true;

  const statsigClients = () => {
    const clients = [];
    const roots = [window.__STATSIG__, globalThis.__STATSIG__]
      .filter((root, index, values) => root && values.indexOf(root) === index);
    for (const root of roots) {
      if (typeof root !== "object") continue;
      try {
        clients.push(root.firstInstance);
      } catch {
      }
      try {
        if (typeof root.instance === "function") clients.push(root.instance());
      } catch {
      }
      try {
        if (root.instances && typeof root.instances === "object") {
          clients.push(...Object.values(root.instances));
        }
      } catch {
      }
    }
    return clients.filter(
      (client, index, values) =>
        client && typeof client === "object" && values.indexOf(client) === index,
    );
  };

  const reactInternalKeyPattern = /^__(?:reactProps|reactFiber)\$.*/;
  const reactInspectableKeyPattern = /^__(?:reactProps|reactFiber)/;
  const reactContainerKeyPattern = /^__reactContainer/;
  const reactInternalKeys = (element, options = {}) => {
    if (!element || (typeof element !== "object" && typeof element !== "function")) return [];
    try {
      return Object.keys(element)
        .filter((key) => (
          (options.includeContainer === true
            ? reactInspectableKeyPattern.test(key)
            : reactInternalKeyPattern.test(key))
          || (options.includeContainer === true && reactContainerKeyPattern.test(key))
        ));
    } catch {
      return [];
    }
  };
  const reactFiberFor = (element) => {
    if (!element || (typeof element !== "object" && typeof element !== "function")) return null;
    try {
      const keys = Object.keys(element);
      for (let index = 0; index < keys.length; index += 1) {
        if (keys[index].startsWith("__reactFiber$")) return element[keys[index]] || null;
      }
    } catch {
    }
    return null;
  };
  const reactInternals = (element, options = {}) => {
    const keys = reactInternalKeys(element, options);
    if (!keys.length) return keys;
    const values = [];
    for (const key of keys) {
      try {
        values.push(element[key]);
      } catch {
      }
    }
    return values;
  };

  const graphVisitBudget = (maxVisits) => ({
    remaining: Number.isFinite(maxVisits) ? Math.max(1, Math.floor(maxVisits)) : 256,
  });
  const objectGraphIncludes = (value, predicate, options = {}) => {
    const ignoredKeys = options.ignoredKeys instanceof Set
      ? options.ignoredKeys
      : new Set(options.ignoredKeys || []);
    const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 7;
    const seen = options.seen ?? new WeakMap();
    const budget = options.budget ?? graphVisitBudget(options.maxVisits);
    const visit = (current, depth) => {
      if (budget.remaining <= 0) return false;
      budget.remaining -= 1;
      if (typeof current === "string") return predicate(current);
      if (!current || typeof current !== "object" || depth > maxDepth) return false;
      if (typeof seen.get === "function") {
        const previousDepth = seen.get(current);
        if (previousDepth !== undefined && previousDepth <= depth) return false;
        seen.set(current, depth);
      } else {
        // Keep the original deduplication contract for callers supplying a WeakSet.
        if (seen.has(current)) return false;
        seen.add(current);
      }
      let keys;
      try {
        keys = Object.keys(current);
      } catch {
        return false;
      }
      for (let index = 0; index < keys.length && budget.remaining > 0; index += 1) {
        const key = keys[index];
        if (ignoredKeys.has(key)) continue;
        let child;
        try {
          child = current[key];
        } catch {
          budget.remaining -= 1;
          continue;
        }
        if (visit(child, depth + 1)) return true;
      }
      return false;
    };
    return visit(value, 0);
  };

  const defaultReactTraversalIgnoredKeys =
    new Set(["return", "child", "sibling", "stateNode", "_owner"]);
  const reactInternalGraphIncludes = (element, predicate, options = {}) => {
    const ignoredKeys = options.ignoredKeys ?? defaultReactTraversalIgnoredKeys;
    const ancestorIgnoredKeys = options.ancestorIgnoredKeys ?? ignoredKeys;
    const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 7;
    const ancestorDepth = Number.isFinite(options.ancestorDepth)
      ? Math.max(0, options.ancestorDepth)
      : 0;
    const budget = graphVisitBudget(options.maxVisits);
    const traversal = { ignoredKeys, maxDepth, budget, seen: options.seen ?? new WeakMap() };
    const internals = options.internals ?? reactInternals(element);
    for (const internal of internals) {
      if (budget.remaining <= 0) return false;
      try {
        if (objectGraphIncludes(internal?.memoizedProps ?? internal, predicate, traversal)) {
          return true;
        }
      } catch {
      }
    }
    if (!ancestorDepth) return false;
    const ancestorTraversal = ancestorIgnoredKeys === ignoredKeys
      ? traversal
      : { ...traversal, ignoredKeys: ancestorIgnoredKeys, seen: new WeakMap() };
    for (const internal of internals) {
      if (budget.remaining <= 0) break;
      try {
        let ancestor = internal?.memoizedProps ? internal.return : null;
        for (let depth = 0; ancestor && depth < ancestorDepth && budget.remaining > 0; depth += 1) {
          if (objectGraphIncludes(ancestor.memoizedProps, predicate, ancestorTraversal)) {
            return true;
          }
          ancestor = ancestor.return;
        }
      } catch {
      }
    }
    return false;
  };

  const fetchInterceptors = new Map();
  let sortedFetchInterceptors = [];
  let fetchBase = typeof window.fetch === "function" ? window.fetch : null;
  const rebuildSortedFetchInterceptors = () => {
    sortedFetchInterceptors = [...fetchInterceptors.values()]
      .sort((left, right) => right.priority - left.priority);
  };
  const dispatchFetch = function dispatchCodeyFetch(...args) {
    const receiver = this;
    const interceptors = sortedFetchInterceptors;
    const invoke = (index, currentArgs) => {
      const entry = interceptors[index];
      if (!entry) {
        return Reflect.apply(fetchBase, receiver, currentArgs);
      }
      const next = (...nextArgs) => invoke(
        index + 1,
        nextArgs.length ? nextArgs : currentArgs,
      );
      return entry.interceptor(next, ...currentArgs);
    };
    return invoke(0, args);
  };

  const syncFetchDispatcher = () => {
    if (typeof window.fetch !== "function") return;
    if (fetchInterceptors.size === 0) {
      if (window.fetch === dispatchFetch && fetchBase) window.fetch = fetchBase;
      return;
    }
    if (window.fetch !== dispatchFetch) {
      fetchBase = window.fetch;
      window.fetch = dispatchFetch;
    }
  };

  const registerFetchInterceptor = (id, interceptor, priority = 0) => {
    if (typeof interceptor !== "function" || typeof window.fetch !== "function") {
      return () => {};
    }
    const key = String(id);
    const entry = { interceptor, priority: Number(priority) || 0 };
    fetchInterceptors.set(key, entry);
    rebuildSortedFetchInterceptors();
    syncFetchDispatcher();
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      if (fetchInterceptors.get(key) === entry) {
        fetchInterceptors.delete(key);
        rebuildSortedFetchInterceptors();
      }
      syncFetchDispatcher();
    };
  };

  const codeyNow = () =>
    typeof performance === "object" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  // Lightweight observer telemetry: per-handler call count, mutation count and
  // wall time, exposed on window.__codeyObserverStats for performance triage.
  const codeyTimed = (name, count, run, counter = "calls") => {
    const stats = (window.__codeyObserverStats ||= {});
    const entry = (stats[name] ||= { calls: 0, items: 0, totalMs: 0, maxMs: 0 });
    const startedAt = codeyNow();
    try {
      return run();
    } finally {
      const elapsed = codeyNow() - startedAt;
      entry[counter] = (entry[counter] || 0) + 1;
      entry.items += count;
      entry.totalMs += elapsed;
      if (elapsed > entry.maxMs) entry.maxMs = elapsed;
    }
  };

  const callBridge = (path, payload = {}, options = {}) => {
    if (typeof window.__codexSessionDeleteBridge === "function") {
      return window.__codexSessionDeleteBridge(path, payload, options);
    }
    if (options?.rejectOnUnavailable) {
      return Promise.reject(new Error("Codey bridge 尚未就绪"));
    }
    return Promise.resolve({
      status: "failed",
      code: "bridge_unavailable",
      message: "Codey bridge 不可用",
    });
  };

  const appServerRequestClient = () => {
    const clients = window.__codeyAppServerRequestClients;
    if (!clients || typeof clients.get !== "function") return null;
    const local = clients.get("local");
    if (local && typeof local.sendRequest === "function") return local;
    if (typeof clients.values !== "function") return null;
    const all = [...clients.values()].filter((client) => typeof client?.sendRequest === "function");
    return all.length === 1 ? all[0] : null;
  };

  const runtimeToastId = "codey-runtime-toast";
  const runtimeToastStyleId = "codey-runtime-toast-style";
  const showRuntimeToast = (message, tone = "success") => {
    if (!document?.documentElement) return;
    if (!document.getElementById?.(runtimeToastStyleId) && typeof document.createElement === "function") {
      const style = document.createElement("style");
      style.id = runtimeToastStyleId;
      style.textContent = `#${runtimeToastId} { -webkit-app-region: no-drag !important; position: fixed; right: 20px; bottom: 22px; z-index: 2147483645; max-width: 360px; border: 1px solid rgba(124, 140, 255, .4); border-radius: 11px; padding: 10px 13px; background: rgba(20, 24, 36, .97); color: #eef2ff; box-shadow: 0 12px 36px rgba(0,0,0,.4); font: 12px/1.45 system-ui, sans-serif; } #${runtimeToastId}[data-tone="error"] { border-color: rgba(248, 113, 113, .6); color: #fecaca; }`;
      document.documentElement.appendChild(style);
    }
    document.getElementById?.(runtimeToastId)?.remove?.();
    const toast = document.createElement("div");
    toast.id = runtimeToastId;
    toast.dataset.tone = tone;
    toast.setAttribute("role", tone === "error" ? "alert" : "status");
    toast.setAttribute("aria-live", tone === "error" ? "assertive" : "polite");
    toast.textContent = message;
    document.documentElement.appendChild(toast);
    const schedule = typeof window.setTimeout === "function" ? window.setTimeout.bind(window) : globalThis.setTimeout;
    schedule?.(() => toast.remove?.(), tone === "error" ? 8_000 : 3_500);
  };
  if (typeof window.__codeyShowRuntimeToast !== "function") {
    window.__codeyShowRuntimeToast = showRuntimeToast;
  }

  const injectionStatusChangedEvent = "codey-injection-status-changed";
  const publishInjectionStatus = (id, status, detail) => {
    const entry = window.__codeyInjectionStatus?.[id];
    if (!entry || entry.status === "pending") return;
    if (entry.status === status && entry.detail === detail && !entry.error) return;
    entry.status = status;
    entry.detail = detail;
    entry.error = null;
    if (
      typeof window.dispatchEvent === "function"
      && typeof window.CustomEvent === "function"
    ) {
      window.dispatchEvent(new window.CustomEvent(injectionStatusChangedEvent, {
        detail: { id, status },
      }));
    }
  };

  const createElementFrame = (element) => ({
    element,
    nextChildIndex: 0,
    visited: false,
  });
  const createElementContinuation = (root, continuation = null) => {
    const segments = continuation?.segments
      ? [...continuation.segments]
      : [];
    segments.push([createElementFrame(root)]);
    return { segments };
  };
  const hasElementContinuation = (continuation) => (
    continuation?.segments?.some?.((segment) => segment.length > 0) === true
  );
  const walkElementsBudgeted = (root, visitor, { continuation = null, remaining = null } = {}) => {
    const state = continuation || createElementContinuation(
      root instanceof Element ? root : document.documentElement,
    );
    let visited = 0;
    let childExpansions = 0;
    while (remaining ? remaining.value > 0 : true) {
      const segment = state.segments[0];
      if (!segment?.length) {
        state.segments.shift();
        if (!state.segments.length) break;
        continue;
      }
      const frame = segment[segment.length - 1];
      const element = frame.element;
      if (!(element instanceof Element)) {
        segment.pop();
        continue;
      }
      if (!frame.visited) {
        frame.visited = true;
        if (remaining) remaining.value -= 1;
        visited += 1;
        if (visitor(element) === false) {
          segment.pop();
          continue;
        }
      }
      if (remaining?.value <= 0) break;
      if (frame.nextChildIndex < element.children.length) {
        const child = element.children[frame.nextChildIndex];
        frame.nextChildIndex += 1;
        childExpansions += 1;
        segment.push(createElementFrame(child));
      } else {
        segment.pop();
      }
    }
    return {
      childExpansions,
      continuation: {
        segments: state.segments.filter((segment) => segment.length > 0),
      },
      visited,
    };
  };

  const conversationTurnSelector = "[data-turn-key]";
  const isConversationTurn = (node) => (
    node?.hasAttribute?.("data-turn-key") ?? node?.matches?.(conversationTurnSelector) ?? false
  );
  const positionedSurfaceSelector =
    "dialog, [role='dialog'], [role='alertdialog'], [aria-modal='true'], [data-radix-portal], [data-portal]";
  const isPositionedWarningSurface = (node) => {
    if (node?.tagName === "DIALOG") return true;
    const role = node?.getAttribute?.("role");
    return role === "dialog" || role === "alertdialog" || node?.getAttribute?.("aria-modal") === "true"
      || node?.hasAttribute?.("data-radix-portal") || node?.hasAttribute?.("data-portal");
  };
  const isPrunedWarningTurn = (node) => isConversationTurn(node) && !isPositionedWarningSurface(node);
  // A dialog outside a turn does not make the quoted content inside it a warning.
  const warningBoundaryInTurn = (element) => {
    const turn = element?.closest?.(conversationTurnSelector);
    if (!turn) return null;
    for (let node = element; node && node !== turn; node = node.parentElement) {
      if (isPositionedWarningSurface(node)) return node;
    }
    return turn;
  };
  let frameAddedSurfaces = null;
  function* addedPositionedSurfaces(nodes, cache = frameAddedSurfaces) {
    for (const node of nodes || []) {
      if (isPositionedWarningSurface(node)) {
        yield node;
        continue;
      }
      if (!node?.querySelectorAll || node.children?.length === 0) continue;
      let outermost = cache?.get(node);
      if (!outermost) {
        outermost = [];
        for (const surface of node.querySelectorAll(positionedSurfaceSelector)) {
          if (!outermost.at(-1)?.contains(surface)) outermost.push(surface);
        }
        cache?.set(node, outermost);
      }
      yield* outermost;
    }
  }

  // Keep independently mounted portals eligible even if an outer scan has
  // already passed the turn and harvested its then-current surfaces.
  const warningScanContains = (root, node) => {
    if (root === node) return true;
    if (typeof root?.contains === "function" && !root.contains(node)) return false;
    for (let current = node; current; current = current.parentElement) {
      if (isPrunedWarningTurn(current)) break;
      if (current === root) return !isPrunedWarningTurn(warningBoundaryInTurn(root));
    }
    return false;
  };

  const walkWarningElementsBudgeted = (root, visitor, { continuation, remaining } = {}) => {
    const state = continuation || createElementContinuation(root instanceof Element ? root : document.documentElement);
    return walkElementsBudgeted(root, (element) => {
      const origin = state.segments[0][0];
      const startsInTurn = element === origin.element && isPrunedWarningTurn(warningBoundaryInTurn(element));
      if (!startsInTurn && !isPrunedWarningTurn(element)) return visitor(element);
      if (!origin.turnSurfacesQueued && origin.element.children?.length !== 0) {
        // The origin frame survives both budget yields and continuation merges.
        // One native query covers every skipped turn in this traversal.
        origin.turnSurfacesQueued = true;
        const surfaces = [];
        for (const surface of origin.element.querySelectorAll?.(positionedSurfaceSelector) || []) {
          for (let parent = surface.parentElement; parent; parent = parent.parentElement) {
            if (isPrunedWarningTurn(parent) || (startsInTurn && parent === origin.element)) {
              surfaces.push([{ ...createElementFrame(surface), turnSurfacesQueued: true }]);
              break;
            }
            // An outer surface already visits this one unless a turn intervenes.
            if (parent === origin.element || isPositionedWarningSurface(parent)) break;
          }
        }
        if (surfaces.length) state.segments = surfaces.concat(state.segments);
      }
      return false;
    }, { continuation: state, remaining });
  };

  // Mirror querySelectorAll's descendant order, pruning message bodies at their root.
  function* queryOutsideConversationTurns(root, selector) {
    if (!root || isConversationTurn(root) || root.parentElement?.closest?.(conversationTurnSelector)) return;
    if (root.childElementCount === 0) return;
    if (!root.children?.length) {
      for (const match of root.querySelectorAll?.(selector) || []) {
        if (!isConversationTurn(match) && !match.closest?.(conversationTurnSelector)) yield match;
      }
      return;
    }
    const stack = Array.from(root.children).reverse();
    while (stack.length) {
      const node = stack.pop();
      if (isConversationTurn(node)) continue;
      if (node.matches?.(selector)) yield node;
      const children = node.children;
      for (let index = (children?.length ?? 0) - 1; index >= 0; index--) stack.push(children[index]);
    }
  }

  window.__codeySharedRuntime = Object.freeze({
    addedPositionedSurfaces,
    appServerRequestClient,
    callBridge,
    codeyTimed,
    createElementContinuation,
    fetchSnapshot: () => Object.freeze({
      installed: window.fetch === dispatchFetch,
      interceptorCount: fetchInterceptors.size,
    }),
    hasElementContinuation,
    isConversationTurn,
    isPositionedWarningSurface,
    isPrunedWarningTurn,
    objectGraphIncludes,
    positionedSurfaceSelector,
    publishInjectionStatus,
    queryOutsideConversationTurns,
    reactFiberFor,
    reactInternalGraphIncludes,
    reactInternalKeys,
    reactInternals,
    registerFetchInterceptor,
    showRuntimeToast,
    statsigClients,
    walkElementsBudgeted,
    walkWarningElementsBudgeted,
    warningBoundaryInTurn,
    warningScanContains,
  });

  const mutationSubscribers = new Map();
  let mutationObserver = null;
  let installedMutationOptions = null;
  let observesTurnIdentity = false;
  let nextMutationSubscriberId = 1;
  let subscriberEpoch = 0;
  const pendingMutationBatches = [];
  const pendingSynchronousBatches = new Set();
  let pendingBatchIndex = 0;
  let mutationDispatchRunning = false;
  let scheduledMutationDispatch = null;
  let deliveringScheduledFrame = null;
  const mutationDispatchBudgetMs = 8;
  const maxMutationSubscribersPerFrame = 16;

  const dispatchMutations = (mutations) => {
    codeyTimed("bridge.dispatchMutations", mutations?.length ?? 0, () => {
      dispatchMutationsImpl(mutations);
    });
  };
  // The shared observer unions every subscriber's options, so a class flip
  // anywhere in the document would otherwise wake the childList-only shields.
  // Hand each subscriber only the records its own options would have produced;
  // records of an unknown type are delivered to everyone (fail open).
  const createTurnCache = () => ({ ancestors: new Map(), addedSurfaces: new Map() });
  const emptyTurnContext = { turn: null, surface: null };
  const turnContextFor = (target, ancestors) => {
    if (target?.nodeType === 3 || target?.nodeType === 4) target = target.parentElement;
    if (!target || typeof target !== "object") return emptyTurnContext;
    if (ancestors.has(target)) return ancestors.get(target);
    const path = [];
    let node = target;
    while (node && !ancestors.has(node)) {
      path.push(node);
      node = node.parentElement;
    }
    let context = ancestors.get(node) || emptyTurnContext;
    for (let index = path.length - 1; index >= 0; index--) {
      const element = path[index];
      let turn = context.turn;
      if (isConversationTurn(element)) turn = element;
      else if (!("parentElement" in element)) turn = element.closest?.(conversationTurnSelector) || turn;
      let surface = turn === context.turn ? context.surface : null;
      if (turn && isPositionedWarningSurface(element)) surface = element;
      if (turn !== context.turn || surface !== context.surface) context = { turn, surface };
      ancestors.set(element, context);
    }
    return context;
  };

  // Opt-in filters keep attribute changes and removals for state/cleanup.
  // "unlessWarningSurface" also delivers dialog/portal content and nested mounts.
  const mutationBelongsTo = (mutation, subscriber, turnCache) => {
    const type = mutation?.type;
    if (type === "childList" && !subscriber.childList) return false;
    if (type === "attributes") {
      if (!subscriber.attributes) return false;
      if (subscriber.attributeFilter === null) return true;
      return subscriber.attributeFilter.has(mutation.attributeName);
    }
    if (subscriber.skipConversationTurn && (type === "characterData"
      || (type === "childList" && !mutation.removedNodes?.length))) {
      const { turn, surface } = turnContextFor(mutation.target, turnCache.ancestors);
      if (turn && turn.isConnected !== false) {
        if (subscriber.skipConversationTurn === true) return false;
        if (surface) return true;
        if (!mutation.addedNodes?.length) return false;
        return !addedPositionedSurfaces(mutation.addedNodes, turnCache.addedSurfaces).next().done;
      }
    }
    return true;
  };
  const mutationsFor = (mutations, subscriber, turnCache) => {
    if (!Array.isArray(mutations)) return mutations;
    let filtered = null;
    for (let index = 0; index < mutations.length; index += 1) {
      const belongs = mutationBelongsTo(mutations[index], subscriber, turnCache);
      if (filtered === null) {
        if (belongs) continue;
        filtered = mutations.slice(0, index);
      } else if (belongs) {
        filtered.push(mutations[index]);
      }
    }
    return filtered === null ? mutations : filtered;
  };

  // Session tools start their own debounced scan on turn mount. Give the
  // first mount a budgeted slice in the same microtask checkpoint so its scan
  // deadline starts there. The frame still owns any overflow.
  const hasTurnMount = (mutations) => {
    if (!observesTurnIdentity || !Array.isArray(mutations)) return false;
    let remaining = 8;
    for (let index = 0; index < mutations.length && index < 8; index += 1) {
      const mutation = mutations[index];
      if (mutation?.type !== "childList") continue;
      for (const node of mutation.addedNodes || []) {
        if (node?.hasAttribute?.("data-turn-key")) return true;
        if (--remaining === 0) return false;
      }
    }
    return false;
  };

  const cancelScheduledMutationDispatch = () => {
    if (!scheduledMutationDispatch) return;
    const { frame, id } = scheduledMutationDispatch;
    scheduledMutationDispatch = null;
    if (frame) window.cancelAnimationFrame?.(id);
    else (window.clearTimeout || globalThis.clearTimeout)?.call(window, id);
  };
  const runScheduledMutationDispatch = (scheduled, timestamp) => {
    if (scheduledMutationDispatch !== scheduled) return;
    scheduledMutationDispatch = null;
    if (!pendingMutationBatches.length) return;
    deliveringScheduledFrame = scheduled.frame ? (timestamp ?? {}) : null;
    try {
      codeyTimed("bridge.dispatchMutations", 0, dispatchMutationsFrame, "deferredFrames");
    } finally {
      deliveringScheduledFrame = null;
    }
  };
  const scheduleMutationDispatch = () => {
    if (scheduledMutationDispatch || mutationDispatchRunning || !pendingMutationBatches.length) return;
    const frame = document.visibilityState !== "hidden" && typeof window.requestAnimationFrame === "function";
    const request = frame ? window.requestAnimationFrame : window.setTimeout || globalThis.setTimeout;
    if (!request) return;
    const scheduled = { frame, id: 0 };
    scheduledMutationDispatch = scheduled;
    scheduled.id = request.call(window, (timestamp) => runScheduledMutationDispatch(scheduled, timestamp), 0);
  };

  const batchSynchronousIndex = (batch, turnCache) => {
    const cached = batch.synchronousIndex;
    if (cached === -1) return cached;
    if (cached !== undefined && cached >= batch.index) {
      const candidate = batch.subscribers[cached];
      if (mutationSubscribers.get(candidate.id) === candidate) return cached;
    }
    let found = -1;
    for (let index = batch.index; index < batch.subscribers.length; index += 1) {
      const candidate = batch.subscribers[index];
      if (!candidate.requiresSynchronousDelivery || mutationSubscribers.get(candidate.id) !== candidate) continue;
      try {
        const own = mutationsFor(batch.mutations, candidate, turnCache);
        if (Array.isArray(own) && !own.length) continue;
        if (candidate.requiresSynchronousDelivery(own) === true) {
          found = index;
          break;
        }
      } catch {
      }
    }
    batch.synchronousIndex = found;
    return found;
  };
  const hasPendingSynchronousDelivery = (turnCache) => {
    for (const batch of pendingSynchronousBatches) {
      if (batchSynchronousIndex(batch, turnCache) >= 0) return true;
      pendingSynchronousBatches.delete(batch);
    }
    return false;
  };

  const dispatchMutationsFrame = (turnCache = createTurnCache()) => {
    if (mutationDispatchRunning) return;
    mutationDispatchRunning = true;
    frameAddedSurfaces = turnCache.addedSurfaces;
    const hidden = document.visibilityState === "hidden";
    const deadline = codeyNow() + mutationDispatchBudgetMs;
    let processedSubscribers = 0;
    try {
      while (pendingBatchIndex < pendingMutationBatches.length) {
        const batch = pendingMutationBatches[pendingBatchIndex];
        if (batch.index >= batch.subscribers.length) {
          pendingSynchronousBatches.delete(batch);
          pendingMutationBatches[pendingBatchIndex++] = null;
          continue;
        }
        // Finish the ordered prefix through the last pre-paint subscriber.
        if (!hidden && (processedSubscribers >= maxMutationSubscribersPerFrame || codeyNow() >= deadline)
          && !hasPendingSynchronousDelivery(turnCache)) break;

        const subscriber = batch.subscribers[batch.index];
        batch.index += 1;
        processedSubscribers += 1;
        if (mutationSubscribers.get(subscriber.id) !== subscriber) continue;
        const own = mutationsFor(batch.mutations, subscriber, turnCache);
        if (Array.isArray(own) && own.length === 0) continue;
        try {
          subscriber.callback(own);
        } catch (error) {
          window.console?.error?.("[Codey] mutation subscriber failed", error);
        }
      }
    } finally {
      if (pendingBatchIndex && pendingBatchIndex * 2 >= pendingMutationBatches.length) {
        pendingMutationBatches.splice(0, pendingBatchIndex);
        pendingBatchIndex = 0;
      }
      mutationDispatchRunning = false;
      frameAddedSurfaces = null;
    }
    if (pendingMutationBatches.length) scheduleMutationDispatch();
  };
  const dispatchMutationsImpl = (mutations) => {
    if (!mutationSubscribers.size) return;
    const batch = {
      index: 0,
      mutations,
      subscribers: [...mutationSubscribers.values()],
      subscriberEpoch,
      synchronousIndex: undefined,
    };
    const turnCache = createTurnCache();
    const hasSynchronousDelivery = batchSynchronousIndex(batch, turnCache) >= 0;
    const tail = pendingMutationBatches.at(-1);
    if (!hasSynchronousDelivery && tail?.index === 0 && tail.synchronousIndex === -1
      && tail.subscriberEpoch === batch.subscriberEpoch && Array.isArray(tail.mutations) && Array.isArray(mutations)) {
      if (!tail.ownsMutations) {
        tail.mutations = tail.mutations.slice();
        tail.ownsMutations = true;
      }
      for (const mutation of mutations) tail.mutations.push(mutation);
    } else {
      pendingMutationBatches.push(batch);
      if (hasSynchronousDelivery) pendingSynchronousBatches.add(batch);
    }
    if (mutationDispatchRunning) return;
    const hidden = document.visibilityState === "hidden";
    const missingFrame = typeof window.requestAnimationFrame !== "function";
    if (hidden || (missingFrame && scheduledMutationDispatch?.frame)) cancelScheduledMutationDispatch();
    if (hasSynchronousDelivery || hidden || missingFrame) {
      dispatchMutationsFrame(turnCache);
    } else {
      scheduleMutationDispatch();
      const scheduled = scheduledMutationDispatch;
      const enqueue = window.queueMicrotask || globalThis.queueMicrotask;
      if (typeof enqueue === "function" && scheduled?.frame && !scheduled.turnMountQueued && hasTurnMount(mutations)) {
        scheduled.turnMountQueued = true;
        enqueue.call(window, () => {
          if (scheduled === scheduledMutationDispatch && pendingMutationBatches.length) {
            codeyTimed("bridge.dispatchMutations", 0, dispatchMutationsFrame, "deferredTasks");
          }
        });
      }
    }
  };

  const handleMutationVisibility = () => {
    if (document.visibilityState !== "hidden" || !pendingMutationBatches.length) return;
    cancelScheduledMutationDispatch();
    codeyTimed("bridge.dispatchMutations", 0, dispatchMutationsFrame, "visibilityFlushes");
  };
  const syncMutationObserver = () => {
    const stopObserving = () => {
      document.removeEventListener?.("visibilitychange", handleMutationVisibility);
      mutationObserver?.disconnect();
      mutationObserver = null;
      installedMutationOptions = null;
      if (!mutationSubscribers.size) {
        cancelScheduledMutationDispatch();
        pendingMutationBatches.length = 0;
        pendingBatchIndex = 0;
        pendingSynchronousBatches.clear();
      }
    };
    if (
      !mutationSubscribers.size
      || typeof MutationObserver !== "function"
      || !document.documentElement
    ) {
      stopObserving();
      return;
    }

    let attributes = false;
    let attributeOldValue = false;
    let childList = false;
    let observeAllAttributes = false;
    const attributeFilter = new Set();
    for (const subscriber of mutationSubscribers.values()) {
      childList ||= subscriber.childList;
      attributes ||= subscriber.attributes;
      attributeOldValue ||= subscriber.attributeOldValue;
      if (!subscriber.attributes) continue;
      if (subscriber.attributeFilter === null) {
        observeAllAttributes = true;
      } else {
        subscriber.attributeFilter.forEach((attribute) => attributeFilter.add(attribute));
      }
    }
    if (!attributes && !childList) {
      stopObserving();
      return;
    }

    observesTurnIdentity = attributeFilter.has("data-turn-key");
    const options = { attributes, childList, subtree: true };
    if (attributes && attributeOldValue) options.attributeOldValue = true;
    if (attributes && !observeAllAttributes && attributeFilter.size) {
      options.attributeFilter = [...attributeFilter];
    }
    // 对同一节点重新 observe 只替换选项；disconnect 会丢掉尚未投递的记录。
    if (!mutationObserver) {
      mutationObserver = new MutationObserver(dispatchMutations);
      document.addEventListener?.("visibilitychange", handleMutationVisibility);
    }
    mutationObserver.observe(document.documentElement, options);
    installedMutationOptions = options;
  };

  const createScopedObserver = (callback, options = {}) => {
    let scopedObserver = null;
    let observedTarget = null;
    const disconnect = () => {
      scopedObserver?.disconnect();
      observedTarget = null;
    };
    const observe = (target) => {
      if (!target || typeof target !== "object") {
        disconnect();
        return false;
      }
      if (target === observedTarget && scopedObserver) return true;
      if (typeof MutationObserver !== "function") return false;
      scopedObserver?.disconnect();
      scopedObserver ||= new MutationObserver(callback);
      scopedObserver.observe(target, options);
      observedTarget = target;
      return true;
    };
    return Object.freeze({
      currentTarget: () => observedTarget,
      disconnect,
      observe,
    });
  };

  const subscribeMutations = (callback, options = {}) => {
    if (typeof callback !== "function") return () => {};
    const id = nextMutationSubscriberId;
    nextMutationSubscriberId += 1;
    const attributes = options.attributes === true;
    const subscriber = {
      callback,
      attributes,
      attributeOldValue: attributes && options.attributeOldValue === true,
      childList: options.childList === true,
      skipConversationTurn: options.skipConversationTurn === "unlessWarningSurface"
        ? "unlessWarningSurface" : options.skipConversationTurn === true,
      attributeFilter: attributes && Array.isArray(options.attributeFilter)
        ? new Set(options.attributeFilter.map(String))
        : null,
      id,
      requiresSynchronousDelivery: typeof options.requiresSynchronousDelivery === "function"
        ? options.requiresSynchronousDelivery
        : null,
    };
    mutationSubscribers.set(id, subscriber);
    subscriberEpoch += 1;
    syncMutationObserver();

    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      mutationSubscribers.delete(id);
      subscriberEpoch += 1;
      syncMutationObserver();
    };
  };

  const controlDescriptor = (control) => [
    control?.getAttribute?.("aria-label"),
    control?.getAttribute?.("title"),
    control?.textContent,
  ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

  const criticalSlots = new Set(["sidebar", "dialog", "popover", "sheet", "drawer"]);
  const defaultCriticalContext = (node) => {
    if (node.tagName === "DIALOG" || node.tagName === "ASIDE") return true;
    if (!node.getAttribute || node.hasAttributes?.() === false) return false;
    const role = node.getAttribute("role");
    return role === "dialog" || role === "alertdialog" || node.getAttribute("aria-modal") === "true"
      || node.hasAttribute("data-codey-critical-context") || node.hasAttribute("data-radix-portal") || node.hasAttribute("data-portal")
      || node.hasAttribute("data-above-composer-conversation-id") || node.hasAttribute("data-sidebar")
      || node.hasAttribute("data-app-action-sidebar-thread-active") || node.hasAttribute("data-app-action-sidebar-thread-id")
      || criticalSlots.has(node.getAttribute("data-slot"))
      || /sidebar|composer|portal|dialog|modal/.test(node.getAttribute("data-testid") || "");
  };

  const createShieldLifecycle = ({
    attributeFilter,
    block,
    criticalContextSelector,
    eventSelector,
    frameRootLimit = 24,
    nodeLimitPerRoot = 256,
    isControl,
    mutationSelector = eventSelector,
    pendingRootLimit = 64,
    probeNodeLimit = 0,
    streamingTurnSelector = conversationTurnSelector,
  }) => {
    let flushTimer = 0;
    let cancelPendingFlush = null;
    let active = true;
    let flushing = false;
    let lastFlushFrame = null;
    let frameRootsUsed = 0;
    let queuedThisDelivery = null;
    const pendingRoots = new Set();
    const resumedRoots = new Set();
    const normalizedPendingRootLimit = Number.isInteger(pendingRootLimit)
      ? Math.max(1, pendingRootLimit)
      : 64;
    const normalizedFrameRootLimit = Number.isInteger(frameRootLimit)
      ? Math.max(1, frameRootLimit)
      : 24;
    const normalizedNodeLimit = Number.isInteger(nodeLimitPerRoot)
      ? Math.max(1, nodeLimitPerRoot)
      : 256;
    const normalizedProbeNodeLimit = Number.isInteger(probeNodeLimit)
      ? Math.max(0, probeNodeLimit)
      : 0;
    const nextTraversalCursors = new WeakMap();
    const clearTraversalCursor = (root) => {
      nextTraversalCursors.delete(root);
    };
    const addPendingRoot = (root) => {
      if (!(root instanceof HTMLElement) || pendingRoots.has(root)) return;
      for (const pending of pendingRoots) {
        if (pending.contains?.(root)) return;
      }
      for (const pending of [...pendingRoots]) {
        if (root.contains?.(pending)) {
          clearTraversalCursor(pending);
          pendingRoots.delete(pending);
        }
      }
      while (pendingRoots.size >= normalizedPendingRootLimit) {
        const evicted = pendingRoots.values().next().value;
        clearTraversalCursor(evicted);
        pendingRoots.delete(evicted);
      }
      pendingRoots.add(root);
      if (queuedThisDelivery !== null) queuedThisDelivery.push(root);
    };
    const scanRoot = (
      root,
      { maxNodes = normalizedNodeLimit, restart = false } = {},
    ) => {
      if (!(root instanceof HTMLElement)) {
        return { blocked: 0, progressed: false };
      }
      const startCursor = restart ? null : nextTraversalCursors.get(root) || null;
      let progress = null;
      const blocked = block(root, {
        maxNodes,
        maxControls: maxNodes,
        onProgress: (nextProgress) => {
          progress = nextProgress;
        },
        startCursor,
      });
      const nextCursor = progress?.nextCursor;
      if (!progress || progress.complete) {
        clearTraversalCursor(root);
        return { blocked, progressed: Boolean(progress) };
      }
      if (nextCursor == null) {
        const nextIndex = Number.isInteger(progress.nextIndex)
          ? progress.nextIndex
          : -1;
        if (nextIndex <= (Number.isInteger(startCursor) ? startCursor : -1)) {
          clearTraversalCursor(root);
          return { blocked, progressed: false };
        }
        nextTraversalCursors.set(root, nextIndex);
      } else {
        if (nextCursor === startCursor) {
          clearTraversalCursor(root);
          return { blocked, progressed: false };
        }
        nextTraversalCursors.set(root, nextCursor);
      }
      if (flushing) resumedRoots.add(root);
      else addPendingRoot(root);
      return { blocked, progressed: true };
    };

    const schedulePendingFlush = () => {
      if (flushTimer) return;
      if (typeof window.requestAnimationFrame === "function") {
        flushTimer = window.requestAnimationFrame(flushPendingRoots);
        cancelPendingFlush = () => window.cancelAnimationFrame?.(flushTimer);
        return;
      }
      if (typeof window.setTimeout !== "function") {
        flushPendingRoots();
        return;
      }
      flushTimer = window.setTimeout(flushPendingRoots, 0);
      cancelPendingFlush = () => window.clearTimeout?.(flushTimer);
    };

    const flushPendingRoots = (frame) => {
      flushTimer = 0;
      cancelPendingFlush = null;
      if (lastFlushFrame !== frame || frame === undefined) frameRootsUsed = 0;
      lastFlushFrame = frame;
      let remaining = Math.max(0, normalizedFrameRootLimit - frameRootsUsed);
      flushing = true;
      try {
        while (pendingRoots.size && remaining > 0) {
          const root = pendingRoots.values().next().value;
          pendingRoots.delete(root);
          remaining -= 1;
          frameRootsUsed += 1;
          if (root.isConnected === false) {
            clearTraversalCursor(root);
            continue;
          }
          scanRoot(root);
        }
      } finally {
        flushing = false;
      }
      for (const root of resumedRoots) addPendingRoot(root);
      resumedRoots.clear();
      if (pendingRoots.size && active) schedulePendingFlush();
    };

    const buttonOrRoleControls = /^button(?:,\s*\[role=[\w-]+\])*$/.test(mutationSelector);
    const directControlFor = (root) => {
      if (!(root instanceof HTMLElement)) return null;
      // Native buttons and role controls are the common shield selector. A
      // plain turn or text wrapper cannot match any of its role alternatives.
      if (buttonOrRoleControls && root.nodeType === 1) {
        if (root.tagName === "BUTTON") return root;
        if (root.hasAttribute?.("role") === false) return null;
      }
      return root.matches?.(mutationSelector) ? root : null;
    };
    const mutationRoot = (node) => {
      if (node instanceof HTMLElement) return node;
      return node?.parentElement instanceof HTMLElement ? node.parentElement : null;
    };
    const matchesCritical = criticalContextSelector
      ? (node) => node.matches?.(criticalContextSelector)
      : defaultCriticalContext;
    const matchesTurn = streamingTurnSelector === conversationTurnSelector
      ? isConversationTurn : (node) => node.matches?.(streamingTurnSelector);
    const emptyContext = { turn: false, critical: false, control: null };
    const targetContext = (target, contexts) => {
      if (!target) return emptyContext;
      if (contexts.has(target)) return contexts.get(target);
      // Sibling targets inherit the same turn, portal and containing control.
      // Rebuild this map for delivery since nodes may move before the frame.
      const path = [];
      let ancestor = target;
      while (ancestor && !contexts.has(ancestor)) {
        path.push(ancestor);
        ancestor = ancestor.parentElement;
      }
      let context = contexts.get(ancestor) || emptyContext;
      for (let index = path.length - 1; index >= 0; index -= 1) {
        const node = path[index];
        context = {
          turn: context.turn || matchesTurn(node),
          critical: context.critical || matchesCritical(node),
          control: directControlFor(node) || context.control,
        };
        contexts.set(node, context);
      }
      return context;
    };
    const inOrdinaryTurn = (node, target, context, contexts) => {
      if (context.critical) return false;
      if (node.parentElement === target) {
        return (context.turn || matchesTurn(node)) && !matchesCritical(node);
      }
      const current = targetContext(node, contexts);
      return (context.turn || current.turn) && !current.critical;
    };
    const hasDirectControlMutation = (mutations) => {
      const contexts = new Map();
      const probed = new Set();
      const probeTurnControl = (control) => {
        if (probed.size >= 8 || probed.has(control)) return false;
        probed.add(control);
        return isControl(control);
      };
      for (const mutation of mutations || []) {
        const target = mutationRoot(mutation?.target);
        const control = target?.closest ? target.closest(mutationSelector) : directControlFor(target);
        if (control instanceof HTMLElement) {
          const context = targetContext(target, contexts);
          if (!context.turn || context.critical || probeTurnControl(control)) return true;
        }
        if (mutation?.type === "attributes") continue;
        for (const node of mutation?.addedNodes || []) {
          if (!directControlFor(node)) continue;
          const context = targetContext(target, contexts);
          if (!inOrdinaryTurn(node, target, context, contexts) || probeTurnControl(node)) return true;
        }
      }
      return false;
    };

    const blockBeforePaint = (root) => {
      if (!(root instanceof HTMLElement) || root.isConnected === false) return 0;
      if (normalizedProbeNodeLimit === 0) return 0;
      // Probe a bounded prefix before deferring. A deep querySelector() would
      // still traverse the entire streamed subtree even though the following
      // inspection is budgeted, which defeats the frame budget on large roots.
      const result = scanRoot(root, {
        maxNodes: Math.min(normalizedNodeLimit, normalizedProbeNodeLimit),
        restart: true,
      });
      // Block callbacks without cursor progress use an opaque full-root scan.
      // Keep their previous deferred behavior instead of assuming no controls.
      return result.progressed ? 1 : 0;
    };

    const queueMutationRoot = (root, probeBudget, direct) => {
      if (!active) return;
      if (direct) {
        if (isControl(root)) scanRoot(root, { restart: true });
        return;
      }
      if (
        (deliveringScheduledFrame === null || lastFlushFrame === deliveringScheduledFrame)
        && probeBudget.remaining > 0
      ) {
        probeBudget.remaining -= 1;
        if (blockBeforePaint(root) > 0) return;
      }
      addPendingRoot(root);
    };

    const unsubscribeMutations = document.documentElement
      ? subscribeMutations((mutations) => {
        const contexts = new Map();
        const probeBudget = { remaining: 8 };
        const deliveredRoots = [];
        queuedThisDelivery = deliveredRoots;
        try {
          for (const mutation of mutations) {
            const target = mutationRoot(mutation.target);
            const context = targetContext(target, contexts);
            if (context.control) queueMutationRoot(context.control, probeBudget, true);
            if (mutation.type === "attributes") continue;

            for (const node of mutation.addedNodes || []) {
              if (!(node instanceof HTMLElement)) continue;
              const direct = directControlFor(node);
              if (!direct && inOrdinaryTurn(node, target, context, contexts)) continue;
              // A thread can mount hundreds of turns in one childList record.
              // Keep menus as single resumable roots and split only turn containers.
              if (!direct && !context.critical && node.children?.length
                && Array.prototype.some.call(node.children, matchesTurn) && !targetContext(node, contexts).critical) {
                const availableSlots = Math.max(0, normalizedPendingRootLimit - pendingRoots.size);
                const eligible = [];
                for (const child of node.children) {
                  if (!(child instanceof HTMLElement)) continue;
                  const control = directControlFor(child);
                  if (control || !matchesTurn(child) || matchesCritical(child)) {
                    eligible.push([child, control]);
                    if (eligible.length > availableSlots) break;
                  }
                }
                if (eligible.length <= availableSlots) {
                  for (const [child, control] of eligible) queueMutationRoot(child, probeBudget, control);
                  continue;
                }
              }
              queueMutationRoot(node, probeBudget, direct);
            }
          }
        } finally {
          queuedThisDelivery = null;
        }
        if (pendingRoots.size) {
          if (deliveringScheduledFrame !== null && lastFlushFrame !== deliveringScheduledFrame) {
            cancelPendingFlush?.();
            flushPendingRoots(deliveringScheduledFrame);
          } else if (deliveringScheduledFrame !== null && deliveredRoots.length) {
            // This frame already ran an earlier flush (e.g. a continuing root or prior batch).
            // Scan roots queued by this delivery within the remaining frame root budget so
            // newly mounted menus/portals are still blocked before the current frame paints.
            for (const root of deliveredRoots) {
              if (frameRootsUsed >= normalizedFrameRootLimit) break;
              if (!pendingRoots.delete(root)) continue;
              frameRootsUsed += 1;
              if (root.isConnected === false) {
                clearTraversalCursor(root);
                continue;
              }
              scanRoot(root);
            }
            if (pendingRoots.size && active) schedulePendingFlush();
          } else {
            schedulePendingFlush();
          }
        }
      }, {
        attributes: true,
        attributeFilter,
        childList: true,
        requiresSynchronousDelivery: hasDirectControlMutation,
      })
      : null;

    const stopControlEvent = (event) => {
      const control = event.target instanceof Element
        ? event.target.closest(eventSelector)
        : null;
      if (!isControl(control)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    };
    const eventNames = ["pointerdown", "click", "keydown"];
    eventNames.forEach((eventName) => {
      document.addEventListener(eventName, stopControlEvent, true);
    });

    return Object.freeze({
      cleanup: () => {
        if (!active) return;
        active = false;
        unsubscribeMutations?.();
        if (flushTimer) cancelPendingFlush?.();
        flushTimer = 0;
        cancelPendingFlush = null;
        lastFlushFrame = null;
        frameRootsUsed = 0;
        queuedThisDelivery = null;
        pendingRoots.clear();
        resumedRoots.clear();
        eventNames.forEach((eventName) => {
          document.removeEventListener(eventName, stopControlEvent, true);
        });
      },
      observerInstalled: unsubscribeMutations !== null,
    });
  };

  window.__codeyMutationDispatcher = Object.freeze({
    controlDescriptor,
    createScopedObserver,
    createShieldLifecycle,
    snapshot: () => Object.freeze({
      attributeFilter: installedMutationOptions?.attributeFilter
        ? [...installedMutationOptions.attributeFilter]
        : null,
      attributeOldValue: Boolean(installedMutationOptions?.attributeOldValue),
      observerInstalled: mutationObserver !== null,
      subscriberCount: mutationSubscribers.size,
    }),
    subscribe: subscribeMutations,
  });
  window.__codeyCall = (path, payload = {}, options = {}) => callBridge(path, payload, options);
})();
