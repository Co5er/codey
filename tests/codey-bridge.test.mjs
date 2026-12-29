import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { FakeElementCore } from "./helpers/fake-element.mjs";

const source = await readFile(
  new URL("../public/codey-bridge.js", import.meta.url),
  "utf8",
);

function createRuntime({
  fetch = undefined,
  HTMLElement: FakeHTMLElement = class {},
  now = () => 0,
  requestAnimationFrame = undefined,
  statsig = undefined,
  setTimeout = undefined,
} = {}) {
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnects = 0;
      this.options = null;
      observers.push(this);
    }

    disconnect() {
      this.disconnects += 1;
    }

    observe(_target, options) {
      this.options = options;
    }
  }
  const document = {
    activeEventListeners: new Map(),
    addEventListener(name, listener) {
      this.activeEventListeners.set(name, listener);
    },
    documentElement: {},
    removeEventListener(name) {
      this.activeEventListeners.delete(name);
    },
  };
  const context = {
    Date,
    document,
    Element: FakeHTMLElement,
    HTMLElement: FakeHTMLElement,
    MutationObserver: FakeMutationObserver,
    performance: { now },
    window: null,
  };
  const window = {
    __STATSIG__: statsig,
    fetch,
    requestAnimationFrame,
    setTimeout,
  };
  window.window = window;
  context.window = window;
  vm.runInNewContext(source, context);
  return {
    context,
    document,
    FakeHTMLElement,
    observers,
    source,
    window,
  };
}

test("bridge reinstall isolates callbacks and timeouts when document request ids repeat", async () => {
  const transport = await readFile(
    new URL("../vendor/CodeyRuntime/crates/codey-runtime-core/src/bridge_transport.js", import.meta.url),
    "utf8",
  );
  const { window, context } = createRuntime();
  const messages = [];
  const timeouts = [];
  window.crypto = webcrypto;
  window.binding = (payload) => messages.push(JSON.parse(payload));
  window.setTimeout = (callback) => timeouts.push(callback);
  window.clearTimeout = () => {};
  vm.runInNewContext(transport, context)("binding", "session");
  const oldBridge = window.__codexSessionDeleteBridge;
  const pending = window.__codeyCall("/old", {}, { timeoutMs: 500 });
  const old = messages.at(-1);
  assert.equal(old.sessionId, "session");
  assert.match(old.docId, /^[0-9a-f]{32}$/);

  vm.runInNewContext(source, context);
  assert.equal((await pending).code, "bridge_reinstalled");
  assert.equal((await oldBridge("/obsolete")).code, "bridge_reinstalled");
  assert.equal(messages.at(-2).type, "retire");
  assert.equal(messages.at(-1).type, "document");
  const current = window.__codeyCall("/current");
  const next = messages.at(-1);
  assert.notEqual(next.docId, old.docId);
  assert.equal(next.id, old.id);
  timeouts[0]();
  window.__codexSessionDeleteResolve(old.docId, old.id, "stale");
  window.__codexSessionDeleteReject(old.docId, old.id, "stale");
  assert.equal(window.__codexSessionDeleteCallbacks.size, 1);
  window.__codexSessionDeleteResolve(next.docId, next.id, "current");
  assert.equal(await current, "current");
  const rejected = window.__codeyCall("/reject");
  window.__codexSessionDeleteReject(next.docId, messages.at(-1).id, "error");
  assert.equal((await rejected).code, "bridge_request_failed");
  assert.equal(window.__codexSessionDeleteCallbacks.size, 0);
});

test("file contents copy checks local metadata before reading a large or binary file (#69588, #56051)", async () => {
  const { window, document } = createRuntime();
  const alerts = [];
  document.getElementById = () => null;
  document.createElement = () => ({ dataset: {}, setAttribute() {} });
  document.documentElement.appendChild = (node) => {
    if (node.dataset.tone === "error") alerts.push(node.textContent);
  };
  const copy = window.__codeySharedRuntime.copyLocalFileContents;
  let reads = 0;
  const read = () => { reads += 1; return true; };
  const limit = 16 * 1024 * 1024;
  const inspections = [];
  assert.equal(await copy("file.txt", read), false);
  assert.match(alerts.at(-1), /文件检查服务不可用/);
  let metadata;
  window.__codeyAppServices = { workspaceFiles: { async inspect(options) {
    inspections.push(options);
    if (metadata instanceof Error) throw metadata;
    return { isFile: true, ...metadata };
  } } };
  metadata = { sizeBytes: 310 * 1024 * 1024 };
  assert.equal(await copy("large.mp4", read), false);
  assert.deepEqual({ ...inspections[0] }, {
    hostId: "local", path: "large.mp4", bypassCache: true,
    contentSampleByteLimit: 4096, contentSampleMaxFileBytes: limit,
  });
  assert.match(alerts.at(-1), /16 MiB/);
  for (const [file, contentKind] of [
    ["sample.png", "image"], ["small.zip", "archive"], ["sample.mp4", "video"],
    ["sound.mp3", "audio"], ["document.pdf", "pdf"], ["data.bin", "binary"],
  ]) {
    metadata = { sizeBytes: 1024, contentKind };
    assert.equal(await copy(file, read), false);
    assert.match(alerts.at(-1), /二进制/);
  }
  metadata = { isFile: false, sizeBytes: 0 };
  assert.equal(await copy("pipe", read), false);
  assert.match(alerts.at(-1), /普通文件/);
  metadata = new Error("EACCES");
  assert.equal(await copy("denied.txt", read), false);
  assert.match(alerts.at(-1), /EACCES/);
  assert.equal(reads, 0);
  metadata = { sizeBytes: limit, contentKind: "text" };
  assert.equal(await copy("source.txt", read), true);
  metadata = { sizeBytes: 1024, contentKind: "image" };
  assert.equal(await copy("icon.SVG", read), true);
  assert.equal(reads, 2);
  assert.equal(alerts.length, 10);
});

function createLifecycleRuntime(HTMLElement) {
  const animationFrames = new Map();
  let nextAnimationFrameId = 1;
  const runtime = createRuntime({
    HTMLElement,
    requestAnimationFrame(callback) {
      const id = nextAnimationFrameId;
      nextAnimationFrameId += 1;
      animationFrames.set(id, callback);
      return id;
    },
  });
  runtime.window.cancelAnimationFrame = (id) => animationFrames.delete(id);
  runtime.document.documentElement = new runtime.FakeHTMLElement();
  runtime.document.documentElement.isConnected = true;
  runtime.document.documentElement.contains = () => false;
  runtime.document.documentElement.matches = () => false;
  runtime.document.documentElement.querySelector = () => null;

  const runNextFrame = () => {
    const [entry] = animationFrames.entries();
    assert.ok(entry, "expected a scheduled animation frame");
    const [id, callback] = entry;
    animationFrames.delete(id);
    callback();
  };
  const runAllFrames = (maximum = 100) => {
    let count = 0;
    while (animationFrames.size) {
      assert.ok(count < maximum, "animation frame processing did not settle");
      runNextFrame();
      count += 1;
    }
    return count;
  };
  return {
    ...runtime,
    animationFrames,
    runAllFrames,
    runNextFrame,
  };
}

