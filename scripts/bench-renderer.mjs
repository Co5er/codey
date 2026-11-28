// node scripts/bench-renderer.mjs [--codey PATH] [--samples N] [--mode both|cold|preloaded]
// Run in a desktop test session. Codey's normal launcher closes an existing Codex instance.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { startupReport } from "./startup-report.mjs";

const command = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const replayMs = 60_000;
const switchSettleMs = 500;
const conditions = {
  systemFileCache: "uncontrolled",
  panelState: { editor: "unopened", clickToControl: "open", replay: "after_close", memory: "after_close" },
};
const begins = "codey-bench-start", ends = "codey-bench-end", frame = "codey-bench-frame";
const validMs = (n) => Number.isFinite(n) && n >= 0;
class BenchFailure extends Error {}
const fail = (code) => { throw new BenchFailure(code); };

function percentiles(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const pct = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { count: sorted.length, p50: pct(.5), p95: pct(.95) };
}

// Merge nested spans (including nested RunTask aliases) without counting adjacent
// scheduler tasks as one long task. CDP timestamps and durations are microseconds.
function union(spans) {
  const result = [];
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0] || y[1] - x[1])) {
    const tail = result.at(-1);
    if (tail && a < tail[1]) tail[1] = Math.max(tail[1], b);
    else result.push([a, b]);
  }
  return result;
}

function intersectionDuration(left, right) {
  let i = 0, j = 0, duration = 0;
  while (i < left.length && j < right.length) {
    const [a, b] = left[i], [c, d] = right[j];
    duration += Math.max(0, Math.min(b, d) - Math.max(a, c));
    if (b <= d) i++;
    else j++;
  }
  return duration;
}

class TraceWindow {
  threads = new Map();
  add(event) {
    const { name, ph, pid, tid, ts, dur, args } = event;
    const key = `${pid}/${tid}`;
    if (!this.threads.has(key)) this.threads.set(key, { pid, stack: [], spans: [], frames: [], draws: [] });
    const thread = this.threads.get(key);
    if (ph === "M" && name === "thread_name") {
      thread.renderer = args?.name === "CrRendererMain";
      thread.compositor = args?.name === "Compositor";
      return;
    }
    if (!Number.isFinite(ts)) return;
    if (name === begins) { thread.start = ts; return; }
    if (name === ends) { thread.end = ts; return; }
    if (name === frame) { thread.frames.push(ts); return; }
    if (name === "DrawFrame") { thread.draws.push(ts); return; }
    if (ph === "E") {
      const open = thread.stack.pop();
      if (open?.kind) thread.spans.push([open.kind, open.ts, ts]);
      return;
    }
    if (ph !== "B" && ph !== "X") return;
    const data = args?.data ?? args?.beginData;
    const url = data?.url ?? data?.scriptName ?? data?.stackTrace?.[0]?.url;
    let kind;
    if (name === "RunTask" || name?.endsWith("::RunTask")) kind = "task";
    else if (name === "Layout") kind = "layout";
    else if (name === "UpdateLayoutTree" || name === "RecalculateStyles") kind = "style";
    else if (typeof url === "string" && (url.startsWith("codey/") || url.startsWith("app://-/codey/"))) kind = "codey";
    // Keep only classification, timestamps and thread identity. Drop URLs, trace args and stacks.
    if (ph === "B") thread.stack.push({ kind, ts });
    else if (kind && Number.isFinite(dur) && dur >= 0) thread.spans.push([kind, ts, ts + dur]);
  }
  finish(requireMarks = false) {
    const threads = [...this.threads.values()];
    const main = threads.find((t) => t.start != null && t.end > t.start && t.renderer !== false)
      ?? (!requireMarks && threads.find((t) => t.renderer));
    if (!main) fail("trace_missing");
    const tasks = main.spans.filter(([kind]) => kind === "task");
    if (!tasks.length) fail("trace_missing");
    const start = main.start ?? tasks.reduce((s, x) => Math.min(s, x[1]), Infinity);
    const end = main.end ?? tasks.reduce((s, x) => Math.max(s, x[2]), -Infinity);
    const spans = (name) => main.spans.filter(([k, a, b]) => k === name && a < end && b > start)
      .map(([, a, b]) => [Math.max(start, a), Math.min(end, b)]);
    const busy = union(spans("task"));
    const busyUs = busy.reduce((sum, [a, b]) => sum + b - a, 0);
    const frames = main.frames.length ? main.frames
      : threads.find((t) => t.pid === main.pid && t.compositor && t.draws.length)?.draws ?? main.draws;
    const stamps = [...new Set(frames.filter((ts) => ts >= start && ts <= end))].sort((a, b) => a - b);
    if (!busyUs || end <= start || stamps.length < 2) fail("trace_missing");
    const longTasks = busy.filter(([a, b]) => b - a > 50_000).length;
    const codeyUs = intersectionDuration(busy, union(spans("codey")));
    return { durationMs: (end - start) / 1000, frameIntervalMs: percentiles(stamps.slice(1).map((v, i) => (v - stamps[i]) / 1000)),
      longTasks, longTasksPerMinute: longTasks * 60_000_000 / (end - start),
      mainThreadBusyMs: busyUs / 1000, codeyMainThreadMs: codeyUs / 1000, codeyMainThreadPercent: 100 * codeyUs / busyUs,
      layouts: spans("layout").length, styleRecalculations: spans("style").length };
  }
}

