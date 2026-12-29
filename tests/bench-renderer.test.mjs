import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { Cdp, captureReplay, checkDesktopSession, checkEditor, measureSwitches, openPanel, parseOptions, parseTrace,
  sampleDesktops, sampleStartupTimings, summarizeSamples, verifySamplePage, withSampleEnvironment } from "../scripts/bench-renderer.mjs";
import { startupReport } from "../scripts/startup-report.mjs";
import { FakeElementCore } from "./helpers/fake-element.mjs";
import { readSource } from "./helpers/read-source.mjs";

const event = (name, ts, dur = 0, url, extra = {}) => ({ name, pid: 10, tid: 2, ts, dur, ph: "X", args: { data: { url } }, ...extra });
const metadata = (pid, tid, name) => ({ pid, tid, name: "thread_name", ph: "M", args: { name } });
const traceEvents = [
  metadata(10, 2, "CrRendererMain"), metadata(11, 2, "CrRendererMain"),
  event("codey-bench-start", 10_000), event("codey-bench-end", 210_000),
  event("RunTask", 0, 100_000), event("ThreadControllerImpl::RunTask", 30_000, 60_000), event("RunTask", 100_000, 50_000),
  event("FunctionCall", 0, 35_000, "codey/inject/renderer-inject.js"), event("EvaluateScript", 20_000, 10_000, "codey/codey-overlay.js"),
  event("FunctionCall", 34_000, 6000, "codey/inject/renderer-inject.js"),
  event("FunctionCall", 110_000, 30_000, "app://-/host.js"), event("Layout", 22_000, 1000),
  event("UpdateLayoutTree", 31_000, 3000), event("RecalculateStyles", 60_000, 1000),
  event("RunTask", 15_000, 195_000, undefined, { pid: 11 }), event("Layout", 20_000, 10, undefined, { tid: 3 }),
  event("Layout", 215_000, 1000),
  ...[10_000, 26_000, 42_000, 58_000, 122_000].map((ts) => event("codey-bench-frame", ts)),
];

test("trace clips the measured renderer, unions nested Codey work and uses a strict 50 ms threshold", () => {
  const trace = parseTrace(traceEvents);
  assert.deepEqual(trace.frameIntervalMs, { count: 4, p50: 16, p95: 64 });
  assert.equal(trace.longTasks, 1);
  assert.equal(trace.longTasksPerMinute, 300);
  assert.equal(trace.mainThreadBusyMs, 140);
  assert.equal(trace.codeyMainThreadMs, 30);
  assert.equal(trace.codeyMainThreadPercent, 30 / 140 * 100);
  assert.equal(trace.layouts, 1);
  assert.equal(trace.styleRecalculations, 2);
});

test("trace accepts paired begin/end events and compositor frames from the same renderer", () => {
  const events = [metadata(10, 2, "CrRendererMain"), metadata(10, 4, "Compositor"),
    event("RunTask", 1000, 0, undefined, { ph: "B" }),
    event("FunctionCall", 3000, 0, "codey/codey-request-logs.js", { ph: "B" }),
    event("", 4500, 0, undefined, { ph: "E" }), event("", 70_000, 0, undefined, { ph: "E" }),
    ...[3000, 19_000, 35_000].map((ts) => event("DrawFrame", ts, 0, undefined, { tid: 4 }))];
  assert.equal(parseTrace(events).codeyMainThreadMs, 1.5);
  assert.equal(parseTrace(events).frameIntervalMs.p95, 16);
  for (const incomplete of [[], events.slice(0, 6), events.filter((e) => e.name !== "RunTask")]) {
    assert.throws(() => parseTrace(incomplete), /trace_missing/);
  }
});

