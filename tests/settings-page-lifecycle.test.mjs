import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DEFAULT_EXIT_DURATION, ToastQueue } from "@heroui/react/toast";
import ts from "typescript";
import { FakeElementCore } from "./helpers/fake-element.mjs";
import { autoStubModule, collectElements, createModuleGraph } from "./helpers/jsx-tree.mjs";

const source = await readFile(new URL("../src/SettingsLayout.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const pages = ["overview", "models", "prompt", "subagents", "plugins", "mcp", "skills", "storageCleanup", "system"];
const corePages = ["overview", "models", "mcp", "skills", "system"];
const hideablePages = ["prompt", "subagents", "plugins", "storageCleanup"];
// 可隐藏页面的判定用真实实现；本机偏好由各个用例直接给定。
const navPreferences = createModuleGraph(new URL("../src/navPreferences.ts", import.meta.url)).exports;

// 与现有组件测试一样，用轻量 hook/组件身份模型验证生命周期，无需 DOM 或新增依赖。
function layoutHarness() {
  const fibers = new Map(), mounts = [], unmounts = [], callbacks = [];
  const preferences = { hiddenPages: [], saved: true };
  let current, cursor, tree;
  const react = {
    useState(initial) {
      const fiber = current, index = cursor++;
      if (!(index in fiber.hooks)) fiber.hooks[index] = typeof initial === "function" ? initial() : initial;
      return [fiber.hooks[index], value => {
        assert.equal(fiber.mounted, true, "state must belong to a mounted page");
        fiber.hooks[index] = typeof value === "function" ? value(fiber.hooks[index]) : value;
      }];
    },
    useId() { return react.useState("settings")[0]; },
    useEffect(effect, deps) {
      const fiber = current, index = cursor++, previous = fiber.hooks[index];
      if (previous && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      fiber.effects.push(() => {
        previous?.cleanup?.();
        fiber.hooks[index] = { deps, cleanup: effect() };
      });
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const exports = {};
  new Function("require", "exports", compiled)(name => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "@tabler/icons-react") return new Proxy({}, { get: () => "icon" });
    if (name === "./SettingsPageHeader") return { SettingsPageHeaderTarget: { Provider: "header-provider" } };
    if (name === "./navPreferences") return { ...navPreferences, useNavPreferences: () => preferences };
    throw new Error(`unexpected import: ${name}`);
  }, exports);

  function Page({ id, active }) {
    const [instance] = react.useState(() => ({}));
    const [draft, edit] = react.useState("");
    const [expanded, expand] = react.useState(false);
    const [result, complete] = react.useState(null);
    react.useEffect(() => {
      mounts.push(id);
      return () => unmounts.push(id);
    }, []);
    return jsx("page-probe", { id, active, instance, draft, edit, expanded, expand, result, complete });
  }
  function render(hidden = false, active = true, extra = {}) {
    const seen = new Set();
    const cleanup = fiber => { fiber.mounted = false; fiber.hooks.forEach(hook => hook?.cleanup?.()); };
    function visit(node, path) {
      if (Array.isArray(node)) return node.map((child, index) => visit(child, `${path}.${child?.key ?? index}`));
      if (!node || typeof node !== "object") return node;
      const address = `${path}:${node.key ?? ""}`;
      if (typeof node.type === "function") {
        let fiber = fibers.get(address);
        if (fiber && fiber.type !== node.type) { cleanup(fiber); fiber = null; }
        if (!fiber) { fiber = { type: node.type, hooks: [], effects: [], mounted: true }; fibers.set(address, fiber); }
        seen.add(address);
        current = fiber; cursor = 0;
        return visit(node.type(node.props), `${address}.child`);
      }
      return { ...node, props: { ...node.props, children: visit(node.props.children, `${address}.children`) } };
    }
    // 每次父级更新都生成新的内容元素和 render callback，模拟 App 的实际调用。
    const sections = Object.fromEntries(pages.map(id => [id, ["models", "mcp", "skills", "storageCleanup", "system"].includes(id)
      ? active => { callbacks.push({ id, active }); return jsx(Page, { id, active }); }
      : jsx(Page, { id })]));
    tree = visit(jsx(exports.SettingsLayout, { sections, hidden, active, ...extra }), "root");
    for (const [address, fiber] of fibers) if (!seen.has(address)) { cleanup(fiber); fibers.delete(address); }
    for (const fiber of fibers.values()) for (const effect of fiber.effects.splice(0)) effect();
  }
  function find(type) {
    const walk = node => Array.isArray(node) ? node.flatMap(walk) : !node || typeof node !== "object" ? []
      : [...(node.type === type ? [node] : []), ...walk(node.props.children)];
    return walk(tree);
  }
  function select(id) {
    find("button").find(node => node.props.id.endsWith(`-menu-${id}`)).props.onClick();
    render();
  }
  // 本机偏好变化（在系统设置里勾选，或另一个窗口改了偏好）后布局重新渲染。
  function hide(hiddenPages) {
    preferences.hiddenPages = hiddenPages;
    render();
  }
  const menu = () => find("button").map(node => node.props.id.replace("settings-menu-", ""));
  const activePage = () => find("button").filter(node => node.props["aria-current"] === "page")
    .map(node => node.props.id.replace("settings-menu-", ""));
  const visibleSections = () => find("section").filter(node => node.props.hidden === false)
    .map(node => node.props.id.replace("settings-page-", ""));
  render();
  return {
    render, select, hide, find, menu, activePage, visibleSections, mounts, unmounts, callbacks,
    exports, page: id => find("page-probe").find(node => node.props.id === id)?.props,
  };
}

test("initial overview mounts alone while every menu retains its section association", () => {
  const harness = layoutHarness();
  assert.deepEqual(harness.mounts, ["overview"]);
  assert.deepEqual(harness.callbacks, []);
  assert.equal(harness.find("section").length, pages.length);
  for (const button of harness.find("button")) {
    const section = harness.find("section").find(node => node.props.id === button.props["aria-controls"]);
    assert.ok(section);
    assert.equal(section.props["aria-labelledby"], button.props.id);
    assert.equal(section.props.hidden, button.props["aria-current"] !== "page");
  }
});

test("first visits mount once and preserve drafts, expansion and late results across switches", async () => {
  const harness = layoutHarness();
  for (const id of pages.slice(1)) {
    harness.select(id);
    const first = harness.page(id);
    first.edit(`draft-${id}`);
    first.expand(true);
    harness.select("overview");
    await Promise.resolve().then(() => first.complete(`result-${id}`));
    harness.render();
    harness.select(id);
    harness.select(id);
    const revisited = harness.page(id);
    assert.equal(revisited.instance, first.instance);
    assert.equal(revisited.draft, `draft-${id}`);
    assert.equal(revisited.expanded, true);
    assert.equal(revisited.result, `result-${id}`);
  }
  assert.deepEqual(harness.mounts, pages);
  assert.deepEqual(harness.unmounts, []);
});

test("visited render callbacks receive active=false while hidden and latest active=true on return", () => {
  const harness = layoutHarness();
  harness.select("mcp");
  assert.equal(harness.page("mcp").active, true);
  assert.equal(harness.page("skills"), undefined);
  harness.select("skills");
  assert.equal(harness.page("mcp").active, false);
  assert.equal(harness.page("skills").active, true);
  harness.select("overview");
  assert.equal(harness.page("mcp").active, false);
  assert.equal(harness.page("skills").active, false);
  harness.select("mcp");
  assert.equal(harness.page("mcp").active, true);
  assert.equal(harness.page("skills").active, false);
});

test("returning from usage analysis restores the models page and its existing state", () => {
  const harness = layoutHarness();
  harness.select("models");
  const models = harness.page("models");
  models.edit("route-draft");
  models.expand(true);

  harness.render(true);
  assert.equal(harness.find("div").find(node => node.props.className === "settings-layout").props.hidden, true);
  assert.equal(harness.page("models").active, false);

  harness.render(false);
  assert.equal(harness.find("button").find(node => node.props["aria-current"] === "page").props.id, "settings-menu-models");
  assert.equal(harness.page("models").instance, models.instance);
  assert.equal(harness.page("models").draft, "route-draft");
  assert.equal(harness.page("models").expanded, true);
  assert.equal(harness.page("models").active, true);
  assert.deepEqual(harness.unmounts, []);
});

test("inactive layouts stop page work without unmounting their children", () => {
  // 只验证布局仍挂载时的活动状态；整个设置弹窗的关闭与草稿处理由 App 负责。
  const harness = layoutHarness();
  harness.select("models");
  const models = harness.page("models");
  models.edit("unsaved-route");
  harness.render(false, false);
  assert.equal(harness.page("models").active, false);
  assert.equal(harness.page("models").instance, models.instance);
  assert.equal(harness.page("models").draft, "unsaved-route");
  harness.render();
  assert.equal(harness.page("models").active, true);
  assert.equal(harness.page("models").instance, models.instance);
  assert.deepEqual(harness.unmounts, []);
});

test("sidebar keyboard navigation follows grouped menu order", () => {
  const harness = layoutHarness();
  const menu = () => harness.find("div").find(node => node.props.className === "settings-sidebar-menu");
  let focused = null;
  const items = harness.find("button").map(node => ({ id: node.props.id, focus() { focused = node.props.id; } }));
  const press = (fromIndex, key) => {
    let prevented = false;
    menu().props.onKeyDown({
      key,
      target: items[fromIndex],
      currentTarget: { querySelectorAll: () => items },
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    harness.render();
  };

  const isActive = (id) =>
    harness.find("section").find(node => node.props.id === `settings-page-${id}`).props.hidden === false;

  press(3, "ArrowDown");
  assert.equal(focused, "settings-menu-plugins");
  assert.equal(isActive("plugins"), true);
  assert.ok(harness.page("plugins"));

  press(0, "ArrowUp");
  assert.equal(focused, "settings-menu-system");
  assert.equal(isActive("system"), true);
  assert.equal(harness.page("system").active, true);

  press(8, "Home");
  assert.equal(focused, "settings-menu-overview");
  assert.equal(isActive("overview"), true);

  press(0, "End");
  assert.equal(focused, "settings-menu-system");
  assert.equal(isActive("system"), true);
  assert.equal(harness.page("system").active, true);
});

test("every page is listed by default, and the hideable set is exactly the four peripheral pages", () => {
  const harness = layoutHarness();
  assert.deepEqual(harness.menu(), pages);
  assert.deepEqual(harness.exports.HIDEABLE_SETTINGS_PAGES, [
    { id: "prompt", title: "提示词优化" },
    { id: "subagents", title: "子代理优化" },
    { id: "plugins", title: "Codey 插件" },
    { id: "storageCleanup", title: "存储清理" },
  ]);
});

test("hidden pages leave the sidebar while every core page stays", () => {
  const harness = layoutHarness();
  harness.hide(["plugins"]);
  assert.deepEqual(harness.menu(), pages.filter(id => id !== "plugins"));

  harness.hide(hideablePages);
  assert.deepEqual(harness.menu(), corePages);
  // 三个分组各自至少保留一个核心页面，分组标题不会悬空。
  const groups = harness.find("div").filter(node => node.props.className === "settings-nav-group");
  assert.equal(groups.length, 3);
  // 页面区块仍按完整清单保留，隐藏的页面只是没有入口，也不会被激活。
  assert.equal(harness.find("section").length, pages.length);
  assert.deepEqual(harness.visibleSections(), ["overview"]);
  assert.deepEqual(harness.mounts, ["overview"], "hiding a page never mounts it");

  harness.hide([]);
  assert.deepEqual(harness.menu(), pages);
});

test("hiding the page being viewed returns to the overview and does not jump back once it is shown again", () => {
  const harness = layoutHarness();
  harness.select("prompt");
  const prompt = harness.page("prompt");
  prompt.edit("unsaved prompt draft");
  assert.deepEqual(harness.activePage(), ["prompt"]);

  // 例如另一个窗口隐藏了当前正在查看的页面：同一次渲染就回到基础功能，不留在没有入口的页面上。
  harness.hide(["prompt"]);
  assert.deepEqual(harness.activePage(), ["overview"]);
  assert.deepEqual(harness.visibleSections(), ["overview"]);
  assert.equal(harness.page("prompt").instance, prompt.instance, "the hidden page keeps its state");
  assert.deepEqual(harness.unmounts, []);

  // 取消隐藏后入口回来了，但当前页仍是基础功能。
  harness.hide([]);
  assert.ok(harness.menu().includes("prompt"));
  assert.deepEqual(harness.activePage(), ["overview"]);
  assert.deepEqual(harness.visibleSections(), ["overview"]);

  harness.select("prompt");
  assert.deepEqual(harness.activePage(), ["prompt"]);
  assert.equal(harness.page("prompt").instance, prompt.instance);
  assert.equal(harness.page("prompt").draft, "unsaved prompt draft");
});

test("hiding other pages leaves the page being viewed alone", () => {
  const harness = layoutHarness();
  harness.select("mcp");
  harness.hide(["prompt", "storageCleanup"]);
  assert.deepEqual(harness.activePage(), ["mcp"]);
  assert.equal(harness.page("mcp").active, true);
  harness.select("system");
  harness.hide(hideablePages);
  assert.deepEqual(harness.activePage(), ["system"]);
  assert.equal(harness.page("system").active, true);
});

test("keyboard navigation walks only the pages still in the sidebar", () => {
  const harness = layoutHarness();
  harness.hide(["subagents", "plugins", "storageCleanup"]);
  assert.deepEqual(harness.menu(), ["overview", "models", "prompt", "mcp", "skills", "system"]);
  const menu = () => harness.find("div").find(node => node.props.className === "settings-sidebar-menu");
  let focused = null;
  const press = (from, key) => {
    const items = harness.find("button").map(node => ({ id: node.props.id, focus() { focused = node.props.id; } }));
    menu().props.onKeyDown({
      key,
      target: items.find(item => item.id === `settings-menu-${from}`),
      currentTarget: { querySelectorAll: () => items },
      preventDefault() {},
    });
    harness.render();
  };
  // 提示词优化之后直接到 MCP 管理，跳过被隐藏的子代理优化与 Codey 插件。
  press("prompt", "ArrowDown");
  assert.equal(focused, "settings-menu-mcp");
  assert.deepEqual(harness.activePage(), ["mcp"]);
  press("mcp", "ArrowUp");
  assert.deepEqual(harness.activePage(), ["prompt"]);
  // 末尾是系统设置：存储清理被隐藏后不再是最后一项之前的停靠点。
  press("skills", "ArrowDown");
  assert.deepEqual(harness.activePage(), ["system"]);
  press("system", "ArrowDown");
  assert.deepEqual(harness.activePage(), ["overview"]);
  press("overview", "End");
  assert.deepEqual(harness.activePage(), ["system"]);
  assert.deepEqual(harness.mounts.filter(id => ["subagents", "plugins", "storageCleanup"].includes(id)), []);
});

test("external navigationRequest activates system and mounts it on demand", () => {
  const harness = layoutHarness();
  assert.equal(harness.page("system"), undefined);
  harness.render(false, true, { navigationRequest: { page: "system", seq: 1 } });
  harness.render(false, true, { navigationRequest: { page: "system", seq: 1 } });
  assert.ok(harness.page("system"));
  assert.equal(harness.page("system").active, true);
});

test("content footer floats inside the content region and survives page switches", () => {
  const harness = layoutHarness();
  const contains = (node, type) => Array.isArray(node) ? node.some(child => contains(child, type))
    : Boolean(node && typeof node === "object" && (node.type === type || contains(node.props.children, type)));
  const region = className => harness.find("div").find(node => node.props.className === className);
  const footer = { type: "save-bar", props: {} };

  assert.equal(harness.find("save-bar").length, 0);
  harness.render(false, true, { contentFooter: footer });
  assert.equal(harness.find("save-bar").length, 1);
  assert.equal(contains(region("settings-content"), "save-bar"), true);
  assert.equal(contains(harness.find("nav")[0], "save-bar"), false);

  harness.find("button").find(node => node.props.id.endsWith("-menu-models")).props.onClick();
  harness.render(false, true, { contentFooter: footer });
  assert.equal(contains(region("settings-content"), "save-bar"), true);
  assert.deepEqual(harness.unmounts, []);
});

test("passive settings preload, open, close and final hide own the theme connection", (t) => {
  class Element extends FakeElementCore {
    attachShadow() { return new Element("shadow"); }
  }
  let host, tree, hideTimer;
  const events = [];
  const document = { body: new Element("body"), createElement(tag) { const node = new Element(tag); host ??= node; return node; } };
  const window = {
    clearTimeout() {},
    setTimeout(callback, ms) { assert.equal(ms, 450); events.push("timer"); hideTimer = callback; return 1; },
    dispatchEvent() {},
  };
  Object.assign(globalThis, { document, window });
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  createModuleGraph(new URL("../src/overlay.tsx", import.meta.url), { autoStub: true, stubs: {
    "./UiProvider": autoStubModule(), "./App": autoStubModule(), "./api": autoStubModule(),
    "./useRuntimeStatus": { SETTINGS_OPENED_EVENT: "opened" }, "./shadowStyles": { shadowStyleSheet: () => ({}) },
    "./overlayTheme": { installOverlayTheme(targets, owner, options) {
      assert.deepEqual(targets.map(node => node.id), ["codey-overlay-root", "codey-overlay-modal-container"]);
      assert.equal(owner, document);
      assert.deepEqual(options, { connected: false });
      events.push("install");
      return {
        connect() { events.push(`connect:${host.style.display}`); },
        disconnect() { events.push("disconnect"); },
      };
    } },
    "react-dom/client": { createRoot: () => ({ render(next) { tree = next; events.push(`render:${next.props.active}`); } }) },
  } });
  const overlay = window.__codeySettingsOverlay;
  assert.deepEqual(events, ["install"]);
  assert.equal(host.isConnected, false);
  overlay.open();
  assert.deepEqual(events.splice(0), ["install", "connect:none", "render:true"]);
  assert.equal(tree.props.appearanceRoot, host);
  assert.equal(host.style.display, "block");
  overlay.close();
  assert.deepEqual(events.splice(0), ["disconnect", "render:false", "timer"]);
  assert.equal(host.isConnected, true);
  const staleHide = hideTimer;
  overlay.open();
  staleHide();
  assert.deepEqual(events.splice(0), ["connect:block", "render:true"]);
  assert.equal(host.isConnected, true);
  overlay.close();
  hideTimer();
  assert.deepEqual(events, ["disconnect", "render:false", "timer", "disconnect"]);
  assert.equal(host.isConnected, false);
});

function uiProviderHarness(toast) {
  const hero = autoStubModule("hero");
  const graph = createModuleGraph(new URL("../src/UiProvider.tsx", import.meta.url), { autoStub: true, stubs: {
    "@heroui/react": { ToastProvider: hero.ToastProvider, I18nProvider: hero.I18nProvider, toast },
    "./AppearanceProvider": autoStubModule(), "./components/ui": autoStubModule(),
  } });
  let previous, cleanup;
  graph.react.useEffect = (effect, deps) => {
    if (previous && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) return;
    previous = deps;
    cleanup?.();
    cleanup = effect();
  };
  const render = (active) => {
    graph.restart();
    const tree = graph.exports.UiProvider({ children: "settings content", active });
    assert.ok(collectElements(tree).some(node => node.props.children?.[0] === "settings content"));
    return collectElements(tree, node => node.type === hero.ToastProvider).length;
  };
  return { render, unmount: () => cleanup?.() };
}

test("UiProvider keeps its children and unmounts the toast portal while inactive", () => {
  let clears = 0;
  const { render } = uiProviderHarness({ clear() { clears++; } });
  assert.equal(render(), 1);
  assert.equal(clears, 0);
  assert.equal(render(false), 0);
  assert.equal(clears, 1);
  assert.equal(render(true), 1);
  assert.equal(clears, 1);
});

test("UiProvider drains late toasts while inactive and unsubscribes on reopen and unmount", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.window = {};
  const toast = new ToastQueue();
  t.after(() => { toast.destroy(); delete globalThis.window; });
  const clear = t.mock.method(toast, "clear");
  const queue = toast.getQueue();
  const subscribe = queue.subscribe.bind(queue);
  const releases = [];
  t.mock.method(queue, "subscribe", listener => {
    const release = t.mock.fn(subscribe(listener));
    releases.push(release);
    return release;
  });

  const { render, unmount } = uiProviderHarness(toast);
  render(true);
  toast.add({ title: "already visible" });
  assert.equal(render(false), 0);
  assert.equal(clear.mock.callCount(), 1);
  t.mock.timers.tick(DEFAULT_EXIT_DURATION);
  assert.equal(queue.visibleToasts.length, 0);

  await Promise.resolve().then(() => toast.add({ title: "late completion" }));
  assert.equal(clear.mock.callCount(), 2);
  t.mock.timers.tick(DEFAULT_EXIT_DURATION);
  assert.equal(queue.visibleToasts.length, 0);
  assert.equal(render(true), 1);
  assert.equal(releases[0].mock.callCount(), 1);
  toast.add({ title: "new active notice" });
  assert.equal(queue.visibleToasts.length, 1);
  assert.equal(clear.mock.callCount(), 2);

  render(false);
  unmount();
  assert.equal(releases.length, 2);
  assert.equal(releases[1].mock.callCount(), 1);
});

test("the console no longer loads the upstream feedback-group QR image", async () => {
  // 独立版本不再从上游的对象存储拉取反馈群二维码，入口、请求地址与专用样式一并移除。
  const [app, styles] = await Promise.all(["../src/App.tsx", "../src/styles.css"]
    .map(path => readFile(new URL(path, import.meta.url), "utf8")));
  assert.doesNotMatch(app, /FeedbackQr|feedback-qr|config-header-feedback|问题反馈群/);
  assert.doesNotMatch(app, /r2\.dev|qr\.png/);
  assert.doesNotMatch(styles, /feedback-qr|config-header-feedback/);
});

test("content header stays pinned above every page and survives page switches", () => {
  const harness = layoutHarness();
  const header = { type: "pinned-announcement", props: {} };
  const content = () => harness.find("div").find(node => node.props.className === "settings-content");
  const headerOutsidePages = () =>
    harness.find("section").every(section => !JSON.stringify(section).includes("pinned-announcement"));

  harness.render(false, true, { contentHeader: header });
  assert.equal(content().props.children[0]?.type, "pinned-announcement");
  assert.equal(headerOutsidePages(), true);

  harness.find("button").find(node => node.props.id.endsWith("-menu-plugins")).props.onClick();
  harness.render(false, true, { contentHeader: header });
  assert.equal(content().props.children[0]?.type, "pinned-announcement");
  assert.equal(harness.find("pinned-announcement").length, 1);
  assert.deepEqual(harness.unmounts, []);
});
