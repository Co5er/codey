import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import React, { act } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { FakeElementCore } from "./helpers/fake-element.mjs";
import { createModuleGraph } from "./helpers/jsx-tree.mjs";
import { readSource } from "./helpers/read-source.mjs";

test("request log provider labels use route short names and distinguish official accounts", async () => {
  const viewer = await readSource("src/RequestLogDialog.tsx");
  const routeNames = await readSource("src/routeShortNames.ts");
  const source = [
    routeNames.match(/export function fallbackRouteShortName\([\s\S]*?\n\}/)?.[0],
    routeNames.match(/export function formatRouteName\([\s\S]*?\n\}/)?.[0],
    viewer.match(/type RequestLogProviderIndex = \{[\s\S]*?\n\};/)?.[0],
    viewer.match(/function buildRequestLogProviderIndex\([\s\S]*?\n\}/)?.[0],
    viewer.match(/function requestLogProviderLabel\([\s\S]*?\n\}/)?.[0],
  ];
  source.forEach((part) => assert.ok(part));
  const compiled = ts.transpileModule(source.join("\n").replaceAll("export function", "function"), {}).outputText;
  const { buildIndex, label } = new Function(`${compiled}; return { buildIndex: buildRequestLogProviderIndex, label: requestLogProviderLabel };`)();
  const profiles = [
    { id: "local-a", sourceProviderId: "route-a", name: "线路甲", shortName: "甲" },
    { id: "route-b", name: "", shortName: "乙" },
    { id: "official-a", sourceProviderId: "official", name: "官方甲", shortName: "官甲", officialAccountId: "account-a" },
    { id: "official-b", sourceProviderId: "official", name: "官方乙", shortName: "官乙", officialAccountId: "account-b" },
  ];
  const index = buildIndex(profiles);
  for (const args of [[profiles], [profiles, index]]) {
    assert.equal(label({ provider: "route-a", providerName: "route-a" }, ...args), "[甲] 线路甲");
    assert.equal(label({ provider: "local-a" }, ...args), "[甲] 线路甲");
    assert.equal(label({ provider: "route-b" }, ...args), "乙");
    assert.equal(label({ provider: "official", officialAccountId: "account-b" }, ...args), "[官乙] 官方乙");
    assert.equal(label({ provider: "removed", officialAccountId: "account-b" }, ...args), "[官乙] 官方乙");
    assert.equal(label({ provider: "removed", providerName: "历史线路" }, ...args), "历史线路");
    assert.equal(label({ provider: "removed" }, ...args), "removed");
    assert.equal(label({}, ...args), "—");
  }
  assert.equal(label({ provider: "legacy" }, [{ id: "legacy", name: "自建" }]), "自建");
  assert.equal(label({ provider: "empty", providerName: "历史线路" }, [{ id: "empty", name: "", shortName: "" }]), "历史线路");
});