test("startup metrics are independent, cold/preloaded clicks and failed samples remain distinguishable", () => {
  const trace = parseTrace(traceEvents);
  const cold = { mode: "cold", editorReadyMs: 100, panel: { controlReadyMs: 40, timings: { preloaded: false } }, trace,
    memory: { jsHeapDeltaBytes: -1024, detachedNodeDelta: 0, retainedNodeDelta: -1 } };
  const warm = { mode: "preloaded", editorReadyMs: 200, panel: { controlReadyMs: 5, timings: { preloaded: true } }, trace };
  const result = summarizeSamples([cold, warm, { ...cold, trace: null }, { ...cold, editorReadyMs: null, panel: null },
    { ...warm, panel: cold.panel }, { ...warm, failure: "session_switch_unavailable" }]);
  assert.deepEqual(result.failures, { trace_missing: 1, editor_unavailable: 1, panel_unavailable: 1, session_switch_unavailable: 1 });
  assert.equal(result.successful, 2);
  assert.equal(result.failed, 4);
  assert.deepEqual(result.processToEditorMs, { count: 5, p50: 200, p95: 200 });
  assert.deepEqual(result.clickToControlMs, {
    cold: { count: 2, p50: 40, p95: 40 }, preloaded: { count: 2, p50: 5, p95: 5 },
  });
  assert.equal(summarizeSamples([]).processToEditorMs.p95, null);
  assert.deepEqual(result.frameIntervalP95Ms, { count: 5, p50: 64, p95: 64 });
  assert.equal(result.longTasksPerMinute.p95, 300);
  assert.equal(result.heapDeltaBytes.p50, -1024);
  assert.equal(result.detachedNodeDelta.p95, 0);
  assert.equal(result.retainedNodeDelta.p50, -1);
  assert.deepEqual(result.conditions.panelState, { editor: "unopened", clickToControl: "open", replay: "after_close", memory: "after_close" });
  assert.equal(result.conditions.systemFileCache, "uncontrolled");
});

const rendererCli = fileURLToPath(new URL("../scripts/bench-renderer.mjs", import.meta.url));
test("desktop preflight refuses macOS, elevation and every packaged Windows executable before launch", async () => {
  const unexpected = () => assert.fail("guard ran out of order");
  await assert.rejects(checkDesktopSession({ platform: "darwin", elevated: unexpected, processes: unexpected }), /macos_isolation_unsupported/);
  await assert.rejects(checkDesktopSession({ platform: "win32", elevated: () => true, processes: unexpected }), /elevated_shell_unsupported/);
  const names = ["ChatGPT.exe", "Codex.exe", "Codey.exe"];
  for (const name of names) {
    await assert.rejects(checkDesktopSession({ platform: "win32", elevated: () => false,
      processes: (filters) => filters.includes(name) ? [{ pid: 5 }] : [] }), /desktop_in_use/);
  }
  await checkDesktopSession({ platform: "win32", elevated: () => false, processes: () => [] });
});

test("process selection and cleanup exclude concurrent desktops and recycled package PIDs", async () => {
  await withSampleEnvironment(async ({ state }) => {
    const record = (pid, time) => JSON.stringify({ event: "launcher.windows_package_activated", pid: 7,
      timestamp_ms: time, detail: { processId: pid } });
    await writeFile(join(state, "codey.log.1"), [record(10, 110), record(11, 120)].join("\n"));
    const entries = [{ pid: 6, parent: 7, created: 50 }, { pid: 7, parent: 4, created: 100 },
      { pid: 8, parent: 7, created: 102 }, { pid: 9, parent: 4, created: 104 },
      { pid: 10, parent: 4, created: 108 }, { pid: 11, parent: 4, created: 140 }];
    const processes = (names) => {
      assert.deepEqual(names, ["ChatGPT.exe", "Codex.exe", "Codey.exe"]);
      return entries;
    };
    const owned = await sampleDesktops(state, 7, 100, { processes });
    assert.deepEqual(owned.map(({ pid }) => pid), [8, 10]);
    assert.deepEqual((await sampleDesktops(state, 7, 100, { processes, launcherLive: false })).map((p) => p.pid), [10]);
  });
});

