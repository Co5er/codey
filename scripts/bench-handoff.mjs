// Replays the existing prepare -> V2 compact -> status -> confirm flow with two loopback accounts.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  buildProvenance, check, childLines, counter, countCiphertext, deadline, estimateTokens, fixtureBody, historyHandoff, isMain, parseArgs,
  routerConfig, startMock, startRouter, testBinary, waitForProcessExit, withWorkspace, wsRequest,
} from "./bench-backend.mjs";

export const parseHandoffArgs = args => parseArgs(args, true);
export const matrix = ["short","long","compacted"].flatMap(history =>
  ["continuous","restarted"].map(processState => ({ history, processState })));
export const controls = ["cleared_mapping","smaller_target_window","official_same_model"].map(control =>
  ({ history: "compacted", processState: "continuous", control }));
const prompt = "Return the exact early synthetic error, including its suffix.";
const trigger = { type: "compaction_trigger" };
const declaration = { type: "additional_tools", role: "developer", tools: [
  { type: "function", name: "codey_bench_read_log", description: "Read a fixture log.",
    parameters: { type: "object", properties: {}, additionalProperties: false }, strict: false },
] };
const textOf = response => (response?.output ?? []).filter(i => i.type === "message").flatMap(i => i.content)
  .filter(p => p.type === "output_text").map(p => p.text).join("");

function fixtureHost(handoffV2) {
  if (!handoffV2) return [declaration];
  const block = (line, bytes) => line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
  const namespaces = ["fixture_workspace", "fixture_history"].map(name => ({
    type: "additional_tools", role: "developer", tools: [{
      type: "namespace", name, description: "Benchmark session tools.", tools: Array.from({ length: 8 }, (_, i) => ({
        ...declaration.tools[0], name: "read_log_" + i,
        description: block("Read the requested fixture log and return its matching records. ", 2560),
      })),
    }],
  }));
  const message = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
  return [...namespaces,
    message("developer", "<skills_instructions>\n" + block("Use the log reader for fixture records.\n", 16 * 1024) + "\n</skills_instructions>"),
    message("user", "# AGENTS.md instructions\n<INSTRUCTIONS>\n" + block("Preserve the order of log entries.\n", 10 * 1024) + "\n</INSTRUCTIONS>"),
  ];
}

function hasFixtureHost(input, host) {
  return host.every(expected => input.some(item => item.type === expected.type && item.role === expected.role &&
    (expected.type === "additional_tools"
      ? expected.tools.every(tool => item.tools?.some(actual => isDeepStrictEqual(actual, tool)))
      : item.content?.some?.(part => part.text === expected.content[0].text))));
}

export function cellResult({ cell, a, b, reportedUsage, last, sentinel, ticketState, confirmRejected, inconsistent = false, driver, required }) {
  const first = b.records[0];
  const leaks = b.records.reduce((sum, row) => sum + row.ciphertext, 0);
  const matched = !inconsistent && last.ok && last.text === sentinel;
  const visibleAtB = b.records.some(r => r.sentinel === sentinel);
  const sourceDenied = a.records.some(row => row.status === 429);
  const targetDenied = b.records.some(row => row.status === 400 && row.ciphertext > 0);
  const outcome = inconsistent ? "ticket_inconsistent" : !last.ok ? "blocked" : matched ? "recovered" : "sentinel_missing";
  const failureReason = inconsistent ? "ticket_inconsistent" : last.ok ? (matched ? null : "verbatim_mismatch")
    : sourceDenied && !first ? "source_429" : targetDenied ? "target_rejected_source_ciphertext" : "handoff_failed";
  return { ...cell, driver, required, outcome, failureReason, gatewayStatus: last.status ?? null, ticketState, confirmRejected,
    afterSwitchRequestsA: a.records.length, afterSwitchRequestsB: b.records.length, afterSwitchStatusesA: a.records.map(r => r.status),
    afterSwitchStatusesB: b.records.map(r => r.status), firstRequestBytesB: first?.bytes ?? null,
    firstRequestEstimatedTokensB: first ? estimateTokens(first.bytes) : null, counter,
    simulatedUsage: { a: a.records.map(r => r.simulatedUsage), b: b.records.map(r => r.simulatedUsage) }, reportedUsage,
    sentinelObservedAtB: visibleAtB, sentinelRecoverable: visibleAtB, verbatimMatched: matched,
    leakedSourceCiphertextCount: leaks };
}