test("request log cache hit rate uses input tokens and preserves unknown usage", async () => {
  const viewer = await readSource("src/RequestLogDialog.tsx");
  const source = viewer.match(/function cacheRateValue\([\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const compiled = ts.transpileModule(source, {}).outputText;
  const cacheRateValue = new Function(`${compiled}; return cacheRateValue;`)();
  assert.equal(cacheRateValue(64268, 32000).toFixed(1), "49.8");
  assert.equal(cacheRateValue(100, 0).toFixed(1), "0.0");
  assert.equal(cacheRateValue(100, 100).toFixed(1), "100.0");
  for (const [input, cached] of [[null, 0], [100, null], [undefined, undefined], [0, 0], [-1, 0], [100, -1], [100, 101], [Infinity, 1], [100, NaN]]) {
    assert.equal(cacheRateValue(input, cached), null);
  }
});

test("request log output speed uses one decimal and preserves unknown values", async () => {
  const viewer = await readSource("src/RequestLogDialog.tsx");
  const source = viewer.match(/function formatTokensPerSecondValue\([\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const compiled = ts.transpileModule(source, {}).outputText;
  const formatValue = new Function(`${compiled}; return formatTokensPerSecondValue;`)();
  assert.equal(formatValue(123.44), "123.4");
  assert.equal(formatValue(123.46), "123.5");
  assert.equal(formatValue(1), "1.0");
  for (const value of [null, undefined, 0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(formatValue(value), null);
  }
});

test("request log preview measures all output after the upstream first byte and aggregates by duration", async () => {
  const preview = await readSource("src/dev/mockApi.ts");
  const durationSource = preview.match(/function eligiblePreviewOutputDurationMs\([\s\S]*?\n\}\n/)?.[0];
  const rowsSource = preview.match(/const previewRouteRequestLogs = Array\.from\([\s\S]*?\n    \}\);/)?.[0];
  const aggregateSource = preview.match(/const aggregate = \(rows: typeof filtered\) => \{[\s\S]*?\n          \};/)?.[0];
  for (const source of [durationSource, rowsSource, aggregateSource]) assert.ok(source);
  const compiled = ts.transpileModule([
    "const previewOfficialAccounts = [];",
    durationSource, rowsSource, aggregateSource,
  ].join("\n"), {}).outputText;
  const { duration, rows, aggregate } = new Function(`${compiled}; return {
    duration: eligiblePreviewOutputDurationMs, rows: previewRouteRequestLogs, aggregate,
  };`)();
  const buffered = rows[0];
  assert.equal(duration(buffered), 110_465);
  assert.equal(buffered.outputTokensPerSecond.toFixed(1), "169.5");
  assert.ok(buffered.reasoningOutputTokens > 0);
  assert.equal(buffered.outputTokensPerSecond, buffered.outputTokens * 1_000 / duration(buffered));
  assert.equal(rows[7].outputTokensPerSecond, undefined);
  assert.equal(rows[8].outputTokensPerSecond, undefined);
  const base = { outputTokens: 100, totalDurationMs: 300, routerPreUpstreamMs: 50, upstreamFirstByteMs: 150 };
  assert.equal(duration(base), 100);
  assert.equal(duration({ ...base, downstreamFirstContentMs: null, ttftMs: 299 }), 100);
  for (const changes of [
    { outputTokens: 99 }, { outputTokens: null }, { outputTokens: NaN },
    { routerPreUpstreamMs: null }, { upstreamFirstByteMs: undefined },
    { routerPreUpstreamMs: -1 }, { upstreamFirstByteMs: -1 },
    { totalDurationMs: -1 }, { totalDurationMs: Infinity },
    { routerPreUpstreamMs: NaN }, { upstreamFirstByteMs: Infinity },
    { totalDurationMs: 299 }, { upstreamFirstByteMs: 301 },
  ]) assert.equal(duration({ ...base, ...changes }), undefined);
  const short = { ...rows[1], ...base, outputTokensPerSecond: 1_000 };
  const invalid = { ...short, upstreamFirstByteMs: null, outputTokens: 999_999 };
  const expected = (buffered.outputTokens + short.outputTokens) * 1_000 / (110_465 + 100);
  assert.equal(aggregate([buffered, short, invalid]).avgOutputTokensPerSecond, expected);
  assert.notEqual(expected, (buffered.outputTokensPerSecond + short.outputTokensPerSecond) / 2);
  assert.equal(aggregate([invalid]).avgOutputTokensPerSecond, null);
  assert.equal(aggregate([]).avgOutputTokensPerSecond, null);
});

test("request log detail labels request body shape and flags empty input arrays", async () => {
  const viewer = await readSource("src/RequestLogDialog.tsx");
  const source = viewer.match(/function requestShapeText\([\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const compiled = ts.transpileModule(source, {}).outputText;
  const shape = new Function(`${compiled}; return requestShapeText;`)();
  assert.equal(shape("array", 2, false), "数组 2 项");
  assert.equal(shape("array", 0, true), "空数组（0 项）");
  assert.equal(shape("absent", 0, false), "无 input 字段");
  assert.equal(shape("null", 0, false), "input 为 null");
  assert.equal(shape("array", 3, true), "数组 3 项 · 带 previous_response_id");
  assert.equal(shape(null, 0, true), null);
});

test("request log viewer is split into its own standalone browser entry", async () => {
  const [entry, overlay] = await Promise.all([
    readSource("src/request-logs-entry.tsx"),
    readSource("src/overlay.tsx"),
  ]);
  assert.match(entry, /sessionStorage\.setItem\(REQUEST_LOG_TOKEN_KEY, hashToken\)/);
  assert.match(entry, /fetch\(`\/codey\/api\/\$\{command\}`/);
  // 日志查看器只有独立页面这一个挂载点，不再区分内嵌与独立两种形态。
  assert.match(entry, /<RequestLogDialog catalog=\{catalog\} \/>/);
  assert.doesNotMatch(overlay, /RequestLogDialog/);
  const viewer = await readSource("src/RequestLogDialog.tsx");
  assert.match(viewer, /^type RequestLogDialogProps = \{\n  catalog: RequestLogCatalog;\n\};$/m);
  assert.doesNotMatch(viewer, /\bstandalone\b|\bopened\b|container[=:?]/);
});

test("conversation statistics open the standalone request log after cache usage", async () => {
  const stats = await readSource("public/conversation-stats-inject.js");
  assert.match(stats, /查看请求日志/);
  assert.ok(stats.includes('callBridge("/api/open_route_request_logs")'));
});

// Keep ReactDOM's reconciler, delegated events, refs and commit phase real. The host supplies
// deterministic geometry and animation frames so these tests can also run without a browser.
async function mountViewer(t) {
  const doc = new FakeElementCore("#document");
  doc.nodeType = 9;
  class Element extends FakeElementCore {
    nodeType = 1;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    ownerDocument = doc;
    clientWidth = 1200;
    clientHeight = 652;
    scrollTop = 0;
    get nodeName() { return this.tagName; }
    get parentNode() { return this.parentElement; }
    get firstChild() { return this.children[0] ?? null; }
    get lastChild() { return this.children.at(-1) ?? null; }
    removeChild(node) { node.remove(); return node; }
    focus() {
      const previous = doc.activeElement;
      if (previous === this) return;
      doc.activeElement = this;
      host.dispatchEvent({ type: "focusout", target: previous, relatedTarget: this, bubbles: true });
      host.dispatchEvent({ type: "focusin", target: this, relatedTarget: previous, bubbles: true });
    }
    remove() {
      if (this.parentElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
      super.remove();
    }
    dispatchEvent(event) {
      if (event.type === "scroll") doc.dispatchEvent({ ...event, target: this });
      return super.dispatchEvent(event);
    }
    scrollIntoView() { this.scrolledIntoView = true; }
    getBoundingClientRect() {
      const rect = super.getBoundingClientRect();
      return this.classList.contains("request-log-stream") ? { ...rect, width: this.clientWidth } : rect;
    }
    matches(selector) {
      return selector.startsWith(".") ? this.classList.contains(selector.slice(1)) : super.matches(selector);
    }
    setAttribute(name, value) {
      super.setAttribute(name, value);
      if (name.startsWith("data-")) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = String(value);
      }
    }
  }
  class TableRow extends Element {}
  doc.createElement = tag => tag === "tr" ? new TableRow(tag) : new Element(tag);
  doc.createTextNode = value => Object.assign(new Element("#text"), { nodeType: 3, nodeValue: value });
  doc.documentElement = doc.appendChild(new Element("html"));
  doc.body = doc.documentElement.appendChild(new Element("body"));
  doc.activeElement = doc.body;
  const frames = new Map();
  const observers = new Set();
  const clipboard = [];
  const view = Object.assign(new EventTarget(), {
    document: doc, innerWidth: 1200, innerHeight: 800, HTMLIFrameElement: class {},
    getSelection: () => "", setTimeout, clearTimeout,
  });
  doc.defaultView = view;
  let frameId = 0;
  const globals = {
    document: doc, window: view, Element, HTMLTableRowElement: TableRow, IS_REACT_ACT_ENVIRONMENT: true,
    navigator: { clipboard: { async writeText(text) { clipboard.push(text); } } },
    requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  };
  const originals = new Map();
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const host = doc.body.appendChild(new Element("main"));
  const root = createRoot(host);
  t.after(() => {
    try { act(() => root.unmount()); }
    finally {
      for (const [name, old] of originals) {
        if (old) Object.defineProperty(globalThis, name, old);
        else delete globalThis[name];
      }
    }
  });

  const renders = new Map();
  const count = name => renders.set(name, (renders.get(name) ?? 0) + 1);
  const controls = new Map();
  const el = React.createElement;
  const childrenOnly = ({ children }) => children;
  const Card = Object.assign(({ children }) => children, {
    Content: childrenOnly, Header: childrenOnly, Title: childrenOnly, Description: childrenOnly,
  });
  const empty = () => null;
  const compound = new Proxy(empty, { get: (fn, key) =>
    typeof key === "string" && /^[A-Z]/.test(key) ? empty : Reflect.get(fn, key) });
  const components = entries => new Proxy(entries, { get: (obj, key) => obj[key] ?? compound });
  const ui = {
    Card, Chip: ({ children, color, size, variant, ...props }) => el("span", props, children),
    Input(props) {
      controls.set(props["aria-label"], props);
      return el("input", { "aria-label": props["aria-label"], value: props.value, readOnly: true });
    },
    Select(props) { controls.set(props["aria-label"], props); return null; },
    Button: ({ children, onClick, "aria-label": label }) => el("button", { onClick, "aria-label": label }, children),
    Drawer: ({ open, children }) => open ? el("aside", null, children) : null,
    DrawerContent: childrenOnly, DrawerHeader: childrenOnly, DrawerDescription: childrenOnly,
    Tooltip(props) { count("Tooltip"); return props.children; },
  };
  const items = Array.from({ length: 100 }, (_, i) => ({
    requestId: "request-" + i, codexSessionId: "session-" + i, timestampUnixMs: 1_700_000_000_000 + i,
    requestedModel: "model", model: "sent-model", upstreamResponseModel: "returned-model",
    status: "failed", statusCode: 429, upstreamErrorSummary: "错误 " + i,
    requestKind: "responses", requestProtocol: "http", upstreamTransport: "http_sse",
    queueDelayMs: 3, totalDurationMs: 875, ttftMs: 125, inputTokens: 100, outputTokens: 20,
    totalTokens: 120, cachedInputTokens: 25, cacheCreationInputTokens: 5, fallbackCount: 0,
  }));
  const graph = createModuleGraph(new URL("../src/RequestLogDialog.tsx", import.meta.url), {
    autoStub: true, stubs: {
      react: { ...React, memo: (component, equal) => React.memo(props => {
        count(component.name);
        return component(props);
      }, equal) },
      "react/jsx-runtime": jsxRuntime, "react-dom": { createPortal },
      "@tabler/icons-react": components({}),
      "./components/request-log-ui": components(ui),
      "./api": { invoke: async (command, { pageSize }) => command === "query_route_request_logs"
        ? { status: "ok", queryable: true, total: items.length, items: items.slice(0, pageSize), hasMore: pageSize < items.length }
        : { queryable: true, total: 100, succeededCount: 0, failedCount: 100, totalTokensKnownCount: 100, groups: [], trend: [] } },
    },
  });
  const catalog = { profiles: [], selectedModelsByProvider: {}, upstreamModelsByProvider: {}, declaredOfficialModelsByProvider: {} };
  function Viewer() {
    count("RequestLogDialog");
    return graph.exports.RequestLogDialog({ catalog });
  }
  await act(async () => root.render(el(Viewer)));
  await act(async () => controls.get("每页条数").onChange(100));
  const scroller = host.querySelector(".request-log-stream-scroll");
  const body = scroller.querySelector("tbody");
  function event(type, target, properties = {}) {
    const event = {
      type, target, bubbles: true, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
      ...properties,
    };
    act(() => host.dispatchEvent(event));
    return event;
  }
  function frame() {
    assert.equal(frames.size, 1);
    const [callback] = frames.values();
    frames.clear();
    act(callback);
  }
  function resize(width) {
    scroller.parentElement.clientWidth = width;
    for (const observer of observers) observer.callback();
    frame();
  }
  return { doc, view, body, host, controls, clipboard, renders, scroller, event, frame, resize,
    close: () => act(() => root.render(null)),
    rows: () => body.querySelectorAll("tr[data-row-index]"),
  };
}

const textOf = node => node.nodeType === 3 ? node.nodeValue : node.textContent + node.children.map(textOf).join("");
const elementsIn = node => (node.nodeType === 1 ? 1 : 0) + node.children.reduce((sum, child) => sum + elementsIn(child), 0);

test("request stream windows 100 rows, preserves zebra parity across scrolls and wraps at 780px", async t => {
  const { body, scroller, rows, frame, resize } = await mountViewer(t);
  assert.equal(body.parentNode.tagName, "TABLE");
  assert.equal(body.parentNode.getAttribute("aria-rowcount"), "101");
  const desktop = rows().length;
  const nodes = elementsIn(body);
  assert.ok(desktop >= 10 && desktop <= 30);
  const rowHeight = parseFloat(body.style.getPropertyValue("--reqlog-row-height"));
  scroller.scrollTop = -2000;
  act(() => scroller.dispatchEvent({ type: "scroll" }));
  frame();
  assert.equal(rows().length, desktop);
  for (const first of [50, 51]) {
    scroller.scrollTop = first * rowHeight;
    act(() => {
      scroller.dispatchEvent({ type: "scroll" });
      scroller.dispatchEvent({ type: "scroll" });
    });
    frame();
    const visible = rows();
    assert.ok(visible[0].dataset.rowIndex > 0 && visible.length <= 30);
    assert.ok(visible.some(row => Number(row.dataset.rowIndex) === first));
    assert.equal(body.firstChild.getAttribute("aria-hidden"), "true");
    assert.equal(body.lastChild.getAttribute("aria-hidden"), "true");
    for (const row of visible) {
      assert.equal(body.children.indexOf(row) % 2, Number(row.dataset.rowIndex) % 2);
    }
  }
  resize(780);
  assert.equal(rows().length, 100);
  assert.equal(body.children.length, 100);
  assert.ok(nodes <= elementsIn(body) * 0.3);
  t.diagnostic("desktop " + desktop + "/100 rows, " + nodes + "/" + elementsIn(body) + " mounted tbody elements");
  resize(781);
  assert.ok(rows().length <= 30);
});

test("row navigation pages beneath the sticky header and opening the drawer dismisses cell details", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const { doc, view, host, body, scroller, rows, event, resize } = await mountViewer(t);
  const rowHeight = parseFloat(body.style.getPropertyValue("--reqlog-row-height"));
  const headerHeight = body.previousElementSibling.getBoundingClientRect().height;
  const page = Math.floor((scroller.clientHeight - headerHeight) / rowHeight);
  act(() => rows()[0].focus());
  for (const [key, expected] of [
    ["ArrowUp", 0], ["PageUp", 0], ["ArrowDown", 1], ["PageDown", 1 + page], ["PageDown", 1 + 2 * page],
    ["PageUp", 1 + page], ["ArrowUp", page], ["End", 99], ["PageDown", 99], ["ArrowDown", 99], ["ArrowUp", 98], ["Home", 0],
  ]) {
    assert.equal(event("keydown", doc.activeElement, { key }).defaultPrevented, true);
    assert.equal(Number(doc.activeElement.dataset.rowIndex), expected);
    const rowTop = headerHeight + expected * rowHeight - scroller.scrollTop;
    assert.ok(rowTop >= headerHeight && rowTop + rowHeight <= scroller.clientHeight, key);
  }
  view.getSelection = () => "selected";
  event("click", rows()[0].firstChild);
  assert.equal(host.querySelector("aside"), null);
  view.getSelection = () => "";
  const link = rows()[0].firstChild.appendChild(doc.createElement("a"));
  event("click", link);
  assert.equal(host.querySelector("aside"), null);
  link.remove();
  const copy = rows()[0].querySelector("button");
  event("keydown", copy, { key: "Enter" });
  assert.equal(host.querySelector("aside"), null);
  const hover = row => {
    event("pointerover", row.querySelector('[data-detail-kind="tokens"]'), { pointerType: "mouse" });
    act(() => t.mock.timers.tick(400));
    assert.ok(doc.body.querySelector('[role="tooltip"]'));
  };
  for (const [index, key] of [[1, "Enter"], [2, " "]]) {
    act(() => rows()[index].focus());
    hover(rows()[index]);
    event("keydown", doc.activeElement, { key });
    assert.ok(textOf(host.querySelector("aside")).includes("request-" + index));
    assert.equal(doc.body.querySelectorAll('[role="tooltip"]').length, 0);
  }
  resize(780);
  event("keydown", rows()[2], { key: "End" });
  assert.equal(doc.activeElement, rows()[99]);
  assert.ok(doc.activeElement.scrolledIntoView);
  hover(rows()[99]);
  event("click", rows()[99].firstChild);
  assert.ok(textOf(host.querySelector("aside")).includes("request-99"));
  assert.equal(doc.body.querySelectorAll('[role="tooltip"]').length, 0);
});

test("scrolling pins the focused row or nested control in DOM order, then releases it on blur", async t => {
  const { doc, body, scroller, host, rows, frame } = await mountViewer(t);
  const height = parseFloat(body.style.getPropertyValue("--reqlog-row-height"));
  const scroll = index => {
    scroller.scrollTop = index * height;
    act(() => scroller.dispatchEvent({ type: "scroll" }));
    frame();
  };
  const check = (focused, visibleIndex) => {
    assert.ok(doc.activeElement === focused, "the focused element survives reconciliation");
    assert.ok(body.contains(focused));
    const visible = rows();
    assert.ok(visible.length < 30 && visible.some(row => Number(row.dataset.rowIndex) === visibleIndex));
    const indices = visible.map(row => Number(row.dataset.rowIndex));
    assert.deepEqual(indices, [...new Set(indices)].sort((a, b) => a - b));
    for (const row of visible) assert.equal(body.children.indexOf(row) % 2, Number(row.dataset.rowIndex) % 2);
    const totalHeight = body.children.reduce((sum, row) =>
      sum + (row.hasAttribute("data-row-index") ? height : parseFloat(row.firstChild.style.height)), 0);
    assert.equal(totalHeight, 100 * height);
  };
  const early = rows()[2];
  act(() => early.focus());
  scroll(60);
  check(early, 60);
  scroll(0);
  check(early, 0);
  scroll(61);
  const late = body.querySelector('tr[data-row-index="61"]');
  const copy = late.querySelector("button");
  act(() => copy.focus());
  scroll(10);
  check(copy, 10);
  const outside = host.querySelector("input");
  act(() => outside.focus());
  assert.equal(doc.activeElement, outside);
  assert.equal(body.contains(late), false);
});

test("one cell detail delays cold hover, switches warm triggers immediately and opens on keyboard focus", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const { doc, view, rows, scroller, renders, event, close } = await mountViewer(t);
  const tips = () => doc.body.querySelectorAll('[role="tooltip"]');
  const tick = ms => act(() => t.mock.timers.tick(ms));
  assert.equal(tips().length, 0);
  assert.equal(renders.get("Tooltip") ?? 0, 0);
  assert.equal(doc.body.querySelectorAll(".request-log-cell-detail").length, 0);
  const trigger = (i, kind) => rows()[i].querySelector('[data-detail-kind="' + kind + '"]');
  const first = trigger(1, "status");
  event("pointerover", first, { pointerType: "mouse" });
  tick(300);
  assert.equal(tips().length, 0);
  event("pointerout", first, { relatedTarget: null });
  tick(400);
  assert.equal(tips().length, 0);
  for (const [i, kind, expected] of [
    [1, "status", "错误 1"], [2, "latency", "总耗时875 ms"], [3, "tokens", "新鲜输入70"], [4, "cache", "缓存命中率 25.0%"],
  ]) {
    const target = trigger(i, kind);
    assert.ok(target);
    target.getBoundingClientRect = () => ({ left: 1199, top: 799, bottom: 820, width: 30 });
    event("pointerover", target.firstChild ?? target, { pointerType: "mouse" });
    if (i === 1) {
      tick(349);
      assert.equal(tips().length, 0);
      event("pointerover", target, { relatedTarget: target.firstChild, pointerType: "mouse" });
      tick(51);
    }
    assert.equal(tips().length, 1);
    assert.ok(textOf(tips()[0]).includes(expected), textOf(tips()[0]));
    assert.equal(target.getAttribute("aria-describedby"), tips()[0].id);
    const tip = tips()[0];
    assert.ok(parseFloat(tip.style.left) + tip.getBoundingClientRect().width <= 1200 - 8);
    assert.ok(parseFloat(tip.style.top) + tip.getBoundingClientRect().height <= 800 - 8);
    if (i === 1) {
      tick(700);
      event("pointerout", target, { relatedTarget: null });
      tick(450);
      assert.equal(tips().length, 0);
    }
  }
  const last = trigger(4, "cache");
  event("pointerout", last, { relatedTarget: null });
  assert.equal(tips().length, 0);
  assert.equal(last.getAttribute("aria-describedby"), null);
  const target = trigger(2, "latency");
  tick(550);
  event("pointerover", target, { pointerType: "mouse" });
  assert.equal(tips().length, 0);
  act(() => scroller.dispatchEvent({ type: "scroll" }));
  tick(400);
  assert.equal(tips().length, 0);
  for (const dismiss of [
    () => event("focusout", target),
    () => act(() => scroller.dispatchEvent({ type: "scroll" })),
    () => act(() => doc.dispatchEvent({ type: "keydown", key: "Escape" })),
  ]) {
    event("focusin", target);
    assert.equal(tips().length, 1);
    assert.equal(doc.body.querySelectorAll(".request-log-cell-detail").length, 1);
    dismiss();
    assert.equal(tips().length, 0);
    assert.equal(target.getAttribute("aria-describedby"), null);
  }
  const scheduled = t.mock.method(view, "setTimeout");
  const cleared = t.mock.method(view, "clearTimeout");
  event("pointerover", target, { pointerType: "mouse" });
  const timer = scheduled.mock.calls[0].result;
  close();
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === timer));
  tick(400);
  assert.equal(tips().length, 0);
});

test("search keystrokes commit within a frame without rerendering log data or auxiliary controls", async t => {
  const { host, controls, renders } = await mountViewer(t);
  const label = "搜索请求 ID、会话 ID、供应商、模型或上游";
  const input = host.querySelector('[aria-label="' + label + '"]');
  const isolated = ["RequestLogHeader", "VirtualizedRequestLogBody", "RequestLogRow", "RequestLogSummary", "RequestLogStatsCard",
    "RequestLogStatusTabs", "RequestLogFacets", "RequestLogPagination", "RequestLogClearDialog", "RequestLogDetailDrawer"];
  const before = isolated.map(component => renders.get(component));
  assert.ok(before.every(count => count > 0));
  const pageSize = controls.get("每页条数");
  const samples = [];
  for (const key of "request-id") {
    const value = input.value + key;
    act(() => {
      const start = performance.now();
      flushSync(() => controls.get(label).onChange({ currentTarget: { value } }));
      samples.push(performance.now() - start);
    });
    assert.equal(input.value, value);
  }
  assert.deepEqual(isolated.map(component => renders.get(component)), before);
  assert.equal(controls.get("每页条数"), pageSize);
  const max = Math.max(...samples);
  t.diagnostic("ReactDOM input → commit, " + samples.length + " keystrokes, max " + max.toFixed(4) + " ms, isolated renders 0");
  assert.ok(max < 16, "single-keystroke commit took " + max + " ms");
});

test("copying a row ID updates the shared toast without opening the drawer or rendering the dialog", async t => {
  const { host, rows, renders, clipboard, event } = await mountViewer(t);
  const before = renders.get("RequestLogDialog");
  const copy = rows()[1].querySelector('[aria-label="复制请求 ID：request-1"]');
  await act(async () => event("click", copy.firstChild));
  assert.deepEqual(clipboard, ["request-1"]);
  assert.match(textOf(copy), /已复制/);
  const toast = host.querySelector('[role="status"]');
  assert.match(textOf(toast), /已复制请求 IDrequest-1/);
  assert.equal(host.querySelector("aside"), null);
  event("click", toast.querySelector("button"));
  assert.equal(host.querySelector('[role="status"]'), null);
  assert.equal(renders.get("RequestLogDialog"), before);
});