function createMutationDispatchRuntime({ sourceTransform } = {}) {
  const animationFrames = new Map();
  const timeouts = new Map();
  let nextId = 1;
  let now = 0;
  const runtime = createRuntime({
    now: () => now,
    requestAnimationFrame(callback) {
      const id = nextId;
      nextId += 1;
      animationFrames.set(id, callback);
      return id;
    },
    setTimeout(callback) {
      const id = nextId;
      nextId += 1;
      timeouts.set(id, callback);
      return id;
    },
  });
  runtime.window.cancelAnimationFrame = (id) => animationFrames.delete(id);
  runtime.window.clearTimeout = (id) => timeouts.delete(id);
  runtime.document.documentElement = new runtime.FakeHTMLElement();
  runtime.document.documentElement.isConnected = true;
  runtime.document.documentElement.contains = () => false;
  runtime.document.documentElement.matches = () => false;
  runtime.document.documentElement.querySelector = () => null;

  const runNext = (callbacks) => {
    const [entry] = callbacks.entries();
    assert.ok(entry, "expected deferred mutation dispatch");
    const [id, callback] = entry;
    callbacks.delete(id);
    callback();
  };
  if (sourceTransform) {
    delete runtime.window.__codeyBridgeHelpersInstalled;
    delete runtime.window.__codeyMutationDispatcher;
    runtime.context.MutationObserver = class extends runtime.context.MutationObserver {
      constructor(callback) {
        super(callback);
        this.originalCallback = callback;
      }
    };
    vm.runInNewContext(sourceTransform(source), runtime.context);
  }
  return {
    ...runtime,
    advance(ms) {
      now += ms;
    },
    animationFrames,
    observe(mutations) {
      runtime.observers.at(-1).callback(mutations);
    },
    runAllAnimationFrames() {
      let count = 0;
      while (animationFrames.size || timeouts.size) {
        assert.ok(count < 100, "deferred mutation dispatch did not settle");
        if (animationFrames.size) runNext(animationFrames);
        else runNext(timeouts);
        count += 1;
      }
    },
    runNextAnimationFrame() {
      runNext(animationFrames);
    },
    runNextTimeout() {
      runNext(timeouts);
    },
    timeouts,
  };
}

test("mutation dispatcher unions subscriptions and tears down only when empty", () => {
  const runtime = createRuntime();
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const unsubscribePet = dispatcher.subscribe(
    (mutations) => calls.push(["pet", ...mutations]),
    {
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["aria-label", "role", "title"],
      childList: true,
    },
  );
  const unsubscribeSecurity = dispatcher.subscribe(
    (mutations) => calls.push(["security", ...mutations]),
    { childList: true },
  );
  const unsubscribeAssets = dispatcher.subscribe(
    (mutations) => calls.push(["assets", ...mutations]),
    {
      attributes: true,
      attributeFilter: ["aria-label", "role", "title", "src"],
      childList: true,
    },
  );

  const activeObserver = runtime.observers.at(-1);
  assert.deepEqual(
    [...activeObserver.options.attributeFilter],
    ["aria-label", "role", "title", "src"],
  );
  assert.equal(activeObserver.options.attributes, true);
  assert.equal(activeObserver.options.attributeOldValue, true);
  assert.equal(activeObserver.options.childList, true);
  assert.equal(activeObserver.options.subtree, true);
  assert.equal(dispatcher.snapshot().observerInstalled, true);
  assert.equal(dispatcher.snapshot().subscriberCount, 3);

  activeObserver.callback(["mutation"]);
  assert.deepEqual(calls, [
    ["pet", "mutation"],
    ["security", "mutation"],
    ["assets", "mutation"],
  ]);

  // Records are routed by each subscriber's own options: the childList-only
  // subscriber never sees attribute records, attribute subscribers only see
  // attributes in their filter, and subscribers with nothing to see are skipped.
  calls.length = 0;
  const classFlip = { type: "attributes", attributeName: "class" };
  const srcFlip = { type: "attributes", attributeName: "src" };
  const added = { type: "childList" };
  activeObserver.callback([classFlip, srcFlip, added]);
  assert.deepEqual(calls, [
    ["pet", added],
    ["security", added],
    ["assets", srcFlip, added],
  ]);
  calls.length = 0;
  activeObserver.callback([classFlip, added, srcFlip]);
  assert.deepEqual(calls, [
    ["pet", added],
    ["security", added],
    ["assets", added, srcFlip],
  ]);
  calls.length = 0;
  activeObserver.callback([classFlip]);
  assert.deepEqual(calls, []);

  calls.length = 0;
  const firstUnknown = { type: "characterData" };
  const secondUnknown = { type: "records" };
  activeObserver.callback([srcFlip, firstUnknown, classFlip, secondUnknown, added]);
  assert.deepEqual(calls, [
    ["pet", firstUnknown, secondUnknown, added],
    ["security", firstUnknown, secondUnknown, added],
    ["assets", srcFlip, firstUnknown, secondUnknown, added],
  ]);

  unsubscribeAssets();
  unsubscribeAssets();
  assert.deepEqual(
    [...runtime.observers.at(-1).options.attributeFilter],
    ["aria-label", "role", "title"],
  );
  assert.equal(dispatcher.snapshot().subscriberCount, 2);

  unsubscribePet();
  assert.equal(dispatcher.snapshot().subscriberCount, 1);
  assert.equal(runtime.observers.at(-1).options.childList, true);
  assert.equal(runtime.observers.at(-1).options.attributes, false);

  const finalObserver = runtime.observers.at(-1);
  unsubscribeSecurity();
  assert.equal(finalObserver.disconnects, 1);
  assert.equal(dispatcher.snapshot().observerInstalled, false);
  assert.equal(dispatcher.snapshot().subscriberCount, 0);
});

test("mutation dispatcher reuses one observer while subscriptions change", () => {
  const runtime = createRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const unsubscribeFirst = dispatcher.subscribe(() => {}, { childList: true });
  const observer = runtime.observers.at(-1);
  const unsubscribeSecond = dispatcher.subscribe(() => {}, {
    attributes: true,
    attributeFilter: ["title"],
  });
  unsubscribeSecond();

  // disconnect() 会丢弃尚未投递给现有订阅者的记录，选项变化只能重新 observe。
  assert.equal(runtime.observers.at(-1), observer);
  assert.equal(observer.disconnects, 0);
  assert.equal(observer.options.attributes, false);
  assert.equal(observer.options.childList, true);

  unsubscribeFirst();
  assert.equal(observer.disconnects, 1);
  assert.equal(dispatcher.snapshot().observerInstalled, false);

  dispatcher.subscribe(() => {}, { childList: true });
  assert.notEqual(runtime.observers.at(-1), observer, "清空后重新订阅应新建观察器");
});

test("opt-in turn filtering shares ancestry lookups and preserves removals, attributes and detached records", () => {
  const runtime = createMutationDispatchRuntime();
  const reads = new Map();
  let turnSelectorCalls = 0;
  class CountedElement extends FakeElementCore {
    hasAttribute(name) {
      if (name === "data-turn-key") reads.set(this, (reads.get(this) || 0) + 1);
      return super.hasAttribute(name);
    }
    matches(selector) {
      if (selector === "[data-turn-key]") turnSelectorCalls += 1;
      return super.matches(selector);
    }
    closest(selector) {
      if (selector === "[data-turn-key]") turnSelectorCalls += 1;
      return super.closest(selector);
    }
  }
  const main = new CountedElement("main");
  const turn = main.appendChild(new CountedElement("article", { attributes: { "data-turn-key": "t" } }));
  const first = turn.appendChild(new CountedElement("p"));
  const second = turn.appendChild(new CountedElement("p"));
  const records = [
    { type: "childList", target: first, addedNodes: [first.appendChild(new FakeElementCore())], removedNodes: [] },
    { type: "characterData", target: { nodeType: 3, parentElement: first } },
    { type: "childList", target: second, addedNodes: [] },
  ];
  const subscribe = (mode) => {
    const calls = [];
    runtime.window.__codeyMutationDispatcher.subscribe((batch) => calls.push([...batch]), {
      attributes: true, attributeFilter: ["title"], childList: true, skipConversationTurn: mode,
    });
    return calls;
  };
  const unfiltered = subscribe(false);
  const filtered = [true, "unlessWarningSurface", true, "unlessWarningSurface"].map(subscribe);
  runtime.observe(records);
  runtime.runAllAnimationFrames();
  assert.deepEqual(unfiltered, [records]);
  for (const calls of filtered) assert.deepEqual(calls, []);
  for (const node of [main, turn, first, second]) assert.equal(reads.get(node), 1);
  assert.equal(turnSelectorCalls, 0);

  const attribute = { type: "attributes", target: first, attributeName: "title" };
  const removal = { type: "childList", target: second, addedNodes: [], removedNodes: [new FakeElementCore()] };
  runtime.observe([records[0], attribute, records[1], removal]);
  runtime.runAllAnimationFrames();
  for (const calls of filtered) assert.deepEqual(calls, [[attribute, removal]]);

  runtime.observe(records);
  turn.remove();
  runtime.runAllAnimationFrames();
  for (const calls of filtered) assert.deepEqual(calls, [[attribute, removal], records]);
});

