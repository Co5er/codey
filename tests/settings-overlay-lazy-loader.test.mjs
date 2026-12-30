import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { flushMicrotasks } from "./helpers/flush.mjs";
import vm from "node:vm";
import { createModuleGraph, autoStubModule, collectElements } from "./helpers/jsx-tree.mjs";
import { FakeElementCore } from "./helpers/fake-element.mjs";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const cdpSource = readFileSync(
  new URL("../backend/src/cdp.rs", import.meta.url),
  "utf8",
);
const loaderMatch = cdpSource.match(
  /fn lazy_settings_overlay_loader_script\(\) -> &'static str \{\s*r#"(.*?)"#\s*\}/s,
);
assert.ok(loaderMatch, "lazy settings overlay loader script must be discoverable");
const loaderScript = loaderMatch[1];

const flushPromises = flushMicrotasks;

test("overlay parses only requested sheets, preserving responsive priority and utility defaults", async t => {
  const parsed = [], scanned = [];
  class Supports { cssRules = [{ cssText: "* { --tw-test: 0; }" }]; }
  class Layer { name = "properties"; cssRules = [new Supports()]; }
  class Sheet {
    replaceSync(css) { parsed.push(css); this.css = css; }
    get cssRules() { scanned.push(this.css); return [new Layer()]; }
    insertRule(css) { this.defaults = css; }
  }
  Object.assign(globalThis, { CSSStyleSheet: Sheet, CSSLayerBlockRule: Layer, CSSSupportsRule: Supports });
  t.after(() => { delete globalThis.CSSStyleSheet; delete globalThis.CSSLayerBlockRule; delete globalThis.CSSSupportsRule; });
  const { createShadowStyleRegistry, shadowStyleSheet } = await loadTypeScriptModule(new URL("../src/shadowStyles.ts", import.meta.url));
  const shadow = {};
  const registry = createShadowStyleRegistry(shadow, { utilityCss: ":root{}", baseSheets: ["core", "ops"],
    sectionSheets: { routes: "routes", features: "features", diagnostics: "diagnostics", usageAnalysis: "usage" },
    responsiveCss: "responsive" });
  assert.deepEqual(parsed, [":host{}", "core\nops", "responsive"]);
  const original = [...shadow.adoptedStyleSheets];
  assert.match(original[0].defaults, /@layer properties.*--tw-test/);
  for (const name of ["usageAnalysis", "features", "routes", "diagnostics", "routes", "features"]) registry.ensureSection(name);
  assert.deepEqual(parsed.slice(3), ["usage", "features", "routes", "diagnostics"]);
  assert.deepEqual(shadow.adoptedStyleSheets.map(sheet => sheet.css), [":host{}", "core\nops", "routes", "features", "diagnostics", "usage", "responsive"]);
  assert.equal(shadow.adoptedStyleSheets[0], original[0]);
  assert.equal(shadow.adoptedStyleSheets.at(-1), original.at(-1));
  assert.match(shadowStyleSheet(":root{}", "other").css, /^:host\{\}\nother\n@layer properties/);
  assert.deepEqual([...new Set(scanned)], [":host{}"]);
});