test("navigation retries only transient evaluation failures and checks isolation again in the document being edited", async () => {
  const ids = ["one", "two"], signal = new AbortController().signal;
  const document = new FakeElementCore("document");
  const row = (id) => new FakeElementCore("button", { attributes: {
    "data-app-action-sidebar-thread-row": "", "data-app-action-sidebar-thread-id": id } });
  const first = row("local:one"), second = row("two");
  document.append(first, second);
  const context = { document, location: new URL("app://-/index.html"), URLSearchParams, touched: 0 };
  class Socket extends EventTarget {
    readyState = WebSocket.OPEN;
    failure = "Execution context was destroyed.";
    send(json) {
      const { id, params } = JSON.parse(json);
      const reply = this.failure ? { error: { code: -32000, message: this.failure } }
        : { result: { result: { value: vm.runInNewContext(params.expression, context) } } };
      this.failure = null;
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, ...reply }) }));
    }
  }
  const socket = new Socket(), page = new Cdp(socket);
  const verify = (ms = 1000) => verifySamplePage(page, ids, performance.now() + ms, signal);
  await assert.rejects(page.evaluate(() => ++globalThis.touched), /isolation_unverified/);
  await verify();
  await page.evaluate(() => ++globalThis.touched);
  assert.equal(context.touched, 1);
  const foreign = row("real-thread");
  document.append(foreign);
  await assert.rejects(page.evaluate(() => ++globalThis.touched), /isolation_unverified/);
  assert.equal(context.touched, 1);
  const foreignPage = new Cdp(new Socket());
  await assert.rejects(verifySamplePage(foreignPage, ids, performance.now() + 500, signal), /isolation_unverified/);
  assert.equal(foreignPage.seedIds, undefined);
  foreign.remove();
  second.remove();
  page.seedIds = undefined;
  await assert.rejects(verify(25), /isolation_unverified/);
  document.append(second);
  context.location = new URL("app://-/c/another-thread");
  await assert.rejects(verify(), /isolation_unverified/);
  socket.failure = "Permission denied";
  await assert.rejects(verify(), /isolation_unverified/);
});

test("editor proof requires focus, accepted input and exact undo", () => {
  const fixture = { textContent: "synthetic", getClientRects: () => [{}], closest: () => null, getAttribute: () => null };
  const calls = [];
  let undo = true;
  const document = { querySelectorAll: () => [fixture], execCommand(command, _, text) {
    calls.push(command);
    if (command === "insertText") { fixture.textContent += text; return true; }
    if (command === "undo" && undo) { fixture.textContent = "synthetic"; return true; }
    return false;
  } };
  fixture.focus = () => { document.activeElement = fixture; };
  const testEditor = () => vm.runInNewContext(`(${checkEditor})()`, { document, HTMLTextAreaElement: class {} });
  assert.equal(testEditor(), true);
  assert.deepEqual(calls, ["insertText", "undo"]);
  assert.equal(fixture.textContent, "synthetic");
  fixture.disabled = true;
  assert.equal(testEditor(), false);
  assert.equal(calls.length, 2);
  fixture.disabled = false;
  undo = false;
  assert.equal(testEditor(), "editor_undo_failed");
  document.querySelectorAll = () => [];
  assert.equal(testEditor(), false);
});

test("lost trace data or an empty trace fails a replay even when the stream finished", async () => {
  for (const lost of [false, true]) {
    const page = { evaluate: async () => true, async send(method) {
      if (method === "Tracing.end") {
        if (lost) this.onEvent("Tracing.dataCollected", { value: traceEvents });
        this.onEvent("Tracing.tracingComplete", { dataLossOccurred: lost });
      }
    } };
    await assert.rejects(captureReplay(page, new AbortController().signal), /trace_missing/);
  }
});

test("control readiness waits for hit testing and focus, and only the hover trial sends pointerenter", async () => {
  for (const mode of ["cold", "preloaded"]) {
    let clock = 0, hover = 0, clicked = null;
    const host = {};
    const ready = { close() {} };
    const window = { __codeySettingsOverlay: { __codeyLazyLoader: true } };
    const control = {
      getBoundingClientRect: () => ({ x: 20, y: 20, height: 4, width: 4 }),
      matches: () => false, closest: () => null, contains: (el) => el === control,
      focus() { host.shadowRoot.activeElement = control; },
    };
    host.shadowRoot = { host, querySelectorAll: () => { assert.ok(clock >= clicked + 16); return [control]; }, elementFromPoint: () => control };
    const button = {
      getBoundingClientRect: () => ({ x: 0, y: 0, height: 4, width: 4 }), getAttribute: () => null,
      contains: (el) => el === button,
      dispatchEvent(event) { assert.equal(event.type, "pointerenter"); hover++; window.__codeySettingsOverlay = ready; },
      click() {
        clicked = clock;
        window.__codeySettingsOverlay = ready;
        window.__codeyOverlayTimings = { firstOpen: { preloaded: hover > 0, preloadTrigger: hover ? "hover" : "click",
          clickedAt: clock, get firstFrameAt() { return clock >= clicked + 16 ? clicked + 16 : null; }, privateFixture: "sensitive" } };
      },
    };
    const document = {
      getElementById: (id) => id === "codey-settings-button" ? button : clicked === null ? null : host,
      elementFromPoint: (x) => x === 2 ? button : clock >= clicked + 32 ? host : null,
    };
    const value = await vm.runInNewContext(`(${openPanel})(options)`, {
      window, document, options: { mode, timeoutMs: 5000 }, performance: { now: () => clock },
      getComputedStyle: () => ({ visibility: "visible" }), PointerEvent: class { constructor(type) { this.type = type; } },
      requestAnimationFrame: (fn) => queueMicrotask(() => { clock += 16; fn(clock); }),
    });
    assert.equal(value.controlReadyMs, 32);
    assert.equal(hover, mode === "cold" ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(value), /sensitive/);
  }
});

