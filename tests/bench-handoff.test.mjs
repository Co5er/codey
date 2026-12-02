import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  callId, ciphertext, countCiphertext, deadline, estimateTokens, findSentinel, fixtureBody, historyRecallItem, historyShape,
  measureHttpRawStream, measureStream, metricNames, pairedStats, parseArgs, parsePidSample, percentile,
  resourceSummary, startMock, waitForProcessExit, withWorkspace, wsRequest,
} from "../scripts/bench-backend.mjs";
import { cellResult, controls, matrix, parseHandoffArgs, switchSession } from "../scripts/bench-handoff.mjs";

test("CLI selects isolated/legacy/native modes and rejects invalid arguments without reflecting them", () => {
  assert.equal(parseArgs([]).samples, 30);
  assert.equal(parseArgs([]).longSamples, 30);
  assert.equal(parseArgs(["--isolated"]).settleMs, 30000);
  for (const args of [["loopback_latency"],["--legacy","loopback_latency"]]) assert.equal(parseArgs(args).legacy, "loopback_latency");
  assert.deepEqual(parseArgs(["--protocols","chat,anthropic"]).protocols, ["chat","anthropic"]);
  assert.equal(parseHandoffArgs(["--codex-bin","fixture-bin"]).mode, "codex");
  assert.equal(parseHandoffArgs(["--mode","router"]).mode, "router");
  assert.equal(parseHandoffArgs([]).handoffV2, undefined);
  assert.equal(parseHandoffArgs(["--handoff-v2"]).handoffV2, true);
  assert.equal(parseHandoffArgs(["--codex-bin","fixture-bin","--handoff-v2"]).handoffV2, true);
  const joint = parseHandoffArgs(["--verify-history-mcp"]);
  assert.equal(joint.mode, "codex");
  assert.equal(joint.handoffV2, true);
  assert.throws(() => parseHandoffArgs(["--mode","router","--verify-history-mcp"]));
  assert.throws(() => parseArgs(["--verify-history-mcp"]));
  assert.throws(() => parseArgs(["--handoff-v2"]));
  for (const args of [["--samples","0"],["--samples","NaN"],["--protocols","toString"],["--samples","1","--samples","2"],
    ["--long-tokens","149999"],["--protocols","chat,chat"],["--legacy"],["--legacy","private/value"],["--isolated","filter"]]) {
    assert.throws(() => parseArgs(args));
  }
  assert.throws(() => parseHandoffArgs(["--mode","router","--codex-bin","secret-path"]));
  assert.throws(() => parseHandoffArgs(["--settle-ms","-1"]));
  for (const script of ["bench-backend","bench-handoff"]) {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/" + script + ".mjs", import.meta.url)),
      "--samples","private-test-argument"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /invalid benchmark number/);
    assert.doesNotMatch(run.stdout + run.stderr, /private-test-argument/);
  }
  const missing = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/bench-handoff.mjs", import.meta.url)),
    "--codex-bin", "private-missing-binary"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /native Codex binary unavailable/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /private-missing-binary/);
});

