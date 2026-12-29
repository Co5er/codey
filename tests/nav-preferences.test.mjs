import assert from "node:assert/strict";
import test from "node:test";

import { createModuleGraph } from "./helpers/jsx-tree.mjs";

const moduleUrl = new URL("../src/navPreferences.ts", import.meta.url);
const HIDEABLE = ["prompt", "subagents", "plugins", "storageCleanup"];
const CORE = ["overview", "models", "mcp", "skills", "system"];

const pure = createModuleGraph(moduleUrl).exports;

test("only the four peripheral pages can be hidden; core pages never can", () => {
  assert.deepEqual([...pure.HIDEABLE_NAV_PAGES], HIDEABLE);
  for (const page of HIDEABLE) assert.equal(pure.isHideableNavPage(page), true, page);
  for (const page of [...CORE, "", "unknown", null, undefined, 1]) assert.equal(pure.isHideableNavPage(page), false, String(page));
});

test("stored preferences are normalized: unknown or core pages dropped, duplicates removed, order fixed", () => {
  for (const value of [null, undefined, "prompt", 1, {}, { 0: "prompt", length: 1 }]) {
    assert.deepEqual(pure.normalizeHiddenNavPages(value), []);
  }
  assert.deepEqual(pure.normalizeHiddenNavPages([]), []);
  assert.deepEqual(
    pure.normalizeHiddenNavPages(["storageCleanup", "overview", "prompt", "system", "prompt", "nope", 3, null, "models", "mcp", "skills"]),
    ["prompt", "storageCleanup"],
  );
  assert.deepEqual(pure.normalizeHiddenNavPages([...HIDEABLE].reverse()), HIDEABLE);
});

test("hiding and showing a page keeps the list unique and ordered", () => {
  assert.deepEqual(pure.withNavPageHidden([], "plugins", true), ["plugins"]);
  assert.deepEqual(pure.withNavPageHidden(["plugins"], "prompt", true), ["prompt", "plugins"]);
  assert.deepEqual(pure.withNavPageHidden(["prompt", "plugins"], "plugins", true), ["prompt", "plugins"]);
  assert.deepEqual(pure.withNavPageHidden(["prompt", "plugins"], "prompt", false), ["plugins"]);
  assert.deepEqual(pure.withNavPageHidden(["plugins"], "prompt", false), ["plugins"]);
});

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
function restoreWindow() {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete globalThis.window;
}

// 侧栏与系统设置页共用的偏好仓库：这里换上能看到订阅函数的 React 桩和内存版 window。
// 同一个用例里可以多次调用，后一次的 window 取代前一次，用例结束时统一还原。
function navStore(t, { values = new Map(), storage } = {}) {
  const windowListeners = new Map();
  const localStorage = storage ?? {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage,
      addEventListener(type, listener) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(listener);
      },
      removeEventListener(type, listener) { windowListeners.get(type)?.delete(listener); },
    },
  });
  t.after(restoreWindow);
  let store;
  const react = { useSyncExternalStore: (subscribe, getSnapshot) => { store = { subscribe, getSnapshot }; return getSnapshot(); } };
  const nav = createModuleGraph(moduleUrl, { stubs: { react } }).exports;
  return {
    nav, values,
    read: () => nav.useNavPreferences(),
    subscribe(listener) { nav.useNavPreferences(); return store.subscribe(listener); },
    storageListeners: () => windowListeners.get("storage")?.size ?? 0,
    // 另一个窗口写入本机存储后，当前窗口收到的 storage 事件。
    writeFromAnotherWindow(key, value) {
      if (value === null) values.delete(key); else values.set(key, value);
      for (const listener of windowListeners.get("storage") ?? []) listener({ key });
    },
  };
}

test("every page is shown by default, and the preference survives a reload", (t) => {
  const first = navStore(t);
  assert.deepEqual(first.read(), { hiddenPages: [], saved: true });
  first.nav.setHiddenNavPages(["storageCleanup", "prompt", "overview", "prompt"]);
  assert.deepEqual(first.read(), { hiddenPages: ["prompt", "storageCleanup"], saved: true });
  assert.equal(first.values.get(first.nav.NAV_PREFERENCES_STORAGE_KEY), '["prompt","storageCleanup"]');
  assert.deepEqual([...first.values.keys()], [first.nav.NAV_PREFERENCES_STORAGE_KEY], "no other preference is touched");

  // 重新载入控制台：新的模块实例从本机存储读回同一份偏好。
  const reloaded = navStore(t, { values: first.values });
  assert.deepEqual(reloaded.read(), { hiddenPages: ["prompt", "storageCleanup"], saved: true });
});