test("warning subscribers receive positioned surfaces within the nearest turn at any mount depth", () => {
  const runtime = createMutationDispatchRuntime();
  const outerDialog = new FakeElementCore("dialog");
  const turn = outerDialog.appendChild(new FakeElementCore("article", { attributes: { "data-turn-key": "t" } }));
  const host = turn.appendChild(new FakeElementCore("section"));
  const change = (target, node) => ({ type: "childList", target, addedNodes: [node], removedNodes: [] });
  const ordinary = change(host, host.appendChild(new FakeElementCore("span")));
  const ordinaryWrapper = host.appendChild(new FakeElementCore("div"));
  ordinaryWrapper.appendChild(new FakeElementCore("div")).appendChild(new FakeElementCore("span"));
  const records = [ordinary, change(host, ordinaryWrapper)];
  const expected = [];
  const outermost = [];
  const queried = [];
  for (const [tag, attributes] of [
    ["dialog", {}], ["div", { role: "dialog" }], ["div", { role: "alertdialog" }],
    ["div", { "aria-modal": "true" }], ["div", { "data-radix-portal": "" }], ["div", { "data-portal": "" }],
  ]) {
    const wrapper = host.appendChild(new FakeElementCore("div"));
    const inner = wrapper.appendChild(new FakeElementCore("div"));
    const surface = inner.appendChild(new FakeElementCore(tag, { attributes }));
    surface.appendChild(new FakeElementCore("dialog"));
    outermost.push(surface);
    const original = wrapper.querySelectorAll.bind(wrapper);
    wrapper.querySelectorAll = (selector) => { queried.push(wrapper); return original(selector); };
    const inside = surface.appendChild(new FakeElementCore("p"));
    const mutations = [
      change(host, wrapper), change(inner, surface), change(surface, inside),
      { type: "characterData", target: { nodeType: 3, parentElement: inside } },
    ];
    records.push(...mutations, ordinary);
    expected.push(...mutations);
  }
  const strict = [];
  const warnings = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe((batch) => strict.push(batch), { childList: true, skipConversationTurn: true });
  dispatcher.subscribe((batch) => warnings.push(...batch), { childList: true, skipConversationTurn: "unlessWarningSurface" });
  const discovered = [];
  dispatcher.subscribe((batch) => {
    for (const record of batch) {
      if (record.target === host) discovered.push(...runtime.window.__codeySharedRuntime.addedPositionedSurfaces(record.addedNodes));
    }
  }, { childList: true, skipConversationTurn: "unlessWarningSurface" });
  runtime.observe(records);
  runtime.runAllAnimationFrames();
  assert.deepEqual(strict, []);
  assert.deepEqual(warnings, expected);
  assert.deepEqual(discovered, outermost);
  assert.equal(queried.length, outermost.length, "filters and subscribers share each wrapper query");
});

test("one surface query covers 200 turns across budget yields, including turns nested inside dialogs", () => {
  const queries = [];
  class Element extends FakeElementCore {
    querySelectorAll(selector) {
      queries.push(this);
      return super.querySelectorAll(selector);
    }
  }
  const walk = createRuntime({ HTMLElement: Element }).window.__codeySharedRuntime.walkWarningElementsBudgeted;
  const root = new Element("main");
  const turn = (parent) => parent.appendChild(new Element("article", { attributes: { "data-turn-key": "t" } }));
  for (let i = 0; i < 200; i++) turn(root).appendChild(new Element("code"));
  const visited = () => {
    const elements = [];
    let continuation;
    do {
      const result = walk(root, (node) => { elements.push(node); }, { continuation, remaining: { value: 16 } });
      assert.ok(result.visited <= 16);
      continuation = result.continuation;
    } while (continuation.segments.length);
    return elements;
  };
  assert.deepEqual(visited(), [root]);
  assert.deepEqual(queries, [root]);

  const outer = root.appendChild(new Element("dialog"));
  const portal = turn(outer).appendChild(new Element("div", { attributes: { "data-portal": "" } }));
  const nested = portal.appendChild(new Element("dialog"));
  const inner = turn(nested).appendChild(new Element("dialog"));
  queries.length = 0;
  const visits = visited();
  for (const node of [root, outer, portal, nested, inner]) assert.equal(visits.filter((value) => value === node).length, 1);
  assert.equal(visits.length, 5);
  assert.deepEqual(queries, [root]);
});

test("pruned queries preserve descendant order and filter matches from query-only DOM adapters", () => {
  const query = createRuntime().window.__codeySharedRuntime.queryOutsideConversationTurns;
  const main = new FakeElementCore("main");
  const first = main.appendChild(new FakeElementCore("button"));
  const turn = main.appendChild(new FakeElementCore("button", { attributes: { "data-turn-key": "t" } }));
  const quoted = turn.appendChild(new FakeElementCore("button"));
  const last = main.appendChild(new FakeElementCore("div")).appendChild(new FakeElementCore("button"));
  assert.deepEqual([...query(main, "button")], [first, last]);
  assert.deepEqual([...query(turn, "button")], []);
  const adapter = Object.create({ querySelectorAll: () => [first, turn, quoted, last] });
  adapter.children = [];
  assert.deepEqual([...query(adapter, "button")], [first, last]);
});

test("attribute filters use set membership and preserve record order within a linear dispatch", () => {
  class CountingSet extends Set {
    static checks = 0;

    has(value) {
      CountingSet.checks += 1;
      return super.has(value);
    }
  }
  const runtimeSource = source.replace(
    "? new Set(options.attributeFilter.map(String))",
    "? new CountingSet(options.attributeFilter.map(String))",
  );
  const observers = [];
  class FakeHTMLElement {}
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }

    disconnect() {}

    observe(_target, options) {
      this.options = options;
    }
  }
  const runtime = createRuntime();
  const context = {
    CountingSet,
    document: runtime.document,
    HTMLElement: FakeHTMLElement,
    MutationObserver: FakeMutationObserver,
    performance: runtime.context.performance,
    window: runtime.window,
  };
  delete runtime.window.__codeyBridgeHelpersInstalled;
  delete runtime.window.__codeyMutationDispatcher;
  vm.runInNewContext(runtimeSource, context);
  const dispatcher = context.window.__codeyMutationDispatcher;
  const subscriberOrder = [];
  dispatcher.subscribe(() => subscriberOrder.push("first"), {
    attributes: true,
    attributeFilter: ["first", "second"],
  });
  dispatcher.subscribe(() => subscriberOrder.push("second"), {
    attributes: true,
    attributeFilter: ["second"],
  });
  const records = Array.from({ length: 40 }, (_, index) => ({
    id: index,
    type: index % 3 === 0 ? "childList" : "attributes",
    attributeName: index % 2 === 0 ? "second" : "first",
  }));
  const deliveries = [];
  dispatcher.subscribe((mutations) => {
    subscriberOrder.push("observed");
    deliveries.push(mutations.map(({ id }) => id));
  }, {
    attributes: true,
    childList: true,
    attributeFilter: ["first", "second"],
  });

  observers.at(-1).callback(records);

  assert.deepEqual(subscriberOrder, ["first", "second", "observed"]);
  assert.deepEqual(deliveries, [records.map(({ id }) => id)]);
  const attributeRecordCount = records.filter(({ type }) => type === "attributes").length;
  assert.equal(
    CountingSet.checks,
    attributeRecordCount * 3,
    "attribute filters should use three set lookups per record, independent of filter size",
  );
});

