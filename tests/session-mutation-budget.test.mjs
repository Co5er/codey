import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { FakeElementCore } from "./helpers/fake-element.mjs";

const source = readFileSync(new URL("../public/codey-inject.js", import.meta.url), "utf8");

class FakeElement extends FakeElementCore {
  constructor(tag = "div", attributes = {}) {
    super(tag, { attributes, connected: true });
    this.className = "";
    const classes = new Set();
    this.classList = {
      add: (value) => classes.add(value),
      contains: (value) => classes.has(value),
      remove: (value) => classes.delete(value),
      toggle: (value, enabled) => {
        if (enabled === undefined) enabled = !classes.has(value);
        if (enabled) classes.add(value);
        else classes.delete(value);
        return enabled;
      },
    };
  }

  get previousElementSibling() {
    if (!this.parentElement) return null;
    const index = this.parentElement.children.indexOf(this);
    return index > 0 ? this.parentElement.children[index - 1] : null;
  }

  hasAttribute(name) {
    return (name === "data-codey-message-id" && this.dataset.codeyMessageId !== undefined)
      || super.hasAttribute(name);
  }

  getBoundingClientRect() {
    return { top: 100, bottom: 124, left: 100, right: 124, width: 24, height: 24 };
  }

  getClientRects() {
    return [this.getBoundingClientRect()];
  }
}

function sourceWithBudget(name, value) {
  const pattern = new RegExp(`const ${name} = [^;]+;`);
  assert.match(source, pattern);
  return source.replace(pattern, `const ${name} = ${value};`);
}

function withSessionMutationTestHooks(runtimeSource) {
  const marker = "window.__codeySessionToolsInstall = {";
  assert.equal(runtimeSource.split(marker).length - 1, 1);
  return runtimeSource.replace(marker, `${marker}
    __codeyTestHooks: {
      deferredMutationIdentityIndex,
      enqueueMutationBatchTask,
      removeDeferredMutationTask,
    },`);
}

function fixture({ replacements = {}, sourceTransform = null, now = () => 1_000 } = {}) {
  let sequence = 0;
  let wallTime = 1_800_000_000_000;
  const timeouts = new Map();
  const intervals = new Map();
  const idleCallbacks = new Map();
  const animationFrames = new Map();
  const microtasks = [];
  const observers = [];
  const document = new FakeElement("document");
  document.body = new FakeElement("body");
  document.documentElement = new FakeElement("html");
  document.appendChild(document.documentElement);
  document.documentElement.appendChild(document.body);
  document.visibilityState = "visible";
  document.scripts = [];
  document.createElement = (tag) => new FakeElement(tag);
  const placeholders = new Map();
  document.getElementById = (id) => {
    if (!placeholders.has(id)) {
      const element = new FakeElement("div", { id });
      if (id === "codey-message-toolbar") element.hidden = true;
      placeholders.set(id, element);
    }
    return placeholders.get(id);
  };
  document.querySelectorAll = (selector) => (
    FakeElementCore.prototype.querySelectorAll.call(document, selector)
  );

  const window = new FakeElement("window");
  Object.assign(window, {
    cancelAnimationFrame: (id) => animationFrames.delete(id),
    cancelIdleCallback: (id) => idleCallbacks.delete(id),
    clearInterval: (id) => intervals.delete(id),
    clearTimeout: (id) => timeouts.delete(id),
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    localStorage: { length: 0, key() {}, getItem() {}, setItem() {} },
    queueMicrotask(callback) {
      microtasks.push(callback);
    },
    requestAnimationFrame: (callback) => {
      const id = ++sequence;
      animationFrames.set(id, callback);
      return id;
    },
    requestIdleCallback(callback) {
      const id = ++sequence;
      idleCallbacks.set(id, callback);
      return id;
    },
    setInterval(callback) {
      const id = ++sequence;
      intervals.set(id, callback);
      return id;
    },
    setTimeout(callback, delay = 0) {
      const id = ++sequence;
      timeouts.set(id, { callback, delay });
      return id;
    },
  });
  window.window = window;

  let runtimeSource = sourceTransform ? sourceTransform(source) : source;
  for (const [name, value] of Object.entries(replacements)) {
    runtimeSource = runtimeSource.replace(
      new RegExp(`const ${name} = [^;]+;`),
      `const ${name} = ${value};`,
    );
  }
  const context = vm.createContext({
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    console,
    Date: class extends Date { static now() { return wallTime; } },
    document,
    Element: FakeElement,
    HTMLElement: FakeElement,
    location: { pathname: "/", search: "" },
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.connected = false;
        this.options = null;
        observers.push(this);
      }

      observe(_target, options) {
        this.connected = true;
        this.options = options;
      }

      disconnect() {
        this.connected = false;
      }
    },
    Node: { TEXT_NODE: 3 },
    performance: { now },
    TextEncoder,
    URL,
    URLSearchParams,
    window,
  });

  return {
    advanceNow(ms) { wallTime += ms; },
    animationFrames,
    document,
    emit: (mutations) => observers[0]?.callback(mutations),
    load: () => vm.runInContext(runtimeSource, context),
    microtasks,
    observers,
    runTimeout(delay) {
      const entry = [...timeouts].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `missing timeout with delay ${delay}`);
      timeouts.delete(entry[0]);
      return entry[1].callback();
    },
    runAnimationFrame() {
      const entry = animationFrames.entries().next().value;
      assert.ok(entry, "missing animation frame");
      animationFrames.delete(entry[0]);
      return entry[1]();
    },
    timeouts,
    window,
  };
}