test("30 verified session changes are bracketed by forced GC and deduplicated detached-node samples", async () => {
  let gcs = 0, settles = 0;
  const visits = [];
  const page = { evaluate: async (_, { id }) => { visits.push(id); return true; }, async send(method) {
    if (method === "HeapProfiler.collectGarbage") { assert.equal(settles, gcs + 1); gcs++; }
    if (method === "Runtime.getHeapUsage") return { usedSize: 2048 / gcs };
    if (method === "DOM.getDetachedDomNodes") return { detachedNodes: [{
      treeNode: { backendNodeId: 10, children: [{ backendNodeId: 11 }], shadowRoots: [{ backendNodeId: 11 }],
        templateContent: gcs === 2 ? { backendNodeId: 12 } : undefined },
      retainedNodeIds: gcs === 1 ? [10, 79, 79] : [108],
    }] };
  } };
  const result = await measureSwitches(page, ["one", "two"], 5000, async (ms) => {
    assert.equal(ms, 500);
    settles++;
    assert.equal(visits.length, settles === 1 ? 1 : 31);
  });
  assert.equal(settles, 2);
  assert.equal(gcs, 2);
  assert.equal(result.jsHeapDeltaBytes, -1024);
  assert.equal(result.before.detachedNodeCount, 2);
  assert.equal(result.before.retainedNodeCount, 2);
  assert.equal(result.detachedNodeDelta, 1);
  assert.equal(result.retainedNodeDelta, -1);
  assert.deepEqual(visits, Array.from({ length: 31 }, (_, i) => i % 2 ? "two" : "one"));
  page.evaluate = async () => false;
  await assert.rejects(measureSwitches(page, ["one", "two"], 5000), /session_switch_unavailable/);
});

test("CLI validates numeric ranges, required values and modes without echoing arguments", async () => {
  const options = parseOptions(["--samples", "2", "--mode", "preloaded", "--timeout-ms", "2000", "--codey", "Codey"]);
  assert.equal(options.samples, 2);
  assert.deepEqual(options.modes, ["preloaded"]);
  assert.equal(options.timeoutMs, 2000);
  assert.equal(options.allowSharedElectronProfile, false);
  assert.equal(parseOptions(["--allow-shared-electron-profile"]).allowSharedElectronProfile, true);
  assert.deepEqual(parseOptions([]).modes, ["cold", "preloaded"]);
  for (const args of [["--samples", "0"], ["--samples", "NaN"], ["--samples", "1.5"], ["--timeout-ms", "-3"],
    ["--timeout-ms", "99999999999"], ["--mode", "hover"], ["--unknown"], ["--codey"], ["--codey", ""]]) {
    assert.throws(() => parseOptions(args), /invalid_arguments/);
  }
  await assert.rejects(promisify(execFile)(process.execPath, [rendererCli, "--unexpected-sensitive-value"]), (error) => {
    assert.equal(error.code, 2);
    assert.equal(JSON.parse(error.stderr).error, "invalid_arguments");
    assert.equal(error.stderr.includes("sensitive-value"), false);
    return true;
  });
});

