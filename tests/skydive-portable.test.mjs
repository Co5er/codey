import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../backend/src/cdp/skydive.js", import.meta.url), "utf8");

function fixture() {
  const calls = [];
  const toasts = [];
  const hooks = [];
  const account = { userID: "u", accountID: "a", sdkKey: "key" };
  const clients = [{
    checkGate: name => name === "codex-app-skydive",
    getContext: () => ({
      user: { userID: account.userID, customIDs: { account_id: account.accountID } },
      sdkKey: account.sdkKey,
    }),
  }];
  const runtime = {
    callBridge: async (path, payload) => {
      calls.push([path, Object.keys(payload)]);
      return { status: "ok" };
    },
    showRuntimeToast: (...args) => toasts.push(args),
    statsigClients: () => clients,
  };
  const window = {
    __codeySharedRuntime: runtime,
    addEventListener: (type, cb, capture) => {
      assert.equal(type, "click");
      assert.equal(capture, true);
      hooks.push(cb);
    },
  };
  window.top = window;
  runInNewContext(source, { window });
  runInNewContext(source, { window });
  assert.equal(hooks.length, 1);
  const button = { getAttribute: () => null, getClientRects: () => [1] };
  let blocked = 0;
  const click = (overrides = {}) => hooks[0]({
    button: 0,
    isTrusted: true,
    target: { closest: selector => selector === '[data-sidebar-navigation-root] button[data-skydive-launcher="true"]' ? button : null },
    preventDefault: () => { blocked++; },
    stopImmediatePropagation: () => {},
    ...overrides,
  });
  return { button, click, calls, toasts, runtime, clients, account, current: window.__codeyPortableSkydive, blocked: () => blocked };
}

test("portable Skydive leaves other controls and disabled launchers alone", async () => {
  const f = fixture();
  await f.click({ target: {} });
  await f.click({ isTrusted: false });
  await f.click({ button: 1 });
  await f.click({ defaultPrevented: true });
  f.button.disabled = true;
  await f.click();
  f.button.disabled = false;
  f.button.getClientRects = () => [];
  await f.click();
  assert.equal(f.blocked(), 0);
  assert.equal(f.calls.length, 0);
});

test("Skydive click is one-shot, gated and does not pass login fields in bridge payload", async () => {
  const f = fixture();
  assert.equal(f.current(true), null);
  const first = f.click();
  const repeated = f.click();
  assert.deepEqual({ ...f.current(true) }, f.account);
  assert.equal(f.current(true), null);
  await Promise.all([first, repeated]);
  assert.deepEqual(f.calls, [["/skydive/open", []]]);
  assert.equal(f.blocked(), 2);
  f.account.accountID = "b";
  assert.equal(f.current(false).accountID, "b");
  f.clients.push(f.clients[0]);
  assert.equal(f.current(false), null);
  f.clients.pop();
  f.clients[0].checkGate = () => false;
  assert.equal(f.current(false), null);
});

test("portable Skydive reports an error and allows a later retry", async () => {
  const f = fixture();
  f.runtime.callBridge = () => ({ status: "failed", message: "unavailable" });
  await f.click();
  assert.deepEqual(f.toasts[0], ["unavailable", "error"]);
  f.runtime.callBridge = () => { throw Error("private details"); };
  await f.click();
  assert.equal(f.toasts.length, 2);
  assert.doesNotMatch(f.toasts[1][0], /private details/);
  assert.equal(f.current(true), null);
});
