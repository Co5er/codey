import assert from "node:assert/strict";
import test from "node:test";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const appearance = await loadTypeScriptModule(new URL("../src/appearance.ts", import.meta.url));
const { normalizeAppearance, DEFAULT_APPEARANCE, APPEARANCE_STORAGE_KEY, loadAppearance, saveAppearance, applyAppearance, installAppearanceWheel } = appearance;

test("appearance validates saved settings and clamps the usable size range", () => {
  for (const value of [null, {}, "bad", { font: "url(remote)", fontSize: NaN }]) {
    assert.deepEqual(normalizeAppearance(value), DEFAULT_APPEARANCE);
  }
  assert.deepEqual(normalizeAppearance({ font: "yahei", fontSize: 100 }), { font: "yahei", fontSize: 20 });
  assert.equal(normalizeAppearance({ fontSize: -1 }).fontSize, 12);
  assert.equal(normalizeAppearance({ fontSize: 15.8 }).fontSize, 16);
});

test("appearance persists independently and tolerates unavailable storage", () => {
  const values = new Map([["unrelated-setting", "keep"]]);
  globalThis.window = { localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) } };
  assert.deepEqual(loadAppearance(), DEFAULT_APPEARANCE);
  assert.equal(saveAppearance({ font: "song", fontSize: 18 }), true);
  assert.deepEqual(loadAppearance(), { font: "song", fontSize: 18 });
  assert.equal(values.get("unrelated-setting"), "keep");
  values.set(APPEARANCE_STORAGE_KEY, "invalid json");
  assert.deepEqual(loadAppearance(), DEFAULT_APPEARANCE);
  Object.defineProperty(window, "localStorage", { get() { throw new Error("denied"); } });
  assert.deepEqual(loadAppearance(), DEFAULT_APPEARANCE);
  assert.equal(saveAppearance(DEFAULT_APPEARANCE), false);
  delete globalThis.window;
});

test("appearance changes only its scope and restores the original font", () => {
  const values = new Map();
  const scope = { dataset: {}, style: { setProperty: (key, value) => values.set(key, value), removeProperty: key => values.delete(key) } };
  applyAppearance(scope, { font: "yahei", fontSize: 18 });
  assert.equal(scope.dataset.codeyFont, "custom");
  assert.match(values.get("--codey-ui-font"), /Microsoft YaHei/);
  assert.equal(Number(values.get("--codey-ui-scale")), 18 / 14);
  applyAppearance(scope, DEFAULT_APPEARANCE);
  assert.equal(scope.dataset.codeyFont, undefined);
  assert.equal(values.has("--codey-ui-font"), false);
  assert.equal(values.get("--codey-ui-scale"), "1");
});

test("Ctrl wheel is scoped, throttled and disposed without hijacking ordinary scrolling", () => {
  let listener;
  const changes = [];
  const scope = {
    addEventListener(type, callback, options) { assert.equal(type, "wheel"); assert.deepEqual(options, { passive: false, capture: true }); listener = callback; },
    removeEventListener(type, callback, capture) { assert.equal(type, "wheel"); assert.equal(callback, listener); assert.equal(capture, true); listener = null; },
  };
  const dispose = installAppearanceWheel(scope, value => changes.push(value));
  const send = (overrides = {}) => {
    const event = { ctrlKey: true, altKey: false, metaKey: false, deltaY: -120, timeStamp: 100,
      prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...overrides };
    listener(event);
    return event;
  };
  assert.equal(send({ ctrlKey: false }).prevented, false);
  assert.equal(send({ altKey: true }).prevented, false);
  assert.equal(send({ deltaY: 0 }).prevented, false);
  assert.equal(send().prevented, true);
  assert.equal(send({ timeStamp: 110 }).stopped, true);
  send({ timeStamp: 200, deltaY: 120 });
  assert.deepEqual(changes, [1, -1]);
  dispose();
  assert.equal(listener, null);
});