test("ordinary batches share one animation frame and account for deferred callback time", () => {
  const runtime = createMutationDispatchRuntime();
  const deliveries = [];
  runtime.window.__codeyMutationDispatcher.subscribe((records) => {
    deliveries.push(records);
    runtime.advance(2);
  }, { childList: true });
  const first = [{ type: "childList" }];
  const second = [{ type: "childList" }, { type: "childList" }];
  runtime.observe(first);
  runtime.advance(50);
  runtime.observe(second);
  assert.deepEqual(deliveries, []);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.runNextAnimationFrame();
  assert.deepEqual(deliveries, [[...first, ...second]]);
  assert.equal(runtime.animationFrames.size, 0);
  const stats = runtime.window.__codeyObserverStats["bridge.dispatchMutations"];
  assert.equal(stats.items, 3);
  assert.equal(stats.calls, 2);
  assert.equal(stats.deferredFrames, 1);
  assert.equal(stats.totalMs, 2);
  assert.equal(stats.maxMs, 2);
});

test("nine subscribers receive every record from three deliveries once per frame without backlog", () => {
  const runtime = createMutationDispatchRuntime();
  const deliveries = Array.from({ length: 9 }, () => []);
  for (const seen of deliveries) {
    runtime.window.__codeyMutationDispatcher.subscribe((records) => seen.push([...records]), { childList: true });
  }
  for (let frame = 0; frame < 120; frame += 1) {
    const records = Array.from({ length: 3 }, (_, index) => ({ type: "childList", frame, index }));
    for (const record of records) runtime.observe(Object.freeze([record]));
    assert.equal(runtime.animationFrames.size, 1);
    runtime.runNextAnimationFrame();
    assert.equal(runtime.animationFrames.size, 0);
    for (const seen of deliveries) {
      assert.equal(seen.length, frame + 1);
      assert.deepEqual(seen[frame], records);
    }
  }
  const stats = runtime.window.__codeyObserverStats["bridge.dispatchMutations"];
  assert.equal(stats.calls, 360);
  assert.equal(stats.deferredFrames, 120);
  assert.equal(stats.items, 360);
});

test("subscription changes and non-array deliveries keep their original batch boundaries", () => {
  const runtime = createMutationDispatchRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const first = [], second = [];
  const off = dispatcher.subscribe((records) => first.push(records), { childList: true });
  const a = [{ type: "childList" }], b = [{ type: "childList" }], c = [{ type: "childList" }];
  runtime.observe(a);
  dispatcher.subscribe((records) => second.push(records), { childList: true });
  runtime.observe(b);
  const opaque = { length: 1 };
  runtime.observe(opaque);
  runtime.observe(c);
  runtime.runNextAnimationFrame();
  assert.deepEqual(first, [a, b, opaque, c]);
  assert.deepEqual(second, [b, opaque, c]);
  runtime.observe(a);
  off();
  runtime.observe(b);
  runtime.runNextAnimationFrame();
  assert.deepEqual(second.slice(-2), [a, b]);
});

test("hiding a window drains its queued frame and 3600 hidden deliveries before a synchronous record", () => {
  const runtime = createMutationDispatchRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const counts = Array(9).fill(0);
  const records = [{ type: "childList" }];
  for (let index = 0; index < counts.length; index += 1) {
    dispatcher.subscribe((own) => {
      counts[index] += own.length;
      if (!index) runtime.advance(9);
    }, { childList: true, requiresSynchronousDelivery: index === 8 ? (own) => own.some((r) => r.direct) : null });
  }
  runtime.document.visibilityState = "visible";
  runtime.observe(records);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.document.visibilityState = "hidden";
  runtime.document.activeEventListeners.get("visibilitychange")();
  assert.deepEqual(counts, Array(9).fill(1));
  for (let index = 0; index < 3600; index += 1) runtime.observe(records);
  assert.deepEqual(counts, Array(9).fill(3601));
  runtime.observe([{ type: "childList", direct: true }]);
  assert.deepEqual(counts, Array(9).fill(3602));
  assert.equal(runtime.animationFrames.size + runtime.timeouts.size, 0);
  assert.equal(runtime.window.__codeyObserverStats["bridge.dispatchMutations"].calls, 3602);
});

test("a synchronous delivery scans a backlog with different subscriber snapshots in linear time", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridge) => bridge.replace("const pendingMutationBatches = [];", `
      window.batchReads = 0;
      const pendingMutationBatches = new Proxy([], {
        get(array, key) {
          if (typeof key === "string" && /^\\d+$/.test(key)) window.batchReads += 1;
          return array[key];
        },
      });
    `),
  });
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const delivered = [];
  dispatcher.subscribe((records) => delivered.push(...records), {
    childList: true, requiresSynchronousDelivery: (records) => records.some((record) => record.direct),
  });
  const records = Array.from({ length: 400 }, () => ({ type: "childList" }));
  for (const record of records) {
    const off = dispatcher.subscribe(() => {}, { childList: true });
    runtime.observe([record]);
    off();
  }
  const urgent = { type: "childList", direct: true };
  assert.deepEqual(delivered, []);
  runtime.window.batchReads = 0;
  runtime.observe([urgent]);
  assert.deepEqual(delivered, [...records, urgent]);
  assert.ok(runtime.window.batchReads > 0 && runtime.window.batchReads < records.length * 10);
});

test("mutation dispatcher defers later subscribers and preserves batch order across frames", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const calls = [];
  runtime.advance(20);
  dispatcher.subscribe((records) => calls.push(["first", ...records]), {
    attributes: true,
    childList: true,
  });
  dispatcher.subscribe((records) => calls.push(["second", ...records]), {
    attributes: true,
    childList: true,
  });
  dispatcher.subscribe((records) => calls.push(["third", ...records]), {
    attributes: true,
    childList: true,
  });
  const firstBatch = [{ id: 1, type: "childList" }];
  const secondBatch = [{ id: 2, type: "childList" }];
  runtime.observe(firstBatch);
  assert.deepEqual(calls, []);
  runtime.runNextAnimationFrame();
  runtime.advance(20);
  runtime.observe(secondBatch);
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
  ]);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
    ["second", firstBatch[0]],
  ]);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
    ["second", firstBatch[0]],
    ["third", firstBatch[0]],
  ]);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
    ["second", firstBatch[0]],
    ["third", firstBatch[0]],
    ["first", secondBatch[0]],
  ]);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
    ["second", firstBatch[0]],
    ["third", firstBatch[0]],
    ["first", secondBatch[0]],
    ["second", secondBatch[0]],
  ]);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, [
    ["first", firstBatch[0]],
    ["second", firstBatch[0]],
    ["third", firstBatch[0]],
    ["first", secondBatch[0]],
    ["second", secondBatch[0]],
    ["third", secondBatch[0]],
  ]);
  assert.equal(runtime.animationFrames.size, 0);
});

test("mutation dispatcher uses a zero-delay timer when rAF is unavailable", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe(() => calls.push("first"), { childList: true });
  dispatcher.subscribe(() => calls.push("second"), { childList: true });
  runtime.observe([{ id: 1, type: "childList" }]);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.window.requestAnimationFrame = undefined;
  runtime.observe([{ id: 2, type: "childList" }]);
  assert.equal(runtime.animationFrames.size, 0);
  assert.deepEqual(calls, ["first"]);
  assert.equal(runtime.timeouts.size, 1);
  runtime.advance(20);
  runtime.runNextTimeout();
  assert.deepEqual(calls, ["first", "second"]);
});

