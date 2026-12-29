import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const { CodeyHttpError } = await loadTypeScriptModule(new URL("../src/api.ts", import.meta.url));

const parse = (path) => {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  return { text, tree: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX) };
};
const transpile = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

// 取出源码里的真实声明，按名字查找函数或 const 的初始化表达式。
function declarations({ tree }) {
  const found = new Map();
  (function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) found.set(node.name.text, node.getText(tree));
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      found.set(node.name.text, node.initializer.getText(tree));
    }
    ts.forEachChild(node, visit);
  })(tree);
  return found;
}

const entry = declarations(parse("../src/request-logs-entry.tsx"));
const dialog = declarations(parse("../src/RequestLogDialog.tsx"));

function browserBridge(respond) {
  const requests = [];
  const window = {
    location: { hash: "#log-token", pathname: "/codey/request-logs", search: "" },
    sessionStorage: { values: new Map(), setItem(key, value) { this.values.set(key, value); }, getItem(key) { return this.values.get(key) ?? null; } },
    history: { replaceState() {} },
  };
  new Function("window", "fetch", "REQUEST_LOG_TOKEN_KEY", "CodeyHttpError",
    `${transpile(entry.get("installBrowserBridge"))}; installBrowserBridge();`)(
    window,
    async (url, options) => { requests.push({ url, options }); return respond(url); },
    "codey-request-log-token", CodeyHttpError,
  );
  return { invoke: window.__codeyInvokeApi, requests };
}

const READ_ONLY_BODY = { error: {
  message: "请求日志页面仅允许只读查询，请在设置控制台执行此操作", type: "codey_route_error", code: "request_log_read_only",
} };

test("the browser bridge keeps the HTTP status and error code of a rejected request", async () => {
  const bridge = browserBridge((url) => url.endsWith("clear_route_request_logs")
    ? Response.json(READ_ONLY_BODY, { status: 403 })
    : url.endsWith("query_route_request_logs")
      ? Response.json({ status: "ok", items: [] })
      : new Response("upstream unavailable", { status: 502 }));

  assert.deepEqual(await bridge.invoke("query_route_request_logs", {}), { status: "ok", items: [] });
  assert.equal(bridge.requests[0].options.headers["x-codey-router-token"], "log-token");

  await assert.rejects(bridge.invoke("clear_route_request_logs", {}), (error) => {
    assert.ok(error instanceof CodeyHttpError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "request_log_read_only");
    assert.equal(error.message, READ_ONLY_BODY.error.message);
    return true;
  });
  // 响应体不是 JSON 时仍带出状态码。
  await assert.rejects(bridge.invoke("query_route_request_log_stats", {}), (error) =>
    error instanceof CodeyHttpError && error.status === 502 && error.code === undefined);
});

function clearHarness(invoke) {
  const calls = [];
  const record = (name) => (value) => calls.push([name, value]);
  const dependencies = {
    invoke,
    CodeyHttpError,
    errorText: (error) => error instanceof Error ? error.message : String(error),
    clearInFlight: { current: false },
    requestRevision: { current: 0 },
    setClearing: record("clearing"),
    setActionNotice: record("notice"),
    setClearReadOnly: record("readOnly"),
    setClearConfirmationOpened: record("confirmation"),
    setLoading: record("loading"),
    setStats: record("stats"),
    setStatsScopeKey: record("statsScope"),
    setRefreshRevision: record("refresh"),
    setResultMeta: record("resultMeta"),
    setResult: record("result"),
    resetPagination: () => calls.push(["resetPagination"]),
  };
  // 组件里的声明是 useCallback(async () => {...}, [deps])，这里让它直接返回回调本身。
  const source = [
    "const useCallback = (callback) => callback;",
    `const READ_ONLY_CLEAR_NOTICE = ${dialog.get("READ_ONLY_CLEAR_NOTICE")};`,
    dialog.get("isReadOnlyRejection"),
    `const clearRequestLogs = ${dialog.get("clearRequestLogs")};`,
  ].join("\n");
  const clear = new Function(...Object.keys(dependencies), `${transpile(source)}; return clearRequestLogs;`)(
    ...Object.values(dependencies),
  );
  const last = (name) => calls.filter(([key]) => key === name).at(-1)?.[1];
  return { clear, calls, last, has: (name) => calls.some(([key]) => key === name) };
}

test("a read-only rejection explains where to clear logs and leaves the list alone", async () => {
  for (const rejection of [
    new CodeyHttpError(READ_ONLY_BODY.error.message, 403, "request_log_read_only"),
    new CodeyHttpError("forbidden", 403),
    new CodeyHttpError("read only", 401, "request_log_read_only"),
  ]) {
    const h = clearHarness(async () => { throw rejection; });
    await h.clear();
    assert.equal(h.last("readOnly"), true);
    const notice = h.last("notice");
    assert.equal(notice.tone, "readonly", "a read-only session is not a failed deletion");
    assert.match(notice.text, /只读访问/);
    assert.match(notice.text, /Codey 设置控制台/);
    assert.match(notice.text, /查询、筛选与详情不受影响/);
    assert.equal(h.last("confirmation"), false);
    assert.equal(h.last("clearing"), false);
    // 已加载的列表、统计与分页都不动，只读功能继续可用。
    for (const untouched of ["result", "resultMeta", "stats", "refresh", "resetPagination", "loading"]) {
      assert.equal(h.has(untouched), false, untouched);
    }
  }
});

test("other clear failures keep their own message and do not disable the entry", async () => {
  for (const [rejection, text] of [
    [new CodeyHttpError("日志数据库正忙，请稍后重试", 500), "日志数据库正忙，请稍后重试"],
    [new CodeyHttpError("令牌已失效", 401), "令牌已失效"],
    [new Error("网络连接中断"), "网络连接中断"],
  ]) {
    const h = clearHarness(async () => { throw rejection; });
    await h.clear();
    assert.deepEqual(h.last("notice"), { tone: "error", text });
    assert.equal(h.has("readOnly"), false);
    assert.equal(h.last("confirmation"), false);
  }
  const failed = clearHarness(async () => ({ status: "failed", message: "部分日志文件被占用" }));
  await failed.clear();
  assert.deepEqual(failed.last("notice"), { tone: "error", text: "部分日志文件被占用" });
});

test("a permitted clear still empties the list", async () => {
  const h = clearHarness(async (command) => {
    assert.equal(command, "clear_route_request_logs");
    return { status: "ok", removedFileCount: 1 };
  });
  await h.clear();
  assert.deepEqual(h.last("notice"), { tone: "success", text: "请求日志已全部删除。" });
  assert.equal(h.has("readOnly"), false);
  assert.equal(h.has("resetPagination"), true);
  assert.deepEqual(h.last("result")({ items: [1], total: 9, page: 3 }).items, []);
});

test("the read-only notice is shown as a warning and disables the clear entry with the same guidance", () => {
  const { text } = parse("../src/RequestLogDialog.tsx");
  assert.match(text, /actionNotice\.tone === "readonly" \? "warning" : "danger"/);
  assert.match(text, /actionNotice\.tone === "readonly" \? "只读访问" : "删除失败"/);
  assert.match(text, /disabled=\{loading \|\| clearing \|\| clearReadOnly\}\s+title=\{clearReadOnly \? READ_ONLY_CLEAR_NOTICE : undefined\}/);
});
