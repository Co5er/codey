// Only synthetic loopback traffic. stdout contains aggregate JSON, never router credentials or bodies.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = dirname(dirname(script));
export const protocols = { responses: "openaiResponses", chat: "openaiChatCompletions", anthropic: "anthropicMessages" };
export const counter = "ceil(utf8_json_bytes/4)@1";
export function estimateTokens(bytes) {
  check(Number.isSafeInteger(bytes) && bytes >= 0, "invalid JSON byte count");
  return Math.ceil(bytes / 4);
}
export const callId = "call_fixture_log";
export const ciphertext = "fixture:account-a:opaque-v2";
export const metricNames = ["ttfbMs", "firstContentMs", "terminalMs"];
const paths = { responses: "/responses", chat: "/chat/completions", anthropic: "/messages" };

export function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function parseArgs(args, handoff = false) {
  const options = handoff ? { samples: 1, settleMs: 0, longTokens: 200000, mode: "router" }
    : { samples: 30, longSamples: 30, settleMs: 30000, longTokens: 200000, protocols: Object.keys(protocols) };
  const numberFlags = {
    "--samples": ["samples", 1, 10000], "--settle-ms": ["settleMs", 0, 3600000],
    "--long-tokens": ["longTokens", 150000, 200000], ...(!handoff && {"--long-samples": ["longSamples", 1, 10000]}),
  };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    check(!seen.has(flag), "duplicate benchmark option");
    seen.add(flag);
    if (Object.hasOwn(numberFlags, flag)) {
      const [key, min, max] = numberFlags[flag];
      const raw = args[++i];
      check(/^\d+$/.test(raw) && Number(raw) >= min && Number(raw) <= max, "invalid benchmark number");
      options[key] = Number(raw);
    } else if (flag === "--protocols" && !handoff) {
      const list = (args[++i] ?? "").split(",");
      check(list.every(p => Object.hasOwn(protocols, p)) && new Set(list).size === list.length, "invalid protocol list");
      options.protocols = list;
    } else if (handoff && flag === "--mode") {
      options.mode = args[++i];
      check(["router", "codex"].includes(options.mode), "invalid handoff mode");
    } else if (handoff && flag === "--handoff-v2") {
      options.handoffV2 = true;
    } else if (handoff && flag === "--verify-history-mcp") {
      options.verifyHistoryMcp = true;
      options.handoffV2 = true;
    } else if (handoff && flag === "--codex-bin") {
      options.codexBin = args[++i];
      check(options.codexBin && !options.codexBin.startsWith("-"), "missing Codex binary");
    } else if (!handoff && flag === "--isolated") {
      continue;
    } else if (!handoff && (flag === "--legacy" || !flag.startsWith("-"))) {
      const filter = flag === "--legacy" ? args[++i] : flag;
      check(/^[a-zA-Z0-9_:]+$/.test(filter ?? "") && i === args.length - 1 && seen.size === 1, "invalid legacy filter");
      options.legacy = filter;
    } else {
      throw new Error("unknown benchmark option");
    }
  }
  if (options.codexBin || options.verifyHistoryMcp) {
    check(!seen.has("--mode") || options.mode === "codex", "conflicting driver options");
    options.mode = "codex";
  }
  return options;
}

export function percentile(values, percent) {
  check(values.length && values.every(Number.isFinite) && percent > 0 && percent <= 100, "invalid percentile input");
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * percent / 100) - 1];
}
const distribution = a => ({ p50: percentile(a, 50), p95: percentile(a, 95) });
export function pairedStats(pairs) {
  const result = { samples: pairs.length, direct: {}, gateway: {}, pairedDelta: {} };
  for (const name of metricNames) {
    for (const leg of ["direct", "gateway"]) result[leg][name] = distribution(pairs.map(pair => pair[leg][name]));
    result.pairedDelta[name] = distribution(pairs.map(pair => pair.gateway[name] - pair.direct[name]));
  }
  return result;
}

export async function deadline(promise, ms, reason) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(reason)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function waitForProcessExit(child, ms = 5000) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
  return new Promise(resolveWait => {
    const finish = exited => {
      clearTimeout(timer);
      child.off("close", closed);
      resolveWait(exited);
    };
    const closed = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    child.once("close", closed);
  });
}

async function terminate(child, tree) {
  if (child.exitCode != null || child.signalCode != null || !child.pid) return;
  child.stdin?.end();
  if (await waitForProcessExit(child, 600)) return;
  if (tree && process.platform === "win32") {
    const kill = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    kill.on("error", () => {});
    await waitForProcessExit(kill);
  } else if (tree) {
    try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
  } else { child.kill("SIGKILL"); }
  check(await waitForProcessExit(child), "benchmark child cleanup timed out");
}

export async function withWorkspace(work, { signal: externalSignal } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "codey-benchmark-"));
  const env = { ...process.env, CODEY_APP_STATE_DIR: join(directory, "state"), CODEX_HOME: join(directory, "codex") };
  const children = new Map();
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("benchmark interrupted"));
  const externalStop = () => controller.abort(externalSignal.reason ?? new Error("benchmark interrupted"));
  const cancel = Promise.withResolvers();
  cancel.promise.catch(() => {}); // A signal can arrive while the two directories are being created.
  const abort = () => cancel.reject(controller.signal.reason);
  controller.signal.addEventListener("abort", abort, { once: true });
  if (externalSignal) {
    if (externalSignal.aborted) externalStop();
    else externalSignal.addEventListener("abort", externalStop, { once: true });
  }
  const scope = { directory, env, signal: controller.signal,
    spawn(command, args, options = {}, tree = false) {
      controller.signal.throwIfAborted();
      const child = spawn(command, args, { cwd: directory, env, stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true, detached: tree && process.platform !== "win32", ...options });
      child.stdin?.on("error", () => {});
      child.on("error", () => {});
      children.set(child, tree);
      child.once("close", () => children.delete(child));
      return child;
    },
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let primaryError = null;
  try {
    await Promise.all([mkdir(env.CODEX_HOME), mkdir(env.CODEY_APP_STATE_DIR)]);
    controller.signal.throwIfAborted();
    return await Promise.race([work(scope), cancel.promise]);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    controller.signal.removeEventListener("abort", abort);
    externalSignal?.removeEventListener("abort", externalStop);
    controller.abort();
    let cleanupError = null;
    try {
      const cleanup = await Promise.allSettled([...children].map(([child, tree]) => terminate(child, tree)));
      if (!cleanup.every(item => item.status === "fulfilled")) cleanupError = new Error("could not reap benchmark children");
    } finally {
      try { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (err) { cleanupError ??= err; }
      finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
    }
    if (cleanupError && !primaryError) throw cleanupError;
  }
}

// A single reader per child preserves messages that arrive between commands.
export function childLines(child, observeLine) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return async (prefix, ms = 15000) => deadline((async () => {
    for (;;) {
      const line = await lines.next();
      check(!line.done, "benchmark child exited before reply");
      if (line.value.startsWith(prefix)) return JSON.parse(line.value.slice(prefix.length));
      observeLine?.(line.value);
    }
  })(), ms, "benchmark child reply timed out");
}