test("a turn mount starts the session scan deadline at arrival and yields to the frame budget", () => {
  const runtime = createMutationDispatchRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const deliveries = [];
  const microtasks = [];
  runtime.window.queueMicrotask = (run) => microtasks.push(run);
  dispatcher.subscribe((records) => {
    deliveries.push(["session", ...records]);
    runtime.advance(9);
  }, { childList: true, attributes: true, attributeFilter: ["data-turn-key"] });
  dispatcher.subscribe((records) => deliveries.push(["tail", ...records]), { childList: true });
  const mount = { type: "childList", addedNodes: [{ hasAttribute: (name) => name === "data-turn-key" }] };
  runtime.observe([mount]);
  runtime.observe([mount]);
  assert.deepEqual(deliveries, []);
  assert.equal(microtasks.length, 1);
  microtasks.shift()();
  assert.deepEqual(deliveries, [["session", mount, mount]]);
  const later = { type: "childList", addedNodes: [] };
  runtime.observe([later]);
  runtime.observe([later]);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.runAllAnimationFrames();
  assert.deepEqual(deliveries, [
    ["session", mount, mount], ["tail", mount, mount], ["session", later, later], ["tail", later, later],
  ]);
  const stats = runtime.window.__codeyObserverStats["bridge.dispatchMutations"];
  assert.equal(stats.calls, 4);
  assert.equal(stats.deferredTasks, 1);
  assert.equal(stats.totalMs, 18);
});

test("mutation dispatcher stops dispatching when the frame time budget is exhausted", () => {
  const runtime = createMutationDispatchRuntime();
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe(() => {
    calls.push("first");
    runtime.advance(9);
  }, { childList: true });
  dispatcher.subscribe(() => calls.push("second"), { childList: true });
  runtime.observe([{ id: 1, type: "childList" }]);

  assert.deepEqual(calls, []);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, ["first"]);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, ["first", "second"]);
});

test("mutation dispatcher skips removed subscribers in a deferred batch", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe(() => calls.push("first"), { childList: true });
  const unsubscribeSecond = dispatcher.subscribe(
    (records) => calls.push(["second", ...records]),
    { childList: true },
  );
  const records = [{ id: 1, type: "childList" }];
  runtime.observe(records);
  runtime.runNextAnimationFrame();
  unsubscribeSecond();
  runtime.advance(20);
  runtime.runNextAnimationFrame();

  assert.deepEqual(calls, ["first"]);
  assert.equal(dispatcher.snapshot().subscriberCount, 1);
});

test("removing a queued direct subscriber skips its callback", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const records = [{ id: 1, type: "childList" }];
  dispatcher.subscribe(() => calls.push("first"), { childList: true });
  const unsubscribeDirect = dispatcher.subscribe(
    () => calls.push("direct"),
    {
      attributes: true,
      requiresSynchronousDelivery: () => true,
    },
  );
  dispatcher.subscribe(() => calls.push("last"), { childList: true });
  runtime.observe(records);
  unsubscribeDirect();
  runtime.runAllAnimationFrames();

  assert.deepEqual(calls, ["first", "last"]);
  assert.equal(dispatcher.snapshot().subscriberCount, 2);
});

test("mutation dispatcher keeps unknown records fail-open and delivery objects intact", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const calls = [];
  const unknown = { type: "characterData" };
  const anonymous = {};
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe((records) => calls.push(["first", ...records]), {
    childList: true,
  });
  dispatcher.subscribe((records) => calls.push(["second", ...records]), {
    attributes: true,
  });
  runtime.observe([unknown, anonymous]);
  runtime.advance(20);
  runtime.runNextAnimationFrame();
  runtime.runNextAnimationFrame();

  assert.deepEqual(calls, [
    ["first", unknown, anonymous],
    ["second", unknown, anonymous],
  ]);
  assert.equal(calls[0][1], unknown);
  assert.equal(calls[1][1], unknown);
});

test("a queued direct-control batch is promoted without reordering earlier batches", () => {
  const runtime = createMutationDispatchRuntime({
    sourceTransform: (bridgeSource) => bridgeSource
      .replace(
        "const maxMutationSubscribersPerFrame = 16;",
        "const maxMutationSubscribersPerFrame = 1;",
      )
      .replace("const mutationDispatchBudgetMs = 8;", "const mutationDispatchBudgetMs = Infinity;"),
  });
  const directControl = new runtime.FakeHTMLElement();
  directControl.isConnected = true;
  directControl.contains = () => false;
  directControl.closest = () => null;
  directControl.parentElement = null;
  directControl.matches = (selector) => selector === "button";
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe((records) => calls.push(["first", ...records]), {
    childList: true,
  });
  dispatcher.subscribe((records) => calls.push(["second", ...records]), {
    childList: true,
  });
  runtime.observe([{ id: 1, type: "childList" }]);
  dispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root) => {
      calls.push(["direct", root]);
      return 1;
    },
    eventSelector: "button",
    isControl: (root) => root === directControl,
    probeNodeLimit: 1,
  });
  runtime.advance(20);
  runtime.observe([{
    addedNodes: [directControl],
    target: runtime.document.documentElement,
    type: "childList",
  }]);

  assert.deepEqual(
    calls.filter(([name]) => name === "direct"),
    [["direct", directControl]],
  );
  assert.deepEqual(calls.at(-2), [
    "second",
    {
      addedNodes: [directControl],
      target: runtime.document.documentElement,
      type: "childList",
    },
  ]);
  assert.deepEqual(calls.at(-1), ["direct", directControl]);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.runNextAnimationFrame();
  assert.deepEqual(
    calls.filter(([name]) => name === "direct"),
    [["direct", directControl]],
  );
});

test("direct control mutations remain synchronous when subscriber delivery is deferred", () => {
  const runtime = createMutationDispatchRuntime();
  const directControl = new runtime.FakeHTMLElement();
  directControl.isConnected = true;
  directControl.contains = () => false;
  directControl.closest = () => null;
  directControl.parentElement = null;
  directControl.matches = (selector) => selector === "button";
  const lifecycles = [];
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root) => {
      lifecycles.push(root);
      return 0;
    },
    eventSelector: "button",
    isControl: (root) => root === directControl,
    probeNodeLimit: 1,
  });
  runtime.observe([{
    addedNodes: [directControl],
    target: runtime.document.documentElement,
    type: "childList",
  }]);

  const directLifecycleIndex = lifecycles.indexOf(directControl);
  assert.notEqual(directLifecycleIndex, -1);
  assert.equal(lifecycles.at(-1), directControl);
});

test("a real pet button inside a turn stays synchronous after an earlier subscriber exhausts the budget", () => {
  const runtime = createMutationDispatchRuntime();
  const directControl = new runtime.FakeHTMLElement();
  directControl.isConnected = true;
  directControl.contains = () => false;
  directControl.closest = () => null;
  const turn = Object.assign(new runtime.FakeHTMLElement(), {
    matches: (selector) => selector === "[data-turn-key]",
  });
  directControl.parentElement = turn;
  directControl.matches = (selector) => selector === "button";
  const calls = [];
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  dispatcher.subscribe(() => {
    calls.push("expensive");
    runtime.advance(9);
  }, { childList: true });
  dispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root) => {
      calls.push("direct");
      assert.equal(root, directControl);
      return 1;
    },
    eventSelector: "button",
    isControl: (root) => root === directControl,
    probeNodeLimit: 1,
  });
  dispatcher.subscribe(() => calls.push("tail"), { childList: true });

  runtime.observe([{
    addedNodes: [directControl],
    target: turn,
    type: "childList",
  }]);

  assert.deepEqual(calls, ["expensive", "direct"]);
  assert.equal(runtime.window.__codeyObserverStats["bridge.dispatchMutations"].totalMs, 9);
  assert.equal(runtime.animationFrames.size, 1);
  runtime.runNextAnimationFrame();
  assert.deepEqual(calls, ["expensive", "direct", "tail"]);
});

