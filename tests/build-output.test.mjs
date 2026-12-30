import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before, describe } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { writeBuildOutputs } from "../scripts/build-output.mjs";
import { newestOverlayInputTime } from "../scripts/build-overlay.mjs";
import { Cdp } from "../scripts/bench-renderer.mjs";
import { Script } from "node:vm";
import { build } from "vite";

test("build outputs preserve unchanged assets and remove obsolete files and directories", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "codey-build-output-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const assets = new Map([
    ["codey-overlay.js", "overlay"],
    ["inject/bridge.js", "bridge"],
    ["old/nested/unused.js", "obsolete"],
  ]);
  writeBuildOutputs(directory, assets);
  const overlay = join(directory, "codey-overlay.js");
  const bridge = join(directory, "inject/bridge.js");
  for (const file of [overlay, bridge]) utimesSync(file, 1, 1);
  assets.delete("old/nested/unused.js");
  assets.set("inject/bridge.js", "updated bridge");
  writeBuildOutputs(directory, assets);
  assert.equal(statSync(overlay).mtimeMs, 1000);
  assert.notEqual(statSync(bridge).mtimeMs, 1000);
  assert.equal(readFileSync(bridge, "utf8"), "updated bridge");
  assert.deepEqual(readdirSync(directory).sort(), ["codey-overlay.js", "inject"]);
  writeBuildOutputs(directory, new Map());
  assert.deepEqual(readdirSync(directory), []);
});

