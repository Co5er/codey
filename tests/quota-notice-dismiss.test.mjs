import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { FakeElementCore } from "./helpers/fake-element.mjs";

const root = new URL("../", import.meta.url);
const bridgeSource = await readFile(
  new URL("public/codey-bridge.js", root),
  "utf8",
);
const source = await readFile(
  new URL("public/quota-notice-dismiss.js", root),
  "utf8",
);

class FakeElement extends FakeElementCore {
  constructor(tagName = "div", text = "") {
    super(tagName, { connected: true });
    this.textContent = text;
    this.clicks = 0;
    const rawStyleValue = this.style.getPropertyValue;
    this.style.getPropertyValue = (name) => rawStyleValue(name).replace(/:important$/, "");
    this.style.getPropertyPriority = (name) => rawStyleValue(name).endsWith(":important") ? "important" : "";
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent || "";
    return [
      this._textContent || "",
      ...this.children.map((child) => child.textContent || ""),
    ].join(" ");
  }

  set textContent(value) {
    this._textContent = String(value);
  }

  click() {
    this.dispatchEvent({ type: "click" });
  }
}

const createElement = (tagName, text = "") => new FakeElement(tagName, text);

function findById(rootElement, id) {
  if (rootElement.id === id) return rootElement;
  for (const child of rootElement.children) {
    const match = findById(child, id);
    if (match) return match;
  }
  return null;
}

function findAll(rootElement, predicate) {
  const matches = predicate(rootElement) ? [rootElement] : [];
  for (const child of rootElement.children) {
    matches.push(...findAll(child, predicate));
  }
  return matches;
}

function createBusyTree({ depth = 2, width = 6 } = {}) {
  const top = createElement("div");
  let level = [top];
  for (let currentDepth = 0; currentDepth < depth; currentDepth += 1) {
    const next = [];
    for (const parent of level) {
      for (let index = 0; index < width; index += 1) {
        next.push(parent.appendChild(createElement("div", "unrelated content")));
      }
    }
    level = next;
  }
  return top;
}

function createWideTree(width = 600) {
  const top = createElement("div");
  for (let index = 0; index < width; index += 1) {
    top.appendChild(createElement("div", "unrelated content"));
  }
  return { top };
}

function createRuntime({ beforeInstall, weakMap = WeakMap, realDispatcher = false } = {}) {
  const html = createElement("html");
  const body = html.appendChild(createElement("body"));
  let mutationCallback = null;
  let subscriptions = 0;
  let unsubscriptions = 0;
  const scopedObservers = [];
  class ScopedMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      scopedObservers.push(this);
    }
    observe(target, options) {
      if (realDispatcher && target === html && options.childList) {
        mutationCallback = this.callback;
        return;
      }
      assert.deepEqual(Object.keys(options).sort(), ["characterData", "subtree"]);
      assert.equal(options.characterData, true);
      assert.equal(options.subtree, true);
      assert.notEqual(target, html);
      this.targets.add(target);
    }
    disconnect() { this.targets.clear(); }
  }
  const window = {
    clearTimeout() {},
    getComputedStyle: (element) => ({
      display: element?.classList?.contains?.("contents") ? "contents" : "block",
      position: "static",
    }),
  };
  const document = {
    body,
    documentElement: html,
    createElement,
    getElementById: (id) => findById(html, id),
    querySelectorAll: (selector) => html.querySelectorAll(selector),
  };
  window.window = window;
  const timers = [];
  window.setTimeout = (callback) => {
    timers.push(callback);
    return timers.length;
  };
  window.clearTimeout = (timer) => {
    timers[timer - 1] = null;
  };
  const flushNextTimer = () => {
    const index = timers.findIndex(Boolean);
    if (index < 0) return;
    const callback = timers[index];
    timers[index] = null;
    callback();
  };
  const flushTimers = () => {
    while (timers.some(Boolean)) {
      for (let index = 0; index < timers.length; index += 1) {
        const callback = timers[index];
        timers[index] = null;
        callback?.();
      }
    }
  };
  const sandbox = {
    document,
    Element: FakeElement,
    HTMLElement: FakeElement,
    MutationObserver: ScopedMutationObserver,
    WeakMap: weakMap,
    window,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(bridgeSource, context);
  if (!realDispatcher) {
    window.__codeyMutationDispatcher = {
      subscribe(callback) {
        subscriptions += 1;
        mutationCallback = callback;
        return () => { unsubscriptions += 1; };
      },
    };
  }
  beforeInstall?.({ body, document, window });
  vm.runInContext(source, context);
  return {
    body,
    document,
    flushNextTimer,
    flushTimers,
    window,
    emit(mutations, { flush = true } = {}) {
      mutationCallback?.(mutations);
      if (flush) flushTimers();
    },
    emitText(target) {
      for (const observer of scopedObservers) {
        if ([...observer.targets].some(root => root.contains(target))) {
          observer.callback([{ type: "characterData", target }]);
        }
      }
      flushTimers();
    },
    get textObservationCount() {
      return scopedObservers.reduce((sum, observer) => sum + observer.targets.size, 0);
    },
    get subscriptions() {
      return subscriptions;
    },
    get unsubscriptions() {
      return unsubscriptions;
    },
  };
}

function appendNotice(body, {
  title = "Codex 和工作使用额度已用完",
  bodyText = "你的速率限制将于 17:31 重置。立即升级，或使用一次速率限制重置机会。",
  resetLabel = "重置使用量",
} = {}) {
  const notice = body.appendChild(createElement("section"));
  notice.appendChild(createElement("h2", title));
  notice.appendChild(createElement("p", bodyText));
  const actions = notice.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", resetLabel));
  const upgrade = actions.appendChild(createElement("button", "升级"));
  return { actions, notice, reset, upgrade };
}

const findCloseButton = (notice) =>
  notice.querySelector('[data-codey-quota-notice-close="true"]');

function appendNativeResetBanner(body, { exhausted = false, dismissLabel = "关闭速率限制重置横幅" } = {}) {
  const card = body.appendChild(createElement("section"));
  const content = card.appendChild(createElement("div"));
  content.appendChild(createElement("svg"));
  const copy = content.appendChild(createElement("div"));
  const titleRow = copy.appendChild(createElement("div"));
  const title = titleRow.appendChild(createElement("div", exhausted
    ? "Codex 和工作使用额度已用完"
    : "你有一次可用的用量重置机会"));
  const description = copy.appendChild(createElement("div", exhausted
    ? "你的速率限制将于 17:31 重置。"
    : "查看可用的用量重置次数，并选择使用时间"));
  const actions = card.appendChild(createElement("div"));
  actions.appendChild(createElement("button", exhausted ? "重置使用量" : "查看重置次数"));
  let nativeClose = null;
  if (dismissLabel) {
    nativeClose = actions.appendChild(createElement("button", "×"));
    nativeClose.setAttribute("aria-label", dismissLabel);
    nativeClose.addEventListener("click", () => { nativeClose.clicks += 1; });
  }
  if (!exhausted) {
    // Codex 26.1103: these descriptions are translator notes, not displayed copy.
    title.__reactProps$test = { children: { props: {
      id: "codex.rateLimitResetHomeBanner.title",
      defaultMessage: "You have a usage limit reset available",
      description: "Title shown in the home banner when a Codex rate limit reset credit is available",
    } } };
    description.__reactProps$test = { children: { props: {
      id: "codex.rateLimitResetHomeBanner.description",
      defaultMessage: "View your available resets and choose when to use them",
      description: "Description shown in the home banner when a Codex rate limit reset credit is available",
    } } };
  }
  return { card, title, description, actions, nativeClose };
}

// Codex 26.1111 recovery layout (uWmg.B inside the JzLx.G portal shell).
function appendRecoveryUsageBanner(parent, { portal = true, nativeDismissLabel = null } = {}) {
  let outer = null;
  let cardParent = parent;
  if (portal) {
    outer = parent.appendChild(createElement("div"));
    outer.classList.add("contents");
    cardParent = outer.appendChild(createElement("div"));
    cardParent.classList.add("contents");
  }
  const card = cardParent.appendChild(createElement("aside"));
  card.setAttribute("role", "status");
  card.setAttribute("aria-live", "polite");
  outer ||= card;
  const icon = card.appendChild(createElement("span"));
  icon.setAttribute("aria-hidden", "true");
  icon.appendChild(createElement("svg"));
  const row = card.appendChild(createElement("div"));
  const copy = row.appendChild(createElement("div"));
  copy.appendChild(createElement("h3", "Codex 和工作使用额度已用完"));
  copy.appendChild(createElement("div")).appendChild(createElement(
    "span",
    "你的速率限制将于 11月29日 13:15 重置。立即升级，或使用一次速率限制重置机会。",
  ));
  const actions = row.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "重置使用量"));
  const upgrade = actions.appendChild(createElement("button", "升级"));
  for (const control of [reset, upgrade]) {
    control.addEventListener("click", () => { control.clicks += 1; });
  }
  let nativeClose = null;
  if (nativeDismissLabel) {
    nativeClose = actions.appendChild(createElement("button"));
    nativeClose.appendChild(createElement("svg"));
    nativeClose.setAttribute("aria-label", nativeDismissLabel);
    nativeClose.addEventListener("click", () => { nativeClose.clicks += 1; });
  }
  return { actions, card, copy, icon, nativeClose, outer, reset, row, upgrade };
}