export function parseTrace(events) {
  const trace = new TraceWindow();
  for (const event of events) trace.add(event);
  return trace.finish();
}

export function parseOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      codey: { type: "string" }, samples: { type: "string", default: "1" },
      mode: { type: "string", default: "both" }, "timeout-ms": { type: "string", default: "45000" },
      "allow-shared-electron-profile": { type: "boolean", default: false },
    } }));
  } catch { fail("invalid_arguments"); }
  const integer = (text) => /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0;
  if (!integer(values.samples) || !integer(values["timeout-ms"]) || Number(values["timeout-ms"]) > 2_147_483_647
      || !["cold", "preloaded", "both"].includes(values.mode) || values.codey === "") fail("invalid_arguments");
  return { executable: resolve(values.codey ?? join(root, "target", "release", process.platform === "win32" ? "codey.exe" : "codey")),
    samples: Number(values.samples), modes: values.mode === "both" ? ["cold", "preloaded"] : [values.mode],
    timeoutMs: Number(values["timeout-ms"]), allowSharedElectronProfile: values["allow-shared-electron-profile"] };
}

export function summarizeSamples(samples) {
  const errors = {};
  const editor = [], cold = [], preloaded = [];
  for (const sample of samples) {
    if (validMs(sample.editorReadyMs)) editor.push(sample.editorReadyMs);
    const panel = sample.panel;
    const validPanel = validMs(panel?.controlReadyMs) && panel.timings?.preloaded === (sample.mode === "preloaded");
    if (validPanel) (sample.mode === "preloaded" ? preloaded : cold).push(panel.controlReadyMs);
    const reason = sample.failure ?? (!validMs(sample.editorReadyMs) ? "editor_unavailable" :
      !validPanel ? "panel_unavailable" : !sample.trace?.frameIntervalMs?.count ? "trace_missing" : null);
    if (reason) errors[reason] = (errors[reason] ?? 0) + 1;
  }
  const failed = Object.values(errors).reduce((a, b) => a + b, 0);
  const metric = (read) => percentiles(samples.map(read).filter(Number.isFinite));
  return { samples: samples.length, successful: samples.length - failed, failed, failures: errors,
    conditions, frameIntervalP95Ms: metric((s) => s.trace?.frameIntervalMs?.p95),
    longTasksPerMinute: metric((s) => s.trace?.longTasksPerMinute),
    heapDeltaBytes: metric((s) => s.memory?.jsHeapDeltaBytes), detachedNodeDelta: metric((s) => s.memory?.detachedNodeDelta),
    retainedNodeDelta: metric((s) => s.memory?.retainedNodeDelta),
    processToEditorMs: percentiles(editor), clickToControlMs: { cold: percentiles(cold), preloaded: percentiles(preloaded) } };
}

const isLive = (child) => child.pid && child.exitCode === null && child.signalCode === null;
const signalPid = (pid, signal) => {
  try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
};

async function windowsQuery(script) {
  // -InputObject preserves empty and single-item arrays on inbox Windows PowerShell.
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const { stdout } = await command(shell, ["-NoProfile", "-NonInteractive", "-Command",
    `$ErrorActionPreference = 'Stop'\nConvertTo-Json -Compress -InputObject @(& { ${script} })`], { windowsHide: true, timeout: 10_000 });
  return JSON.parse(stdout);
}

async function terminate(child, startedAt) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    let roots = [child.pid];
    if (!isLive(child)) {
      // A launcher stub may exit after spawning the desktop. Windows retains its
      // parent PID on the child. Refuse a recycled parent PID or a pre-existing child.
      const script = `if (-not (Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue)) {
        Get-CimInstance Win32_Process -Filter 'ParentProcessId=${child.pid}' | Where-Object {
          ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -ge ${startedAt}
        } | Select-Object -ExpandProperty ProcessId
      }`;
      roots = await windowsQuery(script);
    }
    for (const pid of roots) {
      try { await command("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }); }
      catch (error) {
        try { process.kill(pid, 0); } catch (probe) { if (probe.code === "ESRCH") continue; }
        throw error;
      }
    }
  } else {
    signalPid(-child.pid, "SIGTERM");
    if (isLive(child)) await once(child, "exit", { signal: AbortSignal.timeout(2500) }).catch(() => {});
    signalPid(-child.pid, "SIGKILL");
  }
  if (isLive(child)) await once(child, "exit", { signal: AbortSignal.timeout(5000) });
}