test("overlay startup gives App the same lazy section registry it installed", t => {
  class Element extends FakeElementCore { attachShadow() { return new Element("shadow"); } }
  const app = autoStubModule("app");
  let tree, options;
  const ensureSection = () => {};
  globalThis.window = { clearTimeout() {} };
  globalThis.document = { body: new Element("body"), createElement: tag => new Element(tag) };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const css = Object.fromEntries(["tailwind", "styles", ...["operations", "features", "diagnostics", "usage-analysis", "responsive"]
    .map(name => "styles." + name)].map(name => ["./" + name + ".css?inline", name]));
  // 「线路与模型」页的样式表放在它自己的目录里，同样以内联文本进入按需分区。
  css["./features/routes/routes.css?inline"] = "routes";
  createModuleGraph(new URL("../src/overlay.tsx", import.meta.url), { autoStub: true, stubs: {
    ...css, "./App": app, "./UiProvider": autoStubModule(), "./api": autoStubModule(), "./useRuntimeStatus": autoStubModule(),
    "./shadowStyles": { createShadowStyleRegistry(shadow, opts) { options = opts; return { ensureSection }; } },
    "./overlayTheme": { installOverlayTheme: () => ({ sync() {} }) },
    "react-dom/client": { createRoot: () => ({ render(value) { tree = value; } }) },
  } });
  assert.deepEqual(options.baseSheets, ["styles", "styles.operations"]);
  assert.equal(options.utilityCss, "tailwind");
  assert.equal(options.responsiveCss, "styles.responsive");
  assert.deepEqual(options.sectionSheets, { routes: "routes", features: "styles.features",
    usageAnalysis: "styles.usage-analysis" });
  assert.equal(tree, undefined);
  window.__codeySettingsOverlay.open();
  assert.equal(collectElements(tree, node => node.type === app.App)[0].props.onEnsureStyleSection, ensureSection);
});