const closeButtonsIn = (rootElement) => findAll(
  rootElement,
  (element) => element.getAttribute("data-codey-quota-notice-close") === "true",
);

test("closes the whole Codex 26.1111 recovery usage card instead of leaving its icon shell", () => {
  for (const portal of [true, false]) {
    const runtime = createRuntime();
    const dock = runtime.body.appendChild(createElement("div"));
    const banner = appendRecoveryUsageBanner(dock, { portal });
    const composer = dock.appendChild(createElement("form"));
    composer.appendChild(createElement("textarea"));
    runtime.emit([{ addedNodes: [banner.outer], target: dock, type: "childList" }]);

    const closes = closeButtonsIn(dock);
    assert.equal(closes.length, 1, `portal=${portal}`);
    // The close control belongs on the visible card, not on the content row or
    // on a display: contents portal shell that has no box of its own.
    assert.equal(closes[0].parentElement, banner.card, `portal=${portal}`);
    assert.equal(banner.card.style.position, "relative:important");
    closes[0].click();
    assert.equal(banner.outer.style.display, "none:important", `portal=${portal}`);
    assert.equal(banner.outer.getAttribute("aria-hidden"), "true");
    assert.equal(banner.row.style.display, undefined);
    assert.equal(banner.icon.style.display, undefined);
    assert.equal(composer.style.display, undefined);
    assert.equal(banner.reset.clicks, 0);
    assert.equal(banner.upgrade.clicks, 0);
    assert.equal(closeButtonsIn(dock).length, 0);

    runtime.window.__codeyQuotaNoticeDismiss.scan(dock);
    assert.equal(closeButtonsIn(dock).length, 0);
    assert.equal(banner.outer.style.display, "none:important");
  }
});

test("dismiss on the recovery copy block hides the whole card shell", () => {
  const runtime = createRuntime();
  const dock = runtime.body.appendChild(createElement("div"));
  const banner = appendRecoveryUsageBanner(dock);
  dock.appendChild(createElement("form")).appendChild(createElement("textarea"));
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(banner.copy), true);
  assert.equal(banner.outer.style.display, "none:important");
  assert.equal(banner.row.style.display, undefined);
});

test("keeps the native recovery banner dismiss control as the only close", () => {
  for (const label of ["不再显示用量横幅", "關閉用量橫幅", "Dismiss usage banner"]) {
    const runtime = createRuntime();
    const dock = runtime.body.appendChild(createElement("div"));
    const banner = appendRecoveryUsageBanner(dock, { nativeDismissLabel: label });
    runtime.emit([{ addedNodes: [banner.outer], target: dock, type: "childList" }]);
    assert.equal(closeButtonsIn(dock).length, 0, label);
    assert.equal(banner.outer.style.display, undefined, label);
    assert.equal(banner.nativeClose.clicks, 0, label);
  }
});

test("aria-hidden siblings with text or controls still bound the dismissed card", () => {
  for (const variant of ["text", "control"]) {
    const runtime = createRuntime();
    const shell = runtime.body.appendChild(createElement("div"));
    const { notice } = appendNotice(shell);
    const sibling = shell.appendChild(createElement("div", variant === "text" ? "其他面板" : ""));
    sibling.setAttribute("aria-hidden", "true");
    if (variant === "control") sibling.appendChild(createElement("button", "打开"));
    runtime.window.__codeyQuotaNoticeDismiss.scan(shell);
    const close = findCloseButton(shell);
    assert.equal(close?.parentElement, notice, variant);
    close.click();
    assert.equal(notice.style.display, "none:important", variant);
    assert.equal(shell.style.display, undefined, variant);
    assert.equal(sibling.style.display, undefined, variant);
  }
});

test("does not turn native reset-availability translator notes into two quota notices", () => {
  for (const dismissLabel of ["关闭速率限制重置横幅", null]) {
    const runtime = createRuntime();
    const main = runtime.body.appendChild(createElement("main"));
    const { card, title, description, nativeClose } = appendNativeResetBanner(main, { dismissLabel });
    runtime.window.__codeyQuotaNoticeDismiss.scan(main);
    runtime.emit([{ addedNodes: [title, description], target: card, type: "childList" }]);
    assert.equal(findCloseButton(card), null);
    assert.equal(runtime.window.__codeyQuotaNoticeDismiss.isQuotaNotice(card), false);
    assert.equal(card.style.display, undefined);
    assert.equal(title.style.display, undefined);
    assert.equal(description.style.display, undefined);
    if (nativeClose) assert.equal(nativeClose.clicks, 0);
  }
});

test("leaves native quota dismiss controls alone across translated labels", () => {
  for (const dismissLabel of ["关闭速率限制重置横幅", "Dismiss rate limit reset banner", "Close"]) {
    const runtime = createRuntime();
    const main = runtime.body.appendChild(createElement("main"));
    const { card, nativeClose } = appendNativeResetBanner(main, { exhausted: true, dismissLabel });
    runtime.window.__codeyQuotaNoticeDismiss.scan(main);
    runtime.window.__codeyQuotaNoticeDismiss.scan(card);
    assert.equal(findCloseButton(card), null);
    assert.equal(nativeClose.parentElement.isConnected, true);
    assert.equal(nativeClose.clicks, 0);
    assert.equal(card.style.display, undefined);
  }
});

test("adds only one close control to a deeply wrapped quota card without native dismissal", () => {
  const runtime = createRuntime();
  const main = runtime.body.appendChild(createElement("main"));
  const { card, title, description } = appendNativeResetBanner(main, { exhausted: true, dismissLabel: null });
  runtime.window.__codeyQuotaNoticeDismiss.scan(main);
  runtime.emit([{ addedNodes: [title, description], target: card, type: "childList" }]);
  runtime.window.__codeyQuotaNoticeDismiss.scan(card);
  const closes = findAll(card, (element) => element.getAttribute("data-codey-quota-notice-close") === "true");
  assert.equal(closes.length, 1);
  assert.equal(closes[0].parentElement, card);
  closes[0].click();
  assert.equal(card.style.display, "none:important");
});

test("removes its injected close control when a native dismiss button arrives later", () => {
  const runtime = createRuntime();
  const main = runtime.body.appendChild(createElement("main"));
  const { card, actions } = appendNativeResetBanner(main, { exhausted: true, dismissLabel: null });
  runtime.window.__codeyQuotaNoticeDismiss.scan(main);
  assert.ok(findCloseButton(card));
  const nativeClose = actions.appendChild(createElement("button", "×"));
  nativeClose.setAttribute("aria-label", "Dismiss rate limit reset banner");
  nativeClose.addEventListener("click", () => { nativeClose.clicks += 1; });
  runtime.emit([{ addedNodes: [nativeClose], target: actions, type: "childList" }]);
  assert.equal(findCloseButton(card), null);
  assert.equal(card.style.display, undefined);
  assert.equal(nativeClose.clicks, 0);
});

test("scans a quota notice that exists before the script is installed", () => {
  let notice = null;
  const runtime = createRuntime({
    beforeInstall({ body }) {
      ({ notice } = appendNotice(body));
    },
  });

  runtime.flushTimers();
  assert.ok(findCloseButton(notice));
});

test("adds an accessible close button to an existing quota notice", () => {
  const runtime = createRuntime();
  const { notice } = appendNotice(runtime.body);
  runtime.emit([{ addedNodes: [notice], target: runtime.body, type: "childList" }]);

  const close = findCloseButton(notice);
  assert.ok(close);
  assert.equal(close.tagName, "BUTTON");
  assert.equal(close.getAttribute("type"), "button");
  assert.equal(close.getAttribute("aria-label"), "关闭使用额度提示");
  assert.equal(close.getAttribute("title"), "关闭使用额度提示");
  assert.equal(close.textContent, "\u00d7");
  assert.equal(notice.getAttribute("data-codey-quota-notice"), "true");
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.snapshot().observerInstalled, true);
});

test("matches the English out-of-usage banner and closes it", () => {
  const runtime = createRuntime();
  const { notice } = appendNotice(runtime.body, {
    title: "You're out of Codex and Work usage",
    bodyText: "Your rate limit resets on 22:37. Upgrade or use one of your rate limit resets now.",
    resetLabel: "Reset usage",
  });
  runtime.emit([{ addedNodes: [notice], target: runtime.body, type: "childList" }]);

  const close = findCloseButton(notice);
  assert.ok(close);
  close.click();
  assert.equal(notice.style.display, "none:important");
});