export function cargoEnvironment(base = process.env) {
  const env = { ...base, CARGO_PROFILE_RELEASE_LTO: "false", CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16" };
  if (existsSync(join(root, "dist-overlay", "codey-overlay.js"))) {
    env.CODEY_SKIP_OVERLAY_BUILD = "1";
  }
  if (process.platform !== "win32" || spawnSync("cargo", ["--version"], { env, stdio: "ignore", windowsHide: true }).status === 0) {
    return { command: "cargo", env };
  }
  const dir = join(root, ".build-tools", "codey-skill-links-tools-20261004");
  const rustup = join(dir, "rustup");
  const bin = join(rustup, "toolchains", "stable-x86_64-pc-windows-gnu", "bin");
  const native = join(dir, "w64devkit", "bin");
  const command = join(bin, "cargo.exe");
  const dlltool = join(native, "dlltool.exe");
  check(existsSync(command) && existsSync(dlltool), "Cargo toolchain unavailable");
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "Path";
  env[pathKey] = [bin, join(bin, "../lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained"), native, env[pathKey]].join(delimiter);
  Object.assign(env, { CARGO_HOME: join(dir, "cargo"), RUSTUP_HOME: rustup, CARGO_NET_OFFLINE: "true",
    CARGO_ENCODED_RUSTFLAGS: ["-C", "link-self-contained=yes", "-C", "dlltool=" + dlltool].join("\x1f") });
  return { command, env };
}

export function buildProvenance(base = process.env) {
  const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true });
  const { env } = cargoEnvironment(base);
  const rustc = spawnSync("rustc", ["--version"], { cwd: root, env, encoding: "utf8", windowsHide: true });
  return {
    buildProfile: "libtest_release_lto_false_cgu_16",
    gitSha: git.status === 0 ? git.stdout.trim() : null,
    rustcVersion: rustc.status === 0 ? rustc.stdout.trim() : null,
    nodeVersion: process.version,
  };
}

export async function testBinary(scope, legacy) {
  const { command, env } = cargoEnvironment(scope.env);
  const args = ["test", "-p", "codey", "--release", "--lib"];
  args.push(...(legacy ? [legacy, "--", "--ignored", "--nocapture", "--test-threads=1", "--skip", "isolated_router_server"]
    : ["--no-run", "--message-format=json"]));
  const child = scope.spawn(command, args, { cwd: root, env, stdio: legacy ? "inherit" : ["ignore", "pipe", "pipe"] }, true);
  const exited = new Promise(resolveExit => child.once("close", resolveExit));
  let binary;
  const diagnostics = [];
  const stderrChunks = [];
  const stderrDone = legacy ? Promise.resolve() : (async () => {
    for await (const chunk of child.stderr) {
      if (stderrChunks.length < 16) stderrChunks.push(chunk.toString("utf8"));
    }
  })();
  if (!legacy) {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.startsWith("{")) continue;
      const msg = JSON.parse(line);
      if (msg.reason === "compiler-artifact" && msg.target.name === "codey_lib" && msg.profile.test && msg.executable) binary = msg.executable;
      if (msg.reason === "compiler-message" && msg.message?.level === "error" && msg.message?.rendered) {
        if (diagnostics.length < 5) diagnostics.push(msg.message.rendered.trim());
      }
    }
  }
  await stderrDone;
  const code = await exited;
  if (code !== 0) {
    const detail = diagnostics.join("\n") || stderrChunks.join("").trim().slice(-1200);
    throw new Error(detail ? "Cargo benchmark build or test failed:\n" + detail : "Cargo benchmark build or test failed");
  }
  check(legacy || binary && existsSync(binary), "missing Rust test executable");
  return binary;
}

export function routerConfig(routes) {
  const profiles = routes.map(({ id, url, protocol = "responses", ws = false, official = false }) => ({
    id, name: id, baseUrl: url, apiKey: "fixture-key", upstreamProtocol: protocols[protocol],
    supportsRemoteCompaction: true, supportsWebsockets: ws, officialAccount: official,
    ...(official && { officialAccountId: id, officialWebsockets: true }),
  }));
  return { profiles, activeProfileId: profiles[0].id,
    selectedModelsByProvider: Object.fromEntries(routes.map(r => [r.id, [r.model ?? "bench-model"]])),
    modelContextByProvider: Object.fromEntries(routes.map(r => [r.id, { [r.model ?? "bench-model"]: { contextWindowTokens: r.window ?? 1500000 } }])),
  };
}

export async function startRouter(scope, binary, config, port = 0, observeHistory = false) {
  const path = join(scope.directory, "router.json");
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const child = scope.spawn(binary, ["--exact","local_router::latency_bench::isolated_router_server","--ignored","--nocapture"],
    { env: { ...scope.env, CODEY_BENCH_ROUTER_CONFIG: path, CODEY_BENCH_ROUTER_PORT: String(port),
      ...(observeHistory && { CODEY_BENCH_HISTORY_CALLS: "1" }) } });
  const historyCalls = [];
  const next = childLines(child, line => {
    if (observeHistory && line.startsWith("HISTORY_CALL ")) historyCalls.push(JSON.parse(line.slice("HISTORY_CALL ".length)));
  });
  const ready = await next("ROUTER_READY ");
  check(ready.pid === child.pid && new URL(ready.baseUrl).hostname === "127.0.0.1" && ready.token, "invalid gateway identity");
  async function control(op, operation, payload) {
    child.stdin.write(JSON.stringify({ op, operation, payload }) + "\n");
    const reply = await next("ROUTER_CTRL ");
    check(reply.ok, "gateway control rejected");
    return reply.value;
  }
  return { ...ready, control, historyCalls, async stop() {
    await control("stop");
    check(await waitForProcessExit(child) && child.exitCode === 0, "gateway did not exit cleanly");
  } };

}