test("joint recall reads the assistant reply immediately after t1 and verifies its chunk", () => {
  const handle = "v1.abc.def";
  const summary = "Codey portable handoff v2\nThrough turn t2\nt1 user: Early error\nhandoff_handle=" + handle;
  const body = { input: [{ role: "user", content: [{ type: "input_text", text: summary }] }],
    tools: [{ name: "mcp__codey_history", tools: [{ name: "list_turns" }, { name: "read_turn" }] }] };
  const list = historyRecallItem(body, 0);
  assert.equal(list.namespace, "mcp__codey_history");
  assert.equal(list.name, "list_turns");
  assert.deepEqual(JSON.parse(list.arguments), { handoff_handle: handle });
  assert.throws(() => historyRecallItem(body, 1), /missing MCP turns/);
  const output = (call, value) => ({ type: "function_call_output", call_id: call.call_id,
    output: "Elapsed time: 0.1s\nOutput:\n" + JSON.stringify([{ type: "text", text: JSON.stringify(value) }]) });
  const turns = [
    { turn_id: "m_earlier_reply", role: "assistant" },
    { turn_label: "t1", turn_id: "m_first_user", role: "user", summary_preview: "Early\n  error from the log" },
    { turn_id: "m_first_reply", role: "assistant" },
    { turn_label: "t2", turn_id: "m_second_user", role: "user", summary_preview: "Next task" },
    { turn_id: "m_second_reply", role: "assistant" },
  ];
  for (const change of [{ summary_preview: "Different early error" }, { turn_label: "t9" }]) {
    const mismatched = output(list, { turns: turns.map(row => row.turn_label === "t1" ? { ...row, ...change } : row) });
    assert.throws(() => historyRecallItem({ ...body, input: [...body.input, mismatched] }, 1), /index preview for t1/);
  }
  const annotated = { role: "user", content: summary.replace("Early error", "Early error [src/log.rs]") };
  const withPaths = turns.map(row => row.turn_label === "t1" ? { ...row, file_paths: ["src/log.rs"] } : row);
  assert.equal(historyRecallItem({ ...body, input: [annotated, output(list, { turns: withPaths })] }, 1).name, "read_turn");
  const literalBrackets = { role: "user", content: summary.replace("Early error", "Early error [unrelated]") };
  assert.throws(() => historyRecallItem({ ...body, input: [literalBrackets, output(list, { turns })] }, 1), /index preview/);
  const laterSummary = { role: "user", content: summary.replace("t1 user: Early error", "t2 user: Next task") };
  const laterRead = historyRecallItem({ ...body, input: [laterSummary, output(list, { turns })] }, 1);
  assert.equal(JSON.parse(laterRead.arguments).turn_id, "m_second_reply");
  const missingReply = output(list, { turns: turns.filter(row => row.turn_id !== "m_first_reply") });
  assert.throws(() => historyRecallItem({ ...body, input: [...body.input, missingReply] }, 1), /assistant reply/);
  body.input.push(output(list, { turns }));
  const read = historyRecallItem(body, 1);
  assert.equal(read.name, "read_turn");
  assert.deepEqual(JSON.parse(read.arguments), { handoff_handle: handle, turn_id: "m_first_reply" });
  const chunk = "Exact error CODEY_HANDOFF_SENTINEL_ERR_recovered";
  body.input.push({ role: "user", content: "CODEY_HANDOFF_SENTINEL_ERR_wrong" });
  assert.throws(() => historyRecallItem(body, 2), /missing MCP chunk/);
  const data = { turn_id: "m_first_reply", role: "assistant", complete: true, char_offset: 0, chunk,
    chunk_bytes: Buffer.byteLength(chunk), chunk_sha256: createHash("sha256").update(chunk).digest("hex") };
  body.input.push(output(read, data));
  assert.equal(historyRecallItem(body, 2).content[0].text, "CODEY_HANDOFF_SENTINEL_ERR_recovered");
  for (const invalid of [{ turn_id: "m_second_reply" }, { role: "user" }, { chunk_sha256: "0".repeat(64) }]) {
    body.input[body.input.length - 1] = output(read, { ...data, ...invalid });
    assert.throws(() => historyRecallItem(body, 2), /invalid read_turn/);
  }
});

test("nearest-rank percentiles use per-pair differences, including negative values", () => {
  assert.equal(percentile([6,2,1,3], 50), 2);
  assert.throws(() => percentile([], 95));
  assert.throws(() => percentile([NaN], 50));
  assert.throws(() => estimateTokens(NaN));
  const timing = v => Object.fromEntries(metricNames.map(k => [k,v]));
  const stats = pairedStats([[1,101],[50,49],[100,99]].map(([d,g]) => ({ direct: timing(d), gateway: timing(g) })));
  assert.deepEqual(stats.pairedDelta.ttfbMs, { p50: -1, p95: 100 });
  assert.equal(stats.gateway.ttfbMs.p50 - stats.direct.ttfbMs.p50, 49);
});