// Only remove the directory returned by mkdtemp. All child stdio stays out of reports.
export async function withSampleEnvironment(run, { signal } = {}) {
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(await realpath(tmpdir()), "codey-renderer-bench-"));
  const state = join(dir, "state"), home = join(dir, "codex");
  const children = [];
  let afterStop;
  try {
    await Promise.all([mkdir(state), mkdir(home)]);
    const launch = (exe, args = []) => {
      signal?.throwIfAborted();
      const startedAt = Date.now();
      const child = spawn(exe, args, { env: { ...process.env, CODEY_APP_STATE_DIR: state, CODEX_HOME: home,
        CODEX_ELECTRON_USER_DATA_PATH: join(dir, "electron") }, cwd: dir, stdio: "ignore", windowsHide: true,
        detached: process.platform !== "win32" });
      children.push({ child, startedAt });
      return child;
    };
    return await run({ dir, state, home, launch, signal, onStopped: (fn) => { afterStop = fn; } });
  } finally {
    let cleanupFailed = false;
    for (const { child, startedAt } of children.reverse()) {
      try { await terminate(child, startedAt); } catch { cleanupFailed = true; }
    }
    try { await afterStop?.(); } catch { cleanupFailed = true; }
    try { await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 }); }
    catch { cleanupFailed = true; }
    if (cleanupFailed) fail("cleanup_failed");
  }
}

// The sample uses two synthetic local rollouts. Never select a sidebar row outside these IDs.
async function seedThreads(home, workspace) {
  const timestamp = new Date().toISOString();
  const sessions = join(home, "sessions", ...timestamp.slice(0, 10).split("-"));
  await mkdir(sessions, { recursive: true });
  const ids = [randomUUID(), randomUUID()];
  const index = [];
  for (const [i, id] of ids.entries()) {
    const label = `Codey benchmark ${i + 1}`;
    const records = [
      { type: "session_meta", payload: { id, timestamp, cwd: workspace, originator: "codex_cli_rs", cli_version: "0.0.0", source: "cli", model_provider: "openai" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: label }] } },
      { type: "event_msg", payload: { type: "user_message", message: label, images: [], local_images: [], text_elements: [] } },
    ];
    const file = `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`;
    await writeFile(join(sessions, file), records.map((r) => JSON.stringify({ timestamp, ...r })).join("\n") + "\n");
    index.push(JSON.stringify({ id, thread_name: label, updated_at: timestamp }));
  }
  await writeFile(join(home, "session_index.jsonl"), index.join("\n") + "\n");
  await writeFile(join(home, ".codex-global-state.json"), JSON.stringify({
    "electron-saved-workspace-roots": [workspace], "active-workspace-roots": [workspace],
  }));
  return ids;
}

// Keep the two Windows package executable names in sync with CODEX_PACKAGE_EXECUTABLES.
const desktopNames = ["ChatGPT.exe", "Codex.exe", "Codey.exe"];
function desktopProcesses(names = desktopNames) {
  const filter = names.map((name) => `Name='${name}'`).join(" OR ");
  return windowsQuery(`Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object {
    $portArg = [regex]::Match([string]$_.CommandLine, '(?:^|[\\s"])--remote-debugging-port=(\\d+)(?:[\\s"]|$)')
    [pscustomobject]@{pid=$_.ProcessId; parent=$_.ParentProcessId; port=[int]$portArg.Groups[1].Value;
      created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}
  }`);
}

async function isElevated() {
  const [elevated] = await windowsQuery(`$p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`);
  if (typeof elevated !== "boolean") fail("desktop_probe_failed");
  return elevated;
}

export async function checkDesktopSession({ platform = process.platform, elevated = isElevated, processes = desktopProcesses } = {}) {
  if (platform === "darwin") fail("macos_isolation_unsupported");
  if (platform !== "win32") fail("unsupported_platform");
  if (await elevated()) fail("elevated_shell_unsupported");
  if ((await processes(desktopNames)).length) fail("desktop_in_use");
}