test("closes the Codex 26.1103 generic usage banner without hiding its composer", () => {
  for (const title of [
    "You're out of usage until 15:09",
    "You\u2019re out of usage until 15:09",
    "You\u2019re out of usage for now",
  ]) {
    const runtime = createRuntime();
    const dock = runtime.body.appendChild(createElement("div"));
    const banner = dock.appendChild(createElement("section"));
    const textBlock = banner.appendChild(createElement("div"));
    textBlock.appendChild(createElement("h2", title));
    textBlock.appendChild(createElement("p", "Explore your options to get more usage"));
    const action = banner.appendChild(createElement("button", "Get more usage"));
    const composer = dock.appendChild(createElement("form"));
    composer.appendChild(createElement("textarea"));
    runtime.emit([{ addedNodes: [banner], target: dock, type: "childList" }]);

    const close = findCloseButton(banner);
    assert.ok(close, title);
    assert.equal(close.parentElement, banner);
    assert.equal(findCloseButton(textBlock), null);
    close.click();
    assert.equal(banner.style.display, "none:important");
    assert.equal(composer.style.display, undefined);
    assert.equal(action.clicks, 0);
  }
});

test("recognizes generic usage titles with only the new action or support text", () => {
  for (const withAction of [false, true]) {
    const runtime = createRuntime();
    const banner = runtime.body.appendChild(createElement("section"));
    banner.appendChild(createElement("h2", "You're out of usage until 15:09"));
    if (withAction) banner.appendChild(createElement("button", "Get more usage"));
    else banner.appendChild(createElement("p", "Explore your options to get more usage"));
    runtime.window.__codeyQuotaNoticeDismiss.scan(banner);
    assert.ok(findCloseButton(banner));
  }
});

test("uses Codex usageRequest message IDs independently of translated display copy", () => {
  for (const descriptionId of ["ownerDescription", "memberDescription"]) {
    const runtime = createRuntime();
    const banner = runtime.body.appendChild(createElement("section"));
    const textBlock = banner.appendChild(createElement("div"));
    const title = textBlock.appendChild(createElement("h2", "利用できる使用量がありません"));
    title.__reactProps$test = { children: { props: { id: "codex.usageRequest.exhausted" } } };
    const description = textBlock.appendChild(createElement("p", "詳細を確認してください"));
    description.__reactProps$test = { children: { props: { id: "codex.usageRequest." + descriptionId } } };
    const action = banner.appendChild(createElement("button", "詳細を見る"));
    action.__reactProps$test = { children: { props: { id: "codex.usageRequest.manageUsage" } } };
    runtime.window.__codeyQuotaNoticeDismiss.scan(banner);

    const close = findCloseButton(banner);
    assert.ok(close);
    assert.equal(close.parentElement, banner);
    close.click();
    assert.equal(banner.style.display, "none:important");
    assert.equal(action.clicks, 0);
  }
});

test("closes localized backend usage banners without requiring translated message IDs", () => {
  for (const title of [
    "你的使用额度已用完，将于 11月16日 11:44 重置",
    "当前用量已用完",
    "你目前已達使用額度上限，將於 11月16日 重設",
    "You're out of usage",
  ]) {
    const runtime = createRuntime();
    const host = runtime.body.appendChild(createElement("div"));
    const banner = host.appendChild(createElement("section"));
    banner.appendChild(createElement("strong", title));
    banner.appendChild(createElement("p", "了解获取更多使用额度的可选方案"));
    const action = banner.appendChild(createElement("button", "获取更多使用额度"));
    const composer = host.appendChild(createElement("form"));
    composer.appendChild(createElement("textarea"));
    runtime.window.__codeyQuotaNoticeDismiss.scan(host);
    const close = findCloseButton(banner);
    assert.ok(close, title);
    close.click();
    assert.equal(banner.style.display, "none:important");
    assert.equal(composer.style.display, undefined);
    assert.equal(action.clicks, 0);
  }
});

// Native 26.1103: u2kD.Du / backend-provided rate_limit_upsell banner types.
const backendQuotaBannerTypes = [
  "workspace_member_usage_limit_reached", "workspace_owner_usage_limit_reached",
  "workspace_member_credits_depleted", "workspace_owner_credits_depleted",
  "plus_rate_limit_reached", "plus_gpt6_rate_limit_reached", "prolite_rate_limit_reached",
  "pro_rate_limit_reached", "free_trial_rate_limit_reached", "go_trial_rate_limit_reached",
  "free_or_go_rate_limit_reached", "business_rate_limit_reached", "business_gpt6_rate_limit_reached",
  "cbp_rate_limit_reached", "legacy_rate_limit_reached", "selected_model_limit_reached",
  "image_generation_limit_reached", "luna_reserve",
];

test("all native backend quota variants are dismissible regardless of wording and CTA", () => {
  for (const bannerType of [...backendQuotaBannerTypes, "future_plan_rate_limit_reached"]) {
    for (const actionName of ["view_usage", "reset_usage", "request_usage", "open_pricing_dialog", null]) {
      const runtime = createRuntime();
      const host = runtime.body.appendChild(createElement("div"));
      const banner = host.appendChild(createElement("section"));
      banner.appendChild(createElement("h2", "今後の翻訳による見出し"));
      banner.appendChild(createElement("p", "今後の翻訳による説明"));
      const action = actionName ? banner.appendChild(createElement("button", "操作")) : null;
      banner.__reactFiber$test = {
        type: "section", memoizedProps: {},
        return: {
          type: function CardSurface() {}, memoizedProps: { title: "今後の翻訳による見出し" },
          return: {
            type: function BackendUsageBanner() {},
            memoizedProps: {
              banner: {
                banner_type: bannerType, title: "今後の翻訳による見出し",
                description: "今後の翻訳による説明",
                ctas: actionName ? [{ action: actionName, label: "操作" }] : [],
              },
            },
          },
        },
      };
      const composer = host.appendChild(createElement("form"));
      composer.appendChild(createElement("textarea"));
      runtime.emit([{ type: "childList", target: host, addedNodes: [banner] }]);
      const close = findCloseButton(banner);
      assert.ok(close, `${bannerType} / ${actionName}`);
      assert.equal(close.parentElement, banner);
      close.click();
      assert.equal(banner.style.display, "none:important");
      assert.equal(composer.style.display, undefined);
      if (action) assert.equal(action.clicks, 0);
    }
  }
});

test("backend metadata does not decorate normal panels, conversation text or sibling components", () => {
  const runtime = createRuntime();
  const host = runtime.body.appendChild(createElement("main"));
  const fixtures = [
    { banner_type: "billing_settings", title: "Plan", description: "Limits", ctas: [] },
    { banner_type: "plus_rate_limit_reached", title: "Incomplete data" },
    { title: "Usage", description: "80% remaining", ctas: [{ action: "view_usage" }] },
  ];
  for (const banner of fixtures) {
    const panel = host.appendChild(createElement("section"));
    panel.appendChild(createElement("h2", "Usage summary"));
    panel.__reactProps$test = { banner };
  }
  const quoted = host.appendChild(createElement("section"));
  quoted.setAttribute("data-turn-key", "quoted-native-data");
  quoted.__reactProps$test = { banner: { banner_type: "plus_rate_limit_reached", title: "Example", description: "Example", ctas: [] } };
  const sibling = host.appendChild(createElement("section"));
  sibling.__reactFiber$test = {
    type: "section", memoizedProps: {}, sibling: {},
    return: { type: function PageWithQuotaAndComposer() {}, memoizedProps: quoted.__reactProps$test },
  };
  runtime.window.__codeyQuotaNoticeDismiss.scan(host);
  for (const node of host.children) {
    assert.equal(findCloseButton(node), null);
    assert.equal(node.style.display, undefined);
  }
});

test("generic usage copy and new actions do not hide ordinary panels or message content", () => {
  const runtime = createRuntime();
  const main = runtime.body.appendChild(createElement("main"));
  const panel = main.appendChild(createElement("section"));
  panel.appendChild(createElement("h2", "Usage summary"));
  panel.appendChild(createElement("p", "80% remaining"));
  const action = panel.appendChild(createElement("button", "Get more usage"));
  action.__reactProps$test = { children: { props: { id: "codex.usageRequest.manageUsage" } } };
  const turn = main.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-quoted-banner");
  const quoted = turn.appendChild(createElement("section"));
  quoted.appendChild(createElement("h2", "You're out of usage until 15:09"));
  quoted.appendChild(createElement("p", "Explore your options to get more usage"));
  quoted.appendChild(createElement("button", "Get more usage"));
  const unconfirmed = main.appendChild(createElement("section"));
  unconfirmed.appendChild(createElement("h2", "You're out of usage until 15:09"));
  unconfirmed.appendChild(createElement("p", "Unrelated copy"));
  runtime.window.__codeyQuotaNoticeDismiss.scan(main);

  for (const element of [panel, quoted, unconfirmed]) {
    assert.equal(findCloseButton(element), null);
    assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(element), false);
    assert.equal(element.style.display, undefined);
  }
  assert.equal(action.clicks, 0);
});