for (const outcome of ["success", "error", "interrupt"]) {
  test(`isolated directories and child processes are removed on ${outcome}`, async () => {
    const abort = new AbortController();
    let directory, pid, child;
    const run = withSampleEnvironment(async ({ dir, state, home, launch, signal }) => {
      directory = dir;
      assert.notEqual(state, home);
      const source = `const fs=require("node:fs");fs.writeFileSync("pending", JSON.stringify([process.env.CODEY_APP_STATE_DIR,process.env.CODEX_HOME]));fs.renameSync("pending","ready");setInterval(()=>{},10000)`;
      child = launch(process.execPath, ["-e", source]);
      await once(child, "spawn");
      pid = child.pid;
      const deadline = Date.now() + 5000;
      for (;;) {
        try { assert.deepEqual(JSON.parse(await readFile(join(dir, "ready"), "utf8")), [state, home]); break; }
        catch (error) { if (error.code !== "ENOENT" || Date.now() >= deadline) throw error; }
        await delay(10);
      }
      if (outcome === "error") throw new Error("fixture_error");
      if (outcome === "interrupt") { abort.abort(); await delay(5000, undefined, { signal }); }
    }, { signal: abort.signal });
    if (outcome === "success") await run;
    else await assert.rejects(run, outcome === "error" ? /fixture_error/ : { name: "AbortError" });
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    await waitForProcessExit(pid);
    await assert.rejects(access(directory), { code: "ENOENT" });
  });
}

async function waitForProcessExit(pid, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return; throw error; }
    if (Date.now() >= deadline) assert.fail(`process ${pid} still alive after ${timeoutMs}ms`);
    await delay(10);
  }
}