test("single PID memory and CPU rate parse Windows, macOS and Linux ps output", () => {
  assert.deepEqual(parsePidSample("1048576 2097152 31.25 3145728", "win32", 100),
    { workingSetMiB: 1, privateMiB: 2, peakWorkingSetMiB: 3, cpuMs: 31.25, t: 100 });
  assert.deepEqual(parsePidSample("  2048  0:01.24 ", "darwin", 200), { rssMiB: 2, cpuMs: 1240, t: 200 });
  assert.deepEqual(parsePidSample("1024 1-02:03:04", "linux", 300), { rssMiB: 1, cpuMs: 93784000, t: 300 });
  assert.deepEqual(parsePidSample("1024 00:00:00", "linux", 400), { rssMiB: 1, cpuMs: 0, t: 400 });
  for (const [s,p] of [["0 NaN 1","win32"],["1 2 Infinity","win32"],["", "linux"],["1024 nonsense","darwin"]]) {
    assert.throws(() => parsePidSample(s,p));
  }
  const idleStart = { rssMiB: 12, cpuMs: 10, t: 0 };
  const idleEnd = { rssMiB: 12, cpuMs: 12, t: 1000 };
  const load = [{ rssMiB: 32, cpuMs: 62, t: 1100 }, { rssMiB: 25, cpuMs: 72, t: 1200 }];
  const settled = { rssMiB: 13, cpuMs: 77, t: 2200 };
  const summary = resourceSummary(idleStart, idleEnd, load, settled);
  assert.equal(summary.idle.rssMiB, 12);
  assert.equal(summary.idle.cpuPct, 0.2);
  assert.equal(summary.peak.rssMiB, 32);
  assert.equal(summary.peak.loadCpuDeltaMs, 60);
  assert.equal(summary.peak.loadAvgCpuPct, 30);
  assert.equal(summary.peak.peakIntervalCpuPct, 50);
  assert.equal(summary.settled.cpuPct, 0.5);
  assert.equal(summary.loadSamples, 2);
  assert.throws(() => resourceSummary(idleStart, idleEnd, [{ rssMiB: NaN, cpuMs: 10, t: 1100 }], settled));
});

test("short and 150k–200k-token fixtures preserve matched calls and complete ASCII tool output", () => {
  for (const tokens of [0,150000,200000]) {
    const body = fixtureBody(tokens);
    const shape = historyShape(body, "responses");
    const bytes = Buffer.byteLength(JSON.stringify(body));
    assert.equal(shape.call, callId);
    assert.equal(shape.outputId, callId);
    assert.equal(shape.output, tokens ? " log".repeat(tokens) : "fixture log");
    if (tokens) {
      assert.ok(bytes >= 4 * tokens && bytes < 4 * tokens + 1024);
      assert.ok(estimateTokens(bytes) >= tokens);
    } else assert.ok(estimateTokens(bytes) < 4000);
  }
});

test("loopback upstream emits three distinct real streams, detects cancellation, truncation and WS use", async () => {
  await withWorkspace(async scope => {
    const mock = await startMock(scope);
    const long = fixtureBody(150000);
    const responses = JSON.stringify(long);
    const routes = [
      ["responses","responses",responses],
      ["chat","chat/completions",JSON.stringify({ stream: true, messages: [
        { role: "assistant", tool_calls: [{ id: callId, type: "function", function: { name: "read_log", arguments: "{}" } }] },
        { role: "tool", tool_call_id: callId, content: "fixture log" }] })],
      ["anthropic","messages",JSON.stringify({ stream: true, messages: [
        { role: "assistant", content: [{ type: "tool_use", id: callId, name: "read_log", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "fixture log" }] }] })],
    ];
    for (const [protocol, path, body] of routes) {
      const result = await measureStream(mock.baseUrl + "/" + path, body, { protocol });
      assert.equal(result.text, "fixture reply");
      assert.deepEqual(result.ids, ["call_fixture_reply"]);
      assert.equal(result.terminalReason, { responses: "completed", chat: "tool_calls", anthropic: "tool_use" }[protocol]);
      assert.ok(result.ttfbMs <= result.firstContentMs && result.firstContentMs <= result.terminalMs);
    }
    const url = mock.baseUrl + "/responses";
    const { records } = await mock.command("stats");
    assert.equal(records[0].outputBytes, 600000);
    assert.ok(records.every(r => r.inputCall === callId && r.outputCall === callId));
    await mock.command("configure",{ behavior: "truncate" });
    const partial = await measureStream(url, responses);
    assert.ok(partial.firstContentMs >= partial.ttfbMs);
    assert.equal(partial.terminalMs, undefined);
    await mock.command("configure",{ behavior: "cancel" });
    const cancelled = await measureStream(url, responses, { cancel: true });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.terminalMs, undefined);
    await deadline((async () => {
      while (!(await mock.command("stats")).closedEarly) await sleep(10);
    })(), 1500, "mock did not see cancellation");
    assert.equal((await wsRequest(mock, fixtureBody())).type, "response.completed");
    assert.equal((await mock.command("stats")).records.at(-1).transport, "ws");
    await mock.command("configure", { denyWs: true });
    await assert.rejects(wsRequest(mock, fixtureBody()));
  });
});