test("Rust embeds the gzip forms and builds costly settings/session scripts only on demand", () => {
  const router = readFileSync(new URL("../backend/src/local_router/mod.rs", import.meta.url), "utf8");
  assert.doesNotMatch(cdpSource + router, /include_str!\("[^"]*dist-overlay/);
  const production = cdpSource.split("mod tests {")[0];
  const embeds = [...production.matchAll(/(?:embedded_script|include_bytes)!\("\.\.\/\.\.\/dist-overlay\/([^"]+\.js\.gz)"\)/g)];
  const expected = readdirSync(new URL("../public/", import.meta.url)).filter(name => name.endsWith(".js"))
    .map(name => "inject/" + name + ".gz").concat("codey-overlay.js.gz");
  assert.equal(embeds.length, 9);
  assert.deepEqual(embeds.map(match => match[1]).sort(), expected.sort());
  assert.doesNotMatch(production, /static (?:SETTINGS_OVERLAY_SCRIPT|CODEY_SESSION_TOOLS_SCRIPT): LazyLock/);
  assert.match(router, /include_bytes!\("\.\.\/\.\.\/\.\.\/dist-overlay\/codey-request-logs\.js\.gz"\)/);
  assert.match(router, /LazyLock::new\(\|\|\s*\{\s*decompress_embedded_asset/);
  const core = cdpSource.slice(cdpSource.indexOf("fn build_builtin_injection_scripts("), cdpSource.indexOf("fn append_guarded_script("));
  assert.doesNotMatch(core, /\b(?:SETTINGS_OVERLAY_SCRIPT|CODEY_SESSION_TOOLS_SCRIPT)(?:_GZ)?\b/);
});

test("settings overlay loads once on first click and opens the real controller", async () => {
  let bridgeCalls = 0;
  let resolveLoad;
  const alerts = [];
  const realOverlay = {
    opened: 0,
    open() {
      this.opened += 1;
    },
    toggle() {
      throw new Error("open should be preferred");
    },
  };
  const window = {
    alert(message) {
      alerts.push(message);
    },
    __codexSessionDeleteBridge(path) {
      bridgeCalls += 1;
      assert.equal(path, "/internal/codey/settings-overlay/load");
      return new Promise((resolve) => {
        resolveLoad = () => {
          window.__codeySettingsOverlay = realOverlay;
          resolve({ status: "ok" });
        };
      });
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  const proxy = window.__codeySettingsOverlay;
  assert.equal(proxy.__codeyLazyLoader, true);

  proxy.toggle();
  proxy.toggle();
  assert.equal(bridgeCalls, 1);
  resolveLoad();
  await flushPromises();

  assert.equal(window.__codeySettingsOverlay, realOverlay);
  assert.equal(realOverlay.opened, 1);
  assert.deepEqual(alerts, []);
});

test("settings overlay loader reports a failure and permits a retry", async () => {
  let bridgeCalls = 0;
  const alerts = [];
  const realOverlay = {
    opened: 0,
    open() {
      this.opened += 1;
    },
    toggle() {},
  };
  const window = {
    alert(message) {
      alerts.push(message);
    },
    async __codexSessionDeleteBridge() {
      bridgeCalls += 1;
      if (bridgeCalls === 1) {
        return { status: "failed", message: "temporary failure" };
      }
      window.__codeySettingsOverlay = realOverlay;
      return { status: "ok" };
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  const proxy = window.__codeySettingsOverlay;
  proxy.toggle();
  await flushPromises();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /temporary failure/);
  assert.equal(window.__codeySettingsOverlay, proxy);

  proxy.toggle();
  await flushPromises();

  assert.equal(bridgeCalls, 2);
  assert.equal(window.__codeySettingsOverlay, realOverlay);
  assert.equal(realOverlay.opened, 1);
});

test("settings overlay loader bounds the bridge call and retries once after a bridge rebuild", async () => {
  const alerts = [];
  const calls = [];
  const realOverlay = { opened: 0, open() { this.opened += 1; }, toggle() {} };
  const window = {
    alert(message) {
      alerts.push(message);
    },
    async __codexSessionDeleteBridge(path, payload, options) {
      calls.push(options);
      if (calls.length === 1) {
        return { status: "failed", code: "bridge_reinstalled", message: "Codey 桥接已重新注入，请重试" };
      }
      window.__codeySettingsOverlay = realOverlay;
      return { status: "ok" };
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  window.__codeySettingsOverlay.toggle();
  await flushPromises();

  assert.equal(calls.length, 2);
  assert.ok(calls.every((options) => options?.timeoutMs >= 15_000));
  assert.deepEqual(alerts, []);
  assert.equal(realOverlay.opened, 1);
});

test("settings overlay loader opens a panel that finished loading after the backend timed out", async () => {
  const alerts = [];
  const realOverlay = { opened: 0, open() { this.opened += 1; }, toggle() {} };
  const window = {
    alert(message) {
      alerts.push(message);
    },
    async __codexSessionDeleteBridge() {
      // The renderer kept evaluating after the backend's CDP deadline.
      window.__codeySettingsOverlay = realOverlay;
      return { status: "failed", code: "bridge_request_failed", message: "timed out waiting for CDP command" };
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  window.__codeySettingsOverlay.toggle();
  await flushPromises();

  assert.deepEqual(alerts, []);
  assert.equal(realOverlay.opened, 1);
});

test("a click during a passive preload opens the panel once it has loaded", async () => {
  let bridgeCalls = 0;
  let resolveLoad;
  const realOverlay = { opened: 0, open() { this.opened += 1; }, toggle() {} };
  const window = {
    alert(message) {
      throw new Error(`unexpected alert: ${message}`);
    },
    __codexSessionDeleteBridge() {
      bridgeCalls += 1;
      return new Promise((resolve) => {
        resolveLoad = () => {
          window.__codeySettingsOverlay = realOverlay;
          resolve({ status: "ok" });
        };
      });
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  const proxy = window.__codeySettingsOverlay;
  void proxy.load();
  proxy.toggle();
  resolveLoad();
  await flushPromises();

  assert.equal(bridgeCalls, 1);
  assert.equal(realOverlay.opened, 1);
});

test("a failed passive preload leaves the next click free to retry", async () => {
  let bridgeCalls = 0;
  const alerts = [];
  const realOverlay = { opened: 0, open() { this.opened += 1; }, toggle() {} };
  const window = {
    alert(message) {
      alerts.push(message);
    },
    async __codexSessionDeleteBridge() {
      bridgeCalls += 1;
      if (bridgeCalls === 1) return { status: "failed", message: "temporary failure" };
      window.__codeySettingsOverlay = realOverlay;
      return { status: "ok" };
    },
  };

  vm.runInNewContext(loaderScript, { Error, Promise, String, window });
  const proxy = window.__codeySettingsOverlay;
  await assert.rejects(proxy.load(), /temporary failure/);
  assert.deepEqual(alerts, [], "a passive preload never alerts");

  proxy.toggle();
  await flushPromises();

  assert.equal(bridgeCalls, 2);
  assert.equal(realOverlay.opened, 1);
});