function drainDeferredMutations(runtime, afterEach = null) {
  let count = 0;
  while (runtime.animationFrames.size || runtime.microtasks.length) {
    const nextMicrotask = runtime.microtasks.shift();
    if (nextMicrotask) nextMicrotask();
    if (runtime.animationFrames.size) runtime.runAnimationFrame();
    if (!nextMicrotask && !runtime.animationFrames.size) break;
    afterEach?.();
    count += 1;
    assert.ok(count < 10_000, "deferred mutation flush did not settle");
  }
}

function mutation(target, { addedNodes = [], removedNodes = [] } = {}) {
  return { type: "childList", target, addedNodes, removedNodes };
}

function attributeMutation(target, attributeName = "data-testid") {
  return { type: "attributes", target, attributeName, oldValue: null };
}

function orderedTarget(label, events) {
  const target = new FakeElement("div");
  const closest = target.closest.bind(target);
  target.closest = (selector) => {
    // Turn containment is checked on intake. Sidebar context is resolved only on delivery.
    if (selector === "[data-app-action-sidebar-thread-row]") events.push(label);
    return closest(selector);
  };
  return target;
}

test("many project rows share one navigation subtree check for class observation", () => {
  const runtime = fixture();
  runtime.window.__codeyMutationDispatcher = {
    subscribe: () => () => {}, snapshot: () => ({ observerInstalled: true }),
  };
  const nav = runtime.document.body.appendChild(new FakeElement("nav"));
  for (let i = 0; i < 300; i += 1) {
    nav.appendChild(new FakeElement("div", { "data-app-action-sidebar-thread-row": "" }));
  }
  let subtreeChecks = 0;
  const query = nav.querySelector.bind(nav);
  nav.querySelector = (selector) => {
    if (selector === "[data-turn-key]") subtreeChecks += 1;
    return query(selector);
  };
  runtime.load();
  assert.equal(subtreeChecks, 1);
  assert.equal(runtime.observers.length, 1);
  assert.deepEqual([...runtime.observers[0].options.attributeFilter], ["class"]);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("incremental scans retain overflow beyond the root budget", () => {
  const runtime = fixture({
    replacements: { maxIncrementalScanRootsPerFlush: 2 },
  });
  runtime.load();
  const roots = Array.from({ length: 5 }, (_, index) => new FakeElement("nav", {
    "data-app-action-sidebar-thread-id": `thread-${index}`,
  }));
  runtime.document.body.append(...roots);
  runtime.emit(roots.map((root) => mutation(runtime.document.body, { addedNodes: [root] })));

  runtime.runTimeout(60);
  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.scannedRoots, 2);
  assert.equal(stats.pending, 3);

  while (stats.pending) {
    runtime.runTimeout(60);
    stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  }
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.scannedRoots, roots.length);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("a zero time budget scans one root and leaves the rest queued", () => {
  const runtime = fixture({
    replacements: { maxIncrementalScanDurationMs: 0 },
  });
  runtime.load();
  const roots = Array.from({ length: 3 }, (_, index) => new FakeElement("nav", {
    "data-app-action-sidebar-thread-id": `timed-${index}`,
  }));
  runtime.document.body.append(...roots);
  runtime.emit(roots.map((root) => mutation(runtime.document.body, { addedNodes: [root] })));

  runtime.runTimeout(60);
  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.scannedRoots, 1);
  assert.equal(stats.pending, roots.length - 1);

  while (stats.pending) {
    runtime.runTimeout(60);
    stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  }
  assert.equal(stats.scannedRoots, roots.length);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("a mutation larger than the node budget is split without losing deferred nodes", () => {
  const runtime = fixture();
  runtime.load();
  const nodes = Array.from({ length: 1_000 }, () => new FakeElement());
  runtime.emit([mutation(runtime.document.body, { addedNodes: nodes })]);

  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.nodes, nodes.length);
  assert.equal(stats.pendingNodes, nodes.length - 256);
  assert.equal(runtime.microtasks.length, 1);
  assert.equal(runtime.animationFrames.size, 0);

  drainDeferredMutations(runtime);
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred text and comment nodes do not interrupt a later sidebar update", () => {
  const runtime = fixture();
  runtime.load();
  const row = new FakeElement("div", { "data-app-action-sidebar-thread-row": "" });
  runtime.document.body.appendChild(row);
  const addedNodes = Array.from({ length: 256 }, () => new FakeElement());
  addedNodes.push({ nodeType: 3 }, { nodeType: 8 }, row);
  runtime.emit([mutation(runtime.document.body, { addedNodes })]);
  drainDeferredMutations(runtime);
  runtime.runTimeout(60);
  const stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.scannedRoots, 1);
  assert.equal(stats.pendingNodes, 0);
  assert.equal(stats.nodes, 259);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred identities keep new work and evict stale work one task at a time", () => {
  const runtime = fixture({
    replacements: {
      maxDeferredMutationTasks: 3,
      maxDeferredMutationNodes: 3,
      maxIncrementalNodesPerBatch: 1,
    },
  });
  runtime.load();
  const targets = ["same-old", "same-middle", "same-new", "other-a", "other-b"]
    .map((threadId) => {
      const target = new FakeElement("div", { "data-app-action-sidebar-thread-id": threadId });
      target.threadClosestCalls = 0;
      const closest = target.closest.bind(target);
      target.closest = (selector) => {
        if (selector === "[data-app-action-sidebar-thread-row]") target.threadClosestCalls += 1;
        return closest(selector);
      };
      return target;
    });
  runtime.emit(targets.map((target) => mutation(target, {
    addedNodes: [new FakeElement("button")],
  })));

  drainDeferredMutations(runtime);
  assert.deepEqual(targets.map((target) => target.threadClosestCalls), [1, 0, 1, 1, 1]);
  const stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred overflow settles without Array.prototype.sort", () => {
  const runtime = fixture({
    replacements: {
      maxDeferredMutationBatches: 1,
      maxIncrementalNodesPerBatch: 2,
    },
  });
  runtime.load();
  let sortCalls = 0;
  const originalSort = Array.prototype.sort;
  Array.prototype.sort = function sort(...args) {
    sortCalls += 1;
    return originalSort.apply(this, args);
  };
  try {
    const nodes = Array.from({ length: 10 }, () => new FakeElement("span"));
    runtime.emit([mutation(runtime.document.body, { addedNodes: nodes })]);
    const stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
    assert.ok(stats.pendingNodes > 0);
  } finally {
    Array.prototype.sort = originalSort;
  }

  assert.equal(sortCalls, 0);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("removing the newest identity task restores the next newest indexed task", () => {
  const runtime = fixture({ sourceTransform: withSessionMutationTestHooks });
  runtime.load();
  const hooks = runtime.window.__codeySessionToolsInstall.__codeyTestHooks;
  const tasks = ["old", "middle", "new"].map((suffix, index) => {
    const target = new FakeElement("div", { "data-turn-key": "shared" });
    return {
      addedNodes: [new FakeElement("button")],
      critical: false,
      mutation: mutation(target, {
        addedNodes: [new FakeElement("button")],
      }),
      removedNodes: [],
      sequence: index + 1,
    };
  });
  for (const task of tasks) hooks.enqueueMutationBatchTask(task, "turn:shared");

  assert.equal(hooks.deferredMutationIdentityIndex.get("turn:shared"), tasks[2]);
  assert.equal(hooks.removeDeferredMutationTask(tasks[2]), true);
  assert.equal(hooks.deferredMutationIdentityIndex.get("turn:shared"), tasks[1]);
  assert.equal(hooks.removeDeferredMutationTask(tasks[1]), true);
  assert.equal(hooks.deferredMutationIdentityIndex.get("turn:shared"), tasks[0]);
  assert.equal(hooks.removeDeferredMutationTask(tasks[0]), true);
  assert.equal(hooks.deferredMutationIdentityIndex.has("turn:shared"), false);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("dispose clears overflow records and invalidates the queued flush", () => {
  const runtime = fixture();
  runtime.load();
  const events = [];
  const targets = Array.from({ length: 620 }, (_, index) => (
    orderedTarget(String(index), events)
  ));
  runtime.emit(targets.map((target) => attributeMutation(target)));

  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.ok(stats.pending > 0);
  assert.equal(events.length, 512);
  const queuedFlush = runtime.microtasks.shift();
  assert.equal(typeof queuedFlush, "function");
  runtime.window.__codeySessionToolsInstall.dispose();
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
  queuedFlush();
  assert.equal(events.length, 512);
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
});

test("large added and removed subtrees reuse containment results per selector", () => {
  const runtime = fixture();
  runtime.load();
  const addedRoot = new FakeElement();
  const addedNested = addedRoot.appendChild(new FakeElement());
  addedNested.appendChild(new FakeElement("button"));
  let addedRootQueries = 0;
  let addedNestedQueries = 0;
  const rootQuerySelector = addedRoot.querySelector.bind(addedRoot);
  const nestedQuerySelector = addedNested.querySelector.bind(addedNested);
  addedRoot.querySelector = (selector) => {
    if (String(selector).includes("button")) addedRootQueries += 1;
    return rootQuerySelector(selector);
  };
  addedNested.querySelector = (selector) => {
    if (String(selector).includes("button")) addedNestedQueries += 1;
    return nestedQuerySelector(selector);
  };

  const removedRoot = new FakeElement();
  const removedTurn = removedRoot.appendChild(new FakeElement("div", {
    "data-turn-key": "removed-turn",
  }));
  let removedRootQueries = 0;
  let removedTurnQueries = 0;
  const removedRootQuerySelector = removedRoot.querySelector.bind(removedRoot);
  const removedTurnQuerySelector = removedTurn.querySelector.bind(removedTurn);
  removedRoot.querySelector = (selector) => {
    if (String(selector).includes("data-turn-key")) removedRootQueries += 1;
    return removedRootQuerySelector(selector);
  };
  removedTurn.querySelector = (selector) => {
    if (String(selector).includes("data-turn-key")) removedTurnQueries += 1;
    return removedTurnQuerySelector(selector);
  };

  runtime.emit([
    mutation(runtime.document.body, { addedNodes: [addedRoot] }),
    mutation(runtime.document.body, { addedNodes: [addedNested] }),
    mutation(runtime.document.body, { removedNodes: [removedRoot] }),
    mutation(runtime.document.body, { removedNodes: [removedTurn] }),
  ]);

  assert.equal(addedRootQueries + addedNestedQueries + removedRootQueries + removedTurnQueries, 3);
  assert.equal(addedNestedQueries, 0);
  assert.equal(removedRootQueries, 2);
  assert.equal(removedTurnQueries, 0);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("mutation pre-processing caps DOM probes before records are deferred", () => {
  const runtime = fixture();
  runtime.load();
  let probes = 0;
  const records = Array.from({ length: 620 }, () => {
    const node = new FakeElement("span");
    node.querySelector = (selector) => {
      if (!String(selector).includes("button")) probes += 1;
      return null;
    };
    return mutation(runtime.document.body, { addedNodes: [node] });
  });

  runtime.emit(records);

  const stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(probes, 16);
  assert.ok(stats.pending >= records.length - 512);
  assert.ok(stats.pendingNodes > 0);
  let lastProbeCount = probes;
  let maxDeferredProbes = 0;
  drainDeferredMutations(runtime, () => {
    maxDeferredProbes = Math.max(maxDeferredProbes, probes - lastProbeCount);
    lastProbeCount = probes;
  });
  assert.ok(maxDeferredProbes <= 16, `deferred probes=${maxDeferredProbes}`);
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("mutation pre-processing does not materialize an oversized node list", () => {
  const runtime = fixture();
  runtime.load();
  let iterated = 0;
  const addedNodes = { length: 1_000 };
  for (let index = 0; index < addedNodes.length; index += 1) {
    const node = new FakeElement("span");
    node.querySelector = () => null;
    addedNodes[index] = node;
  }
  Object.defineProperty(addedNodes, Symbol.iterator, {
    value: function* iterate() {
      for (let index = 0; index < addedNodes.length; index += 1) {
        iterated += 1;
        yield addedNodes[index];
      }
    },
  });

  runtime.emit([mutation(runtime.document.body, { addedNodes })]);

  assert.ok(iterated <= 16, "unexpected full node iteration: " + iterated);
  assert.ok(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pendingNodes > 0,
  );
  drainDeferredMutations(runtime);
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pendingNodes,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred mutations preserve order across node slicing and record overflow", () => {
  const runtime = fixture();
  runtime.load();
  const labels = Array.from({ length: 620 }, (_, index) => String(index));
  const events = [];
  const targets = labels.map((label) => orderedTarget(label, events));
  const largeNodes = Array.from({ length: 300 }, () => new FakeElement("span"));
  const records = [
    mutation(targets[0], { addedNodes: largeNodes }),
    ...targets.slice(1).map((target) => attributeMutation(target)),
  ];

  runtime.emit(records);
  assert.deepEqual(events, ["0"], "later records ran before the first sliced tail");
  drainDeferredMutations(runtime);

  assert.equal(events.filter((label) => label === "0").length, 2);
  assert.ok(
    events.lastIndexOf("0") < events.indexOf("1"),
    "an earlier sliced record completed after a later record",
  );
  const firstSeen = [];
  const seen = new Set();
  for (const label of events) {
    if (seen.has(label)) continue;
    seen.add(label);
    firstSeen.push(label);
  }
  assert.deepEqual(firstSeen, labels);
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("a split mutation keeps added and removed nodes in their original order", () => {
  const runtime = fixture();
  runtime.load();
  const observed = [];
  const addedNodes = Array.from({ length: 200 }, (_, index) => {
    const node = new FakeElement("span");
    node.matches = () => {
      observed.push(`added-${index}`);
      return false;
    };
    node.querySelector = () => {
      observed.push(`added-${index}`);
      return null;
    };
    return node;
  });
  const removedNodes = Array.from({ length: 150 }, (_, index) => {
    const node = new FakeElement("span");
    node.matches = () => {
      observed.push(`removed-${index}`);
      return false;
    };
    node.querySelector = () => {
      observed.push(`removed-${index}`);
      return null;
    };
    return node;
  });

  runtime.emit([mutation(runtime.document.body, { addedNodes, removedNodes })]);
  drainDeferredMutations(runtime);

  const firstSeen = [];
  const seen = new Set();
  for (const label of observed) {
    if (seen.has(label)) continue;
    seen.add(label);
    firstSeen.push(label);
  }
  assert.deepEqual(firstSeen, [
    ...addedNodes.map((_, index) => `added-${index}`),
    ...removedNodes.map((_, index) => `removed-${index}`),
  ]);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("critical records do not reorder earlier ordinary records", () => {
  const runtime = fixture();
  runtime.load();
  const events = [];
  const ordinaryTarget = orderedTarget("ordinary", events);
  const laterTarget = orderedTarget("later-critical", events);
  const criticalNode = new FakeElement("div", { "data-turn-key": "later-turn" });

  runtime.emit([
    mutation(ordinaryTarget, { addedNodes: [new FakeElement("span")] }),
    mutation(laterTarget, { addedNodes: [criticalNode] }),
  ]);

  assert.deepEqual(events, ["ordinary", "later-critical"]);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("attributes after an exhausted node budget stay in the deferred queue", () => {
  const runtime = fixture({ replacements: { maxIncrementalNodesPerBatch: 2 } });
  runtime.load();
  const events = [];
  const firstTarget = orderedTarget("first", events);
  const attributeTarget = orderedTarget("attribute", events);
  const nodes = Array.from({ length: 4 }, () => new FakeElement("span"));

  runtime.emit([
    mutation(firstTarget, { addedNodes: nodes }),
    attributeMutation(attributeTarget),
  ]);

  assert.deepEqual(events, ["first"]);
  const stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.ok(stats.pending > 0);
  drainDeferredMutations(runtime);
  assert.deepEqual(events, ["first", "first", "attribute"]);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred overflow flushes one batch per frame and keeps record order", () => {
  const runtime = fixture({ replacements: { maxIncrementalNodesPerBatch: 2 } });
  runtime.load();
  const events = [];
  const targets = ["first", "second", "third"].map((label) => (
    orderedTarget(label, events)
  ));
  const nodes = Array.from({ length: 6 }, () => new FakeElement("span"));

  runtime.emit([
    mutation(targets[0], { addedNodes: nodes.slice(0, 4) }),
    attributeMutation(targets[1]),
    attributeMutation(targets[2]),
  ]);

  assert.deepEqual(events, ["first"]);
  assert.equal(runtime.animationFrames.size, 0);
  assert.equal(runtime.microtasks.length, 1);
  runtime.microtasks.shift()();
  assert.deepEqual(events, ["first", "first"]);
  assert.equal(runtime.animationFrames.size, 1);
  assert.ok(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending > 0,
  );

  runtime.runAnimationFrame();
  assert.deepEqual(events, ["first", "first", "second"]);
  assert.equal(runtime.animationFrames.size, 1);

  runtime.runAnimationFrame();
  assert.deepEqual(events, ["first", "first", "second", "third"]);
  assert.equal(runtime.animationFrames.size, 0);
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("deferred overflow uses zero-delay tasks when animation frames are unavailable", () => {
  const runtime = fixture({ replacements: { maxIncrementalNodesPerBatch: 2 } });
  runtime.load();
  runtime.window.requestAnimationFrame = undefined;
  const events = [];
  const targets = ["first", "second", "third"].map((label) => (
    orderedTarget(label, events)
  ));
  const nodes = Array.from({ length: 4 }, () => new FakeElement("span"));

  runtime.emit([
    mutation(targets[0], { addedNodes: nodes }),
    attributeMutation(targets[1]),
    attributeMutation(targets[2]),
  ]);
  assert.deepEqual(events, ["first"]);
  assert.equal(runtime.microtasks.length, 1);

  runtime.microtasks.shift()();
  assert.deepEqual(events, ["first", "first"]);
  assert.equal(runtime.animationFrames.size, 0);

  runtime.runTimeout(0);
  assert.deepEqual(events, ["first", "first", "second"]);
  runtime.runTimeout(0);
  assert.deepEqual(events, ["first", "first", "second", "third"]);
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("the mutation observer watches identity attributes and excludes display-only attributes", () => {
  const runtime = fixture();
  runtime.load();
  const filter = runtime.observers[0].options.attributeFilter;
  for (const attribute of [
    "class",
    "data-turn-key",
    "data-testid",
    "data-above-composer-conversation-id",
    "data-app-action-sidebar-thread-id",
  ]) {
    assert.equal(filter.includes(attribute), true, `missing ${attribute}`);
  }
  for (const attribute of [
    "style",
    "aria-label",
    "aria-hidden",
    "disabled",
    "hidden",
    "data-message-id",
    "data-message-author-role",
    "data-session-id",
    "data-thread-id",
    "data-request-user-input-auto-resolution-conversation-id",
  ]) {
    assert.equal(filter.includes(attribute), false, `unexpected ${attribute}`);
  }
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("turn-internal attributes use no deferred or completion budget while row identity still hydrates", () => {
  const runtime = fixture({ replacements: { maxIncrementalMutationRecordsPerBatch: 1 } });
  runtime.load();
  const row = runtime.document.body.appendChild(new FakeElement("article", { "data-turn-key": "" }));
  const child = row.appendChild(new FakeElement("span"));
  let otherProbes = 0;
  const closest = child.closest.bind(child);
  child.closest = selector => {
    if (selector !== "[data-turn-key]") otherProbes++;
    return closest(selector);
  };
  const changes = ["class", "data-testid", "aria-expanded", "data-message-id", "data-conversation-id"]
    .map(name => attributeMutation(child, name));
  runtime.emit([...changes, attributeMutation(row, "aria-expanded"), attributeMutation(row, "class")]);
  const stats = () => runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats().mutations, 7);
  assert.equal(stats().processedNodes, 0);
  assert.equal(stats().pending, 0);
  assert.equal(otherProbes, 0);
  assert.equal(runtime.microtasks.length + runtime.animationFrames.size + runtime.timeouts.size, 0);

  for (const [name, id] of [["data-id", "hydrated-message"], ["data-turn-key", "stable-turn"]]) {
    row.setAttribute(name, id);
    runtime.emit([attributeMutation(child, name), attributeMutation(row, name)]);
    assert.equal(stats().pending, 1);
    runtime.runTimeout(60);
    assert.equal(row.dataset.codeyMessageId, id);
    assert.equal(stats().pending, 0);
  }
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("automatic selection skips empty UI, coalesces active groups and reads all rows before any edge write", () => {
  const runtime = fixture();
  runtime.load();
  const install = runtime.window.__codeyInstallMessageSelection;
  const api = runtime.window.__codeySessionToolsInstall;
  const toolbar = runtime.document.getElementById("codey-message-toolbar");
  const wrapper = runtime.document.body.appendChild(new FakeElement("section"));
  const rows = ["one", "two"].map(id => wrapper.appendChild(new FakeElement("article", { "data-turn-key": id })));
  const events = [];
  const query = runtime.document.querySelectorAll.bind(runtime.document);
  runtime.document.querySelectorAll = selector => {
    if (selector === "[data-codey-message-id]") events.push("query");
    return query(selector);
  };
  for (const row of rows) {
    const rects = row.getClientRects.bind(row);
    row.getClientRects = () => { events.push("rect"); return rects(); };
    row.dataset = new Proxy(row.dataset, {
      set(data, key, value) {
        events.push(key.startsWith("codeySelected") ? "edge" : "install");
        return Reflect.set(data, key, value);
      },
      deleteProperty(data, key) {
        if (key.startsWith("codeySelected")) events.push("edge");
        return Reflect.deleteProperty(data, key);
      },
    });
  }
  install(wrapper);
  assert.ok(events.includes("install"));
  assert.equal(events.includes("query"), false);
  assert.equal(events.slice(events.indexOf("install")).includes("rect"), false);
  assert.equal(runtime.animationFrames.size, 0);
  events.length = 0;
  install(rows[0]);
  assert.deepEqual(events, [], "a stable empty turn needs no layout read");

  api.selectRow(rows[0], {});
  api.selectRow(rows[1], {});
  assert.equal(toolbar.hidden, false);
  assert.equal(rows[1].dataset.codeySelectedPrevious, "true", "interactive selection is synchronous");
  delete rows[0].dataset.codeySelectedNext;
  events.length = 0;
  install(wrapper);
  install(wrapper);
  assert.ok(events.includes("install"));
  assert.equal(events.includes("query"), false);
  assert.equal(runtime.animationFrames.size, 1);
  events.length = 0;
  runtime.runAnimationFrame();
  assert.deepEqual(events, ["query", "rect", "rect", "edge"]);
  assert.equal(rows[0].dataset.codeySelectedNext, "true");
  install(wrapper);
  events.length = 0;
  runtime.runAnimationFrame();
  assert.deepEqual(events, ["query", "rect", "rect"], "unchanged grouping performs no edge writes");

  install(wrapper);
  api.clearMessageSelection();
  assert.equal(toolbar.hidden, true);
  assert.equal(runtime.animationFrames.size, 0);
  rows[1].dataset.codeySelectedNext = "true";
  install(rows[1]);
  runtime.runAnimationFrame();
  assert.equal(rows[1].dataset.codeySelectedNext, undefined, "residual grouping is cleared with no selection");
  toolbar.hidden = false;
  install(wrapper);
  assert.equal(runtime.animationFrames.size, 1);
  api.dispose();
  assert.equal(runtime.animationFrames.size, 0);
});

test("Enter searches near focus, revalidates its dictation cache and never sweeps all document buttons", () => {
  const runtime = fixture();
  runtime.load();
  const { document, window } = runtime;
  const main = document.body.appendChild(new FakeElement("main"));
  const footer = main.appendChild(new FakeElement("footer"));
  const input = footer.appendChild(new FakeElement("textarea"));
  const globalQueries = [];
  const queryDocument = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => {
    globalQueries.push(selector);
    assert.ok(selector.split(", ").every(part => part === "[data-dictation-recording-controls]" || /^\[aria-label="[^"]+"(?: i)?\]$/.test(part)), selector);
    return queryDocument(selector);
  };
  document.body.querySelectorAll = document.documentElement.querySelectorAll = () => assert.fail("rescanned document roots");
  const enter = target => {
    let blocked = false;
    window.dispatchEvent({ type: "keydown", target, key: "Enter", preventDefault() { blocked = true; } });
    return blocked;
  };
  assert.equal(enter(input), false);
  assert.equal(globalQueries.length, 1);
  const cancel = footer.appendChild(new FakeElement("button", { "aria-label": "Cancel" }));
  const submit = footer.appendChild(new FakeElement("button", { "aria-label": "Transcribe and send" }));
  let clicks = 0;
  submit.click = () => clicks++;
  assert.equal(enter(cancel), true);
  assert.equal(globalQueries.length, 1, "local dictation does not query the document");
  const queryFooter = footer.querySelectorAll;
  footer.querySelectorAll = () => assert.fail("valid cached button was searched again");
  assert.equal(enter(input), true);
  assert.equal(clicks, 2);
  footer.querySelectorAll = queryFooter;
  const dialog = document.body.appendChild(new FakeElement("dialog"));
  assert.equal(enter(dialog), false);
  assert.equal(globalQueries.length, 1, "an unrelated modal never falls back to a global search");
  submit.setAttribute("aria-label", "Stop dictation");
  assert.equal(enter(cancel), false);
  submit.remove();
  const globalSubmit = document.body.appendChild(new FakeElement("button", { "aria-label": "Send dictated message" }));
  let globalClicks = 0;
  globalSubmit.click = () => globalClicks++;
  const queriesBeforeFallback = globalQueries.length;
  assert.equal(enter(input), true);
  assert.equal(globalQueries.length, queriesBeforeFallback + 1);
  assert.equal(globalClicks, 1);
  assert.equal(clicks, 2);
  globalSubmit.setAttribute("hidden", "");
  assert.equal(enter(input), false);
  globalSubmit.removeAttribute("hidden");

  let nested = dialog;
  for (let depth = 0; depth < 6; depth++) nested = nested.appendChild(new FakeElement("div"));
  const modalInput = nested.appendChild(new FakeElement("textarea"));
  const modalSubmit = dialog.appendChild(new FakeElement("button", { "aria-label": "转录并发送" }));
  let modalClicks = 0;
  modalSubmit.click = () => modalClicks++;
  const queriesBeforeModal = globalQueries.length;
  assert.equal(enter(modalInput), true);
  assert.equal(modalClicks, 1);
  assert.equal(globalQueries.length, queriesBeforeModal);
  assert.equal(globalClicks, 1, "the modal ignores the cached button outside it");
  modalSubmit.remove();
  assert.equal(enter(modalInput), false);
  assert.equal(globalQueries.length, queriesBeforeModal);
  window.__codeySessionToolsInstall.dispose();
});

test("window focus staggers session work once per cooldown and disposal cancels outstanding timers", () => {
  const runtime = fixture();
  const calls = [];
  runtime.window.__codexSessionDeleteBridge = async path => { calls.push(path); return { status: "ok" }; };
  runtime.load();
  const focus = () => runtime.window.dispatchEvent({ type: "focus" });
  const delays = () => [...runtime.timeouts.values()].map(timer => timer.delay);
  focus();
  focus();
  assert.deepEqual(delays(), [100, 400, 500]);
  assert.deepEqual(calls, []);
  runtime.runTimeout(100);
  assert.deepEqual(calls, ["/session/wake-watcher"]);
  runtime.runTimeout(400);
  runtime.runTimeout(500);
  runtime.advanceNow(1_499);
  focus();
  assert.deepEqual(delays(), [30_000]);
  runtime.advanceNow(1);
  focus();
  assert.deepEqual(delays(), [30_000, 100, 400, 500]);
  runtime.runTimeout(100);
  runtime.advanceNow(-5_000);
  focus();
  assert.deepEqual(delays(), [30_000, 100, 400, 500], "a backward clock starts a fresh cooldown");
  runtime.window.__codeySessionToolsInstall.dispose();
  focus();
  assert.deepEqual(delays(), []);
});

test("telemetry cumulatively counts immediate and deferred flush work", () => {
  let time = 0;
  const runtime = fixture({
    replacements: { maxIncrementalNodesPerBatch: 2 }, now: () => time++,
  });
  runtime.load();
  runtime.emit([mutation(runtime.document.body)]);
  const first = { ...runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"] };
  assert.equal(first.mutations, 1);
  assert.equal(first.calls, 1);
  assert.equal(first.items, 1);

  runtime.emit([mutation(runtime.document.body, {
    addedNodes: Array.from({ length: 5 }, () => new FakeElement("button")),
  })]);
  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.mutations, 2);
  assert.equal(stats.nodes, 5);
  assert.equal(stats.skipped, 1);
  assert.ok(stats.pendingNodes > 0);
  assert.equal(stats.calls, 2);
  assert.equal(stats.items, 2);

  drainDeferredMutations(runtime);
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.mutations, 2);
  assert.equal(stats.nodes, 5);
  // Two original deliveries and two deferred slices of the second record.
  assert.equal(stats.calls, 4);
  assert.equal(stats.items, 4);
  assert.ok(stats.totalMs > first.totalMs);
  assert.ok(stats.maxMs >= first.maxMs);
  assert.ok(stats.timing.handleMs > 0);
  assert.ok(stats.timing.flushMs > 0);
  assert.equal(stats.totalMs, stats.timing.handleMs + stats.timing.flushMs);
  assert.equal(stats.timing.scanMs, 0);
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
  runtime.window.__codeySessionToolsInstall.dispose();
});

test("dispose clears deferred task and node telemetry", () => {
  const runtime = fixture();
  runtime.load();
  runtime.emit([mutation(runtime.document.body, {
    addedNodes: Array.from({ length: 600 }, () => new FakeElement()),
  })]);
  let stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.ok(stats.pending > 0);
  assert.ok(stats.pendingNodes > 0);

  runtime.window.__codeySessionToolsInstall.dispose();
  stats = runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"];
  assert.equal(stats.pending, 0);
  assert.equal(stats.pendingNodes, 0);
});

test("session identity attribute changes refresh message selection without full-body sidebar scans", () => {
  const runtime = fixture();
  runtime.load();
  const composer = runtime.document.body.appendChild(new FakeElement("div", {
    "data-above-composer-conversation-id": "session-a",
  }));
  const turn = runtime.document.body.appendChild(new FakeElement("div", {
    "data-turn-key": "turn-1",
  }));
  let bodySidebarQueries = 0;
  const originalBodyQuerySelectorAll = runtime.document.body.querySelectorAll.bind(
    runtime.document.body,
  );
  runtime.document.body.querySelectorAll = (selector) => {
    if (String(selector).includes("data-app-action-sidebar")) {
      bodySidebarQueries += 1;
    }
    return originalBodyQuerySelectorAll(selector);
  };

  composer.setAttribute("data-above-composer-conversation-id", "session-b");
  runtime.emit([
    attributeMutation(composer, "data-above-composer-conversation-id"),
  ]);
  runtime.runTimeout(60);

  assert.equal(bodySidebarQueries, 0);
  assert.equal(turn.dataset.codeyMessageId, "turn-1");
  assert.equal(
    runtime.window.__codeyObserverStats["codey-inject.sessionToolMutations"].pending,
    0,
  );
  runtime.window.__codeySessionToolsInstall.dispose();
});
