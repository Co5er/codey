import assert from "node:assert/strict";
import vm from "node:vm";
import { performance } from "node:perf_hooks";
import { FakeElementCore } from "../tests/helpers/fake-element.mjs";
import { readSource } from "../tests/helpers/read-source.mjs";

const names = ["codey-bridge", "model-whitelist-inject", "pet-control-shield", "quota-notice-dismiss",
  "security-warning-shield", "codey-inject", "renderer-inject", "prompt-optimize"];
const unloadedScripts = [
  { name: "conversation-stats-inject.js", reason: "The replay has no app-server conversation statistics feed." },
  { name: "plugin-marketplace-fix.js", reason: "The synthetic page has no Electron marketplace bridge." },
  { name: "quota-unlock.js", reason: "The local router is disabled for this replay." },
];
const sessionKey = "codey-inject.sessionToolMutations";
const threadIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const sources = await Promise.all(names.map((name) => readSource(`public/${name}.js`)));
const childList = (target, addedNodes, removedNodes = []) => ({ type: "childList", target, addedNodes, removedNodes });

async function sandbox(pet) {
  const counts = { mutationObserverDispatches: 0, querySelector: 0, querySelectorAll: 0 };
  const ids = new Map();
  class Element extends FakeElementCore {
    nodeType = 1;
    get id() { return this.elementId; }
    set id(value) {
      if (this.elementId) ids.delete(this.elementId);
      this.elementId = value;
      if (value) ids.set(value, this);
    }
    get parentNode() { return this.parentElement; }
    querySelector(selector) {
      counts.querySelector++;
      const find = (parent) => {
        for (const child of parent.children) {
          if (child.matches(selector)) return child;
          const found = find(child);
          if (found) return found;
        }
        return null;
      };
      return find(this);
    }
    querySelectorAll(selector) {
      counts.querySelectorAll++;
      return super.querySelectorAll(selector);
    }
  }
  const element = (tag, attributes = {}) => new Element(tag, { attributes });
  const document = element("document");
  const html = element("html"), body = element("body"), head = element("head"), main = element("main");
  document.append(html);
  html.append(head, body);
  const sidebar = element("aside", { "data-app-action-sidebar-section": "" });
  const sidebarRows = threadIds.map((id, i) => element("button", {
    "data-app-action-sidebar-thread-row": "", "data-app-action-sidebar-thread-id": `local:${id}`,
    "data-app-action-sidebar-thread-title": `Benchmark ${i + 1}`, "data-app-action-sidebar-thread-active": String(i === 0),
  }));
  sidebar.append(...sidebarRows);
  body.append(sidebar, main);
  Object.assign(document, { body, head, documentElement: html, readyState: "complete", visibilityState: "visible",
    scripts: [], createElement: element, getElementById(id) {
      const found = ids.get(id);
      for (let node = found; node; node = node.parentElement) if (node === document) return found;
      return null;
    } });
  const observers = new Set();
  // Measure actual deliveries at the subscription boundary. The session tool
  // republishes its internal timing object during deferred scans.
  const sessionCallbacks = { calls: 0, items: 0, totalMs: 0, maxMs: 0 };
  const measureSession = (callback) => function(records, ...args) {
    const start = performance.now();
    try { return callback.call(this, records, ...args); }
    finally {
      const ms = performance.now() - start;
      sessionCallbacks.calls++;
      sessionCallbacks.items += records.length;
      sessionCallbacks.totalMs += ms;
      sessionCallbacks.maxMs = Math.max(sessionCallbacks.maxMs, ms);
    }
  };
  class MutationObserver {
    targets = new Map();
    constructor(callback) { this.callback = callback.name === "handleSessionToolMutations" ? measureSession(callback) : callback; }
    observe(target, options) { this.targets.set(target, options); observers.add(this); }
    disconnect() { this.targets.clear(); observers.delete(this); }
    takeRecords() { return []; }
  }
  const deliver = (records) => {
    for (const observer of [...observers]) {
      const matching = records.filter((record) => {
        for (let node = record.target; node; node = node.parentElement) {
          const opts = observer.targets.get(node);
          if (opts?.[record.type] && (node === record.target || opts.subtree)
              && (record.type !== "attributes" || !opts.attributeFilter || opts.attributeFilter.includes(record.attributeName))) return true;
        }
        return false;
      });
      if (matching.length) {
        counts.mutationObserverDispatches++;
        observer.callback(matching, observer);
      }
    }
  };
  let clock = 0, nextId = 0;
  const tasks = new Map();
  const timer = (fn, ms, repeat = false) => {
    const id = ++nextId;
    tasks.set(id, { fn, at: clock + ms, interval: repeat ? ms : 0 });
    return id;
  };
  // Timers use the synthetic clock. Handler and batch durations use perf_hooks wall time.
  async function advance(ms) {
    const end = clock + ms;
    for (let jobs = 0; ; jobs++) {
      await Promise.resolve();
      let next;
      for (const entry of tasks) {
        if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      }
      if (!next) break;
      assert.ok(jobs < 10_000, "timer queue did not settle");
      const [id, task] = next;
      clock = task.at;
      if (task.interval) task.at += task.interval;
      else tasks.delete(id);
      task.fn();
    }
    clock = end;
  }
  const cancel = (id) => tasks.delete(id);
  const window = element("window");
  const location = new URL(`app://-/c/${threadIds[0]}`);
  Object.assign(window, { window, document, location, Element, HTMLElement: Element, MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, URL, URLSearchParams, TextEncoder, performance,
    console: { log() {}, warn() {}, debug() {}, error() { throw new Error("injection handler failed"); } },
    Date: class extends Date { static now() { return 1_800_000_000_000 + clock; } },
    CustomEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    localStorage: { length: 0, key: () => null, getItem: () => null, setItem() {} },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }), queueMicrotask,
    setTimeout: (fn, ms = 0) => timer(fn, ms), clearTimeout: cancel,
    setInterval: (fn, ms) => timer(fn, Math.max(1, ms), true), clearInterval: cancel,
    requestAnimationFrame: (fn) => timer(() => fn(clock), 16), cancelAnimationFrame: cancel,
    requestIdleCallback: (fn) => timer(() => fn({ timeRemaining: () => 5 }), 16), cancelIdleCallback: cancel,
    __codexSessionDeleteBridge: async (path) => path === "/settings/get"
      ? { promptOptimization: { enabled: true, mode: "codeyRoute" } } : { status: "ok" },
  });
  const context = vm.createContext(window);
  for (const [i, source] of sources.entries()) {
    const dispatcher = window.__codeyMutationDispatcher;
    if (names[i] === "codey-inject") {
      window.__codeyMutationDispatcher = { ...dispatcher,
        subscribe: (callback, options) => dispatcher.subscribe(measureSession(callback), options) };
    }
    vm.runInContext(source.replaceAll("__CODEY_SLIM_PET__", String(pet)), context, { filename: `codey/inject/${names[i]}.js` });
    if (names[i] === "codey-inject") window.__codeyMutationDispatcher = dispatcher;
  }
  await new Promise((done) => setImmediate(done));
  await advance(500);
  const handedOff = await window.__codeyLoadSessionTools?.();
  await new Promise((done) => setImmediate(done));
  await advance(500);
  assert.equal(handedOff, true);
  assert.equal(window.__codeyPetControlShield.enabled, pet);
  assert.ok(window.__codeyRendererCoreLoaded && window.__codeySessionToolsInjectLoaded && window.__codeyMutationDispatcher.snapshot().observerInstalled);
  return { counts, document, window, location, main, element, deliver, advance, sidebarRows, sessionCallbacks };
}

