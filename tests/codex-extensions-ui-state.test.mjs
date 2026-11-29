import assert from "node:assert/strict";
import test from "node:test";
import { autoStubModule, collectElements, createModuleGraph, textContent } from "./helpers/jsx-tree.mjs";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
const {
  draftChanged,
  editorError,
  matchesResource,
  selectResources,
  pageResources,
  canToggle,
  batchTargets,
  dependencyStatus,
  getScopedWarnings,
  summarizeWarnings,
} = await loadTypeScriptModule(
  new URL("../src/features/codex-extensions/state.ts", import.meta.url),
);

function extensionList() {
  return createModuleGraph(new URL("../src/features/codex-extensions/ExtensionList.tsx", import.meta.url), {
    autoStub: true, stubs: { "../../components/ui": autoStubModule("ui") },
  });
}

test("extension cards reuse date and check-time formatters across selection and check updates", t => {
  const date = "2026-04-01T10:06:00Z";
  const later = "2026-04-02T05:45:00Z";
  const expectedDate = new Date(date).toLocaleDateString("zh-CN");
  const timeOptions = { hour: "2-digit", minute: "2-digit" };
  const expectedTimes = [date, later].map(value => new Date(value).toLocaleTimeString("zh-CN", timeOptions));
  const dateCalls = t.mock.method(Date.prototype, "toLocaleDateString");
  const timeCalls = t.mock.method(Date.prototype, "toLocaleTimeString");
  const Formatter = Intl.DateTimeFormat;
  const formatted = [];
  const constructors = t.mock.method(Intl, "DateTimeFormat", function(locale, options) {
    const formatter = new Formatter(locale, options);
    return { format(value) { formatted.push(value); return formatter.format(value); } };
  });
  const graph = extensionList();
  const entries = [{ id: "tool", name: "Tool", updatedAt: date }];
  const render = (checkedAt, selected) => {
    graph.restart();
    return graph.exports.ExtensionList({
      kind: "mcp", entries, busy: false, selected, onAction() {},
      checks: { tool: { ok: true, checkedAt } },
    });
  };
  const first = render(date, []);
  assert.ok(textContent(first).includes(`更新：${expectedDate}`));
  assert.ok(textContent(first).includes(expectedTimes[0]));
  assert.ok(textContent(render(date, ["tool"])).includes(expectedTimes[0]));
  const [checkButton] = collectElements(render(later, []), node => node.props["aria-controls"] === "check-panel-tool");
  assert.ok(textContent(checkButton).includes(expectedTimes[1]));
  assert.ok(checkButton.props.title.includes(expectedTimes[1]));
  assert.equal(constructors.mock.callCount(), 2);
  assert.deepEqual(formatted, [Date.parse(date), Date.parse(date), Date.parse(later)]);
  assert.equal(dateCalls.mock.callCount(), 0);
  assert.equal(timeCalls.mock.callCount(), 0);
});