test("corrupt or hostile stored values fall back to showing every page", (t) => {
  for (const stored of ["not json", "{}", '"prompt"', '["overview","system"]', "null"]) {
    const store = navStore(t, { values: new Map([[pure.NAV_PREFERENCES_STORAGE_KEY, stored]]) });
    assert.deepEqual(store.read().hiddenPages, [], stored);
  }
});

test("subscribers are notified once per change and keep a stable snapshot in between", (t) => {
  const store = navStore(t);
  let notifications = 0;
  const unsubscribe = store.subscribe(() => { notifications += 1; });
  const initial = store.read();
  assert.equal(store.read(), initial, "an unchanged preference must not re-render its readers");

  store.nav.setHiddenNavPages(["plugins"]);
  assert.equal(notifications, 1);
  const changed = store.read();
  assert.notEqual(changed, initial);
  assert.deepEqual(changed.hiddenPages, ["plugins"]);
  assert.equal(store.read(), changed);

  unsubscribe();
  store.nav.setHiddenNavPages([]);
  assert.equal(notifications, 1, "an unsubscribed reader hears nothing more");
  assert.deepEqual(store.read().hiddenPages, []);
});

test("a change made in another window is picked up, and unrelated storage writes are ignored", (t) => {
  const store = navStore(t);
  let notifications = 0;
  store.subscribe(() => { notifications += 1; });
  const key = store.nav.NAV_PREFERENCES_STORAGE_KEY;

  store.writeFromAnotherWindow("codey-console-appearance-v1", '{"font":"yahei"}');
  assert.equal(notifications, 0);
  store.writeFromAnotherWindow(key, '["subagents","models"]');
  assert.equal(notifications, 1);
  assert.deepEqual(store.read(), { hiddenPages: ["subagents"], saved: true });

  // 内容没变的重复事件不通知，快照保持原样。
  const snapshot = store.read();
  store.writeFromAnotherWindow(key, '["subagents"]');
  assert.equal(notifications, 1);
  assert.equal(store.read(), snapshot);

  // storage.clear() 触发的事件不带 key：偏好回到默认。
  store.values.clear();
  store.writeFromAnotherWindow(null, null);
  assert.equal(notifications, 2);
  assert.deepEqual(store.read().hiddenPages, []);
});

test("the storage listener lives only while someone is subscribed, and resubscribing catches up", (t) => {
  const store = navStore(t);
  assert.equal(store.storageListeners(), 0, "reading alone attaches nothing to the window");
  const first = store.subscribe(() => {});
  const second = store.subscribe(() => {});
  assert.equal(store.storageListeners(), 1, "one window listener serves every subscriber");
  first();
  assert.equal(store.storageListeners(), 1);
  second();
  assert.equal(store.storageListeners(), 0);

  // 无人订阅期间另一个窗口改了偏好：没有事件可收，重新订阅时补读。
  store.values.set(store.nav.NAV_PREFERENCES_STORAGE_KEY, '["plugins"]');
  assert.deepEqual(store.read().hiddenPages, [], "still the cached value before anyone subscribes again");
  store.subscribe(() => {});
  assert.deepEqual(store.read().hiddenPages, ["plugins"]);
});

test("unavailable storage keeps the change for this session and reports it as unsaved", (t) => {
  const denied = navStore(t, { storage: { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } } });
  assert.deepEqual(denied.read(), { hiddenPages: [], saved: true });
  denied.nav.setHiddenNavPages(["prompt"]);
  assert.deepEqual(denied.read(), { hiddenPages: ["prompt"], saved: false });
  assert.equal(denied.nav.saveHiddenNavPages(["prompt"]), false);
  assert.deepEqual(denied.nav.loadHiddenNavPages(), []);
});