test("matches the typographic-apostrophe English banner and anchors to the full card", () => {
  const runtime = createRuntime();
  const banner = runtime.body.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "You\u2019re out of Codex and Work usage"));
  textBlock.appendChild(createElement(
    "p",
    "Your rate limit resets on 23:09. Upgrade or use one of your rate limit resets now.",
  ));
  const actions = banner.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "Reset usage"));
  reset.setAttribute("aria-label", "Reset usage");
  reset.setAttribute("title", "Reset usage");
  actions.appendChild(createElement("button", "\u2726 Upgrade"));
  runtime.emit([{ addedNodes: [banner], target: runtime.body, type: "childList" }]);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  assert.equal(findCloseButton(textBlock), null);
  close.click();
  assert.equal(banner.style.display, "none:important");
});

test("anchors to the outer banner when only the upgrade action sibling is present", () => {
  const runtime = createRuntime();
  const row = runtime.body.appendChild(createElement("div"));
  const banner = row.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "You\u2019re out of Codex and Work usage"));
  textBlock.appendChild(createElement(
    "p",
    "Your rate limit resets on 23:09. Upgrade to continue.",
  ));
  const actions = banner.appendChild(createElement("div"));
  actions.appendChild(createElement("button", "\u2726 Upgrade"));
  const composer = row.appendChild(createElement("form"));
  composer.appendChild(createElement("textarea"));
  runtime.emit([{ addedNodes: [banner], target: row, type: "childList" }]);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  assert.equal(findCloseButton(textBlock), null);
  close.click();
  assert.equal(banner.style.display, "none:important");
  assert.equal(composer.style.display, undefined);
});

test("matches via React Fiber i18n message IDs even when display text is in an unsupported language", () => {
  const runtime = createRuntime();
  const banner = runtime.body.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  const heading = textBlock.appendChild(createElement("h2", "利用上限に達しました"));
  heading.__reactFiber$test = {
    child: {
      memoizedProps: {
        id: "codex.rateLimit.outOfUsage.title",
      },
      type: function FormattedMessage() {},
    },
    memoizedProps: {},
    type: "h2",
  };
  const description = textBlock.appendChild(createElement("p", "23:09 にリセットされます。"));
  description.__reactFiber$test = {
    child: {
      memoizedProps: {
        id: "codex.rateLimit.outOfUsage.description",
      },
      type: function FormattedMessage() {},
    },
    memoizedProps: {},
    type: "p",
  };
  const actions = banner.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "リセット"));
  reset.__reactProps$test = {
    "data-testid": "codex.rateLimit.resetUsage",
  };
  const upgrade = actions.appendChild(createElement("button", "アップグレード"));
  upgrade.__reactProps$test = {
    "data-testid": "codex.rateLimit.upgrade",
  };

  runtime.emit([{ addedNodes: [banner], target: runtime.body, type: "childList" }]);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  assert.equal(findCloseButton(textBlock), null);
  close.click();
  assert.equal(banner.style.display, "none:important");
});

test("matches via React Fiber quota component props and ignores normal usage panels", () => {
  const runtime = createRuntime();
  const page = runtime.body.appendChild(createElement("main"));

  const normalPanel = page.appendChild(createElement("section"));
  normalPanel.appendChild(createElement("h2", "Usage summary"));
  normalPanel.appendChild(createElement("p", "80% remaining"));
  normalPanel.__reactFiber$test = {
    memoizedProps: {},
    return: {
      memoizedProps: {
        remainingPercent: 80,
        resetsAt: "23:09",
      },
      type: function UsageSummaryCard() {},
    },
    type: "section",
  };

  const banner = page.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "Unrecognized localized heading"));
  textBlock.appendChild(createElement("p", "Unrecognized localized subtitle"));
  banner.__reactFiber$test = {
    memoizedProps: {},
    return: {
      memoizedProps: {
        isOutOfUsage: true,
        onResetUsage() {},
        onUpgrade() {},
        resetsAt: "23:09",
      },
      type: function RateLimitBanner() {},
    },
    type: "section",
  };
  const actions = banner.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "Action 1"));
  reset.__reactProps$test = {
    onResetUsage() {},
  };

  runtime.window.__codeyQuotaNoticeDismiss.scan(page);

  assert.equal(findCloseButton(normalPanel), null);
  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  close.click();
  assert.equal(banner.style.display, "none:important");
  assert.equal(normalPanel.style.display, undefined);
});

test("matches a composer slot banner structurally when title copy changes", () => {
  const runtime = createRuntime();
  const main = runtime.body.appendChild(createElement("main"));
  const composerDock = main.appendChild(createElement("div"));
  const banner = composerDock.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "New arbitrary banner headline"));
  textBlock.appendChild(createElement(
    "p",
    "Your rate limit resets on 23:09. Upgrade or use one of your rate limit resets now.",
  ));
  const actions = banner.appendChild(createElement("div"));
  actions.appendChild(createElement("button", "Reset usage"));
  actions.appendChild(createElement("button", "\u2726 Upgrade"));
  const composer = composerDock.appendChild(createElement("form"));
  composer.appendChild(createElement("textarea"));

  runtime.emit([{ addedNodes: [banner], target: composerDock, type: "childList" }]);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  close.click();
  assert.equal(banner.style.display, "none:important");
  assert.equal(composer.style.display, undefined);
});

test("never adds a close button to a paused or active goal bar beside or above a quota notice", () => {
  const runtime = createRuntime();
  const main = runtime.body.appendChild(createElement("main"));
  const composerDock = main.appendChild(createElement("div"));
  const bannerStack = composerDock.appendChild(createElement("div"));

  const sharedComposerFiber = {
    memoizedProps: {
      isOutOfUsage: true,
      onResetUsage() {},
      onUpgrade() {},
      resetsAt: "23:09",
    },
    type: function ComposerBanners() {},
  };

  const goalBar = bannerStack.appendChild(createElement("section"));
  goalBar.appendChild(createElement("span", "已暂停的目标"));
  goalBar.appendChild(createElement(
    "span",
    "你是antigravity 的监工，现在里面有个cogdev项目正在开发，如果遇到 You're out of Codex and Work usage 且 Your rate limit resets on 23:09 请继续。",
  ));
  const timer = goalBar.appendChild(createElement("span", "6h 45m 17s"));
  const goalActions = goalBar.appendChild(createElement("div"));
  goalActions.appendChild(createElement("button", "删除"));
  goalActions.appendChild(createElement("button", "继续"));
  goalActions.appendChild(createElement("button", "展开"));
  const goalComponentFiber = {
    memoizedProps: { goalId: "goal-1" },
    return: sharedComposerFiber,
    type: function ThreadGoalBanner() {},
  };
  goalBar.__reactFiber$test = {
    memoizedProps: {},
    return: goalComponentFiber,
    sibling: {},
    type: "section",
  };
  goalComponentFiber.child = goalBar.__reactFiber$test;

  const quotaBanner = bannerStack.appendChild(createElement("section"));
  const textBlock = quotaBanner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "You\u2019re out of Codex and Work usage"));
  textBlock.appendChild(createElement(
    "p",
    "Your rate limit resets on 23:09. Upgrade or use one of your rate limit resets now.",
  ));
  const quotaActions = quotaBanner.appendChild(createElement("div"));
  quotaActions.appendChild(createElement("button", "Reset usage"));
  quotaActions.appendChild(createElement("button", "\u2726 Upgrade"));

  bannerStack.__reactProps$test = {
    children: [
      { props: { goalId: "goal-1" } },
      {
        props: {
          isOutOfUsage: true,
          onResetUsage() {},
          onUpgrade() {},
          resetsAt: "23:09",
        },
      },
    ],
  };

  const composer = composerDock.appendChild(createElement("form"));
  composer.appendChild(createElement("textarea"));

  runtime.emit([{ addedNodes: [bannerStack], target: composerDock, type: "childList" }]);

  assert.equal(findCloseButton(goalBar), null);
  const close = findCloseButton(quotaBanner);
  assert.ok(close);
  assert.equal(close.parentElement, quotaBanner);

  close.click();
  assert.equal(quotaBanner.style.display, "none:important");
  assert.equal(goalBar.style.display, undefined);

  timer.textContent = "6h 45m 18s";
  runtime.emit([
    {
      addedNodes: [{ nodeType: 3, textContent: timer.textContent }],
      target: timer,
      type: "childList",
    },
  ]);
  runtime.window.__codeyQuotaNoticeDismiss.scan(composerDock);

  assert.equal(findCloseButton(goalBar), null);
  assert.equal(findCloseButton(bannerStack), null);
  assert.equal(goalBar.style.display, undefined);
});

test("native click hides the notice and repeated scans do not inject it again", () => {
  const runtime = createRuntime();
  const { notice } = appendNotice(runtime.body);
  runtime.window.__codeyQuotaNoticeDismiss.scan(runtime.body);
  const close = findCloseButton(notice);

  close.click();
  assert.equal(notice.style.display, "none:important");
  assert.equal(notice.getAttribute("aria-hidden"), "true");
  assert.equal(notice.getAttribute("data-codey-quota-notice-dismissed"), "true");

  const churn = notice.appendChild(createElement("span", "later render"));
  runtime.emit([{ addedNodes: [churn], target: notice, type: "childList" }]);
  runtime.window.__codeyQuotaNoticeDismiss.scan(notice);
  assert.equal(findCloseButton(notice), null);
  assert.equal(notice.style.display, "none:important");
});

