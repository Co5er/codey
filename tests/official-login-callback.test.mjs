import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createModuleGraph, createStub, collectElements, elementProps, elementType, textContent } from "./helpers/jsx-tree.mjs";

function harness(invoke, extra = {}) {
  const Button = createStub("Button");
  const TextArea = createStub("TextArea");
  const module = createModuleGraph(new URL("../src/OfficialLoginCallback.tsx", import.meta.url), {
    stubs: {
      "./api": { invoke },
      "./appUtils": { errorText: (error) => error.message },
      "./components/ui": { Button, TextArea },
    },
  });
  const refs = [];
  let refCursor = 0;
  let cleanup;
  module.react.useRef = (initial) => refs[refCursor++] ?? (refs[refCursor - 1] = { current: initial });
  module.react.useEffect = (effect) => { cleanup ??= effect(); };
  let props = {
    loginId: "current-login",
    command: "submit_official_account_siwc_callback",
    ...extra,
  };
  const render = (next = {}) => {
    props = { ...props, ...next };
    module.restart();
    refCursor = 0;
    const tree = module.exports.OfficialLoginCallback(props);
    return {
      tree,
      text: textContent(tree),
      input: elementProps(collectElements(tree, (node) => elementType(node) === TextArea)[0]),
      button: elementProps(collectElements(tree, (node) => elementType(node) === Button)[0]),
    };
  };
  return { render, unmount: () => cleanup?.() };
}

for (const flow of ["login", "siwc"]) {
  test(flow + " receipt submits through its own session and clears on acceptance", async () => {
    const calls = [];
    const command = "submit_official_account_" + flow + "_callback";
    const form = harness(async (...args) => { calls.push(args); return { status: "accepted" }; }, { command });
    assert.equal(form.render().button.disabled, true);
    form.render().input.onChange({ target: { value: "  http://127.0.0.1:1455/auth/callback?code=test&state=test  " } });
    form.render().button.onClick();
    await setImmediate();
    assert.deepEqual(calls, [[command, {
      loginId: "current-login",
      credential: "http://127.0.0.1:1455/auth/callback?code=test&state=test",
    }]]);
    const view = form.render();
    assert.equal(view.input.value, "");
    assert.equal(view.input.disabled, true);
    assert.equal(view.button.disabled, true);
    assert.match(view.text, /回执已接收/);
    assert.equal(view.input.autoComplete, "off");
  });
}

test("invalid receipt keeps input editable and allows a corrected retry", async () => {
  let attempts = 0;
  const form = harness(async () => {
    if (++attempts === 1) throw new Error("回执不属于本次授权");
    return { status: "accepted" };
  });
  form.render().input.onChange({ target: { value: "wrong-receipt" } });
  form.render().button.onClick();
  await setImmediate();
  let view = form.render();
  assert.equal(view.input.value, "wrong-receipt");
  assert.equal(view.input.disabled, false);
  assert.match(view.text, /不属于本次授权/);
  view.input.onChange({ target: { value: "corrected-receipt" } });
  form.render().button.onClick();
  await setImmediate();
  assert.equal(attempts, 2);
  assert.match(form.render().text, /回执已接收/);
});

test("double-clicking cannot submit twice before a render", async () => {
  let resolve;
  let calls = 0;
  const form = harness(() => { calls++; return new Promise((done) => { resolve = done; }); });
  form.render().input.onChange({ target: { value: "receipt" } });
  const button = form.render().button;
  button.onClick();
  button.onClick();
  assert.equal(calls, 1);
  assert.equal(form.render().button.loading, true);
  resolve({ status: "accepted" });
  await setImmediate();
  assert.equal(form.render().button.disabled, true);
});

test("closed dialogs ignore late results and fresh sessions start empty", async () => {
  let resolve;
  const form = harness(() => new Promise((done) => { resolve = done; }));
  form.render().input.onChange({ target: { value: "receipt" } });
  form.render().button.onClick();
  form.unmount();
  resolve({ status: "accepted" });
  await setImmediate();
  assert.doesNotMatch(form.render().text, /回执已接收/);
  const next = harness(async () => ({}), { loginId: "new-login" }).render();
  assert.equal(next.input.value, "");
  assert.equal(next.button.disabled, true);
});

test("terminal errors disable submission while unavailable loopback is only a warning", () => {
  const form = harness(() => { throw new Error("must not submit"); }, {
    warning: "自动回调端口暂不可用",
  });
  form.render().input.onChange({ target: { value: "receipt" } });
  assert.equal(form.render().button.disabled, false);
  assert.match(form.render().text, /端口暂不可用/);
  const ended = form.render({ disabled: true });
  assert.equal(ended.input.disabled, true);
  assert.equal(ended.button.disabled, true);
  ended.button.onClick();
});