export function fixtureBody(tokens = 0, sentinel = "Synthetic early error.", model = "bench-model") {
  return { model, stream: true, input: [
    { role: "user", content: sentinel },
    { type: "function_call", name: "read_log", call_id: callId, arguments: '{"file":"example.log"}' },
    { type: "function_call_output", call_id: callId, output: tokens ? " log".repeat(tokens) : "fixture log" },
    { role: "user", content: "Continue from the log." },
  ] };
}

export function countCiphertext(value) {
  return (JSON.stringify(value) ?? "").split(ciphertext).length - 1;
}

export function findSentinel(body) {
  return JSON.stringify(body).match(/CODEY_HANDOFF_SENTINEL_ERR_[A-Za-z0-9_]+/)?.[0] ?? null;
}

const replyCall = "call_fixture_reply";
const messageItem = text => ({ type: "message", id: "msg_fixture", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] });
const responseBody = (output, usage) => ({ id: "resp_fixture", object: "response", created_at: 1, model: "bench-model",
  status: "completed", output, usage });

function responseEvents(output, usage) {
  const response = responseBody(output, usage);
  const first = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }];
  const item = output[0];
  if (item.type === "message") first.push(
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text },
  );
  if (item.type === "function_call") first.push({ type: "response.output_item.added", output_index: 0, item });
  const last = output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
  last.push({ type: "response.completed", response });
  return [first, last];
}

// The mock emits native wire events for each upstream protocol. The reader below observes their semantic equivalents.
export function fixtureEvents(protocol, text, usage, includeCall = true, compact = false, account = "a") {
  const call = { type: "function_call", id: "fc_fixture", call_id: replyCall, name: "read_log", arguments: "{}", status: "completed" };
  const output = compact ? [{ type: "compaction", id: "cmp_fixture", encrypted_content: account === "a" ? ciphertext : "fixture:account-b:opaque-v2" }]
    : [messageItem(text), ...(includeCall ? [call] : [])];
  if (protocol === "responses") return responseEvents(output, usage);
  if (protocol === "chat") {
    const chunk = (delta, finish_reason = null) => ({ id: "chatcmpl_fixture", object: "chat.completion.chunk", model: "bench-model",
      choices: [{ index: 0, delta, finish_reason }] });
    const last = includeCall ? [chunk({ tool_calls: [{ index: 0, id: replyCall, type: "function", function: { name: "read_log", arguments: "{}" } }] })] : [];
    last.push({ ...chunk({}, includeCall ? "tool_calls" : "stop"),
      usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens } });
    return [[chunk({ role: "assistant", content: text })], last];
  }
  check(protocol === "anthropic", "invalid fixture protocol");
  const first = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "bench-model", content: [], usage: { input_tokens: usage.input_tokens, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  ];
  const last = [{ type: "content_block_stop", index: 0 }];
  if (includeCall) last.push(
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: replyCall, name: "read_log", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 1 },
  );
  last.push({ type: "message_delta", delta: { stop_reason: includeCall ? "tool_use" : "end_turn" }, usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" });
  return [first, last];
}

function observeEvent(event, protocol, observation, elapsed) {
  let content, terminal, ids;
  if (protocol === "responses") {
    if (event.type === "response.output_text.delta") content = event.delta;
    if (["response.failed", "response.incomplete", "error"].includes(event.type)) observation.failed = true;
    terminal = event.type === "response.completed" && event.response?.status === "completed";
    if (terminal) {
      ids = event.response.output?.filter(item => item.type === "function_call").map(item => item.call_id);
      observation.response = event.response;
      observation.terminalReason = event.response.status;
    }
    if (event.type === "response.output_item.done" && event.item?.type === "function_call") ids = [event.item.call_id];
  } else if (protocol === "chat") {
    const choice = event.choices?.[0];
    content = choice?.delta?.content;
    ids = choice?.delta?.tool_calls?.map(call => call.id).filter(Boolean);
    terminal = Boolean(choice?.finish_reason);
    if (terminal) observation.terminalReason = choice.finish_reason;
  } else {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") content = event.delta.text;
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") ids = [event.content_block.id];
    if (event.type === "message_delta") observation.terminalReason = event.delta.stop_reason;
    terminal = event.type === "message_stop";
  }
  if (content) {
    observation.firstContentMs ??= elapsed();
    observation.text += content;
  }
  for (const id of ids ?? []) if (!observation.ids.includes(id)) observation.ids.push(id);
  if (terminal) observation.terminalMs ??= elapsed();
}

export async function measureStream(url, body, { protocol = "responses", headers = {}, cancel = false, signal } = {}) {
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const res = await fetch(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers }, signal: combined });
  const result = { status: res.status, ttfbMs: elapsed(), text: "", ids: [], failed: false };
  if (!res.ok) { await res.body.cancel(); return result; }
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const data = buffer.slice(0, match.index).split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n");
        buffer = buffer.slice(match.index + match[0].length);
        if (!data || data === "[DONE]") continue;
        observeEvent(JSON.parse(data), protocol, result, elapsed);
        if (cancel && result.firstContentMs != null) {
          controller.abort();
          result.cancelled = true;
          return result;
        }
      }
    }
  } catch (error) {
    if (result.cancelled && controller.signal.aborted && error.name === "AbortError") return result;
    // A non-terminal upstream may cause the gateway to close the chunked HTTP body.
    if (error.cause?.code !== "UND_ERR_SOCKET" || result.firstContentMs == null) throw error;
    result.transportClosed = true;
  }
  return result;
}