for (const [budget, subscriberCount] of [["8 ms", 1], ["16 subscribers", 16]]) {
  test(`ordinary buttons added to streaming turns respect the ${budget} frame budget`, () => {
    const runtime = createMutationDispatchRuntime();
    const dispatcher = runtime.window.__codeyMutationDispatcher;
    const turn = Object.assign(new runtime.FakeHTMLElement(), {
      matches: (selector) => selector === "[data-turn-key]",
    });
    const button = Object.assign(new runtime.FakeHTMLElement(), {
      parentElement: turn,
      matches: (selector) => selector === "button",
    });
    const calls = [];
    let probes = 0;
    for (let index = 0; index < subscriberCount; index += 1) {
      dispatcher.subscribe(() => {
        calls.push(index);
        if (subscriberCount === 1) runtime.advance(8);
      }, { childList: true });
    }
    dispatcher.createShieldLifecycle({
      eventSelector: "button",
      isControl: () => { probes += 1; return false; },
      block: (node) => calls.push(node),
    });
    runtime.observe([{ type: "childList", target: turn, addedNodes: [button] }]);
    assert.deepEqual(calls, []);
    assert.equal(probes, 1);
    runtime.runNextAnimationFrame();
    assert.deepEqual(calls, Array.from({ length: subscriberCount }, (_, index) => index));
    assert.equal(probes, 1, "the budget yields before shield delivery");
    runtime.runNextAnimationFrame();
    assert.equal(probes, 2);
    assert.equal(calls.includes(button), false);
    assert.equal(runtime.animationFrames.size, 0);
  });
}

test("a shield only probes its own attributes on external controls", () => {
  const runtime = createMutationDispatchRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  const button = Object.assign(new runtime.FakeHTMLElement(), {
    matches: (selector) => selector === "button",
  });
  const seen = [];
  dispatcher.subscribe((records) => seen.push(...records), { attributes: true });
  dispatcher.createShieldLifecycle({
    eventSelector: "button", attributeFilter: ["aria-label"], isControl: () => true, block() {},
  });
  const unrelated = ["data-state", "class"].map((attributeName) => ({ type: "attributes", attributeName, target: button }));
  runtime.observe(unrelated);
  assert.deepEqual(seen, []);
  runtime.runNextAnimationFrame();
  assert.deepEqual(seen, unrelated);
  const label = { ...unrelated[0], attributeName: "aria-label" };
  runtime.observe([label]);
  assert.equal(seen.at(-1), label);
});

test("non-control streaming records skip context lookup and turn buttons get at most eight synchronous probes", () => {
  const runtime = createMutationDispatchRuntime();
  const dispatcher = runtime.window.__codeyMutationDispatcher;
  let contexts = 0, probes = 0;
  const turn = Object.assign(new runtime.FakeHTMLElement(), {
    matches(selector) {
      if (selector === "[data-turn-key]") { contexts += 1; return true; }
      return false;
    },
  });
  dispatcher.createShieldLifecycle({
    eventSelector: "button", isControl() { probes += 1; return false; }, block() {},
  });
  const stream = Object.assign(new runtime.FakeHTMLElement(), { parentElement: turn, matches: () => false });
  runtime.observe([{ type: "childList", target: turn, addedNodes: [stream] }]);
  assert.equal(contexts, 0);
  const buttons = Array.from({ length: 20 }, () => Object.assign(new runtime.FakeHTMLElement(), {
    parentElement: turn, matches: (selector) => selector === "button",
  }));
  runtime.observe([{ type: "childList", target: turn, addedNodes: buttons }]);
  assert.equal(probes, 8);
  runtime.runNextAnimationFrame();
  assert.equal(probes, 8 + buttons.length);
});

test("shared runtime exposes common helpers without wrapping window.fetch", () => {
  const nativeFetch = async (input) => ({ input });
  const runtime = createRuntime({ fetch: nativeFetch });
  const shared = runtime.window.__codeySharedRuntime;

  assert.equal(runtime.window.fetch, nativeFetch);
  assert.equal("registerFetchInterceptor" in shared, false);
  assert.equal("fetchSnapshot" in shared, false);

  for (const name of [
    "appServerRequestClient",
    "copyLocalFileContents",
    "callBridge",
    "codeyTimed",
    "createElementContinuation",
    "hasElementContinuation",
    "publishInjectionStatus",
    "reactFiberFor",
    "showRuntimeToast",
    "walkElementsBudgeted",
  ]) {
    assert.equal(typeof shared[name], "function", `shared runtime exports ${name}`);
  }
});

test("bridge reinjection repairs a partial warning or turn runtime and preserves a complete one", () => {
  const { window, context } = createRuntime();
  for (const name of ["addedPositionedSurfaces", "isConversationTurn", "isPositionedWarningSurface",
    "isPrunedWarningTurn", "positionedSurfaceSelector", "queryOutsideConversationTurns",
    "walkWarningElementsBudgeted", "warningBoundaryInTurn", "warningScanContains"]) {
    const partial = { ...window.__codeySharedRuntime };
    delete partial[name];
    window.__codeySharedRuntime = partial;
    vm.runInNewContext(source, context);
    assert.equal(typeof window.__codeySharedRuntime[name], name === "positionedSurfaceSelector" ? "string" : "function", name);
  }
  const complete = window.__codeySharedRuntime;
  vm.runInNewContext(source, context);
  assert.equal(window.__codeySharedRuntime, complete);
});

test("shared control descriptor normalizes accessible labels and text", () => {
  const runtime = createRuntime();
  const control = {
    getAttribute(name) {
      return name === "aria-label" ? "  Open " : name === "title" ? "Settings" : null;
    },
    textContent: " now\nplease ",
  };

  assert.equal(
    runtime.window.__codeyMutationDispatcher.controlDescriptor(control),
    "Open Settings now please",
  );
});

test("shield lifecycle limits roots per frame and resumes in the next frame", () => {
  const runtime = createLifecycleRuntime();
  const scanned = [];
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root) => {
      scanned.push(root);
      return 0;
    },
    eventSelector: "button",
    frameRootLimit: 1,
    isControl: () => false,
    pendingRootLimit: 4,
  });
  const roots = Array.from({ length: 3 }, () => {
    const root = new runtime.FakeHTMLElement();
    root.isConnected = true;
    root.contains = () => false;
    root.matches = () => false;
    root.querySelector = () => null;
    return root;
  });

  runtime.observers.at(-1).callback(roots.map((root) => ({
    addedNodes: [root],
    target: {},
    type: "childList",
  })));
  assert.equal(runtime.animationFrames.size, 1);

  runtime.runNextFrame();
  assert.deepEqual(scanned, [roots[0]]);
  assert.equal(runtime.animationFrames.size, 1);

  runtime.runNextFrame();
  assert.deepEqual(scanned, roots.slice(0, 2));
  assert.equal(runtime.animationFrames.size, 1);

  runtime.runNextFrame();
  assert.deepEqual(scanned, roots);
  assert.equal(runtime.animationFrames.size, 0);
});