test("build outputs replace symlinks without writing outside the output directory", {
  skip: process.platform === "win32" && "Windows symlink creation requires extra privileges",
}, (t) => {
  const parent = mkdtempSync(join(tmpdir(), "codey-build-symlink-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const outside = join(parent, "outside.js");
  writeFileSync(outside, "untouched");
  const directory = join(parent, "dist");
  writeBuildOutputs(directory, new Map());
  symlinkSync(outside, join(directory, "codey-overlay.js"));
  symlinkSync(parent, join(directory, "inject"));
  writeBuildOutputs(directory, new Map([
    ["codey-overlay.js", "overlay"], ["inject/outside.js", "inject"],
  ]));
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  assert.equal(readFileSync(join(directory, "codey-overlay.js"), "utf8"), "overlay");
  assert.equal(readFileSync(join(directory, "inject/outside.js"), "utf8"), "inject");
});

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-overlay");
const inject = readdirSync(join(root, "public")).filter(name => name.endsWith(".js")).map(name => "inject/" + name);
const scripts = ["codey-overlay.js", "codey-request-logs.js", ...inject];
const outputNames = scripts.flatMap(name => [name, name + ".gz"]);
const chrome = [
  process.env.CHROME_BIN,
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium",
].find(path => path && existsSync(path));

function outputsAreCurrent(directory, names, newestInput) {
  return names.every(name => {
    const output = statSync(join(directory, name), { throwIfNoEntry: false });
    return output?.isFile() && output.mtimeMs >= newestInput;
  });
}

test("asset freshness checks nested inputs and each raw and compressed output", t => {
  const directory = mkdtempSync(join(tmpdir(), "codey-build-freshness-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const inputs = ["src/nested/app.ts", "public/inject.js", "scripts/build-overlay.mjs", "scripts/build-output.mjs",
    "vite.overlay.config.ts", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches/nested/library.patch",
    "tsconfig.json", "backend/icons/Codey.ico", "backend/icons/favicon.png"];
  writeBuildOutputs(directory, new Map(inputs.map(name => [name, "input"])));
  const outputs = ["app.js", "app.js.gz"];
  const built = join(directory, "dist-overlay");
  writeBuildOutputs(built, new Map(outputs.map(name => [name, "output"])));
  const timestamp = Math.ceil(newestOverlayInputTime(directory) / 1000) + 1;
  for (const name of outputs) utimesSync(join(built, name), timestamp, timestamp);
  const current = () => outputsAreCurrent(built, outputs, newestOverlayInputTime(directory));
  for (const name of inputs) utimesSync(join(directory, name), timestamp, timestamp);
  assert.ok(current(), "equal mtimes are current");
  for (const name of inputs) {
    const input = join(directory, name);
    utimesSync(input, timestamp + 1, timestamp + 1);
    assert.ok(!current(), name + " is newer");
    utimesSync(input, timestamp, timestamp);
  }
  rmSync(join(directory, "pnpm-workspace.yaml"));
  assert.ok(current(), "missing optional inputs are skipped");
  utimesSync(join(built, outputs[1]), timestamp - 1, timestamp - 1);
  assert.ok(!current(), "only gzip is stale");
  utimesSync(join(built, outputs[1]), timestamp, timestamp);
  rmSync(join(built, outputs[0]));
  assert.ok(!current(), "raw output is missing");
});

describe("embedded production assets", () => {
  before(() => {
    if (!outputsAreCurrent(dist, outputNames, newestOverlayInputTime(root))) {
      execFileSync(process.execPath, ["scripts/build-overlay.mjs"], { cwd: root, windowsHide: true });
    }
  });

  test("every embedded gzip is deterministic, valid JavaScript and byte-identical after inflation", () => {
    // 脱离上游后保留的注入脚本。增删脚本时在此同步，并核对 cdp.rs 的嵌入清单。
    assert.deepEqual([...inject].sort(), [
      "codey-bridge.js", "codey-inject.js", "conversation-stats-inject.js", "model-whitelist-inject.js",
      "prompt-optimize.js", "quota-notice-dismiss.js", "quota-unlock.js", "renderer-inject.js",
    ].map(name => "inject/" + name));
    let embedded = 0;
    for (const name of scripts) {
      const raw = readFileSync(join(dist, name));
      const gzip = readFileSync(join(dist, name + ".gz"));
      assert.deepEqual(gunzipSync(gzip), raw, name);
      assert.deepEqual(gzip, gzipSync(raw, { level: 9 }), name);
      assert.doesNotThrow(() => new Script(raw.toString("utf8")), name);
      embedded += gzip.length;
    }
    // HEAD 8751d94a0 embedded these 13 scripts uncompressed.
    assert.ok(2_712_764 - embedded >= 1.7 * 1024 ** 2, `embedded ${embedded} bytes`);
  });

  test("standalone request logs contain no component-library runtime and fit both budgets", () => {
    const raw = readFileSync(join(dist, "codey-request-logs.js"));
    const gzip = readFileSync(join(dist, "codey-request-logs.js.gz"));
    assert.doesNotMatch(raw.toString("utf8"), /@heroui\/|@react-aria\/|react-aria|react-stately|\.settings-modal-shell/);
    // RFC v2 estimated <=220 KB raw / <=65 KB gzip. React 19 + ReactDOM 19 alone use ~194 KB / ~60.5 KB,
    // plus ~46 KB / ~10 KB of CSS. Replacing React is outside P1-6. Against HEAD 8751d94a0 these bounds
    // keep HeroUI / React Aria from returning while allowing for minor zlib version differences.
    const rawBudget = Math.floor(923_753 * 0.40);
    const gzipBudget = Math.floor(240_029 * 0.45);
    assert.ok(raw.length <= rawBudget, `standalone request logs: ${raw.length} / ${rawBudget} bytes raw`);
    assert.ok(gzip.length <= gzipBudget, `standalone request logs: ${gzip.length} / ${gzipBudget} bytes gzip`);
  });

  test("production ReactDOM controls and settings first paint in headless Chrome", { skip: !chrome && "Chrome not installed" }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "codey-log-browser-"));
    const browser = await openTestBrowser(directory, t);
    // The same development fixture feeds both the standalone bridge and the settings overlay.
    const mock = await build({
      root, configFile: false, logLevel: "silent", define: { "import.meta.env.DEV": "true" },
      build: { write: false, lib: { entry: join(root, "src/dev/mockApi.ts"), name: "Preview", formats: ["iife"] } },
    });
    writeFileSync(join(directory, "fixture.js"), [mock].flat()[0].output[0].code);
    const url = pathToFileURL(join(directory, "logs.html"));
    const script = pathToFileURL(join(dist, "codey-request-logs.js"));
    writeFileSync(fileURLToPath(url), `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
      <div id="root"></div><script src="fixture.js"></script><script>(${installMockLogServer})()</script>
      <script src="${script.href}"></script>`);
    await browser.send("Page.enable");
    await browser.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await browser.send("Runtime.enable");
    const errors = [];
    browser.onEvent = (event, params) => {
      if (event === "Runtime.exceptionThrown") errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (event === "Runtime.consoleAPICalled" && params.type === "error") errors.push(params.args.map(arg => arg.value ?? arg.description).join(" "));
    };
    await navigate(browser, url.href + "#smoke%20token");
    const outcome = await evaluate(browser, exerciseLogPage);
    assert.equal(outcome, "ok");
    await browser.send("DOM.enable");
    await browser.send("CSS.enable");
    const { root: documentNode } = await browser.send("DOM.getDocument");
    for (const selector of [".log-button:enabled", ".log-close:enabled", ".log-tabs button[aria-selected=false]"]) {
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: documentNode.nodeId, selector });
      assert.ok(nodeId, selector);
      await browser.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
      const { computedStyle } = await browser.send("CSS.getComputedStyleForNode", { nodeId });
      const shadow = computedStyle.find(property => property.name === "box-shadow")?.value;
      assert.ok(shadow && shadow !== "none", selector + " hover shadow");
    }
    await browser.send("CSS.disable");
    await browser.send("DOM.disable");
    await sampleOverlayFrames(directory, browser, t);
    assert.deepEqual(errors, []);
  });
});