test("anchors the close button to the outer notice that owns the reset controls", () => {
  const runtime = createRuntime();
  const banner = runtime.body.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  textBlock.appendChild(createElement(
    "p",
    "你的速率限制将于 19:34 重置。立即升级，或使用一次速率限制重置机会。",
  ));
  const actions = banner.appendChild(createElement("div"));
  actions.appendChild(createElement("button", "重置使用量"));
  actions.appendChild(createElement("button", "升级"));

  runtime.window.__codeyQuotaNoticeDismiss.scan(runtime.body);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  assert.equal(findCloseButton(textBlock), null);
  assert.equal(banner.getAttribute("data-codey-quota-notice"), "true");
  assert.equal(textBlock.getAttribute("data-codey-quota-notice"), null);

  close.click();
  assert.equal(banner.style.display, "none:important");
  assert.equal(textBlock.style.display, undefined);
});

test("dismiss resolves the outer notice even when called on the text block", () => {
  const runtime = createRuntime();
  const banner = runtime.body.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  textBlock.appendChild(createElement(
    "p",
    "你的速率限制将于 19:34 重置。立即升级，或使用一次速率限制重置机会。",
  ));
  const actions = banner.appendChild(createElement("div"));
  actions.appendChild(createElement("button", "重置使用量"));

  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(textBlock), true);
  assert.equal(banner.style.display, "none:important");
});

test("dismiss removes the pure wrapper shell instead of leaving an empty box", () => {
  const runtime = createRuntime();
  const row = runtime.body.appendChild(createElement("div"));
  const shell = row.appendChild(createElement("section"));
  const notice = shell.appendChild(createElement("div"));
  notice.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  notice.appendChild(createElement(
    "p",
    "你的速率限制将于 19:34 重置。立即升级，或使用一次速率限制重置机会。",
  ));
  const actions = notice.appendChild(createElement("div"));
  actions.appendChild(createElement("button", "重置使用量"));
  const composer = row.appendChild(createElement("form"));
  composer.appendChild(createElement("textarea"));

  runtime.window.__codeyQuotaNoticeDismiss.scan(runtime.body);

  const close = findCloseButton(shell);
  assert.ok(close);
  assert.equal(findCloseButton(notice), null);
  close.click();
  assert.equal(shell.style.display, "none:important");
  assert.equal(composer.style.display, undefined);
});

test("matches the Team limit banner and dismisses its request action with the whole surface", () => {
  const runtime = createRuntime();
  const row = runtime.body.appendChild(createElement("div"));
  const banner = row.appendChild(createElement("section"));
  const textBlock = banner.appendChild(createElement("div"));
  textBlock.appendChild(createElement("h2", "已达到使用额度上限"));
  textBlock.appendChild(createElement(
    "p",
    "如需获得更多使用额度，请向管理员发送请求，或等到 11月9日 14:24。",
  ));
  const actions = banner.appendChild(createElement("div"));
  const request = actions.appendChild(createElement("button", "申请更多使用额度"));
  const composer = row.appendChild(createElement("form"));
  composer.appendChild(createElement("textarea"));

  runtime.emit([{ addedNodes: [banner], target: row, type: "childList" }]);

  const close = findCloseButton(banner);
  assert.ok(close);
  assert.equal(close.parentElement, banner);
  assert.equal(findCloseButton(textBlock), null);
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(textBlock), true);
  assert.equal(banner.style.display, "none:important");
  assert.equal(composer.style.display, undefined);
  assert.equal(request.clicks, 0);
});

test("matches a Team banner when only the title and request action are present", () => {
  const runtime = createRuntime();
  const banner = runtime.body.appendChild(createElement("section"));
  banner.appendChild(createElement("h2", "已达到使用额度上限"));
  banner.appendChild(createElement("button", "申请更多使用额度"));
  runtime.window.__codeyQuotaNoticeDismiss.scan(banner);

  const close = findCloseButton(banner);
  assert.ok(close);
  close.click();
  assert.equal(banner.style.display, "none:important");
});

test("a generic limit title or request action alone does not match", () => {
  const runtime = createRuntime();
  const panel = runtime.body.appendChild(createElement("section"));
  panel.appendChild(createElement("h2", "已达到使用额度上限"));
  panel.appendChild(createElement("p", "普通说明"));
  runtime.window.__codeyQuotaNoticeDismiss.scan(panel);
  assert.equal(findCloseButton(panel), null);
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(panel), false);

  panel.children[0].textContent = "本月使用额度";
  panel.appendChild(createElement("button", "申请更多使用额度"));
  runtime.window.__codeyQuotaNoticeDismiss.scan(panel);
  assert.equal(findCloseButton(panel), null);
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(panel), false);
});

test("ordinary quota panels and unrelated upgrade controls remain untouched", () => {
  const runtime = createRuntime();
  const panel = runtime.body.appendChild(createElement("section"));
  panel.appendChild(createElement("h2", "本月使用额度"));
  panel.appendChild(createElement("p", "剩余 20%，距离额度重置还有 3 天。"));
  const actions = panel.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "重置使用量"));
  const upgrade = actions.appendChild(createElement("button", "升级"));

  runtime.window.__codeyQuotaNoticeDismiss.scan(panel);
  assert.equal(findCloseButton(panel), null);
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.dismiss(panel), false);
  assert.equal(reset.clicks, 0);
  assert.equal(upgrade.clicks, 0);
});

test("a surrounding page container is not decorated or hidden", () => {
  const runtime = createRuntime();
  const page = runtime.body.appendChild(createElement("main"));
  page.appendChild(createElement("p", "普通会话内容"));
  const { notice } = appendNotice(page);

  runtime.window.__codeyQuotaNoticeDismiss.scan(page);
  assert.ok(findCloseButton(notice));
  assert.equal(findCloseButton(page), findCloseButton(notice));
  assert.equal(page.getAttribute("data-codey-quota-notice"), null);

  runtime.window.__codeyQuotaNoticeDismiss.dismiss(page);
  assert.equal(page.style.display, undefined);
  assert.equal(notice.style.display, "none:important");
});

test("handles dynamic insertion and text that arrives after the container", () => {
  const runtime = createRuntime();
  const notice = runtime.body.appendChild(createElement("section"));
  const title = notice.appendChild(createElement("h2", ""));
  const bodyText = notice.appendChild(createElement("p", ""));
  const reset = notice.appendChild(createElement("button", ""));
  runtime.emit([{ addedNodes: [notice], target: runtime.body, type: "childList" }]);
  assert.equal(findCloseButton(notice), null);

  title.textContent = "  Codex   和工作使用额度已用完  ";
  bodyText.textContent = "你的速率限制将于 17:31 重置。";
  reset.textContent = "重置使用量";
  runtime.emit([
    { addedNodes: [{ nodeType: 3, textContent: title.textContent }], target: title, type: "childList" },
    { addedNodes: [{ nodeType: 3, textContent: bodyText.textContent }], target: bodyText, type: "childList" },
    { addedNodes: [{ nodeType: 3, textContent: reset.textContent }], target: reset, type: "childList" },
  ]);

  assert.ok(findCloseButton(notice));
});

test("ignores streamed turn updates and still handles a late notice outside the turn", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const notice = turn.appendChild(createElement("section"));
  notice.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  notice.appendChild(createElement(
    "p",
    "你的速率限制将于 17:31 重置。",
  ));
  const actions = notice.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "重置使用量"));
  const before = runtime.window.__codeyQuotaNoticeDismiss.snapshot();

  runtime.emit([
    {
      addedNodes: [reset],
      target: actions,
      type: "childList",
    },
    {
      addedNodes: [{ nodeType: 3, textContent: "更多流式内容" }],
      target: notice,
      type: "childList",
    },
  ]);

  const after = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
  assert.equal(after.pendingRoots, before.pendingRoots);
  assert.equal(after.scanCount, before.scanCount);
  assert.equal(after.scannedElements, before.scannedElements);
  assert.equal(findCloseButton(notice), null);

  const later = appendNotice(runtime.body);
  runtime.emit([{
    addedNodes: [later.notice],
    target: runtime.body,
    type: "childList",
  }]);
  assert.ok(findCloseButton(later.notice));
});