// Minimal server frames for the loopback fixture. Node supplies the standards-compliant WebSocket client.
function websocketPeer(socket, handle, head) {
  let buffer = Buffer.alloc(0);
  function send(payload, opcode = 1) {
    const data = Buffer.from(payload);
    const header = Buffer.alloc(data.length < 126 ? 2 : data.length <= 65535 ? 4 : 10);
    header[0] = 0x80 | opcode;
    header[1] = header.length === 2 ? data.length : header.length === 4 ? 126 : 127;
    if (header.length === 4) header.writeUInt16BE(data.length, 2);
    if (header.length === 10) header.writeBigUInt64BE(BigInt(data.length), 2);
    socket.write(Buffer.concat([header, data]));
  }
  function read(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const code = buffer[0] & 15;
      let length = buffer[1] & 127;
      const offset = length === 127 ? 10 : length === 126 ? 4 : 2;
      if (buffer.length < offset + 4) return;
      if (length === 126) length = buffer.readUInt16BE(2);
      if (length === 127) length = Number(buffer.readBigUInt64BE(2));
      if (!(buffer[0] & 128) || !(buffer[1] & 128) || length > 8_000_000) return socket.destroy();
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const data = buffer.subarray(offset + 4, offset + 4 + length);
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + 4 + length);
      if (code === 8) { send(data, 8); return socket.end(); }
      if (code === 9) send(data, 10);
      if (code === 1) {
        try { handle(data, value => send(JSON.stringify(value))); } catch { return socket.destroy(); }
      }
    }
  }
  socket.on("error", () => {});
  socket.on("data", read);
  if (head.length) read(head);
}

export async function wsRequest(endpoint, body, thread) {
  const headers = endpoint.token ? { authorization: "Bearer " + endpoint.token } : {};
  if (thread) headers["thread-id"] = thread;
  const ws = new WebSocket(endpoint.baseUrl.replace(/^http:/, "ws:") + "/responses", { headers });
  try {
    return await deadline(new Promise((accept, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({ ...body, type: "response.create" }));
      ws.onerror = ws.onclose = () => reject(new Error("fixture WebSocket closed"));
      ws.onmessage = ({ data }) => {
        const event = JSON.parse(data);
        if (["response.completed","response.failed","error"].includes(event.type)) accept(event);
      };
    }), 10000, "fixture WebSocket timed out");
  } finally { ws.close(); }
}

export function historyShape(body, protocol) {
  if (protocol === "responses") {
    const input = Array.isArray(body.input) ? body.input : [];
    return { call: input.find(x => x.type === "function_call")?.call_id,
      outputId: input.find(x => x.type === "function_call_output")?.call_id,
      output: input.find(x => x.type === "function_call_output")?.output };
  }
  const messages = body.messages ?? [];
  if (protocol === "chat") {
    const result = messages.find(x => x.role === "tool");
    return { call: messages.flatMap(x => x.tool_calls ?? [])[0]?.id, outputId: result?.tool_call_id, output: result?.content };
  }
  const blocks = messages.flatMap(x => Array.isArray(x.content) ? x.content : []);
  const result = blocks.find(x => x.type === "tool_result");
  return { call: blocks.find(x => x.type === "tool_use")?.id, outputId: result?.tool_use_id,
    output: Array.isArray(result?.content) ? result.content.map(x => x.text).join("") : result?.content };
}

export function historyHandoff(input) {
  const text = input.filter(item => item.role === "user").flatMap(item => item.content)
    .map(part => typeof part === "string" ? part : part?.text)
    .find(text => text?.startsWith("Codey portable handoff v2\n"));
  const handle = text?.match(/^handoff_handle=(v1\.[\w-]+\.[\w-]+)$/m)?.[1];
  const index = text?.match(/^(t[1-9]\d*) user: ([^\r\n]+)$/m);
  check(handle && index?.[2].trim(), "missing signed V2 summary or earlier user-turn index preview");
  return { text, handle, indexedTurn: index[1], indexPreview: index[2] };
}

function matchesIndexPreview(row, indexPreview) {
  if (typeof row?.summary_preview !== "string") return false;
  const normalize = text => text.trim().replace(/\s+/gu, " ");
  const listed = normalize(row.summary_preview);
  const indexed = normalize(indexPreview);
  if (listed.startsWith(indexed)) return true;
  // An index row may append a file list after its 96-byte user excerpt.
  const files = indexed.match(/^(.+) \[([^\]]+)\]$/u);
  return files && (Buffer.byteLength(indexed) > 96 || files[2].split(", ").every(path => row.file_paths?.includes(path))) &&
    listed.startsWith(files[1]);
}

// Codex serializes MCP text blocks into the model's function_call_output.
function mcpOutput(input, callId, field) {
  const item = input.find(i => i.type === "function_call_output" && i.call_id === callId);
  function unpack(value) {
    if (typeof value === "string") {
      try { return unpack(JSON.parse(value.split("\nOutput:\n").at(-1))); }
      catch { return undefined; }
    }
    if (!value || typeof value !== "object") return undefined;
    if (Object.hasOwn(value, field)) return value;
    for (const part of Object.values(value)) {
      const data = unpack(part);
      if (data) return data;
    }
  }
  const data = unpack(item?.output);
  check(data, "missing MCP " + field + " in the model output for " + callId);
  return data;
}