async function openTestBrowser(directory, t) {
  const profile = join(directory, "profile");
  const child = spawn(chrome, ["--headless", "--no-first-run", "--disable-extensions", "--disable-background-mode", "--disable-background-networking",
    "--disable-component-update", "--remote-debugging-port=0", "--window-size=1280,860",
    "--user-data-dir=" + profile, "about:blank"], { windowsHide: true, stdio: "ignore" });
  const exited = once(child, "exit");
  let connection;
  t.after(async () => {
    try { await connection?.send("Browser.close", {}, 2000); } catch { /* Chrome may close the socket before replying. */ }
    connection?.close();
    if (connection) await Promise.race([exited, delay(2000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  });
  const portFile = join(profile, "DevToolsActivePort");
  const signal = AbortSignal.timeout(20_000);
  let port, tab;
  while (!tab) {
    // On Windows, the elevated launcher can exit with code 0 before de-elevated Chrome writes DevToolsActivePort.
    const launcherDeElevated = process.platform === "win32" && child.exitCode === 0 && child.signalCode === null;
    if ((child.exitCode !== null || child.signalCode !== null) && !launcherDeElevated) {
      throw new Error("Chrome exited before DevTools was ready: " + (child.signalCode ?? child.exitCode));
    }
    await delay(50, undefined, { signal });
    if (!existsSync(portFile)) continue;
    port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
    if (!port) continue;
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
    tab = (await response.json()).find(target => target.type === "page" && target.url === "about:blank");
  }
  connection = await Cdp.connect(tab.webSocketDebuggerUrl, port, signal);
  return connection;
}

async function navigate(browser, url) {
  const loaded = Promise.withResolvers();
  const previous = browser.onEvent;
  browser.onEvent = (event, params) => {
    previous?.(event, params);
    if (event === "Page.loadEventFired") loaded.resolve();
  };
  try {
    await browser.send("Page.navigate", { url });
    await Promise.race([loaded.promise, delay(15000, undefined, { ref: false }).then(() => { throw Error("test page did not load"); })]);
  } finally { browser.onEvent = previous; }
}

async function evaluate(browser, run) {
  const response = await browser.send("Runtime.evaluate", {
    expression: "(" + run + ")()", awaitPromise: true, returnByValue: true,
  }, 30_000);
  assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description ?? response.exceptionDetails?.text);
  return response.result.value;
}

function installMockLogServer() {
  const mock = window.__codeyInvokeApi;
  window.logRequests = [];
  window.fetch = async (url, options) => {
    const prefix = "/codey/api/";
    if (!url.startsWith(prefix) || options.headers["x-codey-router-token"] !== "smoke token") throw Error("unexpected route or token");
    const command = url.slice(prefix.length), args = JSON.parse(options.body);
    window.logRequests.push({ command, args });
    // The router answers a read-only log token like this for anything but the query endpoints.
    if (command === "clear_route_request_logs" && window.rejectClear) {
      return Response.json({ error: {
        message: "请求日志页面仅允许只读查询，请在设置控制台执行此操作", type: "codey_route_error", code: "request_log_read_only",
      } }, { status: 403 });
    }
    if (command === "clear_route_request_logs") await new Promise(resolve => { window.finishClear = resolve; });
    return Response.json(await mock(command, args));
  };
  localStorage.setItem("codey-console-appearance-v1", JSON.stringify({ font: "yahei", fontSize: 16 }));
}

async function sampleOverlayFrames(directory, browser, t) {
  const source = readFileSync(join(root, "backend/src/cdp.rs"), "utf8");
  const loader = source.match(/fn lazy_settings_overlay_loader_script\(\) -> &'static str \{\s*r#"(.*?)"#\s*\}/s)[1];
  const url = pathToFileURL(join(directory, "settings.html"));
  const overlay = pathToFileURL(join(dist, "codey-overlay.js")).href;
  writeFileSync(fileURLToPath(url), `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
    <button id="codey-settings-button" onclick="window.__codeySettingsOverlay.toggle()">设置</button>
    <script src="fixture.js"></script><script>const mock = window.__codeyInvokeApi;
    window.__codexSessionDeleteBridge = async (path, args) => {
      if (path === "/api/load_codey_config" && window.configGate) await window.configGate;
      if (path !== "/internal/codey/settings-overlay/load") return mock(path.slice(5), args);
      delete window.__codeySettingsOverlay;
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.onload = resolve; script.onerror = reject; script.src = ${JSON.stringify(overlay)};
        document.head.append(script);
      });
      return { status: "ok" };
    };</script><script>${loader}</script>`);
  const samples = [];
  for (const i of [0, 1, 2, 3, 4, "focus"]) {
    await navigate(browser, url.href + "?sample=" + i);
    const sample = await evaluate(browser, async () => {
      const sampleId = new URLSearchParams(location.search).get("sample");
      let releaseConfig;
      if (sampleId === "focus") window.configGate = new Promise(resolve => { releaseConfig = resolve; });
      document.getElementById("codey-settings-button").click();
      const deadline = performance.now() + 8000;
      const waitFor = async (predicate, description) => {
        while (!predicate()) {
          if (performance.now() > deadline) throw Error("settings did not show " + description);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
      await waitFor(() => window.__codeyOverlayTimings?.firstOpen?.firstFrameAt, "first frame");
      const root = document.getElementById("codey-settings-overlay-host").shadowRoot;
      if (!root.querySelector('.settings-modal-shell .settings-sidebar')) throw Error("first frame has no sidebar");
      const timing = window.__codeyOverlayTimings.firstOpen;
      if (releaseConfig) {
        const shell = root.querySelector("main.app-shell.embedded");
        const close = shell?.querySelector(".settings-close-button");
        if (!close || !shell.querySelector(".loading-shell")) throw Error("missing loading shell or close button");
        close.focus();
        releaseConfig();
        await waitFor(() => root.querySelector(".overview-config .feature-grid"), "focus transition");
        if (root.querySelector("main.app-shell.embedded") !== shell || root.activeElement !== close)
          throw Error("settings close button lost focus when the panel became ready");
        return null;
      }
      await waitFor(() => root.querySelector(".overview-config .feature-grid"), "overview");
      const overview = root.querySelector(".overview-config .feature-grid");
      const base = [...root.adoptedStyleSheets];
      if (base.length !== 3 || (getComputedStyle(overview).display !== "flex" || getComputedStyle(overview).flexDirection !== "column")) throw Error("overview base styles");
      if (getComputedStyle(root.querySelector(".overview-config .subagent-role-help")).cursor !== "help")
        throw Error("overview role help styles");

      const pages = [
        ["提示词优化", ".prompt-optimization-body", "maxWidth", "100%"],
        ["子代理优化", ".subagent-policy-body", "rowGap", "14px"],
        ["Codey 插件", ".plugin-import-panel", "borderTopStyle", "dashed"],
        ["MCP 管理", ".extension-workspace-bar", "flexDirection", "column"],
        ["Skill 管理", ".extension-workspace-bar", "flexDirection", "column"],
      ];
      const visit = async (title, selector) => {
        const link = [...root.querySelectorAll(".settings-nav-item")].find(el => el.textContent === title);
        link.click();
        const visible = ".settings-page:not([hidden]) " + selector;
        await waitFor(() => link.getAttribute("aria-current") === "page" && root.querySelector(visible), title);
        return root.querySelector(visible);
      };
      const index = Number(sampleId);
      const [title, selector, property, value] = pages[index];
      if (getComputedStyle(await visit(title, selector))[property] !== value) throw Error(title + " first-visit styles");
      const section = root.adoptedStyleSheets[2];
      await visit("基础功能", ".feature-grid");
      await visit(title, selector);
      const [nextTitle, nextSelector] = pages[(index + 1) % pages.length];
      await visit(nextTitle, nextSelector);
      const sheets = root.adoptedStyleSheets;
      if (sheets.length !== 4 || sheets[0] !== base[0] || sheets[1] !== base[1] ||
          sheets[2] !== section || sheets[3] !== base[2] || section === base[2])
        throw Error("duplicate section or misplaced responsive overrides");
      return Object.fromEntries(["scriptLoadMs", "stylesInstallMs", "openToCommitMs", "commitToFrameMs", "clickToFrameMs"]
        .map(field => [field, timing[field]]));
    });
    if (sample) samples.push(sample);
  }
  await navigate(browser, url.href + "?sample=console");
  assert.equal(await evaluate(browser, exerciseConsolePage), "ok");
  assert.equal(samples.length, 5);
  for (const sample of samples) assert.ok(Object.values(sample).every(ms => Number.isFinite(ms) && ms >= 0));
  const p50 = Object.fromEntries(Object.keys(samples[0]).map(field =>
    [field, samples.map(s => s[field]).sort((a, b) => a - b)[2]]));
  t.diagnostic(JSON.stringify({ scenario: "headless Chrome, fixture bridge, fresh document", samples: samples.length, p50 }));
}

async function exerciseLogPage() {
  const find = selector => document.querySelector(selector);
  const button = text => [...document.querySelectorAll("button")].find(el => el.textContent.trim() === text);
  const label = text => find('[aria-label="' + text + '"]');
  const check = (value, message) => { if (!value) throw Error(message); };
  const wait = async (read, message) => {
    const end = performance.now() + 4500;
    while (!read()) {
      if (performance.now() > end) throw Error(message);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return read();
  };
  const key = (el, key) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const type = (el, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const row = () => find("tr[data-row-index]");
  const dialog = () => find('dialog[open]');
  const pointerDown = el => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  const queried = (name, field, value) => window.logRequests.some(r => r.command === name && (!field || r.args[field] === value));
  await wait(row, "log rows");
  check(location.hash === "" && sessionStorage.getItem("codey-request-log-token") === "smoke token", "hash token");
  check(getComputedStyle(find("h1")).fontFamily.includes("Microsoft YaHei") && Number(getComputedStyle(document.documentElement).zoom) > 1, "appearance");
  const page = document.documentElement;
  const initialTheme = page.dataset.theme;
  for (const [theme, green, success, accent] of [["light", "#1f7a34", "#1f7a34", "#0071e3"], ["dark", "#30d158", "#30d158", "#0071e3"]]) {
    page.dataset.theme = theme;
    const style = getComputedStyle(page);
    for (const [name, expected] of [["--codey-green", green], ["--success", success], ["--accent", accent]]) {
      check(style.getPropertyValue(name).trim().toLowerCase() === expected, theme + " " + name);
    }
  }
  page.dataset.theme = initialTheme;

  const next = label("下一页");
  check(label("上一页").disabled && !next.disabled, "initial pagination");
  next.click();
  await wait(() => queried("query_route_request_logs", "page", 2) && !label("上一页").disabled, "next page");
  label("上一页").click();
  await wait(() => label("第 1 页")?.getAttribute("aria-current") === "page" && !next.disabled, "previous page");
  const trigger = row();
  trigger.focus(); key(trigger, "Enter");
  const drawer = await wait(dialog, "row opens detail drawer");
  check(drawer.contains(document.activeElement) && drawer.getAttribute("aria-modal") === "true", "initial drawer focus");
  check(document.getElementById(drawer.getAttribute("aria-labelledby")).textContent === "请求详情", "drawer label");
  key(document.activeElement, "Escape");
  await wait(() => !dialog() && document.activeElement === trigger, "restore row focus");

  button("展开统计").click();
  const rowHeader = await wait(() => find(".log-table tbody th[scope=row]"), "trend and group rows");
  check(getComputedStyle(rowHeader).fontWeight === "400", "insight row header weight");
  check(document.querySelectorAll(".log-table").length === 2, "both insight tables");
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  tabs[0].focus();
  for (const [action, i] of [["ArrowRight", 1], ["End", tabs.length - 1], ["ArrowLeft", tabs.length - 2], ["Home", 0]]) {
    key(document.activeElement, action);
    await wait(() => document.activeElement === tabs[i] && tabs[i].getAttribute("aria-selected") === "true", "tab " + action);
  }

  const model = label("按请求模型筛选请求日志");
  check(!queried("query_route_request_log_models"), "model catalog remains cold");
  model.focus();
  const listbox = await wait(() => find('[role="listbox"]'), "model listbox on focus: " + model.outerHTML);
  await wait(() => queried("query_route_request_log_models"), "model catalog requested");
  check(!pointerDown(listbox), "listbox padding keeps focus");
  type(model, "no-such-model-smoke");
  const empty = await wait(() => listbox.querySelector('[role="presentation"]'), "empty model list");
  check(!pointerDown(empty) && document.activeElement === model, "empty option keeps focus");
  type(model, "CLAUDE");
  await wait(() => find('[role="option"]')?.textContent.toLowerCase().includes("claude"), "case-insensitive options");
  key(model, "ArrowDown"); key(model, "ArrowUp"); key(model, "Enter");
  await wait(() => model.getAttribute("aria-expanded") === "false" && model.value.toLowerCase().includes("claude"), "model selection");
  model.click();
  await wait(() => find('[role="listbox"]'), "reopen model options");
  key(model, "Escape");
  await wait(() => !find('[role="listbox"]'), "escape dismisses options");
  const provider = label("按供应商筛选请求日志");
  provider.focus();
  await wait(() => provider.getAttribute("aria-expanded") === "true", "provider open");
  pointerDown(document.body);
  await wait(() => provider.getAttribute("aria-expanded") === "false", "outside closes options");
  const protocol = label("按上游协议筛选请求日志");
  protocol.value = "http"; protocol.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => queried("query_route_request_logs", "protocol", "http"), "native select");

  const search = find('input[aria-label^="搜索请求 ID"]');
  const field = search.closest(".log-input");
  const emptyHeight = field.getBoundingClientRect().height;
  type(search, "no-matches-smoke");
  await wait(() => queried("query_route_request_logs", "search", "no-matches-smoke") && find(".request-log-insight-empty"), "debounced search and empty table");
  check(field.getBoundingClientRect().height === emptyHeight, "clear button preserves input height");
  label("清空搜索").click();
  await wait(() => search.value === "", "clear search");
  const health = find(".log-tooltip-host");
  health.focus();
  await wait(() => find('[role="tooltip"]'), "keyboard tooltip");
  key(health, "Escape");
  await wait(() => !find('[role="tooltip"]'), "tooltip escape");
  health.blur();
  health.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  check(!find('[role="tooltip"]'), "hover delayed");
  await wait(() => find('[role="tooltip"]'), "hover tooltip");
  health.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
  await wait(() => !find('[role="tooltip"]'), "tooltip leave");

  const clear = button("删除请求日志");
  await wait(() => !clear.disabled, "clear enabled");
  clear.focus(); clear.click();
  let modal = await wait(dialog, "clear dialog");
  check(document.getElementById(modal.getAttribute("aria-describedby"))?.textContent.includes("不可恢复"), "dialog description");
  key(document.activeElement, "Escape");
  await wait(() => !dialog() && document.activeElement === clear, "escape restores focus");
  clear.click(); modal = await wait(dialog, "reopen clear dialog");
  pointerDown(modal);
  await wait(() => !dialog(), "dialog backdrop dismisses");
  clear.click(); modal = await wait(dialog, "reopen clear dialog again");
  button("确认删除全部日志").click();
  await wait(() => window.finishClear && button("正在删除…")?.disabled, "clear pending");
  check(!pointerDown(modal) && !key(document.activeElement, "Escape") && dialog() === modal, "preventDefault while clearing");
  window.finishClear();
  await wait(() => !dialog() && document.body.textContent.includes("删除成功")
    && find(".request-log-pagination-summary")?.textContent.startsWith("共 0 条"), "mock deletion completed");

  // A read-only log token: the router rejects the deletion with 403. The page explains where to
  // clear logs instead of reporting a failure, retires the entry, and keeps querying.
  window.rejectClear = true;
  button("删除请求日志").click();
  await wait(dialog, "clear dialog for a read-only session");
  button("确认删除全部日志").click();
  await wait(() => !dialog() && document.body.textContent.includes("只读访问"), "read-only notice");
  check(document.body.textContent.includes("Codey 设置控制台"), "read-only guidance");
  check(!document.body.textContent.includes("删除失败") && !document.body.textContent.includes("删除成功"), "read-only is neither a failure nor a success");
  check(button("删除请求日志").disabled, "clear entry retired after the rejection");
  protocol.value = "ws"; protocol.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => queried("query_route_request_logs", "protocol", "ws"), "filters keep querying in a read-only session");
  check(document.body.textContent.includes("只读访问") && button("删除请求日志").disabled, "the notice and the retired entry persist while filtering");
  return "ok";
}

async function exerciseConsolePage() {
  const check = (value, message) => { if (!value) throw Error(message); };
  const wait = async (read, message) => {
    const end = performance.now() + 12000;
    for (;;) {
      const value = read();
      if (value) return value;
      if (performance.now() > end) throw Error("console did not show " + message);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  document.getElementById("codey-settings-button").click();
  const host = await wait(() => document.getElementById("codey-settings-overlay-host"), "overlay host");
  const root = host.shadowRoot;
  await wait(() => root.querySelector(".overview-config .feature-grid"), "overview");
  const variable = (element, name) => getComputedStyle(element).getPropertyValue(name).trim().toLowerCase();

  // Light theme inside the shadow root: the containers carry data-theme="light", where the Tailwind
  // theme layer pins HeroUI's default blue. The console mapping must win, for every accent.
  const themed = [...root.querySelectorAll("[data-theme]")];
  check(themed.length === 2 && themed.every(element => element.dataset.theme === "light"), "light theme containers");
  const accents = [["海蓝", "#2561c3"], ["鸢尾", "#5757c6"], ["陶红", "#ae4f32"], ["青玉", "#087f72"]];
  for (const [label, color] of accents) {
    root.querySelector('.sidebar-accent-dot[aria-label="切换强调色为' + label + '"]').click();
    await wait(() => themed.every(element => variable(element, "--accent") === color),
      label + " accent, got " + variable(themed[0], "--accent"));
    for (const element of themed) {
      for (const name of ["--link", "--focus", "--field-border-focus"]) {
        check(variable(element, name) === color, label + " " + name + ": " + variable(element, name));
      }
    }
  }
  check(variable(themed[0], "--surface") === "#ffffff" && variable(themed[0], "--background") !== "#f2f2f7", "light surfaces follow the console palette");

  [...root.querySelectorAll(".settings-nav-item")].find(element => element.textContent === "线路与模型").click();
  const page = ".settings-page:not([hidden]) ";
  const list = await wait(() => root.querySelector(page + ".rt-page .rt-list"), "route list");
  const scroller = list.closest(".page-scroll");
  const sides = element => {
    const style = getComputedStyle(element);
    return ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"].map(side => parseFloat(style[side]));
  };

  // The row switches and the primary action are the page's own controls. They must follow the
  // console accent like the stock HeroUI controls do, instead of splitting into blue and jade.
  const rowSwitch = await wait(() => list.querySelector('.rt-switch[aria-checked="true"]'), "row switch");
  const primary = root.querySelector(page + ".rt-bar .rt-btn.is-primary");
  const background = element => getComputedStyle(element).backgroundColor;
  await wait(() => background(rowSwitch) === "rgb(8, 127, 114)" && background(primary) === "rgb(8, 127, 114)",
    "matching accent colors, got " + background(rowSwitch) + " and " + background(primary));

  // Quota and cooldowns are part of the unified list: an official route shows them on its row,
  // without expanding it or visiting another tab.
  check(root.querySelectorAll(page + '[role="tab"]').length === 0, "the routes page has no tabs");
  await wait(() => list.querySelectorAll(".rt-row.is-official .rt-quota-item").length >= 2, "quota bars on the route list");
  await wait(() => [...list.querySelectorAll(".rt-row.is-official .rt-c-status .rt-status")].some(element => element.textContent.includes("冷却")),
    "cooldown status on the route list");
  check(scroller && scroller.scrollWidth <= scroller.clientWidth, "the route list scrolls horizontally: " + scroller?.scrollWidth + " > " + scroller?.clientWidth);

  // Expanding a row shows two cards side by side. Each keeps its own padding: no reset zeroes it.
  const row = list.querySelector(".rt-row.is-official");
  check(row.querySelector(".rt-tray") === null, "rows start collapsed");
  row.querySelector(".rt-chevron").click();
  const panes = await wait(() => {
    const found = [...row.querySelectorAll(".rt-tray .rt-pane")];
    return found.length === 2 ? found : null;
  }, "the expanded cards");
  for (const pane of panes) check(sides(pane).every(value => value > 0), "card padding: " + getComputedStyle(pane).padding);
  // The page adapts to the width of the settings content, not of the window: side by side when
  // there is room, stacked otherwise (this run uses a larger interface font, which narrows it).
  const [modelsCard, sideCard] = panes.map(pane => pane.getBoundingClientRect());
  const contentWidth = root.querySelector(".settings-content").clientWidth;
  check(contentWidth > 940
    ? Math.abs(modelsCard.top - sideCard.top) < 1 && sideCard.left >= modelsCard.right
    : sideCard.top >= modelsCard.bottom && Math.abs(sideCard.left - modelsCard.left) < 1,
    "card layout at a content width of " + contentWidth + "px");
  check(scroller.scrollWidth <= scroller.clientWidth, "the expanded row scrolls horizontally");

  // Drawers mount inside the console shell: focus moves in, Escape closes only the drawer and
  // hands focus back to the control that opened it.
  const settingsButton = root.querySelector(page + '[aria-label^="路由设置"]');
  settingsButton.focus();
  settingsButton.click();
  const drawer = await wait(() => root.querySelector('.app-shell .rt-drawer[role="dialog"]'), "routing settings drawer");
  check(root.querySelector(".app-shell").contains(drawer), "the drawer is portaled into the console shell");
  await wait(() => drawer.contains(root.activeElement), "focus inside the drawer");
  check(sides(drawer.querySelector(".rt-drawer-body")).slice(1).every(value => value > 0), "drawer body padding");
  root.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
  await wait(() => !root.querySelector(".rt-drawer") && root.activeElement === settingsButton, "escape closes the drawer and restores focus");
  check(root.querySelector(".settings-modal-shell"), "the settings window stays open");

  // Peripheral pages can be hidden from the sidebar as a local preference; core pages always stay.
  const hiddenNavKey = "codey-console-hidden-nav-v1";
  const navTitles = () => [...root.querySelectorAll(".settings-nav-item")].map(element => element.textContent);
  const navItem = title => [...root.querySelectorAll(".settings-nav-item")].find(element => element.textContent === title);
  const open = async (title, selector) => {
    navItem(title).click();
    return wait(() => navItem(title)?.getAttribute("aria-current") === "page" && root.querySelector(page + selector), title);
  };
  const allPages = ["基础功能", "线路与模型", "提示词优化", "子代理优化", "Codey 插件", "MCP 管理", "Skill 管理", "存储清理", "系统设置"];
  check(navTitles().join() === allPages.join(), "every page is listed by default: " + navTitles());
  const hideGroup = await open("系统设置", ".system-settings-nav-group");
  const hideBoxes = () => [...hideGroup.querySelectorAll(".checkbox")];
  check(hideBoxes().map(element => element.textContent.trim()).join() === "提示词优化,子代理优化,Codey 插件,存储清理",
    "hideable pages: " + hideBoxes().map(element => element.textContent.trim()));
  hideBoxes()[2].querySelector("input").click();
  await wait(() => !navItem("Codey 插件"), "the hidden page leaves the sidebar");
  check(localStorage.getItem(hiddenNavKey) === '["plugins"]', "hidden pages are saved: " + localStorage.getItem(hiddenNavKey));
  check(navTitles().join() === allPages.filter(title => title !== "Codey 插件").join(), "only that page is hidden: " + navTitles());
  check(navItem("系统设置").getAttribute("aria-current") === "page", "hiding another page keeps the current one");
  check(root.querySelector(page + ".system-settings-footnote").textContent.includes("已自动保存"), "the preference reports as saved");

  // Another window hides the page being viewed: the console falls back to the overview at once.
  await open("提示词优化", ".prompt-optimization-body");
  localStorage.setItem(hiddenNavKey, '["prompt","plugins"]');
  window.dispatchEvent(new StorageEvent("storage", { key: hiddenNavKey }));
  await wait(() => !navItem("提示词优化") && navItem("基础功能").getAttribute("aria-current") === "page"
    && root.querySelector(page + ".overview-config .feature-grid"), "fall back to the overview");
  check(navTitles().join() === allPages.filter(title => title !== "Codey 插件" && title !== "提示词优化").join(),
    "pages hidden from another window: " + navTitles());

  // Restoring the defaults brings every page back without jumping away from the current one.
  const restoreGroup = await open("系统设置", ".system-settings-nav-group");
  check([...restoreGroup.querySelectorAll('.checkbox[data-selected="true"]')].length === 2, "both hidden pages are ticked");
  [...root.querySelectorAll(page + ".system-settings-card button")].find(element => element.textContent.trim() === "恢复默认").click();
  await wait(() => navTitles().join() === allPages.join(), "every page is back");
  check(localStorage.getItem(hiddenNavKey) === "[]" && navItem("系统设置").getAttribute("aria-current") === "page",
    "defaults restored: " + localStorage.getItem(hiddenNavKey));

  // Read-only mode (local routing off): turning the router off is saved from the routing drawer on
  // its own, and the page switches to the single read-only route without blank space above it.
  await open("线路与模型", ".rt-page");
  root.querySelector(page + '[aria-label^="路由设置"]').click();
  const routerSwitch = await wait(() => root.querySelector('.rt-drawer [role="switch"][aria-label="启用本地路由"]'), "local router switch");
  check(routerSwitch.getAttribute("aria-checked") === "true", "local routing starts enabled");
  const saveSettings = [...root.querySelectorAll(".rt-drawer-foot button")].find(element => element.textContent.trim() === "保存设置");
  check(saveSettings.disabled, "an unchanged draft cannot be saved");
  routerSwitch.click();
  await wait(() => !saveSettings.disabled, "the changed draft can be saved");
  saveSettings.click();
  const native = await wait(() => !root.querySelector(".rt-drawer") && root.querySelector(page + ".rt-page .rt-native"), "read-only route view");
  check(!root.querySelector(page + ".rt-list") && !root.querySelector(page + ".rt-ctx"), "the full list is replaced in read-only mode");
  const note = native.querySelector(".rt-native-note");
  // The view may still be settling from its enter animation, so poll the measured offset.
  const gap = () => note.getBoundingClientRect().top - native.getBoundingClientRect().top;
  await wait(() => Math.abs(gap()) < 0.5, "no blank space above the read-only view, got " + gap() + "px");
  const nativePanes = [...native.querySelectorAll(".rt-pane")];
  check(nativePanes.length === 2 && nativePanes.every(pane => sides(pane).every(value => value > 0)),
    "read-only card padding: " + nativePanes.map(pane => getComputedStyle(pane).padding));
  check(native.querySelectorAll('[role="switch"]').length === 0, "the read-only view has no switches");
  return "ok";
}

test("failed asset writes leave the previous build complete", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "codey-build-failure-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, "dist");
  writeBuildOutputs(directory, new Map([["ui.js", "old"], ["inject/old.js", "used by old UI"]]));
  assert.throws(() => writeBuildOutputs(directory, new Map([
    ["ui.js", "new"],
    ["x".repeat(300), "exceeds the filesystem name limit"],
  ])), (error) => error.code === "ENAMETOOLONG" ||
    (process.platform === "win32" && error.code === "ENOENT" && error.path?.endsWith("x".repeat(300))));
  assert.equal(readFileSync(join(directory, "ui.js"), "utf8"), "old");
  assert.equal(readFileSync(join(directory, "inject/old.js"), "utf8"), "used by old UI");
  assert.deepEqual(readdirSync(parent), ["dist"]);
});

test("output paths must stay inside the generated directory", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "codey-build-path-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, "dist");
  assert.throws(() => writeBuildOutputs(directory, new Map([["../unrelated.js", "wrong"]])), /unrelated\.js/);
  assert.deepEqual(readdirSync(parent).filter((entry) => entry !== "dist"), []);
});