test("extension card window follows scroll and resized cards, with all 24 short-list cards in order", t => {
  const graph = extensionList();
  const entries = Array.from({ length: 120 }, (_, i) => ({ id: `tool-${i}`, name: `Tool ${i}` }));
  const render = (items = entries, selected = []) => {
    graph.restart();
    return graph.exports.ExtensionList({ kind: "mcp", entries: items, selected, busy: false, onAction() {} });
  };
  const cards = tree => collectElements(tree, node => node.type === "article");
  const spacers = tree => collectElements(tree, node => node.props["aria-hidden"] && node.props.style?.height);
  for (const length of [1, 24]) {
    const tree = render(entries.slice(0, length));
    assert.deepEqual(cards(tree).map(card => card.props.key), entries.slice(0, length).map(entry => entry.id));
    assert.deepEqual(spacers(tree), []);
    assert.equal(tree.props.style?.paddingTop, undefined);
  }
  assert.ok(cards(render(entries.slice(0, 25))).length < 25);
  const scroller = Object.assign(new EventTarget(), {
    clientTop: 0, clientHeight: 740, getBoundingClientRect: () => ({ top: 0 }),
  });
  let frame;
  let resize;
  let top = 0;
  let cardHeight = 148;
  let effect;
  let effectDeps;
  let disconnected = false;
  const observed = new Set();
  const globals = {
    window: new EventTarget(), getComputedStyle: () => ({ overflowY: "auto" }),
    requestAnimationFrame(fn) { assert.equal(frame, undefined); frame = fn; return 1; },
    cancelAnimationFrame() { frame = undefined; },
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { disconnected = true; }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  graph.react.useLayoutEffect = (fn, deps) => { effect = fn; effectDeps = deps; };
  let tree = render();
  const list = {
    parentElement: scroller, clientWidth: 800, getBoundingClientRect: () => ({ top }),
    querySelectorAll: () => cards(tree).map(card => ({
      dataset: { entryIndex: String(card.props["data-entry-index"]) },
      getBoundingClientRect: () => ({ height: cardHeight }),
    })),
  };
  tree.props.ref.current = list;
  const cleanup = effect();
  const flush = () => { const next = frame; frame = undefined; next(); tree = render(); };
  tree = render();
  assert.ok(observed.has(list) && observed.has(scroller));
  assert.equal(cards(tree)[0].props.key, "tool-0");
  assert.ok(cards(tree).length <= 20);
  assert.deepEqual(spacers(tree), []);
  assert.equal(tree.props.style.paddingTop, 0);
  assert.equal(cards(tree)[0].props.style?.borderTop, undefined);
  top = -60 * 148;
  scroller.dispatchEvent(new Event("scroll"));
  scroller.dispatchEvent(new Event("scroll"));
  flush();
  const visible = cards(tree);
  assert.ok(visible.length <= 20);
  assert.ok(visible.some(card => card.props.key === "tool-60"));
  assert.ok(!visible.some(card => card.props.key === "tool-0"));
  const first = visible[0].props["data-entry-index"];
  assert.deepEqual(spacers(tree), []);
  assert.equal(tree.props.style.paddingTop, first * 148);
  assert.equal(tree.props.style.paddingBottom, (119 - visible.at(-1).props["data-entry-index"]) * 148);
  assert.equal(visible[0].props.style.borderTop, "1px solid var(--codey-border-subtle)");
  const measuredDeps = effectDeps;
  tree = render(entries.slice(), [entries[first - 1].id]);
  assert.deepEqual(cards(tree).map(card => card.props.key), visible.map(card => card.props.key));
  assert.equal(tree.props.style.paddingTop, first * 148);
  assert.ok(effectDeps.every((dep, i) => Object.is(dep, measuredDeps[i])), "keep the observer and measured heights");
  assert.equal(cards(tree)[0].props.style.borderTop, "1px solid transparent");
  cardHeight = 296;
  resize();
  flush();
  assert.ok(cards(tree)[0].props["data-entry-index"] < visible[0].props["data-entry-index"]);
  const reordered = entries.slice();
  [reordered[60], reordered[61]] = [reordered[61], reordered[60]];
  assert.equal(cards(render(reordered))[0].props.key, "tool-0", "changed order invalidates old offsets");
  cleanup();
  scroller.dispatchEvent(new Event("scroll"));
  assert.ok(disconnected);
  assert.equal(frame, undefined);
});

test("dirty draft includes identity changes and preserves unchanged close", () => {
  const draft = {
    kind: "mcp",
    id: "a",
    originalId: "a",
    content: "x",
    original: "x",
  };
  assert.equal(draftChanged(draft), false);
  assert.equal(draftChanged({ ...draft, id: "b" }), true);
  assert.equal(draftChanged({ ...draft, content: "y" }), true);
});
test("imports require absolute paths on both supported systems", () => {
  for (const content of [
    "/Users/demo/skill",
    "C:\\skills\\demo.zip",
    "\\\\server\\share\\skill",
  ])
    assert.equal(editorError({ kind: "install", content }), "");
  assert.match(
    editorError({ kind: "install", content: "../skill" }),
    /绝对路径/,
  );
});
test("search combines ownership-safe state filtering with case-insensitive source lookup", () => {
  const entry = {
    id: "a",
    name: "Browser",
    sourcePath: "/Users/demo/skills",
    description: "网页",
    enabled: false,
    readOnly: true,
  };
  assert.equal(matchesResource(entry, "browser", "disabled"), true);
  assert.equal(matchesResource(entry, "/users/demo", "readonly"), true);
  assert.equal(matchesResource(entry, "", "enabled"), false);
  assert.equal(
    matchesResource({ ...entry, enabledKnown: false }, "", "disabled"),
    false,
  );
  assert.equal(
    matchesResource(
      { ...entry, enabled: true, enabledKnown: false },
      "",
      "enabled",
    ),
    false,
  );
});
test("pagination caps rendered items and clamps invalid pages", () => {
  const entries = Array.from({ length: 1000 }, (_, id) => ({ id }));
  assert.equal(pageResources(entries, 1).entries.length, 20);
  assert.equal(pageResources(entries, 999).page, 50);
  assert.equal(pageResources(entries, 0).page, 1);
  assert.deepEqual(pageResources([], 5), { entries: [], page: 1, pages: 1 });
});
test("filter and sorting compose without changing source order", () => {
  const entries = [
    {
      name: "Zebra",
      id: "z",
      sourcePath: "a",
      ownership: "managed",
      enabled: false,
      updatedAt: "2020-01-01",
    },
    {
      name: "Apple",
      id: "a",
      sourcePath: "a",
      ownership: "external",
      enabled: true,
      updatedAt: "2025-01-01",
    },
  ];
  assert.deepEqual(
    selectResources(entries, "", "all", "all", "name").map((entry) => entry.id),
    ["a", "z"],
  );
  assert.deepEqual(
    selectResources(entries, "", "all", "managed", "updated").map(
      (entry) => entry.id,
    ),
    ["z"],
  );
  assert.equal(entries[0].id, "z");
});
test("unknown, readonly and invalid disabled resources cannot be enabled", () => {
  const entry = { enabled: false, readOnly: false };
  assert.equal(canToggle(entry), true);
  for (const extra of [
    { enabledKnown: false },
    { readOnly: true },
    { canToggle: false },
    { configurationStatus: "invalid" },
  ])
    assert.equal(canToggle({ ...entry, ...extra }), false);
  assert.equal(
    canToggle({ ...entry, enabled: true, configurationStatus: "invalid" }),
    true,
  );
});
test("editor rejects oversize identifiers and malformed Skill metadata", () => {
  assert.match(
    editorError({ kind: "mcp", id: "a".repeat(129), content: "command = 'x'" }),
    /128/,
  );
  assert.match(
    editorError({ kind: "skill", content: "# No metadata" }),
    /元数据/,
  );
  assert.equal(
    editorError({
      kind: "skill",
      content: "---\nname: demo\ndescription: test\n---\n",
    }),
    "",
  );
});

test("Skill 编辑允许 4 MiB，MCP 保留 1 MiB 并按 UTF-8 字节检查", () => {
  const header = "---\nname: demo\ndescription: test\n---\n";
  const content = header + "a".repeat(2 * 1024 * 1024);
  assert.equal(editorError({ kind: "skill", content }), "");
  assert.match(editorError({ kind: "mcp", id: "demo", content }), /1 MiB/);
  assert.equal(editorError({ kind: "skill", content: header + "a".repeat(4 * 1024 * 1024 - header.length) }), "");
  assert.match(editorError({ kind: "skill", content: header + "中".repeat(1_400_000) }), /4 MiB/);
});
test("batch changes skip unchanged resources and preserve the ability to disable invalid ones", () => {
  const entries = [
    { id: "enabled-invalid", enabled: true, configurationStatus: "invalid" },
    { id: "disabled-invalid", enabled: false, configurationStatus: "invalid" },
    { id: "ready", enabled: false, configurationStatus: "valid" },
    { id: "unknown", enabled: false, enabledKnown: false },
  ];
  const selected = entries.map((entry) => entry.id);
  assert.deepEqual(batchTargets(entries, selected, true), ["ready"]);
  assert.deepEqual(batchTargets(entries, selected, false), ["enabled-invalid"]);
});
test("declared dependencies distinguish scope, ambiguous names, unknown state and invalid configuration", () => {
  const dependency = { type: "mcp", name: "docs" };
  const entry = { id: "docs", name: "docs", scope: "user", enabled: true };
  const inventory = { scope: { kind: "user" }, mcps: [entry], skills: [] };
  assert.match(dependencyStatus(dependency, "project", inventory), /未找到/);
  assert.match(dependencyStatus(dependency, "user", inventory), /已启用/);
  assert.match(
    dependencyStatus(dependency, "user", {
      ...inventory,
      mcps: [{ ...entry, enabledKnown: false }],
    }),
    /待确认/,
  );
  assert.match(
    dependencyStatus(dependency, "user", {
      ...inventory,
      mcps: [{ ...entry, configurationStatus: "invalid" }],
    }),
    /无效/,
  );
  assert.match(
    dependencyStatus(dependency, "user", {
      ...inventory,
      mcps: [entry, { ...entry, id: "other" }],
    }),
    /多个/,
  );
});

test("warnings isolate MCP and Skill scopes and fall back for legacy payloads", () => {
  const scoped = {
    warnings: ["已跳过符号链接: /Users/demo/.agents/skills/a"],
    mcpWarnings: [],
    skillWarnings: [
      "已跳过符号链接: /Users/demo/.agents/skills/a",
      "已跳过符号链接: /Users/demo/.agents/skills/a",
      "  ",
    ],
  };
  assert.deepEqual(getScopedWarnings(scoped, "mcp"), []);
  assert.deepEqual(getScopedWarnings(scoped, "skill"), [
    "已跳过符号链接: /Users/demo/.agents/skills/a",
  ]);
  const legacy = { warnings: ["开发预览：仅修改内存数据。"] };
  assert.deepEqual(getScopedWarnings(legacy, "mcp"), [
    "开发预览：仅修改内存数据。",
  ]);
  assert.deepEqual(getScopedWarnings(legacy, "skill"), [
    "开发预览：仅修改内存数据。",
  ]);
  assert.deepEqual(getScopedWarnings(null, "mcp"), []);
});

test("summarizeWarnings groups skipped symlink formats separately from other warnings", () => {
  const summary = summarizeWarnings([
    "已跳过符号链接: /Users/demo/.agents/skills/a",
    "拒绝符号链接目标: /Users/demo/.agents/skills/b",
    "拒绝重解析点: C:\\Users\\demo\\.agents\\skills\\c",
    "已跳过符号链接: /Users/demo/.agents/skills/a",
    "部分 Skill 目录超过层级限制",
    "部分 Skill 目录超过层级限制",
  ]);
  assert.equal(summary.total, 4);
  assert.deepEqual(summary.symlinkPaths, [
    "/Users/demo/.agents/skills/a",
    "/Users/demo/.agents/skills/b",
    "C:\\Users\\demo\\.agents\\skills\\c",
  ]);
  assert.deepEqual(summary.otherWarnings, ["部分 Skill 目录超过层级限制"]);
});