// The target only receives the model request. In particular it has no fixture answer or rollout access.
export function historyRecallItem(body, step) {
  const { handle, indexedTurn, indexPreview } = historyHandoff(body.input);
  function toolCall(tool, args, id) {
    const namespace = "mcp__codey_history";
    const tools = [...(body.tools ?? []), ...body.input.filter(i => i.type === "additional_tools").flatMap(i => i.tools)];
    const grouped = tools.some(t => t.name === namespace && t.tools?.some(f => f.name === tool));
    const name = grouped ? tool : namespace + "__" + tool;
    check(grouped || tools.some(t => t.name === name), "Codex did not advertise " + tool);
    return { type: "function_call", id: "fc_" + id, call_id: id, name, ...(grouped && { namespace }),
      arguments: JSON.stringify(args), status: "completed" };
  }
  if (step === 0) return toolCall("list_turns", { handoff_handle: handle }, "history_list");
  const { turns } = mcpOutput(body.input, "history_list", "turns");
  const userIndex = turns.findIndex(row => row.turn_label === indexedTurn && row.role === "user");
  check(matchesIndexPreview(turns[userIndex], indexPreview),
    "list_turns did not match the V2 index preview for " + indexedTurn);
  const reply = turns[userIndex + 1];
  check(reply?.role === "assistant" && typeof reply.turn_id === "string",
    "list_turns did not return the assistant reply immediately after " + indexedTurn);
  if (step === 1) return toolCall("read_turn", { handoff_handle: handle, turn_id: reply.turn_id }, "history_read");
  check(step === 2, "unexpected extra recall request at B");
  const read = mcpOutput(body.input, "history_read", "chunk");
  check(read.turn_id === reply.turn_id && read.role === "assistant" && read.complete && read.char_offset === 0 &&
    read.chunk_bytes === Buffer.byteLength(read.chunk) &&
    read.chunk_sha256 === createHash("sha256").update(read.chunk).digest("hex"), "invalid read_turn result for " + indexedTurn);
  const answer = findSentinel(read.chunk);
  check(answer, "read_turn did not recover a verbatim error");
  return messageItem(answer);
}

