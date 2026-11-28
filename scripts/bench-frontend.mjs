// 记录真实组件同步生成元素树的墙钟耗时，计时范围止于 React 提交之前。
// 用现有测试桩替代 UI 库，TypeScript 编译和依赖加载均在计时之外。
import assert from "node:assert/strict";
import { cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import {
  autoStubModule,
  collectElements,
  createModuleGraph,
  elementProps,
} from "../tests/helpers/jsx-tree.mjs";

const samples = 100;
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
console.log(JSON.stringify({ environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0].model }, samples }));

function benchmarkTimeline(count) {
  const graph = createModuleGraph(new URL("../src/UsageTimeline.tsx", import.meta.url), {
    autoStub: true,
    stubs: { "./components/ui": autoStubModule("ui") },
  });
  const hour = 3_600_000;
  const from = Date.UTC(2026, 10, 1);
  const stats = {
    fromUnixMs: from, toUnixMs: from + count * hour, bucketMs: hour,
    trend: Array.from({ length: count }, (_, index) => ({ timestampUnixMs: from + index * hour, total: 3, totalTokensSum: (index + 1) * 1234 })),
  };
  const render = () => { graph.restart(); return graph.exports.UsageTimeline({ stats }); };
  const started = performance.now();
  let tree = render();
  const firstRenderMs = performance.now() - started;
  if (count > 24) {
    const [all] = collectElements(tree, node => elementProps(node)["aria-label"] === undefined && elementProps(node).onClick && elementProps(node).children === "查看全程");
    assert.ok(all);
    elementProps(all).onClick();
    tree = render();
  }
  let buttons = collectElements(tree, node => elementProps(node)["data-bucket-index"] != null);
  assert.equal(buttons.length, count);
  const times = [];
  for (let index = 0; index < samples + 10; index++) {
    const begin = performance.now();
    elementProps(buttons[index % count]).onPointerEnter({ pointerType: "mouse" });
    tree = render();
    const elapsed = performance.now() - begin;
    if (index >= 10) times.push(elapsed);
    buttons = collectElements(tree, node => elementProps(node)["data-bucket-index"] != null);
  }
  console.log(JSON.stringify({ scenario: "usage_timeline_element_tree", buckets: count, first_render_ms: firstRenderMs, hover_p50_ms: percentile(times, .5), hover_p95_ms: percentile(times, .95) }));
}