test("six independent cases distinguish failed confirmation, verbatim recall, usage provenance and ciphertext", async () => {
  assert.equal(new Set(matrix.map(c => c.history + "/" + c.processState)).size, 6);
  assert.deepEqual(controls.map(c => c.control), ["cleared_mapping","smaller_target_window","official_same_model"]);
  const sentinel = "CODEY_HANDOFF_SENTINEL_ERR_A12";
  assert.equal(findSentinel(fixtureBody(0, sentinel)), sentinel);
  assert.equal(countCiphertext({ input: [{ type: "compaction", encrypted_content: ciphertext }, { text: ciphertext }] }), 2);
  assert.equal(countCiphertext({ encrypted_content: "fixture:account-b:opaque-v2" }), 0);
  for (const cell of matrix) {
    const native = cell.history === "compacted";
    const blocked = native && cell.processState === "restarted";
    const calls = [];
    const session = { thread: "fixture", driver: "router_protocol",
      async compact() { calls.push("compact"); return { ok: !blocked, status: blocked ? 429 : 200 }; },
      async recall() { calls.push("recall"); return { ok: true, status: 200, text: sentinel, response: { usage: { input_tokens: 101 } } }; } };
    const gateway = { async control(op, operation) {
      assert.equal(op, "portable_compaction"); calls.push(operation);
      if (operation === "prepare") return { required: native, token: "fixture" };
      if (operation === "status") return { state: blocked ? "failed" : "completed" };
      if (operation === "confirm" && blocked) throw new Error("gateway control rejected");
    } };
    const transfer = await switchSession(gateway, session, "b", "model");
    assert.deepEqual(calls, blocked ? ["prepare","compact","status","confirm","cancel"] :
      native ? ["prepare","compact","status","confirm","recall"] : ["prepare","recall"]);
    const args = { ...transfer, cell, driver: session.driver, sentinel,
      a: { records: blocked ? [{ status: 429, simulatedUsage: null }] : [] },
      b: { records: blocked ? [] : [{ status: 200, bytes: 401, ciphertext: 0, sentinel, simulatedUsage: { input_tokens: 7 } }] } };
    const row = cellResult(args);
    assert.equal(row.verbatimMatched, !blocked);
    assert.equal(row.firstRequestEstimatedTokensB, blocked ? null : 101);
    assert.equal(row.afterSwitchRequestsA, Number(blocked));
    assert.equal(row.failureReason, blocked ? "source_429" : null);
    assert.equal(row.reportedUsage.at(-1).usage?.input_tokens, blocked ? undefined : 101);
    assert.equal(row.simulatedUsage.b.at(-1)?.input_tokens, blocked ? undefined : 7);
    const mismatch = cellResult({ ...args, last: { ok: true, text: sentinel + "_changed" } });
    assert.equal(mismatch.verbatimMatched, false);
    assert.equal(mismatch.sentinelRecoverable, !blocked);
    assert.equal(cellResult({ ...args, b: { records: [{ ciphertext: 2, bytes: 128, status: 400 }] } }).leakedSourceCiphertextCount, 2);
  }
  // Ticket/response disagreement is recorded cleanly instead of crashing the matrix.
  const inconsistentCalls = [];
  const badTransfer = await switchSession(
    { async control(_op, operation) { inconsistentCalls.push(operation); return operation === "prepare" ? { required: true, token: "t" } : operation === "status" ? { state: "completed" } : null; } },
    { thread: "fixture", driver: "router_protocol", async compact() { return { ok: false, status: 500 }; }, async recall() { assert.fail("must not recall"); } },
    "b", "model",
  );
  assert.equal(badTransfer.inconsistent, true);
  assert.deepEqual(inconsistentCalls, ["prepare", "status", "cancel"]);
  const badRow = cellResult({ ...badTransfer, cell: matrix[4], driver: "router_protocol", sentinel, a: { records: [] }, b: { records: [] } });
  assert.equal(badRow.outcome, "ticket_inconsistent");
  assert.equal(badRow.failureReason, "ticket_inconsistent");
});