test("document scans, turn mounts, session replacements and quoted dismissals never read message React internals", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const api = runtime.window.__codeyQuotaNoticeDismiss;
  const main = runtime.body.appendChild(createElement("main"));
  const previous = main.appendChild(createElement("section"));
  const reads = { fiber: 0, props: 0 };
  const appendTurn = (thread, id) => {
    const turn = thread.appendChild(createElement("article"));
    turn.setAttribute("data-turn-key", String(id));
    const { notice } = appendNotice(turn);
    for (const element of findAll(turn, () => true)) {
      Object.defineProperties(element, {
        __reactFiber$test: { enumerable: true, get() { reads.fiber += 1; return { memoizedProps: {} }; } },
        __reactProps$test: { enumerable: true, get() { reads.props += 1; return {}; } },
      });
    }
    return { turn, notice };
  };
  const { notice: quoted } = appendTurn(previous, 0);
  const outside = appendNotice(main).notice;
  let outsideReads = 0;
  Object.defineProperty(outside, "__reactProps$test", {
    enumerable: true, get() { outsideReads += 1; return {}; },
  });
  api.scan(main);
  assert.deepEqual(reads, { fiber: 0, props: 0 });
  api.scan();
  assert.deepEqual(reads, { fiber: 0, props: 0 });
  assert.ok(outsideReads > 0);
  findCloseButton(outside).click();
  assert.equal(outside.style.display, "none:important");
  assert.equal(api.dismiss(quoted), false);
  assert.deepEqual(reads, { fiber: 0, props: 0 });

  const mounted = appendTurn(previous, 1);
  runtime.emit([{ type: "childList", target: previous, addedNodes: [mounted.turn] }]);
  assert.deepEqual(reads, { fiber: 0, props: 0 });
  const next = createElement("section");
  for (let index = 0; index < 200; index++) appendTurn(next, index);
  previous.remove();
  main.appendChild(next);
  runtime.emit([{ type: "childList", target: main, addedNodes: [next], removedNodes: [previous] }]);
  assert.deepEqual(reads, { fiber: 0, props: 0 });
  assert.equal(findCloseButton(next), null);
});

for (const entry of ["nested insertion", "document scan", "main scan", "session switch", "turn mount", "startup"]) {
  test(`quota finds a deeply nested turn surface on ${entry} without reading ordinary Fibers`, () => {
    const runtime = createRuntime({ realDispatcher: true });
    const api = runtime.window.__codeyQuotaNoticeDismiss;
    if (entry !== "startup") runtime.flushTimers();
    const main = runtime.body.appendChild(createElement("main"));
    const previous = main.appendChild(createElement("section"));
    const thread = main.appendChild(createElement("section"));
    if (entry === "session switch") {
      previous.remove();
      for (let i = 0; i < 200; i++) thread.appendChild(createElement("article")).setAttribute("data-turn-key", String(i));
    }
    const turn = thread.appendChild(createElement("article"));
    turn.setAttribute("data-turn-key", "last");
    const quoted = appendNotice(turn).notice;
    const host = turn.appendChild(createElement("div"));
    const wrapper = host.appendChild(createElement("div"));
    const parent = entry === "session switch" ? turn : wrapper.appendChild(createElement("div"));
    const { notice } = appendNotice(parent);
    if (entry === "document scan" || entry === "session switch") notice.setAttribute("data-radix-portal", "");
    else notice.setAttribute("role", "dialog");
    let reads = 0;
    for (const element of findAll(turn, (node) => !notice.contains(node))) {
      Object.defineProperty(element, "__reactFiber$test", { enumerable: true, get() { reads++; return {}; } });
    }
    let surfaceQueries = 0;
    const query = thread.querySelectorAll.bind(thread);
    thread.querySelectorAll = (selector) => {
      if (selector === runtime.window.__codeySharedRuntime.positionedSurfaceSelector) surfaceQueries++;
      return query(selector);
    };
    assert.equal(api.dismiss(quoted), false);
    if (entry === "document scan") api.scan();
    if (entry === "main scan") api.scan(main);
    if (entry === "startup") runtime.flushTimers();
    if (entry === "nested insertion") runtime.emit([{ type: "childList", target: host, addedNodes: [wrapper] }]);
    if (entry === "turn mount") runtime.emit([{ type: "childList", target: thread, addedNodes: [turn] }]);
    if (entry === "session switch") {
      runtime.emit([{ type: "childList", target: main, addedNodes: [thread], removedNodes: [previous] }], { flush: false });
      runtime.flushNextTimer();
      assert.ok(findCloseButton(notice), "the first budgeted slice reaches the last turn's portal");
      runtime.flushTimers();
      assert.equal(surfaceQueries, 1);
    }
    assert.ok(findCloseButton(notice));
    assert.equal(findCloseButton(quoted), null);
    assert.equal(reads, 0);
  });
}

test("queued outer scans and turn-nested warning surfaces survive root coalescing in either order", () => {
  for (const outerFirst of [true, false]) {
    const runtime = createRuntime();
    runtime.flushTimers();
    const main = runtime.body.appendChild(createElement("main"));
    const turn = main.appendChild(createElement("article"));
    turn.setAttribute("data-turn-key", "t");
    const host = turn.appendChild(createElement("section"));
    const quoted = appendNotice(host).notice;
    const surface = host.appendChild(createElement(outerFirst ? "div" : "dialog"));
    if (outerFirst) surface.setAttribute("data-radix-portal", "");
    surface.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
    surface.appendChild(createElement("p", "你的速率限制将于 17:31 重置。"));
    surface.appendChild(createElement("button", "重置使用量"));
    const outerMount = { type: "childList", target: runtime.body, addedNodes: [main] };
    const surfaceMount = { type: "childList", target: host, addedNodes: [surface] };
    for (const record of outerFirst ? [outerMount, surfaceMount] : [surfaceMount, outerMount]) {
      runtime.emit([record], { flush: false });
    }
    assert.equal(runtime.window.__codeyQuotaNoticeDismiss.snapshot().pendingRoots, 2);
    runtime.flushTimers();
    findCloseButton(surface).click();
    assert.equal(surface.style.display, "none:important");
    assert.equal(findCloseButton(quoted), null);
    assert.equal(turn.style.display, undefined);
  }
});

test("a reparented notice remains eligible when a record targets its detached former turn", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("article"));
  turn.setAttribute("data-turn-key", "detached");
  const { notice } = appendNotice(turn);
  turn.remove();
  runtime.body.appendChild(notice);
  runtime.emit([{ type: "childList", target: turn, addedNodes: [notice] }]);
  assert.ok(findCloseButton(notice));
});

test("keeps warning dialogs inside a conversation turn eligible", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const dialog = turn.appendChild(createElement("section"));
  dialog.setAttribute("role", "dialog");
  dialog.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  dialog.appendChild(createElement("p", "你的速率限制将于 17:31 重置。"));
  const reset = dialog.appendChild(createElement("button", "重置使用量"));

  runtime.emit([{
    addedNodes: [{ nodeType: 3, textContent: reset.textContent }],
    target: reset,
    type: "childList",
  }]);

  assert.ok(findCloseButton(dialog));
});

test("keeps a warning portal mounted inside a conversation turn eligible", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const host = turn.appendChild(createElement("div"));
  const portal = createElement("section");
  portal.setAttribute("data-radix-portal", "true");
  portal.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  portal.appendChild(createElement("p", "你的速率限制将于 17:31 重置。"));
  host.appendChild(portal);

  runtime.emit([{
    addedNodes: [portal],
    target: host,
    type: "childList",
  }]);

  assert.ok(findCloseButton(portal));
});

test("adds a close button when a portal reset control arrives after its title", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const portal = turn.appendChild(createElement("div"));
  portal.setAttribute("data-radix-portal", "true");
  portal.appendChild(createElement("h2", "Codex 和工作使用额度已用完"));
  const support = portal.appendChild(createElement("p", ""));
  runtime.emit([{
    addedNodes: [portal],
    target: turn,
    type: "childList",
  }]);
  assert.equal(findCloseButton(portal), null);

  support.textContent = "你的速率限制将于 17:31 重置。";
  const reset = portal.appendChild(createElement("button", "重置使用量"));
  runtime.emit([{ addedNodes: [reset], target: portal, type: "childList" }]);

  assert.ok(findCloseButton(portal));
});

test("adds a close button when a portal title arrives after its reset control", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const portal = turn.appendChild(createElement("div"));
  portal.setAttribute("data-radix-portal", "true");
  const actions = portal.appendChild(createElement("div"));
  const reset = actions.appendChild(createElement("button", "重置使用量"));
  portal.appendChild(createElement("p", "你的速率限制将于 17:31 重置。"));
  runtime.emit([{
    addedNodes: [portal],
    target: turn,
    type: "childList",
  }]);
  assert.equal(findCloseButton(portal), null);

  const title = createElement("h2", "");
  portal.insertBefore(title, portal.firstChild || null);
  runtime.emit([{ addedNodes: [title], target: portal, type: "childList" }]);
  assert.equal(findCloseButton(portal), null);

  title.textContent = "Codex 和工作使用额度已用完";
  runtime.emit([{
    addedNodes: [{ nodeType: 3, textContent: title.textContent }],
    target: title,
    type: "childList",
  }]);

  assert.ok(findCloseButton(portal));
  assert.equal(reset.textContent, "重置使用量");
});