async function replay(pet, name) {
  const { counts, document, window, location, main, element, deliver, advance, sidebarRows, sessionCallbacks } = await sandbox(pet);
  const turn = (id) => {
    const row = element("article", { "data-turn-key": String(id) });
    const pre = element("pre");
    pre.append(element("code"));
    row.append(element("p"), pre, element("button"));
    return row;
  };
  const rows = Array.from({ length: 200 }, (_, i) => turn(i));
  let thread = element("section", { "data-conversation-id": threadIds[0] });
  main.append(thread);
  thread.append(...rows);
  deliver([childList(main, [thread])]);
  await advance(500);
  const snapshot = () => {
    const entries = structuredClone(window.__codeyObserverStats ?? {});
    entries[sessionKey] = { ...entries[sessionKey], ...sessionCallbacks };
    return entries;
  };
  async function scenario(count, step) {
    for (const entry of Object.values(window.__codeyObserverStats ?? {})) {
      if (Number.isFinite(entry.maxMs)) entry.maxMs = 0;
      if (entry.timing) {
        for (const phase of Object.keys(entry.timing)) entry.timing[phase] = 0;
      }
      if (entry.__codeyTiming) {
        for (const phase of ["handleMs", "flushMs", "scanMs"]) {
          if (Number.isFinite(entry.__codeyTiming[phase])) entry.__codeyTiming[phase] = 0;
        }
      }
    }
    sessionCallbacks.maxMs = 0;
    const prior = snapshot();
    const before = { ...counts };
    const times = [];
    for (let i = 0; i < count; i++) {
      const begin = performance.now();
      step(i);
      await advance(32);
      times.push(performance.now() - begin);
    }
    const sorted = times.toSorted((a, b) => a - b);
    const observerStats = {};
    for (const [key, entry] of Object.entries(snapshot())) {
      const delta = {};
      for (const field of ["calls", "items", "totalMs", "mutations", "nodes", "processedNodes", "skipped"]) {
        if (Number.isFinite(entry[field])) delta[field] = entry[field] - (prior[key]?.[field] ?? 0);
      }
      delta.maxMs = entry.maxMs ?? 0;
      if (entry.timing) delta.timing = Object.fromEntries(Object.entries(entry.timing)
        .map(([phase, ms]) => [phase, ms - (prior[key]?.timing?.[phase] ?? 0)]));
      if (entry.pending !== undefined) {
        delta.pendingAtEnd = entry.pending;
        delta.pendingNodesAtEnd = entry.pendingNodes;
      }
      observerStats[key] = delta;
    }
    if (name === "stream_200_turns" || name === "switch_session") {
      assert.ok(observerStats[sessionKey].calls > 0 && observerStats[sessionKey].mutations > 0);
    }
    if (observerStats["renderer-inject.bootstrapMutations"]) {
      assert.equal(observerStats["renderer-inject.bootstrapMutations"].calls, 0);
    }
    return { name, pet, batches: count, p50Ms: sorted[Math.ceil(count * .5) - 1],
      p95Ms: sorted[Math.ceil(count * .95) - 1], totalMs: times.reduce((a, b) => a + b, 0),
      ...Object.fromEntries(Object.keys(before).map((key) => [key, counts[key] - before[key]])),
      observerStats };
  }
  if (name === "stream_200_turns") return scenario(200, (i) => {
    const row = rows[i], [p, pre] = row.children;
    const text = { nodeType: 3, parentElement: p, textContent: "." };
    const code = element("code"), button = element("button");
    p.textContent += text.textContent;
    code.textContent = ".";
    pre.append(code);
    row.append(button);
    deliver([childList(p, [text]), { type: "characterData", target: text },
      childList(pre, [code]), childList(row, [button])]);
  });
  if (name === "mount_turn") return scenario(30, (i) => {
    const row = turn(200 + i);
    thread.append(row);
    deliver([childList(thread, [row])]);
  });
  if (name === "switch_session") {
    const alternate = element("section", { "data-conversation-id": threadIds[1] });
    alternate.append(...Array.from({ length: 200 }, (_, i) => turn(300 + i)));
    const threads = [thread, alternate];
    return scenario(30, (i) => {
      const previous = thread;
      const index = (i + 1) % 2;
      thread = threads[index];
      previous.remove();
      main.append(thread);
      location.pathname = `/c/${threadIds[index]}`;
      const attributeName = "data-app-action-sidebar-thread-active";
      sidebarRows.forEach((row, n) => row.setAttribute(attributeName, String(n === index)));
      window.dispatchEvent({ type: "popstate" });
      deliver([childList(main, [thread], [previous]), ...sidebarRows.map((target) => ({ type: "attributes", target, attributeName }))]);
    });
  }
  const menu = element("button", { "aria-haspopup": "menu", "data-state": "closed" });
  main.append(menu);
  if (name === "window_focus") return scenario(20, () => window.dispatchEvent({ type: "focus" }));
  assert.equal(name, "menu_interaction");
  let popover = null;
  return scenario(20, (i) => {
    const opening = i % 2 === 0;
    menu.setAttribute("data-state", opening ? "open" : "closed");
    document.dispatchEvent({ type: "pointerdown", target: menu });
    document.dispatchEvent({ type: "click", target: menu });
    if (opening) {
      popover = element("div", { role: "menu", "data-state": "open" });
      popover.append(element("div", { role: "menuitem" }));
      document.body.append(popover);
      deliver([
        { type: "attributes", target: menu, attributeName: "data-state" },
        childList(document.body, [popover]),
      ]);
    } else if (popover) {
      const removed = popover;
      popover = null;
      removed.remove();
      deliver([
        { type: "attributes", target: menu, attributeName: "data-state" },
        childList(document.body, [], [removed]),
      ]);
    }
  });
}

try {
  const scenarios = [];
  for (const pet of [false, true]) {
    for (const name of ["stream_200_turns", "mount_turn", "switch_session", "window_focus", "menu_interaction"]) {
      scenarios.push(await replay(pet, name));
    }
  }
  console.log(JSON.stringify({ virtualMsPerBatch: 32, loadedScripts: names.map((name) => `${name}.js`), unloadedScripts,
    sessionObserverTiming: "Callback wall time covers synchronous delivery. The timing field reports deferred phases separately.",
    scenarios }, null, 2));
} catch (error) {
  // Only benchmark-owned labels may be printed; a VM error can contain the checkout path.
  console.error(JSON.stringify({ error: "inject_replay_failed", type: error.name }));
  process.exitCode = 1;
}