function localSocket(value, port) {
  const url = new URL(value);
  if (url.protocol !== "ws:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      || Number(url.port) !== port || url.username || url.password) fail("invalid_debug_endpoint");
  return url.href;
}

async function until(read, deadline, code, signal, interval = 30) {
  do {
    signal.throwIfAborted();
    const value = await read();
    if (value) return value;
    await delay(Math.min(interval, Math.max(0, deadline - performance.now())), undefined, { signal });
  } while (performance.now() < deadline);
  fail(code);
}

async function jsonEndpoint(path, port, signal) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/${path}`, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(800)]),
    });
    if (response.ok) return await response.json();
  } catch { signal.throwIfAborted(); }
  return null;
}

function mainPage(targets) {
  return targets?.filter((t) => {
    if (t.type !== "page" || !t.webSocketDebuggerUrl) return false;
    let url;
    try { url = new URL(t.url); } catch { return false; }
    return url.protocol === "app:" && url.hostname === "-" && url.pathname === "/index.html"
      && !/^\/(avatar-overlay|detached-window|global-dictation|space\/local-page-|spotlight)/.test(url.searchParams.get("initialRoute") ?? "");
  }).sort((a, b) => Number(a.url.includes("initialRoute=")) - Number(b.url.includes("initialRoute=")))[0];
}

// Runs in the target document. Only the verdict leaves the page.
export function sidebarIsolation(ids) {
  const attr = "data-app-action-sidebar-thread-id";
  const selector = `[${attr}]`;
  const normalize = (id) => id?.replace(/^local:/, "");
  const allowed = new Set(ids);
  const rows = new Set();
  for (const node of document.querySelectorAll(selector)) {
    if (!allowed.has(normalize(node.getAttribute(attr)))) return "foreign";
  }
  for (const row of document.querySelectorAll("[data-app-action-sidebar-thread-row]")) {
    const identity = row.closest(selector) ?? row.querySelector(selector);
    const id = normalize(identity?.getAttribute(attr));
    if (!allowed.has(id)) return "foreign";
    rows.add(id);
  }
  for (const node of document.querySelectorAll("[data-above-composer-conversation-id]")) {
    const id = normalize(node.getAttribute("data-above-composer-conversation-id"));
    if (id && !allowed.has(id)) return "foreign";
  }
  for (const path of [location.pathname, location.hash, new URLSearchParams(location.search).get("initialRoute")]) {
    const route = path?.match(/\/(?:c|thread|local)\/([^/?#]+)/);
    if (route && !allowed.has(normalize(route[1]))) return "foreign";
  }
  return allowed.size === 2 && rows.size === allowed.size ? "verified" : "pending";
}

export class Cdp {
  pending = new Map();
  seq = 0;
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      const request = this.pending.get(message.id);
      if (!request) { this.onEvent?.(message.method, message.params); return; }
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const navigated = request.method === "Runtime.evaluate" &&
          /execution context (?:was destroyed|is not available)|cannot find (?:default execution )?context|inspected target navigated/i.test(message.error.message);
        request.reject(new BenchFailure(navigated ? "execution_context_changed" : "cdp_command_failed"));
      } else request.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new BenchFailure("cdp_closed")); }
      this.pending.clear();
    });
  }
  static async connect(url, port, signal) {
    signal.throwIfAborted();
    const ws = new WebSocket(localSocket(url, port));
    try {
      await once(ws, "open", { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      return new Cdp(ws);
    } catch { ws.close(); fail("cdp_connect_failed"); }
  }
  send(method, params = {}, ms = 5000) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new BenchFailure("cdp_closed"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BenchFailure("cdp_timeout")); }, Math.min(ms, 2_147_483_647));
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(fn, arg, ms) {
    if (!this.seedIds && fn !== sidebarIsolation) fail("isolation_unverified");
    const guard = this.seedIds ? `() => (${sidebarIsolation})(${JSON.stringify(this.seedIds)}) === "verified"` : "() => true";
    // Recheck in the same execution context as the action, even after a navigation.
    const expression = `(guard => guard() ? (${fn})(${JSON.stringify(arg) ?? "undefined"}, guard) : "isolation_unverified")(${guard})\n//# sourceURL=bench/renderer.js`;
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, ms);
    if (result.exceptionDetails) fail("page_evaluation_failed");
    if (result.result.value === "isolation_unverified") fail("isolation_unverified");
    return result.result.value;
  }
  close() { this.socket.close(); }
}

// Only initial-navigation probes retry a discarded execution context.
async function duringNavigation(read) {
  try { return await read(); }
  catch (error) { if (error.message === "execution_context_changed") return false; throw error; }
}

export async function verifySamplePage(page, ids, deadline, signal) {
  await until(async () => {
    let state;
    try { state = await duringNavigation(() => page.evaluate(sidebarIsolation, ids, Math.max(1, deadline - performance.now()))); }
    catch { fail("isolation_unverified"); }
    if (state === false || state === "pending") return false;
    if (state !== "verified") fail("isolation_unverified");
    return true;
  }, deadline, "isolation_unverified", signal);
  page.seedIds = ids;
}