test("keeps an unrelated insertion in a turn's portal wrapper ignored", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const turn = runtime.body.appendChild(createElement("section"));
  turn.setAttribute("data-turn-key", "turn-1");
  const portal = turn.appendChild(createElement("div"));
  portal.setAttribute("data-radix-portal", "true");
  const before = runtime.window.__codeyQuotaNoticeDismiss.snapshot();

  runtime.emit([{
    addedNodes: [createElement("span", "streamed output")],
    target: portal,
    type: "childList",
  }]);

  const after = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
  assert.equal(after.pendingRoots, before.pendingRoots);
  assert.equal(after.scanCount, before.scanCount);
  assert.equal(after.scannedElements, before.scannedElements);
});

test("a new notice can be handled after the dismissed DOM instance is removed", () => {
  const runtime = createRuntime();
  const first = appendNotice(runtime.body, { title: "Codex and Work limit exhausted" });
  runtime.emit([{ addedNodes: [first.notice], target: runtime.body, type: "childList" }]);
  runtime.window.__codeyQuotaNoticeDismiss.scan(first.notice);
  findCloseButton(first.notice).click();
  first.notice.remove();
  runtime.emit([{ removedNodes: [first.notice], target: runtime.body, type: "childList" }]);

  const second = appendNotice(runtime.body, {
    title: "Codex and Work limits reached",
    bodyText: "Your rate limit resets at 17:31. Upgrade now or reset usage.",
    resetLabel: "Reset usage",
  });
  runtime.emit([{ addedNodes: [second.notice], target: runtime.body, type: "childList" }]);

  assert.ok(findCloseButton(second.notice));
  assert.equal(first.notice.style.display, "none:important");
  assert.equal(second.notice.style.display, undefined);
});

test("a mutation batch ignores unrelated dismissed cards and shares one detector across touched cards", () => {
  let maps = 0;
  const runtime = createRuntime({ weakMap: class extends WeakMap {
    constructor() { super(); maps += 1; }
  } });
  const shells = [0, 1].map(() => runtime.body.appendChild(createElement("div")));
  const notices = shells.map((shell) => appendNotice(shell).notice);
  runtime.flushTimers();
  for (const shell of shells) findCloseButton(shell).click();
  const checks = [0, 0];
  for (const [i, shell] of shells.entries()) {
    const contains = shell.contains.bind(shell);
    shell.contains = (node) => {
      if (node === notices[i]) checks[i] += 1;
      return contains(node);
    };
  }
  const attr = (target) => ({ type: "attributes", attributeName: "title", target });
  const outside = runtime.body.appendChild(createElement("section"));
  const unrelated = Array.from({ length: 50 }, () => attr(outside.appendChild(createElement("span"))));
  maps = 0;
  runtime.emit(unrelated, { flush: false });
  assert.equal(maps, 0);
  assert.deepEqual(checks, [0, 0]);
  const inside = Array.from({ length: 50 }, (_, i) => attr(notices[i % 2].children[0]));
  runtime.emit(inside, { flush: false });
  assert.equal(maps, 4, "one dismissed-notice detector owns four WeakMaps");
  assert.deepEqual(checks, [1, 1]);
});

test("detaching a dismissed wrapper releases both entries and disconnects its text observer", () => {
  const runtime = createRuntime();
  const api = runtime.window.__codeyQuotaNoticeDismiss;
  const shell = runtime.body.appendChild(createElement("div"));
  appendNotice(shell);
  runtime.flushTimers();
  findCloseButton(shell).click();
  assert.equal(api.snapshot().dismissedNotices, 2);
  assert.equal(api.snapshot().dismissedSurfaces, 1);
  assert.equal(runtime.textObservationCount, 1);
  shell.remove();
  // A delivery can arrive even if another observer already handled the removal.
  runtime.emit([{ type: "attributes", attributeName: "title", target: runtime.body }], { flush: false });
  assert.equal(api.snapshot().dismissedNotices, 0);
  assert.equal(api.snapshot().dismissedSurfaces, 0);
  assert.equal(runtime.textObservationCount, 0);
});

test("removing a partially scanned root releases the queued traversal before the next timer", () => {
  const runtime = createRuntime();
  runtime.flushTimers();
  const { top } = createWideTree();
  runtime.body.appendChild(top);
  runtime.emit([{ type: "childList", target: runtime.body, addedNodes: [top] }], { flush: false });
  runtime.flushNextTimer();
  const snapshot = () => runtime.window.__codeyQuotaNoticeDismiss.snapshot();
  assert.equal(snapshot().pendingRoots, 1);
  const before = snapshot().scannedElements;
  top.remove();
  runtime.emit([{ type: "childList", target: runtime.body, removedNodes: [top] }], { flush: false });
  assert.equal(snapshot().pendingRoots, 0);
  runtime.flushTimers();
  assert.equal(snapshot().scannedElements, before);
});

test("pending roots are bounded and still include a notice in the same batch", () => {
  const runtime = createRuntime();
  const addedNodes = Array.from(
    { length: 20 },
    (_, index) => runtime.body.appendChild(createElement("div", `change ${index}`)),
  );
  const { notice } = appendNotice(runtime.body);
  addedNodes.push(notice);
  runtime.emit([{
    addedNodes,
    target: runtime.body,
    type: "childList",
  }]);

  assert.ok(findCloseButton(notice));
});

test("repeated script evaluation is idempotent and dispose releases the subscription", () => {
  const runtime = createRuntime();
  vm.runInNewContext(source, {
    document: runtime.document,
    Element: FakeElement,
    window: runtime.window,
  });
  assert.equal(runtime.subscriptions, 1);

  runtime.window.__codeyQuotaNoticeDismiss.dispose();
  const afterDispose = runtime.subscriptions;
  vm.runInNewContext(source, {
    document: runtime.document,
    Element: FakeElement,
    window: runtime.window,
  });
  assert.equal(runtime.unsubscriptions, 1);
  assert.equal(runtime.subscriptions, afterDispose);
});

test("pending-root overflow keeps recent roots without a full-document rescan", () => {
  const runtime = createRuntime();
  for (let index = 0; index < 30; index += 1) {
    const node = runtime.body.appendChild(createElement("button", `unrelated ${index}`));
    runtime.emit([{ addedNodes: [node], target: runtime.body, type: "childList" }]);
  }

  assert.ok(runtime.window.__codeyQuotaNoticeDismiss.snapshot().pendingRoots <= 24);
  assert.doesNotMatch(source, /pendingRoots\.add\(document\.documentElement\)/);
});

test("multiple roots share one element budget and retain skipped roots", () => {
  const runtime = createRuntime();
  const roots = Array.from(
    { length: 24 },
    () => runtime.body.appendChild(createBusyTree()),
  );
  const before = runtime.window.__codeyQuotaNoticeDismiss.snapshot().scannedElements;
  runtime.emit([{
    addedNodes: roots,
    target: runtime.body,
    type: "childList",
  }], { flush: false });
  runtime.flushNextTimer();

  const snapshot = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
  assert.equal(snapshot.batchElementLimit, 160);
  assert.equal(snapshot.scannedElements - before, 160);
  assert.ok(snapshot.pendingRoots > 0);

  const originallyPending = snapshot.pendingRoots;
  const { notice } = appendNotice(roots.at(-1));
  for (let scan = 0; scan < 10; scan += 1) {
    const beforeScan = runtime.window.__codeyQuotaNoticeDismiss.snapshot().scannedElements;
    runtime.flushNextTimer();
    const afterScan = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
    assert.ok(afterScan.scannedElements - beforeScan <= 160);
    if (!afterScan.pendingRoots) break;
  }

  assert.ok(originallyPending > 0);
  assert.ok(findCloseButton(notice));
  assert.equal(runtime.window.__codeyQuotaNoticeDismiss.snapshot().pendingRoots, 0);
});

test("bounds element and child expansion for a wide subtree across batches", () => {
  const runtime = createRuntime();
  const { top: wideRoot } = createWideTree();
  runtime.body.appendChild(wideRoot);
  const { notice } = appendNotice(wideRoot);
  let previous = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
  let scannedBatches = 0;
  runtime.emit([{
    addedNodes: [wideRoot],
    target: runtime.body,
    type: "childList",
  }], { flush: false });
  while (!findCloseButton(notice) && scannedBatches < 8) {
    runtime.flushNextTimer();
    const current = runtime.window.__codeyQuotaNoticeDismiss.snapshot();
    assert.ok(current.scannedElements - previous.scannedElements <= 160);
    assert.ok(current.childExpansions - previous.childExpansions <= 160);
    assert.ok(current.scannedElements - previous.scannedElements > 0);
    previous = current;
    scannedBatches += 1;
  }
  assert.ok(scannedBatches > 1);
  assert.ok(findCloseButton(notice));
});