async function post(router, thread, model, input, ws = false, compactEndpoint = false) {
  const body = { model, input, stream: ws };
  if (ws) {
    const event = await wsRequest(router, body, thread);
    return { ok: event.type === "response.completed", status: event.status ?? (event.response?.status === "completed" ? 200 : null),
      response: event.response, text: textOf(event.response) };
  }
  const res = await fetch(router.baseUrl + (compactEndpoint ? "/responses/compact" : "/responses"), { method: "POST", headers: {
    authorization: "Bearer " + router.token, "thread-id": thread, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!res.headers.get("content-type")?.includes("application/json")) {
    await res.body?.cancel();
    check(!res.ok, "unexpected source response format");
    return { ok: false, status: res.status };
  }
  const value = await res.json();
  return { ok: res.ok && (compactEndpoint ? value.object === "response.compaction" : value.status === "completed"),
    status: res.status, response: value, text: textOf(value) };
}

async function protocolSession(scope, initialRouter, { history, sentinel, options, source, target, official, host }) {
  const thread = randomUUID();
  let router = initialRouter;
  let input = fixtureBody(history === "short" ? 0 : options.longTokens, sentinel).input;
  const sessionDir = join(scope.env.CODEX_HOME, "sessions");
  await mkdir(sessionDir, { recursive: true });
  const rollout = join(sessionDir, "rollout-fixture-" + thread + ".jsonl");
  const append = (...records) => appendFile(rollout, records.map(r => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", ...r })).join("\n") + "\n");
  await append({ type: "session_meta", payload: { id: thread, model_provider: "codey_router" } },
    { type: "turn_context", payload: { model: source } });
  // The early turn precedes the tool transcript. Never put the answer in the recall prompt.
  const early = await post(router, thread, source, [input[0]], official);
  check(early.ok, "early source turn failed");
  input.splice(1, 0, ...early.response.output, ...host);
  await append(...input.map(payload => ({ type: "response_item", payload })));
  const seed = await post(router, thread, source, input, official);
  check(seed.ok, "source history turn failed");
  input.push(...seed.response.output);
  await append(...seed.response.output.map(payload => ({ type: "response_item", payload })));
  async function compact(model) {
    const result = official ? await post(router, thread, model, input, false, true)
      : await post(router, thread, model, [...input, trigger]);
    if (result.ok) {
      input = result.response.output;
      await append({ type: "compacted", payload: { replacement_history: input, message: "",
        resume_metadata: { previous_turn_settings: { model } } } });
    }
    return result;
  }
  if (history === "compacted") {
    const native = await compact(source);
    check(native.ok && input.some(item => item.type === "compaction" && countCiphertext(item.encrypted_content) === 1),
      "missing native source compaction window");
  }
  return { thread, driver: "router_protocol", probePhase: official ? "compact_endpoint_probe" : "recall", setRouter(next) { router = next; },
    compact: () => compact(target),
    // Probe ownership of the complete opaque window at the official account's native compact endpoint.
    recall: () => post(router, thread, target, [...input, { role: "user", content: prompt }], false, official),
    close: async () => {} };
}

function codexCommand(path) {
  if (path) {
    const binary = resolve(path);
    check(statSync(binary, { throwIfNoEntry: false })?.isFile(), "native Codex binary unavailable");
    return binary;
  }
  if (process.platform !== "win32") return "codex";
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const packageName = "codex-win32-" + process.arch;
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    for (const relative of ["codex.exe", "node_modules/@openai/codex/node_modules/@openai/" + packageName + "/vendor/" + triple + "/bin/codex.exe",
      "node_modules/@openai/codex/node_modules/@openai/" + packageName + "/vendor/" + triple + "/codex/codex.exe",
      "node_modules/@openai/codex/vendor/" + triple + "/codex/codex.exe"]) {
      const candidate = join(entry, relative);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("native Codex binary unavailable");
}

async function historyOverlay(scope, binary, router) {
  const child = scope.spawn(binary, ["--exact", "codex_config::tests::history_mcp_benchmark_overrides", "--ignored", "--nocapture"],
    { env: { ...scope.env, CODEY_BENCH_HISTORY_ENDPOINT: JSON.stringify([router.baseUrl, router.token]) } });
  const overrides = await childLines(child)("HISTORY_OVERRIDES ");
  check(await waitForProcessExit(child) && child.exitCode === 0 && overrides.length === 5, "history MCP runtime overlay unavailable");
  return overrides.flatMap(value => ["-c", value]);
}

async function nativeSession(scope, router, { history, sentinel, options, source, target, sourceMock, host, binary }) {
  const toml = [
    "model = " + JSON.stringify(source), 'model_provider = "codey_router"', 'approval_policy = "never"',
    'sandbox_mode = "read-only"', "model_context_window = 1500000", "model_auto_compact_token_limit = 1400000",
    "tool_output_token_limit = 250000",
    'web_search = "disabled"', "[analytics]", "enabled = false", "[feedback]", "enabled = false",
    "[model_providers.codey_router]", 'name = "Codey fixture"', "base_url = " + JSON.stringify(router.baseUrl),
    'wire_api = "responses"', "requires_openai_auth = false", 'capabilities.remote_compaction = "v2"',
    "supports_websockets = false", "request_max_retries = 0", "stream_max_retries = 0",
    "http_headers = { Authorization = " + JSON.stringify("Bearer " + router.token) + " }",
  ].join("\n");
  await writeFile(join(scope.env.CODEX_HOME, "config.toml"), toml, { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(scope.env).filter(([key]) =>
    ["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","TEMP","TMP","TMPDIR","CODEX_HOME","CODEY_APP_STATE_DIR"].includes(key.toUpperCase())));
  for (const key of ["HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","XDG_DATA_HOME","XDG_CACHE_HOME"]) env[key] = scope.directory;
  // Prevent optional native background services from reaching the network outside the loopback fixtures.
  Object.assign(env, { HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost", CODEX_DISABLE_UPDATE_CHECK: "1" });
  const overrides = options.verifyHistoryMcp ? await historyOverlay(scope, binary, router) : [];
  const child = scope.spawn(codexCommand(options.codexBin), ["app-server","--stdio", ...overrides], { env }, true);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let id = 0, thread;
  const events = [];
  function send(value) { child.stdin.write(JSON.stringify(value) + "\n"); }
  async function receive() {
    const line = await lines.next();
    check(!line.done, "native Codex exited before completing the fixture");
    return JSON.parse(line.value);
  }
  async function rpc(method, params) {
    const requestId = ++id;
    send({ id: requestId, method, params });
    return deadline((async () => {
      for (;;) {
        const msg = await receive();
        if (msg.id === requestId && !msg.method) {
          check(!msg.error, "native RPC rejected " + method);
          return msg.result;
        }
        events.push(msg);
      }
    })(), 15000, "native RPC timed out");
  }
  async function turn(method, params) {
    // Drop old notifications before the request, retain those interleaved with the RPC reply.
    events.length = 0;
    const started = await rpc(method, params);
    let text = "", usage = null;
    const historyCalls = [];
    return deadline((async () => {
      for (;;) {
        const msg = events.shift() ?? await receive();
        const p = msg.params;
        if (p?.threadId !== thread) continue;
        if (msg.method === "item/agentMessage/delta") text += p.delta;
        if (msg.method === "item/completed" && p.item?.type === "mcpToolCall" && p.item.server === "codey_history") {
          historyCalls.push(p.item);
        }
        if (msg.method === "thread/tokenUsage/updated") usage = p.tokenUsage;
        if (msg.method === "turn/completed" && (!started?.turn || started.turn.id === p.turn.id)) {
          return { ok: p.turn.status === "completed", text, usage, status: null, historyCalls };
        }
      }
    })(), 25000, "native turn timed out");
  }
  await rpc("initialize", { clientInfo: { name: "codey_benchmark", version: "1.0" }, capabilities: { experimentalApi: true } });
  send({ method: "initialized" });
  const started = await rpc("thread/start", { model: source, modelProvider: "codey_router", cwd: scope.directory,
    approvalPolicy: "never", sandbox: "read-only" });
  thread = started.thread.id;
  const userTurn = (model, text) => turn("turn/start", { threadId: thread, model, input: [{ type: "text", text, text_elements: [] }] });
  if (options.verifyHistoryMcp) {
    const inventory = await rpc("mcpServerStatus/list", { threadId: thread, serverName: "codey_history" });
    const tools = inventory.data.find(server => server.name === "codey_history")?.tools;
    check(tools?.list_turns && tools?.read_turn, "live history MCP tools unavailable");
    // Codex preserves recent user prompts during compaction. Keep the error past the assistant's 160-character list preview.
    const reply = "The integration test completed setup and reached the first assertion. " +
      "I checked the runner output against the diagnostic log and confirmed that both recorded the same failure. " +
      "The exact error from the first run was " + sentinel;
    await sourceMock.command("configure", { nextReply: reply });
    const early = await userTurn(source, "Investigate the failing integration test and capture the exact error from the first run.");
    check(early.ok && early.text === reply, "native first assistant reply did not record the early error");
    check((await userTurn(source, "Inspect the full diagnostic log from the second run.")).ok, "native second turn failed");
  } else {
    check((await userTurn(source, sentinel)).ok, "native source turn failed");
  }
  const items = fixtureBody(history === "short" ? 0 : options.longTokens).input.slice(1, 3);
  await rpc("thread/inject_items", { threadId: thread, items: [...host, ...items] });
  await sourceMock.command("capture");
  check((await userTurn(source, "Continue from the log.")).ok, "native history turn failed");
  check(hasFixtureHost(JSON.parse(await sourceMock.command("wire")).input, host), "native source history missed fixture host declarations");
  const compact = () => turn("thread/compact/start", { threadId: thread });
  if (history === "compacted") check((await compact()).ok, "native source compaction failed");
  return { thread, driver: "native_codex",
    setRouter(next) {
      check(next.baseUrl === router.baseUrl && next.token === router.token, "native gateway endpoint changed on restart");
    },
    async compact() {
      await rpc("thread/settings/update", { threadId: thread, model: target });
      return compact();
    },
    recall: () => userTurn(target, prompt),
    async close() { child.stdin.end(); check(await waitForProcessExit(child, 5000), "native Codex did not exit"); } };
}

export async function switchSession(gateway, session, targetProviderId, targetModel, beforeRecall) {
  const payload = { threadId: session.thread, targetProviderId, targetModel };
  const command = (operation, args) => gateway.control("portable_compaction", operation, args);
  const prepared = await command("prepare", payload);
  const reportedUsage = [];
  const record = (phase, res) => {
    // Preserve absence; synthetic counters are observed independently inside the mock process.
    reportedUsage.push({ phase, source: session.driver === "native_codex" ? "codex_notification" : "gateway_response",
      usage: res.response?.usage ?? res.usage ?? null });
    return res;
  };
  let last, ticketState = null, confirmRejected = null, inconsistent = false;
  if (prepared.required) {
    const handle = { threadId: session.thread, token: prepared.token };
    last = record("compact", await session.compact());
    ticketState = (await command("status", handle)).state;
    if (last.ok && ticketState === "completed") {
      await command("confirm", handle);
    } else if (!last.ok && ticketState === "failed") {
      try { await command("confirm", handle); confirmRejected = false; }
      catch (error) { if (error.message !== "gateway control rejected") throw error; confirmRejected = true; }
      check(confirmRejected, "failed handoff was confirmed");
      await command("cancel", handle);
    } else {
      inconsistent = true;
      try { await command("cancel", handle); } catch { /* best-effort cleanup on inconsistent ticket */ }
    }
  }
  if (!inconsistent && (!last || last.ok)) {
    await beforeRecall?.();
    last = record(session.probePhase ?? "recall", await session.recall());
  }
  return { required: prepared.required, reportedUsage, last, ticketState, confirmRejected, inconsistent };
}

export async function runCell(scope, binary, cell, options) {
  const a = await startMock(scope, "a");
  const b = await startMock(scope, "b");
  const official = cell.control === "official_same_model";
  const model = official ? "gpt-6-astra" : "bench-model";
  const ids = official ? ["codey-official-account-a","codey-official-account-b"] : ["route-a","route-b"];
  const config = routerConfig([a, b].map((mock, i) => ({ id: ids[i], model, url: mock.baseUrl, official, ws: official,
    window: i && cell.control === "smaller_target_window" ? 8192 : 1500000 })));
  if (options.handoffV2) config.portableHandoffV2 = true;
  if (options.verifyHistoryMcp) config.portableHandoffBudgetTokens = 4096;
  let gateway = await startRouter(scope, binary, config);
  const originalInstanceId = gateway.instanceId;
  const sentinel = "CODEY_HANDOFF_SENTINEL_ERR_" + randomUUID().replaceAll("-", "_");
  const host = fixtureHost(options.handoffV2);
  const fixtureHostBytes = host.reduce((bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item)), 0);
  if (options.handoffV2) check(fixtureHostBytes > 64 * 1024, "V2 host fixture must exceed 64 KiB");
  const details = { history: cell.history, sentinel, options, source: ids[0] + "/" + model, target: ids[1] + "/" + model, official, sourceMock: a, host, binary };
  await a.command("configure", { handoff: true, officialAccount: official && ids[0] });
  await b.command("configure", { handoff: true, probe: true, historyRecall: options.verifyHistoryMcp, officialAccount: official && ids[1] });
  // The account-ownership control probes /responses/compact directly. Codex advertises V2
  // through /responses; this separate protocol control keeps its actual driver in the report.
  const openSession = options.mode === "codex" && !official ? nativeSession : protocolSession;
  const session = await openSession(scope, gateway, details);
  const seed = (await a.command("stats")).records;
  check(seed.some(r => r.sentinel === sentinel), "missing early source sentinel");
  check(seed.some(r => r.inputCall && r.inputCall === r.outputCall &&
    r.outputBytes >= (cell.history === "short" ? 1 : options.longTokens*4)), "source tool history incomplete");
  if (cell.history === "compacted") check(seed.some(r => r.compact && r.status === 200), "source compaction request missing");
  await a.command("configure", { deny: true });
  let sourceProbeStatus;
  if (options.verifyHistoryMcp) {
    const denied = await fetch(a.baseUrl + "/responses", { method: "POST", body: JSON.stringify({ model, input: [] }),
      signal: AbortSignal.timeout(5000) });
    sourceProbeStatus = denied.status;
    await denied.body?.cancel();
    check(sourceProbeStatus === 429, "source did not enter quota refusal before restart");
  }
  await a.command("reset");
  await b.command("reset");
  if (cell.processState === "restarted") {
    const old = gateway;
    await old.stop();
    gateway = await startRouter(scope, binary, config, Number(new URL(old.baseUrl).port), options.verifyHistoryMcp);
    check(gateway.instanceId && gateway.instanceId !== originalInstanceId && old.baseUrl === gateway.baseUrl && old.token === gateway.token,
      "restart did not reuse isolated state");
    session.setRouter(gateway);
  }
  if (cell.control === "cleared_mapping") await gateway.control("clear_history_mapping");
  await sleep(options.settleMs, undefined, { signal: scope.signal });
  const expectRecovery = !cell.control || cell.control === "cleared_mapping";
  const verifyLocal = expectRecovery && options.handoffV2 && cell.history !== "short";
  if (verifyLocal) await b.command("capture");
  let compactRequestsB;
  const beforeRecall = options.verifyHistoryMcp && (async () => {
    compactRequestsB = (await b.command("stats")).records.length;
    check(compactRequestsB === 0, "local V2 compaction reached the target model");
  });
  const transfer = await switchSession(gateway, session, ids[1], model, beforeRecall || undefined);
  const targetStats = await b.command("stats");
  const result = cellResult({ cell, a: await a.command("stats"), b: targetStats, ...transfer, sentinel, driver: session.driver });
  const scenario = [session.driver, cell.history, cell.control ?? cell.processState].join("/");
  let recallProof;
  if (options.verifyHistoryMcp) {
    const failure = targetStats.records.find(row => row.recallError);
    check(!failure, failure?.recallError);
    check(result.required && result.ticketState === "completed" && targetStats.records.length, "joint V2 handoff failed before recall");
    const first = JSON.parse(await b.command("wire"));
    const { handle, indexedTurn } = historyHandoff(first.input);
    const rows = targetStats.records;
    check(rows.length === 3 && rows.every(r => r.status === 200 && !r.compact) &&
      rows[0].sentinel === null && rows[1].sentinel === null && rows[2].sentinel === sentinel,
      "target must receive the error only in the read_turn result");
    const calls = transfer.last.historyCalls ?? [];
    check(calls.length === 2 && calls[0].tool === "list_turns" && calls[1].tool === "read_turn" &&
      calls.every(c => c.status === "completed" && c.arguments.handoff_handle === handle && !c.error) &&
      calls[1].arguments.turn_id?.startsWith("m_"), "Codex did not complete both signed history tools");
    const listed = calls[0].result?.structuredContent?.turns?.find(row => row.role === "user" && row.turn_label === indexedTurn);
    check(listed, "Codex list_turns result omitted the indexed user turn");
    // A successful read with this thread-bound handle requires the live endpoint to verify
    // both its derived bearer and Codex's matching params._meta.threadId.
    recallProof = { sourceProbeStatus, compactRequestsB, budgetTokens: config.portableHandoffBudgetTokens, indexedTurn: listed.turn_label,
      firstRequestContainsSentinel: rows[0].sentinel !== null, historyTools: calls.map(c => "mcp__" + c.server + "__" + c.tool),
      verbatimAnswer: transfer.last.text };
  }
  if (expectRecovery) {
    check(result.outcome === "recovered" && result.afterSwitchRequestsA === 0 && result.leakedSourceCiphertextCount === 0,
      scenario + " failed verbatim recovery without source calls or ciphertext leaks");
  }
  if (verifyLocal) {
    check(result.required && result.ticketState === "completed" && transfer.last.ok && result.afterSwitchRequestsB === (recallProof ? 3 : 1),
      scenario + " missed local V2 handoff");
    if (!recallProof) {
      const input = JSON.parse(await b.command("wire")).input;
      // The protocol driver replays response.output. Codex rebuilds its own prefix around the compaction item.
      if (session.driver === "router_protocol") {
        check(hasFixtureHost(input, host), scenario + " lost fixture host declarations");
      }
      check(input.some(item => item.role === "user" && item.content?.some?.(part => part.text?.startsWith("Codey portable handoff v2\n"))),
        scenario + " lost the installed V2 summary");
    }
  }
  await session.close();
  await gateway.stop();
  if (recallProof) {
    const calls = gateway.historyCalls;
    check(calls.length === 2 && calls[0].tool === "list_turns" && calls[1].tool === "read_turn" &&
      calls.every(c => c.threadId === session.thread && c.ceiling > 0 && c.ceiling === calls[0].ceiling),
      "live endpoint did not authenticate both calls for the signed host thread");
    recallProof.authenticatedThreadCalls = calls.length;
  }
  await a.stop();
  await b.stop();
  return { ...result, ...(options.handoffV2 && { fixtureHostBytes }), ...(recallProof && { recallProof }),
    gatewayRestarted: originalInstanceId !== gateway.instanceId };
}

export async function runHandoff(options) {
  if (options.codexBin) codexCommand(options.codexBin);
  let codexVersion;
  if (options.verifyHistoryMcp) {
    const version = spawnSync(codexCommand(options.codexBin), ["--version"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    codexVersion = version.stdout?.trim();
    check(version.status === 0 && codexVersion === "codex-cli 0.173.0", "history verification requires codex-cli 0.173.0");
  }
  const provenance = buildProvenance();
  const binary = await withWorkspace(scope => testBinary(scope));
  const rows = [], boundaries = [];
  for (let sample = 1; sample <= options.samples; sample++) {
    const cells = options.verifyHistoryMcp ? [{ history: "compacted", processState: "restarted" }] : [...matrix, ...controls];
    for (const cell of cells) {
      const row = await withWorkspace(scope => runCell(scope, binary, cell, options));
      (cell.control ? boundaries : rows).push({ sample, ...row });
    }
  }
  return { driver: options.mode === "codex" ? "native_codex" : "router_protocol", nativeVerified: options.mode === "codex",
    ...(options.handoffV2 && { handoffV2: true }),
    ...(codexVersion && { codexVersion }),
    ...provenance, tokenEstimationNote: "estimated_from_utf8_json_bytes_not_exact_model_tokenizer",
    platform: process.platform, samples: options.samples, longTokens: options.longTokens, rows, boundaries };
}

if (isMain(import.meta.url)) {
  try { console.log(JSON.stringify(await runHandoff(parseHandoffArgs(process.argv.slice(2))))); }
  catch (e) {
    console.error(e.constructor === Error && !e.code && !e.cause ? e.message : "handoff process or transport failed");
    process.exitCode = 1;
  }
}