// Executed in the selected page. Never send the input or return the editor's contents.
export function checkEditor() {
  const selectors = ".ProseMirror[contenteditable=true], [data-above-composer-conversation-id] [contenteditable=true], textarea#prompt-textarea, [data-testid*=composer] textarea";
  const editor = [...document.querySelectorAll(selectors)].find((el) =>
    el.getClientRects().length && !el.disabled && !el.readOnly && el.getAttribute("aria-disabled") !== "true"
    && !el.closest("[role=dialog], dialog, [inert]"));
  if (!editor) return false;
  editor.focus();
  if (document.activeElement !== editor) return false;
  const read = () => editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent;
  const before = read();
  const marker = "codey-benchmark-input";
  if (!document.execCommand("insertText", false, marker)) return false;
  const accepted = read() !== before && read().includes(marker);
  const undone = document.execCommand("undo") && read() === before;
  if (!undone) return "editor_undo_failed";
  return accepted;
}

export async function openPanel({ mode, timeoutMs }, guard = () => true) {
  const nextFrame = () => new Promise(requestAnimationFrame);
  const deadline = performance.now() + timeoutMs;
  let button;
  do {
    button = document.getElementById("codey-settings-button");
    const rect = button?.getBoundingClientRect();
    if (rect?.width && rect.height && !button.disabled && button.getAttribute("aria-disabled") !== "true"
        && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) break;
    if (performance.now() >= deadline) return { failure: "settings_button_unavailable" };
    await nextFrame();
  } while (true);
  if (!window.__codeySettingsOverlay?.__codeyLazyLoader) return { failure: "unexpected_preload" };
  if (!guard()) return "isolation_unverified";
  if (mode === "preloaded") {
    button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    while (window.__codeySettingsOverlay?.__codeyLazyLoader && performance.now() < deadline) await nextFrame();
    if (window.__codeySettingsOverlay?.__codeyLazyLoader) return { failure: "preload_timeout" };
  }
  // A click without pointerdown/focus measures a true cold load on the production button.
  if (!guard()) return "isolation_unverified";
  const clicked = performance.now();
  button.click();
  while (window.__codeyOverlayTimings?.firstOpen?.firstFrameAt == null) {
    if (performance.now() - clicked >= timeoutMs) return { failure: "panel_unavailable" };
    await nextFrame();
  }
  do {
    const shadow = document.getElementById("codey-settings-overlay-host")?.shadowRoot;
    for (const control of shadow?.querySelectorAll("button, input, select, [role=button], [role=tab]") ?? []) {
      if (control.matches(":disabled,[aria-disabled=true]") || control.closest("[inert],[aria-hidden=true]")) continue;
      const rect = control.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(control).visibility !== "visible") continue;
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      if (document.elementFromPoint(x, y) !== shadow.host) continue;
      const hit = shadow.elementFromPoint(x, y);
      if (!hit || !control.contains(hit)) continue;
      if (!guard()) return "isolation_unverified";
      control.focus({ preventScroll: true });
      if (shadow.activeElement !== control) continue;
      const controlReadyMs = performance.now() - clicked;
      const snapshot = window.__codeyOverlayTimings?.firstOpen;
      if (!snapshot || snapshot.firstFrameAt == null || snapshot.preloaded !== (mode === "preloaded")
          || snapshot.preloadTrigger !== (mode === "preloaded" ? "hover" : "click")) {
        return { failure: "panel_timings_mismatch" };
      }
      const timings = { preloaded: snapshot.preloaded, preloadTrigger: snapshot.preloadTrigger };
      for (const key of ["clickedAt", "loadStartedAt", "scriptEvaluatedAt", "stylesInstalledAt", "openStartedAt",
        "firstCommitAt", "firstFrameAt", "scriptLoadMs", "stylesInstallMs", "clickToOpenMs", "openToCommitMs", "commitToFrameMs", "clickToFrameMs"]) {
        timings[key] = Number.isFinite(snapshot[key]) ? snapshot[key] : null;
      }
      window.__codeySettingsOverlay.close();
      return { controlReadyMs, timings };
    }
    await nextFrame();
  } while (performance.now() - clicked < timeoutMs);
  return { failure: "panel_unavailable" };
}

function observerSnapshot() {
  const snapshot = {};
  for (const name of ["bridge.dispatchMutations", "model-whitelist.groupedMenuMutations",
    "model-whitelist.scanReactObjectGraph", "model-whitelist.scanReactObjectGraph.exhaustive",
    "codey-inject.sessionToolMutations", "renderer-inject.bootstrapMutations", "renderer-inject.openStateMutations",
    "prompt-optimize.composerMutations"]) {
    const entry = window.__codeyObserverStats?.[name];
    if (entry) snapshot[name] = Object.fromEntries(["calls", "items", "totalMs", "maxMs", "mutations", "nodes",
      "processedNodes", "pending", "pendingNodes", "skipped"].filter((k) => Number.isFinite(entry[k])).map((k) => [k, entry[k]]));
  }
  return snapshot;
}