// The table has a render-prop collection. Materialize its rows explicitly since
// the JSX harness doesn't run HeroUI or React reconciliation.
async function benchmarkRequestLogs() {
  const items = Array.from({ length: 100 }, (_, i) => ({
    requestId: `bench-${i}`, timestampUnixMs: Date.UTC(2026, 0, 1) + i,
    requestedModel: "bench-model", provider: "bench", status: "succeeded",
    requestKind: "turn", requestProtocol: "http", totalDurationMs: 30, fallbackCount: 0,
  }));
  const graph = createModuleGraph(new URL("../src/RequestLogDialog.tsx", import.meta.url), {
    autoStub: true, stubs: {
      "./components/ui": autoStubModule("ui"),
      "./api": { invoke: async (command, { pageSize }) => command === "query_route_request_logs"
        ? { status: "ok", queryable: true, page: 1, pageSize, total: items.length, items: items.slice(0, pageSize) }
        : { queryable: false } },
    },
  });
  const props = { opened: true, container: null, catalog: { profiles: [],
    upstreamModelsByProvider: {}, selectedModelsByProvider: {}, declaredOfficialModelsByProvider: {} } };
  const dialog = () => { graph.restart(); return graph.exports.RequestLogDialog(props); };
  // Prime through the component's actual query effect outside the timed render.
  const effects = [];
  graph.react.useEffect = (effect) => { effects.push(effect); };
  const started = performance.now();
  const firstTree = dialog();
  const firstRenderMs = performance.now() - started;
  const [firstBody] = collectElements(firstTree, (node) => elementProps(node).className === "request-log-stream-body");
  const firstRenderRows = firstBody ? elementProps(firstBody).items.length : 0;
  effects.splice(0).forEach((effect) => effect());
  await new Promise((done) => setImmediate(done));
  let tree = dialog();
  const [pageSize] = collectElements(tree, (node) => elementProps(node)["aria-label"] === "每页条数");
  assert.ok(pageSize);
  elementProps(pageSize).onChange(100);
  effects.length = 0;
  dialog();
  effects.forEach((effect) => effect());
  await new Promise((done) => setImmediate(done));
  graph.react.useEffect = () => {};

  const materializeRows = (root) => {
    const [body] = collectElements(root, (node) => elementProps(node).className === "request-log-stream-body");
    const collection = elementProps(body);
    assert.equal(collection.items.length, items.length);
    return [root, collection.items.map((item) => {
      const row = collection.children(item);
      return row.type(row.props);
    })];
  };
  tree = materializeRows(dialog());
  const elements = collectElements(tree).length;
  const topLevel = [], fullTree = [];
  let previous = "";
  for (let i = 0; i < samples; i++) {
    const [input] = collectElements(tree[0], (node) => elementProps(node)["aria-label"]?.startsWith("搜索请求 ID"));
    assert.equal(elementProps(input).value, previous);
    previous = "abcdefghij".slice(0, i % 10 + 1);
    const begin = performance.now();
    elementProps(input).onChange({ currentTarget: { value: previous } });
    const updated = dialog();
    const topLevelMs = performance.now() - begin;
    tree = materializeRows(updated);
    fullTree.push(performance.now() - begin);
    topLevel.push(topLevelMs);
  }
  console.log(JSON.stringify({ scenario: "request_log_dialog_element_tree", rows: items.length,
    first_render_ms: firstRenderMs, first_render_rows: firstRenderRows, elements, search_inputs: topLevel.length,
    search_debounce: "The 300 ms search effect is a no-op during sampling.",
    top_level_rerender: { scope: "dialog only, simulating React.memo row reuse", p50_ms: percentile(topLevel, .5), p95_ms: percentile(topLevel, .95) },
    full_element_tree: { scope: "dialog plus all row functions", p50_ms: percentile(fullTree, .5), p95_ms: percentile(fullTree, .95) } }));
}

function benchmarkOfficialAccounts() {
  const accounts = Array.from({ length: 6 }, (_, i) => ({
    id: `bench-${i}`, routeName: `Bench ${i}`, planType: "plus", isDefault: i === 0,
  }));
  const ui = autoStubModule("ui");
  const graph = createModuleGraph(new URL("../src/OfficialAccountsPanel.tsx", import.meta.url), {
    autoStub: true, stubs: { "./components/ui": ui, "./api": autoStubModule("api"),
      "./useOfficialAccounts": { useOfficialAccounts: () => ({ accounts }) } },
  });
  const props = { active: true, officialAccountAvailable: true, isBusy: false, popupContainer: null };
  const render = () => { graph.restart(); return graph.exports.OfficialAccountsPanel(props); };
  const started = performance.now();
  let tree = render();
  const firstRenderMs = performance.now() - started;
  const elements = collectElements(tree).length;
  const closed = collectElements(tree, (node) => node.type === ui.Dialog && node.props.open === false);
  const target = { closest: () => null };
  const times = [];
  for (let i = 0; i < samples; i++) {
    const cards = collectElements(tree, (node) => node.type === "li" && node.props.onPointerOverCapture);
    assert.equal(cards.length, accounts.length - 1);
    const begin = performance.now();
    cards[i % cards.length].props.onPointerOverCapture({ pointerType: "mouse", target, currentTarget: target });
    tree = render();
    times.push(performance.now() - begin);
  }
  console.log(JSON.stringify({ scenario: "official_accounts_panel_element_tree", accounts: accounts.length,
    first_render_ms: firstRenderMs, elements, closed_dialogs: closed.length,
    closed_dialog_elements: collectElements(closed).length,
    hover_p50_ms: percentile(times, .5), hover_p95_ms: percentile(times, .95) }));
}

try {
  for (const count of [24, 168]) benchmarkTimeline(count);
  await benchmarkRequestLogs();
  benchmarkOfficialAccounts();
} catch {
  console.error(JSON.stringify({ error: "component_benchmark_failed" }));
  process.exitCode = 1;
}