test("raw HTTP stream classifier distinguishes chunked_abort, failure_event and clean_eof", async () => {
  let mode = "abort";
  const server = createServer((_req, res) => {
    const socket = res.socket;
    if (mode === "abort") {
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
      const frame = 'data: {"type":"response.output_text.delta","delta":"fixture reply"}\n\n';
      socket.write(Buffer.byteLength(frame).toString(16) + "\r\n" + frame + "\r\n");
      socket.end(); // Omit terminating 0\r\n\r\n chunk.
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    res.write('data: {"type":"response.output_text.delta","delta":"fixture reply"}\n\n');
    if (mode === "failure") res.write('data: {"type":"response.failed","response":{"status":"failed"}}\n\n');
    res.end();
  });
  await new Promise(ok => server.listen(0, "127.0.0.1", ok));
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/responses";
    mode = "abort";
    assert.equal((await measureHttpRawStream(url, "{}")).signal, "chunked_abort");
    mode = "failure";
    assert.equal((await measureHttpRawStream(url, "{}")).signal, "failure_event");
    mode = "clean";
    assert.equal((await measureHttpRawStream(url, "{}")).signal, "clean_eof");
  } finally {
    await new Promise(ok => server.close(ok));
  }
});

test("native compact endpoints attribute the request and the opaque window to separate loopback accounts", async () => {
  await withWorkspace(async scope => {
    const a = await startMock(scope, "a");
    const b = await startMock(scope, "b");
    for (const [mock, id] of [[a, "a"], [b, "b"]]) await mock.command("configure", { officialAccount: id, handoff: true });
    const post = (mock, id, input) => fetch(mock.baseUrl + "/responses/compact", {
      method: "POST", headers: { "content-type": "application/json", "chatgpt-account-id": id, authorization: "Bearer fixture-" + id },
      body: JSON.stringify({ model: "bench-model", input }),
    });
    const source = await (await post(a, "a", fixtureBody().input)).json();
    const target = await (await post(b, "b", fixtureBody().input)).json();
    assert.equal(source.object, "response.compaction");
    assert.equal(countCiphertext(source.output), 1);
    assert.equal(countCiphertext(target.output), 0);
    assert.equal((await post(b, "a", source.output)).status, 401);
    await b.command("reset");
    assert.equal((await post(b, "b", source.output)).status, 400);
    const [record] = (await b.command("stats")).records;
    assert.equal(record.ciphertext, 1);
    assert.equal(record.simulatedUsage, null);
    assert.equal((await post(b, "b", target.output)).status, 200);
  });
});

async function waitForPidGone(pid) {
  const until = performance.now() + 3000;
  do {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return; throw error; }
    await sleep(20);
  } while (performance.now() < until);
  assert.fail("benchmark child PID still present after bounded reap wait");
}

test("success, failure and AbortSignal reap children and remove the isolated home before returning", async () => {
  for (const mode of ["success","failure","interrupt"]) {
    let directory, child, mock;
    const abort = new AbortController();
    const work = withWorkspace(async scope => {
      directory = scope.directory;
      assert.ok(existsSync(scope.env.CODEX_HOME) && existsSync(scope.env.CODEY_APP_STATE_DIR));
      mock = await startMock(scope);
      child = scope.spawn(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))"]);
      if (mode === "failure") throw new Error("synthetic failure");
      if (mode === "interrupt") {
        abort.abort(new Error("benchmark interrupted"));
        await sleep(5000, undefined, { signal: scope.signal });
      }
    }, { signal: abort.signal });
    if (mode === "success") await work; else await assert.rejects(work, /synthetic failure|interrupted/);
    assert.equal(existsSync(directory), false);
    assert.equal(await waitForProcessExit(child, 1500), true);
    await Promise.all([child.pid, mock.pid].map(waitForPidGone));
  }
});