// Fixed logical stream cadence and a triangular scroll path, independent of display refresh rate.
async function streamInRenderer({ duration, startMark, endMark, frameMark }) {
  if (document.visibilityState !== "visible") return false;
  const scroll = document.createElement("section");
  scroll.style.cssText = "position:fixed;inset:15% 20%;overflow:auto;pointer-events:none;contain:strict";
  scroll.setAttribute("aria-hidden", "true");
  const rows = Array.from({ length: 200 }, (_, i) => {
    const row = document.createElement("article");
    row.dataset.turnKey = `bench-${i}`;
    row.style.minHeight = "32px";
    row.append(document.createElement("p"), document.createElement("pre"), document.createElement("button"));
    scroll.append(row);
    return row;
  });
  (document.querySelector("main") ?? document.body).append(scroll);
  const mark = (name, ts) => { performance.mark(name, { startTime: ts }); performance.clearMarks(name); };
  try {
    const start = performance.now();
    mark(startMark, start);
    let tick = 0;
    for (;;) {
      const ts = await new Promise(requestAnimationFrame);
      if (!scroll.isConnected || document.visibilityState !== "visible") return false;
      const elapsed = Math.min(duration, Math.max(0, ts - start));
      while (tick < Math.floor(elapsed / 50)) {
        const part = rows[Math.floor(tick / 6) % rows.length].children[tick % 3];
        part.append(document.createTextNode("."));
        tick++;
      }
      const phase = elapsed % 4000 / 2000;
      scroll.scrollTop = (1 - Math.abs(1 - phase)) * (scroll.scrollHeight - scroll.clientHeight);
      if (ts >= start) mark(frameMark, ts);
      if (elapsed >= duration) { mark(endMark, ts); return tick === duration / 50; }
    }
  } finally { scroll.remove(); }
}

export async function captureReplay(page, signal) {
  const trace = new TraceWindow();
  let complete, lost;
  page.onEvent = (method, params) => {
    if (method === "Tracing.dataCollected") for (const event of params.value) trace.add(event);
    if (method === "Tracing.tracingComplete") { complete = true; lost = params.dataLossOccurred; }
  };
  const before = await page.evaluate(observerSnapshot);
  try {
    await page.send("Tracing.start", { categories: "toplevel,devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.frame",
      transferMode: "ReportEvents", options: "record-as-much-as-possible" });
    const replayed = await page.evaluate(streamInRenderer, { duration: replayMs, startMark: begins, endMark: ends, frameMark: frame }, replayMs + 10_000);
    await page.send("Tracing.end");
    await until(() => complete, performance.now() + 15_000, "trace_missing", signal);
    if (lost || !replayed) fail("trace_missing");
    const metrics = trace.finish(true);
    if (metrics.durationMs < replayMs) fail("trace_missing");
    return { metrics, observers: { before, after: await page.evaluate(observerSnapshot) } };
  } catch (error) { signal.throwIfAborted(); if (error.message === "isolation_unverified") throw error; fail("trace_missing"); }
  finally { page.onEvent = null; }
}

async function memorySnapshot(page) {
  await page.send("HeapProfiler.collectGarbage", {}, 15_000);
  const { usedSize } = await page.send("Runtime.getHeapUsage");
  const { detachedNodes } = await page.send("DOM.getDetachedDomNodes");
  if (!Number.isFinite(usedSize) || !Array.isArray(detachedNodes)) fail("heap_unavailable");
  const backendIds = new Set(), retainedIds = new Set();
  for (const { treeNode, retainedNodeIds } of detachedNodes) {
    for (const id of retainedNodeIds ?? []) retainedIds.add(id);
    const pending = treeNode ? [treeNode] : [];
    while (pending.length) {
      const node = pending.pop();
      if (node.backendNodeId) backendIds.add(node.backendNodeId);
      pending.push(...node.children ?? [], ...node.shadowRoots ?? [], ...node.pseudoElements ?? []);
      for (const child of [node.contentDocument, node.templateContent, node.importedDocument]) if (child) pending.push(child);
    }
  }
  return { jsHeapBytes: usedSize, detachedNodeCount: backendIds.size, retainedNodeCount: retainedIds.size };
}

async function selectThread({ id, timeoutMs }, guard) {
  const selector = `[data-app-action-sidebar-thread-id="${id}"],[data-app-action-sidebar-thread-id="local:${id}"]`;
  const deadline = performance.now() + timeoutMs;
  let clicked = false;
  do {
    const row = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length);
    const active = '[data-app-action-sidebar-thread-active=true],[data-app-action-sidebar-thread-selected=true],[aria-selected=true]';
    if (row && (row.closest(active) || row.querySelector(active) || location.pathname.endsWith("/" + id) || location.hash.endsWith("/" + id))) {
      await new Promise(requestAnimationFrame);
      return true;
    }
    if (row && !clicked) {
      if (!guard()) return "isolation_unverified";
      row.click();
      clicked = true;
    }
    await new Promise(requestAnimationFrame);
  } while (performance.now() < deadline);
  return false;
}