test("shield lifecycle splits a conversation container at ordinary turn roots and keeps eligible siblings", () => {
  const selector = "button, [role=menuitem]";
  const matchedTurns = [];
  class Element extends FakeElementCore {
    nodeType = 1;
    matches(candidate) {
      if (candidate === selector && this.hasAttribute("data-turn-key")) matchedTurns.push(this);
      return super.matches(candidate);
    }
  }
  const runtime = createLifecycleRuntime(Element);
  const main = runtime.document.documentElement;
  const thread = main.appendChild(new Element("section"));
  for (let index = 0; index < 200; index++) {
    const turn = thread.appendChild(new Element("article", { attributes: { "data-turn-key": String(index) } }));
    turn.appendChild(new Element("button"));
  }
  const menu = thread.appendChild(new Element("div"));
  const portal = thread.appendChild(new Element("div", { attributes: { "data-turn-key": "overlay", "data-portal": "" } }));
  const direct = thread.appendChild(new Element("button", { attributes: { "data-turn-key": "control" } }));
  const roleControl = thread.appendChild(new Element("div", { attributes: { "data-turn-key": "item", role: "menuitem" } }));
  const scanned = [];
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    eventSelector: selector, isControl: (node) => node === direct || node === roleControl,
    frameRootLimit: 1, probeNodeLimit: 1,
    block(root, { onProgress }) {
      scanned.push(root);
      onProgress({ complete: true });
      return 0;
    },
  });
  runtime.observers.at(-1).callback([{ type: "childList", target: main, addedNodes: [thread] }]);
  runtime.runAllFrames();
  assert.deepEqual(new Set(scanned), new Set([direct, roleControl, menu, portal]));
  assert.deepEqual(matchedTurns, [roleControl]);
});

test("a turn container resumes as one root when its siblings exceed the remaining queue slots", () => {
  for (const [pendingCount, siblingCount] of [[0, 100], [0, 300], [3, 63]]) {
    const runtime = createLifecycleRuntime(FakeElementCore);
    const main = runtime.document.documentElement;
    const pending = Array.from({ length: pendingCount }, () => main.appendChild(new FakeElementCore("aside")));
    const thread = main.appendChild(new FakeElementCore("section"));
    const turn = thread.appendChild(new FakeElementCore("article", { attributes: { "data-turn-key": "t" } }));
    const siblings = Array.from({ length: siblingCount }, () => thread.appendChild(new FakeElementCore("div")));
    const scanned = [];
    const cursors = [];
    runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
      eventSelector: "button", isControl: () => false, frameRootLimit: 1, nodeLimitPerRoot: 16,
      block(root, { startCursor, maxNodes, onProgress }) {
        if (root !== thread) {
          scanned.push(root);
          return 0;
        }
        const start = startCursor ?? 0;
        cursors.push(start);
        scanned.push(...root.children.slice(start, start + maxNodes).filter((child) => child !== turn));
        onProgress({ complete: start + maxNodes >= root.children.length, nextIndex: start + maxNodes });
        return 0;
      },
    });
    runtime.observers.at(-1).callback([{ type: "childList", target: main, addedNodes: [...pending, thread] }]);
    runtime.runAllFrames();
    assert.deepEqual(scanned, [...pending, ...siblings]);
    assert.ok(cursors.length > 1);
  }
});

test("shield lifecycle keeps the newest roots when the pending set overflows", () => {
  const runtime = createLifecycleRuntime();
  const scanned = [];
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root) => {
      scanned.push(Number(root.id.slice(4)));
      return 0;
    },
    eventSelector: "button",
    frameRootLimit: 100,
    isControl: () => false,
    pendingRootLimit: 64,
  });
  const roots = Array.from({ length: 70 }, (_, index) => {
    const root = new runtime.FakeHTMLElement();
    root.id = "root" + index;
    root.isConnected = true;
    root.contains = () => false;
    root.matches = () => false;
    root.querySelector = () => null;
    return root;
  });

  runtime.observers.at(-1).callback(roots.map((root) => ({
    addedNodes: [root],
    target: {},
    type: "childList",
  })));
  runtime.runAllFrames();

  assert.deepEqual(scanned, roots.slice(6).map((_, index) => index + 6));
});

test("shield lifecycle bounds synchronous critical probes and defers overflow", () => {
  const runtime = createLifecycleRuntime();
  const criticalContextSelector = "[data-critical]";
  const syncProbes = [];
  const syncDirectControls = [];
  const deferredRoots = [];
  let inMutationCallback = false;
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root, options) => {
      if (inMutationCallback) {
        if (root.matches(criticalContextSelector)) {
          assert.equal(options.maxNodes, 1);
          syncProbes.push(root);
        } else {
          syncDirectControls.push(root);
        }
      } else {
        deferredRoots.push(root);
      }
      return 0;
    },
    criticalContextSelector,
    eventSelector: "button",
    frameRootLimit: 2,
    isControl: (root) => root.isDirectControl === true,
    nodeLimitPerRoot: 3,
    pendingRootLimit: 32,
    probeNodeLimit: 1,
  });
  const criticalRoots = Array.from({ length: 12 }, (_, index) => {
    const root = new runtime.FakeHTMLElement();
    root.id = "critical-" + index;
    root.isConnected = true;
    root.contains = () => false;
    root.closest = () => null;
    root.matches = (selector) => selector === criticalContextSelector;
    return root;
  });
  const directControl = new runtime.FakeHTMLElement();
  directControl.isConnected = true;
  directControl.isDirectControl = true;
  directControl.contains = () => false;
  directControl.closest = () => null;
  directControl.matches = (selector) => selector === "button";

  inMutationCallback = true;
  runtime.observers.at(-1).callback(
    [...criticalRoots, directControl].map((root) => ({
      addedNodes: [root],
      target: {},
      type: "childList",
    })),
  );
  inMutationCallback = false;

  assert.deepEqual(syncProbes, criticalRoots.slice(0, 8));
  assert.ok(syncProbes.length <= 8, "synchronous probes must stay bounded");
  assert.deepEqual(syncDirectControls, [directControl]);
  assert.equal(runtime.animationFrames.size, 1);

  runtime.runAllFrames();
  assert.deepEqual(deferredRoots, criticalRoots);
});

test("shield lifecycle resumes a root after its per-frame node budget", () => {
  const runtime = createLifecycleRuntime();
  const calls = [];
  runtime.window.__codeyMutationDispatcher.createShieldLifecycle({
    attributeFilter: [],
    block: (root, options) => {
      calls.push(options);
      if (options.startCursor) {
        options.onProgress?.({
          complete: true,
          nextIndex: 4,
          nodesVisited: 1,
        });
      } else {
        options.onProgress?.({
          complete: false,
          nextCursor: root,
          nodesVisited: 2,
        });
      }
      return 0;
    },
    eventSelector: "button",
    frameRootLimit: 1,
    isControl: () => false,
    nodeLimitPerRoot: 2,
    pendingRootLimit: 4,
  });
  const root = new runtime.FakeHTMLElement();
  root.isConnected = true;
  root.contains = () => false;
  root.matches = () => false;
  root.querySelector = () => null;

  runtime.observers.at(-1).callback([{
    addedNodes: [root],
    target: {},
    type: "childList",
  }]);
  runtime.runAllFrames();

  assert.deepEqual(
    calls.map(({ maxNodes, startCursor }) => ({ maxNodes, startCursor })),
    [
      { maxNodes: 2, startCursor: null },
      { maxNodes: 2, startCursor: root },
    ],
  );
});

test("shared helpers deduplicate Statsig clients and inspect React values", () => {
  const first = {};
  const second = {};
  const runtime = createRuntime({
    statsig: {
      firstInstance: first,
      instance: () => first,
      instances: { first, second },
    },
  });
  const control = new runtime.FakeHTMLElement();
  control.__reactProps$test = {
    children: { props: { id: "settings.personalization.pets" } },
  };
  const shared = runtime.window.__codeySharedRuntime;

  assert.deepEqual([...shared.statsigClients()], [first, second]);
  assert.equal(shared.reactInternals(control).length, 1);
  assert.equal(
    shared.objectGraphIncludes(
      shared.reactInternals(control)[0],
      (value) => value === "settings.personalization.pets",
      { ignoredKeys: new Set(["return"]), maxDepth: 7 },
    ),
    true,
  );
  assert.equal(
    shared.reactInternalGraphIncludes(
      control,
      (value) => value === "settings.personalization.pets",
    ),
    true,
  );
});