test("a launcher which exits early does not orphan its still-running child", async () => {
  let descendant;
  try {
    await withSampleEnvironment(async ({ dir, launch }) => {
      const source = `const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore',windowsHide:true,detached:process.platform==='win32'});
        require('node:fs').writeFileSync('descendant',String(child.pid)); child.unref();`;
      const stub = launch(process.execPath, ["-e", source]);
      await once(stub, "exit");
      descendant = Number(await readFile(join(dir, "descendant"), "utf8"));
      assert.ok(descendant > 0);
      process.kill(descendant, 0);
    });
    await waitForProcessExit(descendant);
  } finally {
    if (descendant) {
      try { process.kill(descendant, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
});

test("startup report matches interleaved launches by PID, filters watchdog and returns only allowlisted numbers", async () => {
  await withSampleEnvironment(async ({ dir }) => {
    const log = join(dir, "diagnostic");
    const report = (limit = 30) => startupReport({ log, limit, outlierMs: 1000 });
    assert.equal((await report()).status, "missing");
    await writeFile(log, "{bad line\n");
    assert.equal((await report()).status, "empty");
    const record = (pid, event, detail) => JSON.stringify({ pid, event, detail: { ...detail, lastError: "secret" } });
    await writeFile(log, [
      record(1, "launcher.prelaunch_timings", { totalMs: 1000, defaultRouteImportMs: 800, modelCatalogSyncMs: 195, prepareRoutesMs: 5 }),
      record(2, "launcher.prelaunch_timings", { totalMs: 5, secretMs: 333_333 }),
      record(1, "cdp.injection_retry_summary", { source: "watchdog", totalMs: 333_333 }),
      record(2, "cdp.injection_retry_summary", { source: "startup", probeMs: 1, outcome: "secret" }),
      record(1, "launcher.startup_timings", { totalMs: 300 }), record(2, "launcher.startup_timings", { totalMs: 40 }),
    ].join("\n"));
    const data = await report();
    assert.equal(data.launches, 2);
    assert.equal(data.stages.measuredTotalMs.max, 1300);
    assert.equal(data.stages["injection.probeMs"].count, 1);
    assert.deepEqual(data.outliers.map(({ defaultRouteImportMs, modelCatalogSyncMs, prepareRoutesMs }) =>
      [defaultRouteImportMs, modelCatalogSyncMs, prepareRoutesMs]), [[800, 195, 5]]);
    assert.doesNotMatch(JSON.stringify(data), /secret|333333/);
    const latest = await report(1);
    assert.equal(latest.launches, 1);
    assert.equal(latest.stages.measuredTotalMs.max, 45);
  });
});

test("rotations preserve a normal five-second startup and report only the slow prelaunch with its breakdown", async () => {
  await withSampleEnvironment(async ({ state }) => {
    const log = join(state, "codey.log");
    const record = (pid, stage, detail) => JSON.stringify({ pid, event: stage, detail });
    await writeFile(log + ".2", record(1, "launcher.prelaunch_timings", { totalMs: 170 }));
    await writeFile(log + ".1", [
      record(1, "launcher.spawn_inject_timings", { totalMs: 4100 }),
      record(1, "launcher.startup_timings", { totalMs: 5200 }),
      record(2, "launcher.prelaunch_timings", { modelSyncMs: 5300, totalMs: 5360 }),
    ].join("\n"));
    const injection = { waitTargetMs: 120, attachMs: 8, evalMs: 55, probeMs: 4, retryOverheadMs: 6, totalMs: 193 };
    const spawnInject = { rendererInjectionMs: 193, codexSpawnAndCompatibilityMs: 4100, totalMs: 4293 };
    const startup = { storageCatalogAndRouterMs: 310, spawnAndInjectMs: 4293, totalMs: 4800 };
    await writeFile(log, [record(2, "cdp.injection_retry_summary", { ...injection, source: "startup" }),
      record(2, "launcher.spawn_inject_timings", spawnInject), record(2, "launcher.startup_timings", startup)].join("\n"));
    const report = await startupReport({ log });
    assert.equal(report.launches, 2);
    assert.equal(report.stages.measuredTotalMs.p50, 5370);
    assert.equal(report.outliers.length, 1);
    const [outlier] = report.outliers;
    assert.equal(outlier.sample, 2);
    assert.deepEqual(outlier.triggers, ["prelaunch.modelSyncMs", "prelaunch.totalMs"]);
    assert.deepEqual(outlier.startup, startup);
    assert.deepEqual(outlier.spawnInject, spawnInject);
    assert.deepEqual(outlier.injection, injection);
    const sample = await sampleStartupTimings(state);
    assert.equal(sample.status, "ok");
    assert.equal(sample.stages["prelaunch.modelSyncMs"], 5300);
    for (const [key, value] of Object.entries(injection)) assert.equal(sample.stages[`injection.${key}`], value);
  });
});

const cdpSource = await readSource("backend/src/cdp.rs");
const loader = cdpSource.match(/fn lazy_settings_overlay_loader_script\(\) -> &'static str \{\s*r#"(.*?)"#\s*\}/s)[1];
for (const mode of ["cold", "hover", "hover_inflight", "retry", "timeout"]) {
  test(`production loader and overlay publish immutable commit/frame timings on a ${mode} first open`, async (t) => {
    const { autoStubModule, collectElements, createModuleGraph } = await import("./helpers/jsx-tree.mjs");
    let clock = 0, commit, effectCleanup, graph;
    const frames = new Map(), paintTasks = new Map();
    const flush = (tasks) => { const jobs = [...tasks.values()]; tasks.clear(); jobs.forEach((job) => job()); };
    let nextId = 0;
    const window = new FakeElementCore("window");
    Object.assign(window, {
      dispatchEvent(event) { return FakeElementCore.prototype.dispatchEvent.call(this, { type: event.type, target: event.target }); },
      performance: { now: () => ++clock }, setTimeout(fn, ms) { const id = ++nextId; if (ms === 0) paintTasks.set(id, fn); return id; },
      clearTimeout(id) { paintTasks.delete(id); },
      requestAnimationFrame(fn) { frames.set(++nextId, fn); return nextId; },
      cancelAnimationFrame(id) { frames.delete(id); },
    });
    if (mode !== "cold") window.MessageChannel = class {
      port1 = { onmessage: null, close() {} };
      port2 = { postMessage: () => paintTasks.set(++nextId, () => this.port1.onmessage()), close() {} };
    };
    class Element extends FakeElementCore { attachShadow() { return new Element("shadow"); } }
    const document = { body: new Element("body"), createElement: (tag) => new Element(tag) };
    const button = document.createElement("button");
    button.id = "codey-settings-button";
    const prevWindow = globalThis.window, prevDocument = globalThis.document;
    globalThis.window = window;
    globalThis.document = document;
    t.after(() => {
      if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    });
    const startBundle = () => {
      delete window.__codeySettingsOverlay; // Same handoff as settings_overlay_load_script.
      graph = createModuleGraph(new URL("../src/overlay.tsx", import.meta.url), { autoStub: true, stubs: {
        "./UiProvider": autoStubModule("ui"), "./App": autoStubModule("app"), "./api": autoStubModule("api"),
        "./shadowStyles": { shadowStyleSheet: () => ({}) }, "./useRuntimeStatus": { SETTINGS_OPENED_EVENT: "opened" },
        "./overlayTheme": { installOverlayTheme: () => ({ sync() {} }) },
        "react-dom/client": { createRoot: () => ({ render(tree) {
          const [probe] = collectElements(tree, (node) => Object.hasOwn(node.props, "timing"));
          commit = () => { effectCleanup?.(); probe.type(probe.props); };
        } }) },
      } });
      graph.react.useLayoutEffect = (fn) => { effectCleanup = fn(); };
    };
    const alerts = [], gate = Promise.withResolvers();
    let loads = 0;
    window.alert = (message) => alerts.push(message);
    window.__codexSessionDeleteBridge = async () => {
      loads++;
      if (mode === "retry" && loads === 1) return { status: "failed", message: "temporary failure" };
      if (mode === "hover_inflight") await gate.promise;
      startBundle();
      if (mode === "timeout") return { status: "failed", code: "bridge_timeout", message: "backend evaluation timed out" };
      return { status: "ok" };
    };
    vm.runInNewContext(loader, { window });
    const proxy = window.__codeySettingsOverlay;
    // A captured click that never reaches the button handler must expire unused.
    window.dispatchEvent({ type: "click", target: button });
    assert.equal(window.__codeyOverlayTimings.clickedAt, null);
    button.addEventListener("click", () => window.__codeySettingsOverlay.toggle());
    if (mode === "retry") {
      button.click();
      await new Promise((done) => setImmediate(done));
      assert.equal(alerts.length, 1);
      assert.equal(window.__codeyOverlayTimings.clickedAt, null);
    }
    if (mode.startsWith("hover")) {
      window.dispatchEvent({ type: "pointerenter", target: button });
      const passive = proxy.load();
      if (mode === "hover") await passive;
    }
    button.click();
    const clicked = window.__codeyOverlayTimings.clickedAt;
    gate.resolve();
    await new Promise((done) => setImmediate(done));
    const pending = window.__codeyOverlayTimings;
    assert.equal(pending.firstOpen.preloaded, mode === "hover");
    assert.equal(pending.firstOpen.preloadTrigger, mode.startsWith("hover") ? "hover" : "click");
    assert.equal(pending.firstOpen.clickedAt, clicked);
    assert.equal(loads, mode === "retry" ? 2 : 1);
    assert.equal(alerts.length, mode === "retry" ? 1 : 0);
    assert.equal(pending.firstCommitAt, null);
    commit();
    assert.ok(window.__codeyOverlayTimings.firstCommitAt > pending.openStartedAt);
    assert.equal(window.__codeyOverlayTimings.firstFrameAt, null);
    flush(frames);
    assert.equal(window.__codeyOverlayTimings.firstFrameAt, null);
    flush(paintTasks);
    const first = window.__codeyOverlayTimings.firstOpen;
    assert.ok(first.firstFrameAt > first.firstCommitAt && first.stylesInstalledAt <= first.scriptEvaluatedAt);
    assert.equal(first.clickToFrameMs, first.firstFrameAt - first.clickedAt);
    assert.equal(first.scriptLoadMs, first.scriptEvaluatedAt - first.loadStartedAt);
    assert.equal(pending.firstOpen.firstFrameAt, null);
    assert.throws(() => { first.clickedAt = -1; }, TypeError);
    const marks = [];
    for (let i = 0; i < 60; i++) {
      window.__codeySettingsOverlay.close();
      commit();
      const begin = performance.now();
      const beforeClick = clock;
      button.click();
      const reopened = window.__codeyOverlayTimings.reopens.at(-1);
      assert.ok(reopened.clickedAt > beforeClick && reopened.clickedAt < reopened.openStartedAt);
      assert.equal(Object.hasOwn(reopened, "scriptLoadMs"), false);
      assert.equal(Object.hasOwn(reopened, "preloadTrigger"), false);
      commit();
      flush(frames);
      flush(paintTasks);
      marks.push(performance.now() - begin);
    }
    assert.equal(window.__codeyOverlayTimings.reopens.length, 19);
    assert.deepEqual(window.__codeyOverlayTimings.firstOpen, first);
    assert.ok(Object.isFrozen(window.__codeyOverlayTimings.reopens));
    assert.equal(window.__codeyOverlayTimings.reopens.at(-1).preloaded, false);
    t.diagnostic(`open/commit/frame fixture p95 ${marks.toSorted((a, b) => a - b)[56].toFixed(3)} ms`);
  });
}