export async function measureSwitches(page, ids, timeoutMs, settle = delay) {
  const select = async (id) => {
    if (!await page.evaluate(selectThread, { id, timeoutMs }, timeoutMs + 1000)) fail("session_switch_unavailable");
  };
  await select(ids[0]);
  await settle(switchSettleMs);
  await page.send("DOM.enable");
  await page.send("HeapProfiler.enable");
  const before = await memorySnapshot(page);
  for (let i = 0; i < 30; i++) await select(ids[(i + 1) % 2]);
  await settle(switchSettleMs);
  const after = await memorySnapshot(page);
  return { switches: 30, settleMs: switchSettleMs, before, after, jsHeapDeltaBytes: after.jsHeapBytes - before.jsHeapBytes,
    detachedNodeDelta: after.detachedNodeCount - before.detachedNodeCount,
    retainedNodeDelta: after.retainedNodeCount - before.retainedNodeCount };
}

async function readObservedDesktopPids(state, launcherPid) {
  const seen = new Map();
  for (const name of ["codey.log.2", "codey.log.1", "codey.log"]) {
    let contents;
    try { contents = await readFile(join(state, name), "utf8"); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    for (const line of contents.split("\n")) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.pid === launcherPid && ["launcher.windows_package_activated", "launcher.windows_startup_attempt",
        "launcher.windows_desktop_process_handoff", "launcher.codex_exit_watch_started"].includes(record.event)) {
        seen.set(record.detail?.processId, record.timestamp_ms);
      }
    }
  }
  return seen;
}

// Store activation can leave the launcher tree. Its private log supplies PID and
// observation time; a subsequently recycled PID cannot establish ownership.
export async function sampleDesktops(state, launcherPid, startedAt, { processes = desktopProcesses, launcherLive = true } = {}) {
  const seen = await readObservedDesktopPids(state, launcherPid);
  return (await processes(desktopNames)).filter((p) => p.pid !== launcherPid && p.created >= startedAt
    && ((launcherLive && p.parent === launcherPid) || p.created <= seen.get(p.pid)));
}