test("shared React graph walking preserves direct, ancestor, and container semantics", () => {
  const runtime = createRuntime();
  const shared = runtime.window.__codeySharedRuntime;
  const control = new runtime.FakeHTMLElement();
  control.__reactFiber$direct = {
    memoizedProps: { children: { commandId: "composer.openCommandMenu" } },
    return: null,
  };
  control.__reactContainer$root = { current: {} };
  assert.deepEqual(
    [...shared.reactInternalKeys(control, { includeContainer: true })],
    ["__reactFiber$direct", "__reactContainer$root"],
  );
  assert.equal(
    shared.reactInternalGraphIncludes(
      control,
      (value) => value === "composer.openCommandMenu",
    ),
    true,
  );

  const ancestorControl = new runtime.FakeHTMLElement();
  ancestorControl.__reactFiber$ancestor = {
    memoizedProps: {},
    return: {
      memoizedProps: { commandId: "settings.general.appearance" },
      return: null,
    },
  };
  assert.equal(
    shared.reactInternalGraphIncludes(
      ancestorControl,
      (value) => value === "settings.general.appearance",
      {
        ancestorDepth: 8,
        ancestorIgnoredKeys:
          new Set(["return", "child", "sibling", "stateNode", "_owner", "children"]),
      },
    ),
    true,
  );

  ancestorControl.__reactFiber$ancestor.return.memoizedProps = {
    children: { commandId: "settings.general.appearance" },
  };
  assert.equal(
    shared.reactInternalGraphIncludes(
      ancestorControl,
      (value) => value === "settings.general.appearance",
      {
        ancestorDepth: 8,
        ancestorIgnoredKeys:
          new Set(["return", "child", "sibling", "stateNode", "_owner", "children"]),
      },
    ),
    false,
  );
});

test("React graph searches share visited objects and a hard visit budget across roots and ancestors", () => {
  const shared = createRuntime().window.__codeySharedRuntime;
  let reads = 0;
  const payload = { get label() { reads += 1; return "ordinary"; } };
  const control = {
    __reactProps$test: payload,
    __reactFiber$test: { memoizedProps: payload, return: { memoizedProps: payload } },
  };
  assert.equal(shared.reactInternalGraphIncludes(control, () => false, { ancestorDepth: 2 }), false);
  assert.equal(reads, 1);
  const seen = new WeakSet([payload]);
  assert.equal(shared.objectGraphIncludes(payload, () => true, { seen }), false);
  assert.equal(reads, 1);

  const wide = Array.from({ length: 300 }, () => "ordinary");
  let strings = 0;
  assert.equal(shared.objectGraphIncludes(wide, () => { strings += 1; return false; }), false);
  assert.equal(strings, 255, "the root and its first 255 values exhaust the default budget");
  control.__reactProps$test = { first: "ordinary" };
  control.__reactFiber$test = { memoizedProps: {}, return: { memoizedProps: { label: "pet" } } };
  const isPet = (value) => value === "pet";
  assert.equal(shared.reactInternalGraphIncludes(control, isPet, { ancestorDepth: 1, maxVisits: 4.9 }), false);
  assert.equal(shared.reactInternalGraphIncludes(control, isPet, { ancestorDepth: 1, maxVisits: 5 }), true);

  const direct = { children: { label: "pet" } };
  const ancestorFirst = {
    __reactFiber$test: { memoizedProps: {}, return: { memoizedProps: direct } },
    __reactProps$test: direct,
  };
  assert.equal(shared.reactInternalGraphIncludes(ancestorFirst, isPet, {
    ancestorDepth: 1, ancestorIgnoredKeys: ["children"],
  }), true, "an ancestor's stricter filter must not hide a direct prop");
});

test("React graph searches revisit shared objects reached at a shallower depth", () => {
  const shared = createRuntime().window.__codeySharedRuntime;
  const payload = { nested: { id: "pet" } };
  const control = { __reactFiber$test: {
    memoizedProps: { first: { deep: payload } }, return: { memoizedProps: { shallow: payload } },
  } };
  assert.equal(shared.reactInternalGraphIncludes(control, (value) => value === "pet", {
    maxDepth: 2, ancestorDepth: 1,
  }), true);
});

test("an ancestor with a different key filter can inspect an object already visited in direct props", () => {
  const shared = createRuntime().window.__codeySharedRuntime;
  const payload = { children: { id: "pet" } };
  const control = { __reactFiber$test: { memoizedProps: payload, return: { memoizedProps: payload } } };
  assert.equal(shared.reactInternalGraphIncludes(control, (value) => value === "pet", {
    ignoredKeys: ["children", "return"], ancestorIgnoredKeys: ["return"], ancestorDepth: 1,
  }), true);
});
test("mutation dispatcher exposes snapshot filter/oldValue and createScopedObserver", () => {
  const observedTargets = [];
  const runtime = createRuntime();
  class TrackingObserver extends runtime.context.MutationObserver {
    observe(target, options) {
      observedTargets.push({ observer: this, target, options });
      super.observe(target, options);
    }
  }
  runtime.context.MutationObserver = TrackingObserver;
  const dispatcher = runtime.window.__codeyMutationDispatcher;

  const plainSnapshot = () => {
    const snap = dispatcher.snapshot();
    return {
      attributeFilter: snap.attributeFilter ? [...snap.attributeFilter] : null,
      attributeOldValue: snap.attributeOldValue,
      observerInstalled: snap.observerInstalled,
      subscriberCount: snap.subscriberCount,
    };
  };

  assert.deepEqual(plainSnapshot(), {
    attributeFilter: null,
    attributeOldValue: false,
    observerInstalled: false,
    subscriberCount: 0,
  });

  const unsub1 = dispatcher.subscribe(() => {}, {
    attributes: true,
    attributeFilter: ["aria-hidden", "disabled"],
    childList: true,
  });
  const unsub2 = dispatcher.subscribe(() => {}, {
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["role", "disabled"],
  });
  assert.deepEqual(plainSnapshot(), {
    attributeFilter: ["aria-hidden", "disabled", "role"],
    attributeOldValue: true,
    observerInstalled: true,
    subscriberCount: 2,
  });
  unsub2();
  assert.deepEqual(plainSnapshot(), {
    attributeFilter: ["aria-hidden", "disabled"],
    attributeOldValue: false,
    observerInstalled: true,
    subscriberCount: 1,
  });
  unsub1();

  observedTargets.length = 0;
  const calls = [];
  const scoped = dispatcher.createScopedObserver((records) => calls.push(records), {
    attributes: true,
    attributeFilter: ["class"],
    subtree: true,
  });
  const targetA = new runtime.FakeHTMLElement();
  const targetB = new runtime.FakeHTMLElement();

  assert.equal(scoped.currentTarget(), null);
  assert.equal(scoped.observe(targetA), true);
  assert.equal(scoped.currentTarget(), targetA);
  assert.equal(observedTargets.length, 1);
  // 同一目标重复挂载保持幂等，不触发 disconnect 或重绑。
  assert.equal(scoped.observe(targetA), true);
  assert.equal(observedTargets.length, 1);
  assert.equal(observedTargets[0].observer.disconnects, 0);

  assert.equal(scoped.observe(targetB), true);
  assert.equal(scoped.currentTarget(), targetB);
  assert.equal(observedTargets.length, 2);
  assert.equal(observedTargets[0].observer.disconnects, 1);

  assert.equal(scoped.observe(null), false);
  assert.equal(scoped.currentTarget(), null);
  assert.equal(observedTargets[0].observer.disconnects, 2);
});