test("caches React signal inspection across rescans when owner type has displayName", () => {
  const runtime = createRuntime();
  const { notice, reset } = appendNotice(runtime.body);
  let propReads = 0;
  const props = {};
  Object.defineProperty(props, "id", {
    enumerable: true,
    get() {
      propReads += 1;
      return "codex.rateLimit.reset";
    },
  });
  reset.__reactFiber$test = {
    memoizedProps: props,
    _debugOwner: { type: { displayName: "RateLimitResetButton" }, memoizedProps: null },
  };
  runtime.emit([{ addedNodes: [notice], target: runtime.body, type: "childList" }]);
  assert.ok(findCloseButton(notice));
  const readsAfterFirstScan = propReads;
  assert.ok(readsAfterFirstScan >= 1);

  runtime.emit([{ addedNodes: [notice], target: runtime.body, type: "childList" }]);
  assert.equal(
    propReads,
    readsAfterFirstScan,
    "WeakMap cache must hit when owner typeName is cached directly as a string",
  );
});

test("CDP preparation registers the script after bridge and status dependencies", async () => {
  const cdpSource = await readFile(new URL("backend/src/cdp.rs", root), "utf8");
  assert.match(
    cdpSource,
    /dist-overlay\/inject\/quota-notice-dismiss\.js/,
  );
  assert.match(cdpSource, /"quota-notice-dismiss"/);
  assert.match(
    cdpSource,
    /__codeyQuotaNoticeDismissInstalled === true[\s\S]*__codeyQuotaNoticeDismiss\?\.scan[\s\S]*__codeyQuotaNoticeDismiss\?\.dismiss/,
  );
  assert.ok(cdpSource.indexOf('"bridge-helpers"') < cdpSource.indexOf('"quota-notice-dismiss"'));
  assert.ok(cdpSource.indexOf('"security-warning-shield"') < cdpSource.indexOf('"quota-notice-dismiss"'));
});

test("covers 26.1120.50957 localConversation.usageLimit, enterprise upsellBanner, and chatgptConversations.rateLimitBanner variants", () => {
  const cases = [
    {
      title: "You’ve hit your usage limit",
      body: "Review your workspace's usage settings to keep working, or try again at 3:45 PM.",
      cta: "Increase Usage Limit",
    },
    {
      title: "你已达到使用上限",
      body: "查看工作空间的使用设置，或者在 15:45 后重试。",
      cta: "添加额度",
    },
    {
      title: "你已达到使用上限",
      body: "联系工作空间所有者以提高限额，或稍后再试。",
      cta: "通知管理员",
    },
    {
      title: "You’re approaching your usage limit",
      body: "You’ve used 85% or more of your usage limit. Request an increase from your workspace admin.",
      cta: "Request Increase",
    },
    {
      title: "你的用量即将达到上限",
      body: "用量已达到或超过限额的 90%。向工作空间管理员申请提高限额。",
      cta: "申请提高限额",
    },
    {
      title: "You’ve hit your usage limit",
      body: "Upgrade your plan or add credits to continue.",
      cta: "Upgrade to Pro",
    },
    {
      title: "你已达到使用上限",
      body: "升级套餐或充值额度以继续使用。",
      cta: "查看套餐",
    },
  ];

  for (const { title, body, cta } of cases) {
    const runtime = createRuntime();
    const banner = runtime.body.appendChild(createElement("section"));
    const text = banner.appendChild(createElement("div"));
    text.appendChild(createElement("h2", title));
    text.appendChild(createElement("p", body));
    const actions = banner.appendChild(createElement("div"));
    actions.appendChild(createElement("button", cta));

    runtime.window.__codeyQuotaNoticeDismiss.scan(banner);
    const close = findCloseButton(banner);
    assert.ok(close, `expected close button for "${title}" / "${cta}"`);
    close.click();
    assert.equal(banner.style.display, "none:important");
  }
});

test("matches 26.1120.50957 upsellBanner React Fiber IDs and skips banners that already render a native dismiss button", () => {
  const runtime = createRuntime();
  const fiberBanner = runtime.body.appendChild(createElement("section"));
  const heading = fiberBanner.appendChild(createElement("h2", "Localized warning"));
  heading.__reactProps$test = { id: "codex.upsellBanner.enterprise.warning.title" };
  const cta = fiberBanner.appendChild(createElement("button", "Action"));
  cta.__reactProps$test = { id: "codex.upsellBanner.enterprise.warning.ownerCta" };

  const nativeDismissBanner = runtime.body.appendChild(createElement("section"));
  nativeDismissBanner.appendChild(createElement("h2", "You’re approaching your usage limit"));
  nativeDismissBanner.appendChild(
    createElement("p", "You’ve used 80% or more of your usage limit."),
  );
  nativeDismissBanner.appendChild(createElement("button", "Add credits"));
  const nativeDismiss = nativeDismissBanner.appendChild(createElement("button", ""));
  nativeDismiss.setAttribute("aria-label", "Dismiss usage banner");

  const chineseNativeDismissBanner = runtime.body.appendChild(createElement("section"));
  chineseNativeDismissBanner.appendChild(createElement("h2", "你的用量即将达到上限"));
  chineseNativeDismissBanner.appendChild(createElement("button", "提升使用限额"));
  const chineseDismiss = chineseNativeDismissBanner.appendChild(createElement("button", ""));
  chineseDismiss.setAttribute("aria-label", "不再显示用量横幅");

  const goalUsageLimitedBar = runtime.body.appendChild(createElement("section"));
  goalUsageLimitedBar.appendChild(createElement("span", "目标使用受限"));
  goalUsageLimitedBar.appendChild(createElement("button", "查看套餐"));

  runtime.window.__codeyQuotaNoticeDismiss.scan(runtime.body);

  assert.ok(findCloseButton(fiberBanner));
  assert.equal(findCloseButton(nativeDismissBanner), null);
  assert.equal(findCloseButton(chineseNativeDismissBanner), null);
  assert.equal(findCloseButton(goalUsageLimitedBar), null);

  // If a native Dismiss control renders on a late tick, any injected duplicate close button is removed.
  const lateNativeClose = fiberBanner.appendChild(createElement("button", "Dismiss"));
  runtime.emit([{ addedNodes: [lateNativeClose], target: fiberBanner, type: "childList" }]);
  assert.equal(findCloseButton(fiberBanner), null);
});

test("restores a dismissed wrapper when native rendering replaces its quota card", () => {
  const runtime = createRuntime();
  const shell = runtime.body.appendChild(createElement("div"));
  shell.style.setProperty("display", "flex");
  shell.setAttribute("aria-hidden", "false");
  const { notice } = appendNotice(shell);
  runtime.window.__codeyQuotaNoticeDismiss.scan(shell);
  findCloseButton(shell).click();
  assert.equal(shell.style.display, "none:important");
  notice.remove();
  const panel = shell.appendChild(createElement("section", "Local projects"));
  runtime.emit([{ type: "childList", target: shell, removedNodes: [notice], addedNodes: [panel] }]);
  assert.equal(shell.style.display, "flex");
  assert.equal(shell.getAttribute("aria-hidden"), "false");
  assert.equal(findCloseButton(panel), null);
});

test("restores a dismissed DOM node reused for a goal or normal content", () => {
  for (const title of ["目标已暂停", "正常提示"]) {
    const runtime = createRuntime();
    const { notice } = appendNotice(runtime.body);
    runtime.window.__codeyQuotaNoticeDismiss.scan(notice);
    findCloseButton(notice).click();
    const removedNodes = [...notice.children];
    removedNodes.forEach(node => node.remove());
    const heading = notice.appendChild(createElement("h2", title));
    runtime.emit([{ type: "childList", target: notice, removedNodes, addedNodes: [heading] }]);
    assert.equal(notice.style.display, undefined, title);
    assert.equal(notice.getAttribute("aria-hidden"), null);
    assert.equal(findCloseButton(notice), null);
  }
});

test("dismissed quota text updates stay hidden without hiding a new sibling", () => {
  const runtime = createRuntime();
  const shell = runtime.body.appendChild(createElement("div"));
  const { notice } = appendNotice(shell);
  runtime.window.__codeyQuotaNoticeDismiss.scan(shell);
  findCloseButton(shell).click();
  const title = notice.children[0];
  title.textContent = "Codex 和工作使用额度已用完，将于 20:00 重置";
  runtime.emitText(title);
  assert.equal(shell.style.display, "none:important");
  const goal = shell.appendChild(createElement("section", "目标已暂停"));
  runtime.emit([{ type: "childList", target: shell, addedNodes: [goal] }]);
  assert.equal(shell.style.display, undefined);
  assert.equal(notice.style.display, "none:important");
  assert.equal(goal.style.display, undefined);
});

test("observes text only inside dismissed cards and releases it after DOM reuse", () => {
  const runtime = createRuntime();
  const { notice } = appendNotice(runtime.body);
  runtime.window.__codeyQuotaNoticeDismiss.scan(notice);
  assert.equal(runtime.textObservationCount, 0);
  findCloseButton(notice).click();
  assert.equal(runtime.textObservationCount, 1);
  notice.children[0].textContent = "正常用量说明";
  notice.children[1].textContent = "查看当前套餐";
  runtime.emitText(notice.children[0]);
  assert.equal(notice.style.display, undefined);
  assert.equal(runtime.textObservationCount, 0);
  assert.equal(findCloseButton(notice), null);
});