async function mockServer(account) {
  let settings = {}, records = [], capture = false, wire = null, closedEarly = 0, upgrades = 0;
  const sockets = new Set();
  function respond(raw, protocol, transport, headers, compactEndpoint = false) {
    const body = JSON.parse(raw);
    const found = findSentinel(body);
    const leaks = countCiphertext(body);
    const shape = historyShape(body, protocol);
    const compact = compactEndpoint || body.input?.at?.(-1)?.type === "compaction_trigger";
    const input = estimateTokens(raw.length);
    const usage = { input_tokens: input, output_tokens: 4, total_tokens: input + 4 };
    const expectedAccount = settings.officialAccount;
    const wrongAccount = expectedAccount && (headers["chatgpt-account-id"] !== expectedAccount ||
      headers.authorization !== "Bearer fixture-" + expectedAccount);
    let status = wrongAccount ? 401 : settings.deny ? 429 : account === "b" && leaks ? 400 : 200;
    const text = !settings.handoff ? "fixture reply" : settings.probe ? (found ?? "No exact error available.") : settings.nextReply ?? "History recorded.";
    delete settings.nextReply;
    let groups, recallError;
    if (settings.historyRecall && status === 200) {
      try { groups = responseEvents([historyRecallItem(body, records.length)], usage); }
      catch (e) { status = 400; recallError = e.message; }
    } else {
      groups = fixtureEvents(protocol, text, usage, !settings.handoff, compact, account);
    }
    const error = { code: wrongAccount ? "invalid_fixture_account" : status === 429 ? "insufficient_quota" : "invalid_encrypted_content",
      message: recallError ?? "synthetic account refusal" };
    if (capture) { wire = raw.toString("utf8"); capture = false; }
    records.push({ bytes: raw.length, transport, protocol, status, ciphertext: leaks, sentinel: found, compact,
      ...(recallError && { recallError }),
      inputCall: shape.call, outputCall: shape.outputId, outputBytes: typeof shape.output === "string" ? Buffer.byteLength(shape.output) : 0,
      outputDigest: typeof shape.output === "string" ? createHash("sha256").update(shape.output).digest("hex") : null,
      digest: createHash("sha256").update(raw).digest("hex"), simulatedUsage: status === 200 ? usage : null });
    return { body, groups, status, error };
  }
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      const compactEndpoint = path.endsWith("/responses/compact");
      const protocol = compactEndpoint ? "responses" : Object.keys(paths).find(p => path.endsWith(paths[p]));
      if (!protocol || req.method !== "POST") { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { body, groups, status, error } = respond(Buffer.concat(chunks), protocol, "http", req.headers, compactEndpoint);
      if (status !== 200 || body.stream !== true) {
        let result = status === 200 ? groups[1].at(-1).response : { error };
        if (status === 200 && compactEndpoint) {
          result = { object: "response.compaction", id: "cmp_fixture", created_at: 1, output: result.output, usage: result.usage };
        }
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      res.on("close", () => { if (!res.writableEnded) closedEarly++; });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      const emit = events => {
        for (const e of events) res.write((e.type ? "event: " + e.type + "\n" : "") + "data: " + JSON.stringify(e) + "\n\n");
      };
      await sleep(2);
      if (res.destroyed) return;
      emit(groups[0]);
      if (settings.behavior === "cancel") {
        // An active stream keeps producing increments until a downstream write observes the disconnect.
        while (!res.destroyed && settings.behavior === "cancel") {
          await sleep(15);
          if (!res.destroyed) emit([groups[0].at(-1)]);
        }
        if (!res.destroyed) res.end();
        return;
      }
      if (settings.behavior !== "truncate") {
        await sleep(2);
        if (res.destroyed) return;
        emit(groups[1]);
        if (protocol === "chat") res.write("data: [DONE]\n\n");
      }
      res.end();
    } catch { res.destroy(); }
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("connect", (_req, socket) => socket.destroy());
  server.on("upgrade", (req, socket, head) => {
    upgrades++;
    if (settings.denyWs) { socket.end("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return; }
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    websocketPeer(socket, (raw, send) => {
      const { groups, status, error } = respond(raw, "responses", "ws", req.headers);
      if (status !== 200) send({ type: "error", status, error });
      else for (const group of groups) for (const event of group) send(event);
    }, head);
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  console.log("MOCK_READY " + JSON.stringify({ pid: process.pid, baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" }));
  try {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const { op, value } = JSON.parse(line);
      let reply = null;
      if (op === "configure") settings = { ...settings, ...value };
      else if (op === "reset") { records = []; closedEarly = 0; upgrades = 0; }
      else if (op === "capture") { capture = true; wire = null; }
      else if (op === "wire") { reply = wire; wire = null; }
      else if (op === "stats") reply = { records, closedEarly, upgrades };
      else if (op !== "stop") throw new Error("unknown mock command");
      console.log("MOCK_CTRL " + JSON.stringify(reply));
      if (op === "stop") break;
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(ok => server.close(ok));
  }
}

export async function startMock(scope, account = "a") {
  const child = scope.spawn(process.execPath, [script, "--mock-child", account]);
  const next = childLines(child);
  const ready = await next("MOCK_READY ");
  check(child.pid === ready.pid, "invalid mock identity");
  async function command(op, value) {
    child.stdin.write(JSON.stringify({ op, value }) + "\n");
    return next("MOCK_CTRL ");
  }
  return { ...ready, command, async stop() {
    await command("stop");
    child.stdin.end();
    check(await waitForProcessExit(child), "mock did not exit");
  } };
}

export function parsePidSample(line, platform = process.platform, t = performance.now()) {
  if (platform === "win32") {
    const fields = line.trim().split(/\s+/);
    check((fields.length === 3 || fields.length === 4) && fields.every(s => /^\d+(?:\.\d+)?$/.test(s)), "invalid Windows process counters");
    const nums = fields.map(Number);
    check(nums.every(Number.isFinite), "nonfinite Windows counters");
    const [ws, priv, cpuMs, peakWs] = nums;
    const result = { workingSetMiB: ws / 1048576, privateMiB: priv / 1048576, cpuMs, t };
    if (peakWs !== undefined) result.peakWorkingSetMiB = peakWs / 1048576;
    return result;
  }
  const match = /^(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2}(?:\.\d+)?)$/.exec(line.trim());
  check(match, "invalid ps RSS or CPU time");
  const [, kib, days = 0, hours = 0, minutes, seconds] = match;
  const result = { rssMiB: Number(kib) / 1024, cpuMs: ((Number(days)*24 + Number(hours))*3600 + Number(minutes)*60 + Number(seconds))*1000, t };
  check(Object.values(result).every(Number.isFinite), "nonfinite ps counters");
  return result;
}

function cpuPercent(start, end) {
  if (!Number.isFinite(start?.t) || !Number.isFinite(end?.t) || end.t <= start.t) return null;
  const deltaCpu = Math.max(0, end.cpuMs - start.cpuMs);
  return (deltaCpu / (end.t - start.t)) * 100;
}

export function resourceSummary(idleStart, loadOrIdleEnd, settledOrLoad, maybeSettled) {
  const hasIdleWindow = maybeSettled !== undefined;
  const idle = hasIdleWindow ? loadOrIdleEnd : idleStart;
  const load = hasIdleWindow ? settledOrLoad : loadOrIdleEnd;
  const settled = hasIdleWindow ? maybeSettled : settledOrLoad;
  check(load.length > 0, "no load samples");
  const memoryKeys = Object.keys(idle).filter(k => k !== "cpuMs" && k !== "t");
  const allRows = [...(hasIdleWindow ? [idleStart] : []), idle, ...load, settled];
  for (const key of [...memoryKeys, "cpuMs"]) {
    check(allRows.every(row => Number.isFinite(row[key]) && row[key] >= 0), "invalid sampled counters");
  }
  const peak = {};
  for (const key of memoryKeys) {
    peak[key] = load.reduce((max, row) => Math.max(max, row[key]), 0);
  }
  const loadFirst = load[0];
  const loadLast = load.at(-1);
  let peakIntervalCpuPct = null;
  const intervalSeries = [idle, ...load];
  for (let i = 1; i < intervalSeries.length; i++) {
    const pct = cpuPercent(intervalSeries[i - 1], intervalSeries[i]);
    if (pct !== null) peakIntervalCpuPct = peakIntervalCpuPct === null ? pct : Math.max(peakIntervalCpuPct, pct);
  }
  const stripT = row => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "t"));
  return {
    idle: { ...stripT(idle), cpuPct: hasIdleWindow ? cpuPercent(idleStart, idle) : null },
    peak: {
      ...peak,
      loadCpuDeltaMs: Math.max(0, loadLast.cpuMs - idle.cpuMs),
      loadAvgCpuPct: cpuPercent(idle, loadLast) ?? cpuPercent(loadFirst, loadLast),
      peakIntervalCpuPct,
    },
    settled: { ...stripT(settled), cpuPct: cpuPercent(loadLast, settled) },
    loadSamples: load.length,
  };
}

function windowsPowerShell() {
  if (spawnSync("pwsh.exe", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0) return "pwsh.exe";
  const inbox = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (existsSync(inbox)) return inbox;
  throw new Error("Windows PowerShell unavailable for PID resource sampling");
}

export function pidSampler(scope, pid) {
  check(Number.isSafeInteger(pid) && pid > 0, "invalid gateway PID");
  if (process.platform === "win32") {
    // One hidden .NET process for the entire run. Both memory counters are instantaneous; PeakWorkingSet64 captures sub-interval spikes.
    const shell = windowsPowerShell();
    const ps = "$ErrorActionPreference='Stop'; $ci=[Globalization.CultureInfo]::InvariantCulture; " +
      "$p=[Diagnostics.Process]::GetProcessById(" + pid + "); while ($null -ne [Console]::ReadLine()) { " +
      "$p.Refresh(); [Console]::WriteLine(('{0} {1} {2} {3}' -f $p.WorkingSet64,$p.PrivateMemorySize64,$p.TotalProcessorTime.TotalMilliseconds.ToString($ci),$p.PeakWorkingSet64)) }";
    const child = scope.spawn(shell, ["-NoLogo","-NoProfile","-NonInteractive","-Command",ps]);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return async () => {
      child.stdin.write("sample\n");
      const line = await deadline(lines.next(), 7000, "Windows process sampler timed out");
      check(!line.done, "Windows process sampler exited");
      return parsePidSample(line.value, "win32", performance.now());
    };
  }
  return async () => {
    const child = scope.spawn("ps", ["-p", String(pid), "-o", "rss=", "-o", "time="], { env: { ...scope.env, LC_ALL: "C" } });
    let output = "";
    for await (const chunk of child.stdout) output += chunk;
    return parsePidSample(output, process.platform, performance.now());
  };
}

function validReply(observation, protocol = "responses") {
  const expectedReason = { responses: "completed", chat: "tool_calls", anthropic: "tool_use" }[protocol];
  check(observation.status === 200 && !observation.failed && observation.text === "fixture reply" &&
    observation.ids.length === 1 && observation.ids[0] === replyCall && observation.terminalReason === expectedReason &&
    metricNames.every(k => Number.isFinite(observation[k])),
  "inconsistent stream content, tool ID or terminal");
}

async function measureCase(scope, mock, gateway, protocol, tokens, samples, shortCase) {
  const body = fixtureBody(0, undefined, protocol + "/bench-model");
  if (tokens) {
    // Account for both protocol envelopes so the full JSON on each leg is within the requested range.
    const tool = body.input[2];
    const gatewayEnvelope = shortCase.payloadBytes - tool.output.length;
    const upstreamEnvelope = shortCase.upstreamBytes - tool.output.length;
    const minBytes = 600000 - Math.min(gatewayEnvelope, upstreamEnvelope);
    const maxBytes = 800000 - Math.max(gatewayEnvelope, upstreamEnvelope);
    const bytes = Math.max(minBytes, Math.min(maxBytes, tokens * 4 - gatewayEnvelope));
    tool.output = " log".repeat(Math.ceil(bytes / 4)).slice(0, bytes);
  }
  const gatewayBody = JSON.stringify(body);
  const gatewayUrl = gateway.baseUrl + "/responses";
  const headers = { authorization: "Bearer " + gateway.token };
  // Warm each leg and capture the actual translated bytes. Both timings start with a pre-encoded body.
  await mock.command("capture");
  const routed = () => measureStream(gatewayUrl, gatewayBody, { headers, signal: scope.signal });
  validReply(await routed());
  const wire = await mock.command("wire");
  check(typeof wire === "string", "missing upstream wire body");
  const direct = () => measureStream(mock.baseUrl + paths[protocol], wire, { protocol, signal: scope.signal });
  validReply(await direct(), protocol);
  await mock.command("reset");
  const pairs = [];
  for (let i = 0; i < samples; i++) {
    const pair = {};
    for (const leg of i % 2 ? ["gateway","direct"] : ["direct","gateway"]) {
      pair[leg] = await (leg === "direct" ? direct() : routed());
      validReply(pair[leg], leg === "direct" ? protocol : "responses");
    }
    pairs.push(pair);
  }
  const { records } = await mock.command("stats");
  const digest = createHash("sha256").update(wire).digest("hex");
  const outputDigest = createHash("sha256").update(body.input[2].output).digest("hex");
  check(records.length === samples*2 && records.every(r => r.digest === digest && r.inputCall === callId &&
    r.outputCall === callId && r.outputDigest === outputDigest), "upstream request history mismatch");
  const bytes = Buffer.byteLength(gatewayBody);
  const upstreamBytes = Buffer.byteLength(wire);
  if (tokens) check([bytes, upstreamBytes].every(n => n >= 600000 && n <= 800000), "long request size outside benchmark range");
  return { protocol, context: tokens ? "long" : "short", payloadBytes: bytes, upstreamBytes,
    estimatedTokens: estimateTokens(bytes), counter, ...pairedStats(pairs) };
}

export async function measureHttpRawStream(url, body, headers = {}, protocol = "responses") {
  const target = new URL(url);
  const payload = Buffer.from(body, "utf8");
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  return deadline(new Promise((accept, reject) => {
    const req = httpRequest({
      hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: "POST",
      headers: { "content-type": "application/json", "content-length": payload.length, connection: "close", ...headers },
    }, res => {
      const result = { status: res.statusCode ?? 0, ttfbMs: elapsed(), text: "", ids: [], failed: false,
        complete: false, aborted: false, transportError: null };
      const decoder = new TextDecoder();
      let buffer = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        result.complete = res.complete;
        result.aborted = res.aborted;
        result.signal = result.failed ? "failure_event"
          : (!res.complete || res.aborted || result.transportError) ? "chunked_abort" : "clean_eof";
        accept(result);
      };
      res.on("data", chunk => {
        buffer += decoder.decode(chunk, { stream: true });
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const data = buffer.slice(0, match.index).split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n");
          buffer = buffer.slice(match.index + match[0].length);
          if (!data || data === "[DONE]") continue;
          try { observeEvent(JSON.parse(data), protocol, result, elapsed); } catch { /* truncated trailing frame */ }
        }
      });
      res.on("aborted", () => { result.aborted = true; });
      res.on("error", err => { result.transportError = err.code ?? err.message; finish(); });
      res.on("close", finish);
      res.on("end", finish);
    });
    req.on("error", reject);
    req.end(payload);
  }), 15000, "raw HTTP stream timed out");
}

async function cancelViaRst(url, body, headers) {
  const target = new URL(url);
  const payload = Buffer.from(body, "utf8");
  return deadline(new Promise((accept, reject) => {
    const socket = netConnect({ host: target.hostname, port: Number(target.port) });
    let buf = "";
    let done = false;
    socket.on("error", err => { if (!done) { done = true; reject(err); } });
    socket.on("connect", () => {
      const head = [
        `POST ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        "Content-Type: application/json",
        `Content-Length: ${payload.length}`,
        "Connection: close",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "", "",
      ].join("\r\n");
      socket.write(Buffer.concat([Buffer.from(head, "utf8"), payload]));
    });
    socket.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (!done && buf.includes("fixture reply")) {
        done = true;
        socket.resetAndDestroy();
        accept();
      }
    });
    socket.on("close", () => { if (!done) { done = true; reject(new Error("RST socket closed before first delta")); } });
  }), 15000, "RST cancel fixture timed out");
}

async function waitDisconnect(mock, windowMs, signal) {
  const start = performance.now();
  const until = start + windowMs;
  do {
    if ((await mock.command("stats")).closedEarly > 0) {
      return { upstreamObservedDisconnect: true, upstreamDisconnectMs: performance.now() - start };
    }
    await sleep(20, undefined, { signal });
  } while (performance.now() < until);
  return { upstreamObservedDisconnect: false, upstreamDisconnectMs: null };
}

async function transportChecks(scope, mock, gateway, hasChat) {
  const validWs = event => event.type === "response.completed" && event.response?.status === "completed" &&
    event.response.output.some(item => item.type === "message" && item.content.some(part => part.text === "fixture reply")) &&
    event.response.output.some(item => item.type === "function_call" && item.call_id === replyCall);
  const body = fixtureBody(0, undefined, "ws/bench-model");
  await mock.command("reset");
  const ws = await wsRequest(gateway, body);
  let stats = await mock.command("stats");
  check(validWs(ws) && stats.records.at(-1)?.transport === "ws", "upstream WebSocket reply mismatch");
  await mock.command("configure", { denyWs: true });
  await mock.command("reset");
  const fallback = await wsRequest(gateway, { ...body, model: "downgrade/bench-model" });
  stats = await mock.command("stats");
  check(validWs(fallback) && stats.upgrades > 0 && stats.records.some(r => r.transport === "http"),
    "WebSocket to HTTP downgrade was not exercised");
  const url = gateway.baseUrl + "/responses";
  const headers = { authorization: "Bearer " + gateway.token };
  const cancelObservationMs = 5000;
  // 1) Normal HTTP client abort (FIN): observe whether gateway propagates disconnect upstream.
  await mock.command("reset");
  await mock.command("configure", { behavior: "cancel" });
  const stopped = await measureStream(url, JSON.stringify(body), { headers, cancel: true, signal: scope.signal });
  check(stopped.cancelled && stopped.text === "fixture reply" && stopped.terminalMs == null, "client cancellation was not observed");
  const finCancel = await waitDisconnect(mock, cancelObservationMs, scope.signal);
  // Stop any lingering upstream cancel stream cleanly before running the RST control group.
  await mock.command("configure", { behavior: null });
  await sleep(40, undefined, { signal: scope.signal });
  // 2) TCP RST control group (resetAndDestroy) to isolate OS FIN buffering from gateway cancellation.
  await mock.command("reset");
  await mock.command("configure", { behavior: "cancel" });
  await cancelViaRst(url, JSON.stringify(body), headers);
  const rstCancel = await waitDisconnect(mock, cancelObservationMs, scope.signal);
  await mock.command("configure", { behavior: null });
  // 3) Transport-aware non-terminal truncation checks via node:http (native passthrough + converted route).
  await mock.command("reset");
  await mock.command("configure", { behavior: "truncate" });
  const nativeTrunc = await measureHttpRawStream(url, JSON.stringify(body), headers);
  check(nativeTrunc.text === "fixture reply" && nativeTrunc.terminalMs == null, "truncated native stream content or terminal mismatch");
  const nonTerminal = {
    responses: { signal: nativeTrunc.signal, complete: nativeTrunc.complete, aborted: nativeTrunc.aborted, failedEvent: nativeTrunc.failed },
  };
  if (hasChat) {
    const chatBody = fixtureBody(0, undefined, "chat/bench-model");
    const chatTrunc = await measureHttpRawStream(url, JSON.stringify(chatBody), headers);
    check(chatTrunc.text === "fixture reply" && chatTrunc.terminalMs == null, "truncated chat stream content or terminal mismatch");
    nonTerminal.chat = { signal: chatTrunc.signal, complete: chatTrunc.complete, aborted: chatTrunc.aborted, failedEvent: chatTrunc.failed };
  }
  const knownGatewayIssue = !finCancel.upstreamObservedDisconnect && rstCancel.upstreamObservedDisconnect
    ? "http_fin_cancel_not_propagated_upstream_on_platform" : null;
  return {
    upstreamWebSocket: true, websocketToHttp: true, clientCancelled: true,
    cancellation: {
      observationWindowMs: cancelObservationMs,
      fin: { clientClose: "fin", ...finCancel },
      rstControl: { clientClose: "rst", ...rstCancel },
      knownGatewayIssue,
    },
    nonTerminal,
  };
}

export async function runIsolated(scope, options) {
  const binary = await testBinary(scope, options.legacy);
  if (options.legacy) return;
  const provenance = buildProvenance(scope.env);
  const mock = await startMock(scope);
  const routes = options.protocols.map(protocol => ({ id: protocol, url: mock.baseUrl, protocol }));
  routes.push(...["ws","downgrade"].map(id => ({ id, url: mock.baseUrl, ws: true })));
  const gateway = await startRouter(scope, binary, routerConfig(routes));
  const sample = pidSampler(scope, gateway.pid);
  const idleStart = await sample();
  const idleWindowMs = 500;
  await sleep(idleWindowMs, undefined, { signal: scope.signal });
  const idleEnd = await sample();
  const load = [], cases = [];
  let running = true;
  const monitor = (async () => {
    while (running) { load.push(await sample()); await sleep(20); }
  })();
  monitor.catch(() => {}); // Join in finally even if a request fails first.
  let checks;
  try {
    for (const protocol of options.protocols) {
      const shortCase = await measureCase(scope, mock, gateway, protocol, 0, options.samples);
      cases.push(shortCase, await measureCase(scope, mock, gateway, protocol, options.longTokens, options.longSamples, shortCase));
    }
    checks = await transportChecks(scope, mock, gateway, options.protocols.includes("chat"));
  } finally { running = false; await monitor; }
  load.push(await sample());
  await sleep(options.settleMs, undefined, { signal: scope.signal });
  const resources = resourceSummary(idleStart, idleEnd, load, await sample());
  await gateway.stop();
  await mock.stop();
  return { driver: "router_protocol", nativeVerified: false, ...provenance, platform: process.platform,
    gatewayPid: gateway.pid, upstreamPid: mock.pid, driverPid: process.pid,
    idleWindowMs, settleMs: options.settleMs, samplingDelayMs: 20, resources, cases, checks };
}

export function isMain(url) {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(url); }
}
if (isMain(import.meta.url)) {
  try {
    if (process.argv[2] === "--mock-child") {
      check(process.argv.length === 4 && ["a", "b"].includes(process.argv[3]), "invalid mock account");
      await mockServer(process.argv[3]);
    }
    else {
      const options = parseArgs(process.argv.slice(2));
      const report = await withWorkspace(scope => runIsolated(scope, options));
      if (report) console.log(JSON.stringify(report));
    }
  } catch (e) {
    // Messages from platform errors may include argv, executable paths or the temporary home.
    console.error(e.constructor === Error && !e.code && !e.cause ? e.message : "benchmark process or transport failed");
    process.exitCode = 1;
  }
}