async function reapDesktop(state, launcherPid, startedAt) {
  for (const { pid, created } of await sampleDesktops(state, launcherPid, startedAt, { launcherLive: false })) {
    // Hold the process handle until taskkill exits so its PID cannot be recycled.
    await windowsQuery(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
      if ($p) {
        try {
          $null = $p.Handle
          if (-not $p.HasExited -and ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -eq ${created}) {
            & taskkill.exe /PID ${pid} /T /F | Out-Null
            if ($LASTEXITCODE -ne 0 -and -not $p.HasExited) { throw 'cleanup failed' }
          }
        } finally { $p.Dispose() }
      }`);
  }
}

export async function sampleStartupTimings(state) {
  const { status, stages } = await startupReport({ log: join(state, "codey.log"), limit: 1 });
  return { status, stages: Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, value.max])) };
}

async function runSample(options, mode, signal) {
  const sample = { mode, conditions: { ...conditions, electronProfile: "unknown" },
    startup: null, editorReadyMs: null, panel: null, trace: null, memory: null };
  let stage = "desktop_probe_failed";
  try {
    await checkDesktopSession();
    stage = "binary_unavailable";
    const executable = options.executable;
    await access(executable);
    stage = "launch_failed";
    await withSampleEnvironment(async ({ dir, home, state, launch, onStopped }) => {
      const ids = await seedThreads(home, dir);
      const startedAt = Date.now();
      const start = performance.now();
      const child = launch(executable);
      onStopped(async () => {
        try { if (child.pid) await reapDesktop(state, child.pid, startedAt); }
        finally { sample.startup = await sampleStartupTimings(state); }
      });
      await once(child, "spawn");
      let page, browser;
      const interrupt = () => page?.close();
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const deadline = start + options.timeoutMs;
        // Prefer low-overhead file polling (private DevToolsActivePort and codey.log) before WMI fallback.
        let lastWmiProbe = 0;
        const desktop = await until(async () => {
          if (!isLive(child)) fail("launcher_exited");
          let privatePort = null;
          try {
            const parsed = Number((await readFile(join(dir, "electron", "DevToolsActivePort"), "utf8")).split(/\r?\n/, 1)[0]);
            if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 65535) privatePort = parsed;
          } catch (error) { if (error.code !== "ENOENT") throw error; }
          if (privatePort) {
            const version = await jsonEndpoint("version", privatePort, signal);
            if (version?.webSocketDebuggerUrl) {
              const connection = await Cdp.connect(version.webSocketDebuggerUrl, privatePort, signal);
              try {
                const { processInfo } = await connection.send("SystemInfo.getProcessInfo");
                const browserProc = processInfo.find((p) => p.type === "browser" && Number.isSafeInteger(p.id));
                if (browserProc) return { pid: browserProc.id, port: privatePort, electronProfile: "private", connection };
              } catch { /* fall through and close */ }
              connection.close();
            }
            return null;
          }
          const observed = await readObservedDesktopPids(state, child.pid);
          const nowMs = performance.now();
          if (observed.size === 0 && nowMs - lastWmiProbe < 2000) return null;
          lastWmiProbe = nowMs;
          const owned = await sampleDesktops(state, child.pid, startedAt);
          const match = owned.find((p) => p.port > 0 && p.port <= 65535);
          if (match) return { ...match, electronProfile: "shared" };
        }, deadline, "renderer_unavailable", signal, 150);
        sample.conditions.electronProfile = desktop.electronProfile;
        if (desktop.electronProfile !== "private" && !options.allowSharedElectronProfile) {
          desktop.connection?.close();
          fail("shared_electron_profile");
        }
        if (desktop.connection) {
          browser = desktop.connection;
        } else {
          const version = await until(() => jsonEndpoint("version", desktop.port, signal), deadline, "renderer_unavailable", signal);
          const connection = await Cdp.connect(version.webSocketDebuggerUrl, desktop.port, signal);
          try {
            const processes = await connection.send("SystemInfo.getProcessInfo");
            if (!processes.processInfo.some((p) => p.type === "browser" && p.id === desktop.pid)) fail("invalid_debug_endpoint");
            browser = connection;
          } finally {
            if (!browser) connection.close();
          }
        }
        const target = await until(async () => mainPage(await jsonEndpoint("list", desktop.port, signal)),
          deadline, "renderer_unavailable", signal);
        page = await Cdp.connect(target.webSocketDebuggerUrl, desktop.port, signal);
        stage = "isolation_unverified";
        await verifySamplePage(page, ids, deadline, signal);
        await page.send("Page.bringToFront");
        stage = "editor_unavailable";
        await until(() => duringNavigation(async () => {
          const result = await page.evaluate(checkEditor, undefined, Math.max(1, deadline - performance.now()));
          if (result === "editor_undo_failed") fail(result);
          return result === true;
        }), deadline, stage, signal);
        sample.editorReadyMs = performance.now() - start;
        stage = "panel_unavailable";
        await until(() => duringNavigation(() => page.evaluate(() => Boolean(document.getElementById("codey-settings-button") && window.__codeySettingsOverlay))),
          performance.now() + options.timeoutMs, stage, signal);
        const panel = await page.evaluate(openPanel, { mode, timeoutMs: options.timeoutMs }, 2 * options.timeoutMs + 1000);
        if (panel.failure) fail(panel.failure);
        sample.panel = panel;
        await until(() => page.evaluate(() => !document.getElementById("codey-settings-overlay-host")),
          performance.now() + options.timeoutMs, stage, signal);
        stage = "trace_missing";
        const { metrics, observers } = await captureReplay(page, signal);
        sample.trace = metrics;
        sample.observerStats = observers;
        stage = "heap_unavailable";
        sample.memory = await measureSwitches(page, ids, options.timeoutMs);
      } finally {
        signal.removeEventListener("abort", interrupt);
        page?.close();
        if (browser) {
          if (page?.seedIds) {
            try { await browser.send("Browser.close", {}, 1000); } catch { /* orderly close can drop WS before the reply */ }
            if (isLive(child)) await once(child, "exit", { signal: AbortSignal.timeout(5000) }).catch(() => {});
          }
          browser.close();
        }
      }
    }, { signal });
  } catch (error) {
    sample.failure = error instanceof BenchFailure && error.message === "cleanup_failed" ? "cleanup_failed"
      : signal.aborted ? "interrupted" : error instanceof BenchFailure ? error.message : stage;
  }
  sample.status = sample.failure ? "failed" : "ok";
  return sample;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const signals = ["SIGINT", "SIGTERM", process.platform === "win32" ? "SIGBREAK" : "SIGHUP"];
  signals.forEach((s) => process.on(s, stop));
  try {
    const options = parseOptions(process.argv.slice(2));
    const samples = [];
    for (let i = 0; i < options.samples && !abort.signal.aborted; i++) {
      for (const mode of options.modes) {
        samples.push(await runSample(options, mode, abort.signal));
        if (abort.signal.aborted) break;
      }
    }
    const summary = summarizeSamples(samples);
    console.log(JSON.stringify({ replayMs, summary, samples }, null, 2));
    process.exitCode = abort.signal.aborted ? 130 : summary.failed ? 1 : 0;
  } catch {
    console.error(JSON.stringify({ error: "invalid_arguments", usage: "bench-renderer [--codey PATH] [--samples N] [--mode cold|preloaded|both] [--timeout-ms MS] [--allow-shared-electron-profile]" }));
    process.exitCode = 2;
  } finally { signals.forEach((s) => process.off(s, stop)); }
}
