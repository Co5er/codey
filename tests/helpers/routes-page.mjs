import {
  account as accountFixture,
  click,
  config as configFixture,
  createElement,
  createLiveReact,
  deferredInvoke,
  elementProps,
  elementType,
  emptyModelState,
  everywhere,
  fakeEvent,
  fire,
  officialRoute,
  routesGraph,
  textContent,
  within,
} from "./routes-harness.mjs";

// 把真实的「线路与模型」页连同它的钩子与子组件整棵挂载起来：
// IPC 由用例逐个应答，账号变更后像控制台一样把新的线路配置交还给页面。

const component = (name) => (node) => typeof elementType(node) === "function" && elementType(node).name === name;

/** 模型目录抽屉关闭时的绑定，对应控制台模型选择钩子的初始状态。 */
export const closedCatalog = (overrides = {}) => ({
  routeId: null,
  open: false,
  officialOnly: false,
  isBusy: false,
  busy: null,
  loading: false,
  customModelInput: "",
  modelInputError: "",
  modelSyncWarning: "",
  autoReviewSupported: false,
  reasoningEffortCapabilities: {},
  thirdPartyModelOptions: [],
  modelState: emptyModelState(),
  draftModelSet: new Set(),
  draftModelContexts: {},
  draftModelUltrafast: {},
  draftReasoningEfforts: {},
  reasoningEffortAutoByModel: {},
  manualThirdPartyModelKeys: new Set(),
  onOpenChange() {},
  onCustomModelInputChange() {},
  onAddCustomModel() {},
  onToggleDraftModel() {},
  onDeleteThirdPartyModel() {},
  onAutoReviewSupportedChange() {},
  onUpdateDraftModelContext() {},
  onUpdateDraftReasoningEffort() {},
  onResetDraftReasoningEffort() {},
  onUpdateDraftModelUltrafast() {},
  onSave() {},
  ...overrides,
});

/** 每个官方账号对应一条官方线路，线路名取账号 ID，便于按标签定位。 */
export const officialRoutesFor = (accounts) => accounts
  .filter((entry) => !entry.invalid)
  .map((entry, index) => officialRoute({
    id: `official-${entry.id}`,
    name: entry.id,
    shortName: `官${index + 1}`,
    officialAccountId: entry.id,
  }));

/**
 * 元素树上的交互辅助：浮层、菜单与表单输入。
 * `view` 需要提供 find / host / flush，页面与单独挂载的组件都适用。
 */
export function interactions(view) {
  const popover = (label) => view.find((node) => component("RtPopover")(node) && elementProps(node).label === label)[0];
  const api = {
    popover,
    /** 浮层是否展开。 */
    isOpen: (label) => Boolean(popover(label) && within(popover(label)).host((props) => props["aria-label"] === label && props.role).length),
    /** 点击浮层的触发器。 */
    togglePopover(label) {
      const node = popover(label);
      if (!node) throw new Error(`找不到浮层：${label}`);
      const [trigger] = within(node).host((props) => "aria-haspopup" in props);
      click(trigger);
      view.flush();
      return api;
    },
    openPopover(label) {
      if (!api.isOpen(label)) api.togglePopover(label);
      return within(popover(label));
    },
    /** 菜单里的条目（含禁用项），按出现顺序。 */
    menuItems(label) {
      return api.openPopover(label).host((props) => props.role === "menuitem" || props.role === "menuitemradio");
    },
    menuItem(label, text) {
      const item = api.menuItems(label).find((node) => textContent(within(node).byClass("rt-menu-label")[0]).trim() === text);
      if (!item) throw new Error(`菜单「${label}」里没有「${text}」`);
      return item;
    },
    /** 展开菜单并执行其中一项。 */
    selectMenu(label, text) {
      const item = api.menuItem(label, text);
      if (elementProps(item).disabled) throw new Error(`菜单项「${text}」不可用`);
      click(item);
      view.flush();
      return api;
    },
    /** 在输入框里输入内容。 */
    type(node, value) {
      fire(node, "onChange", { target: { value } });
      view.flush();
      return api;
    },
    press(node, event = fakeEvent()) {
      click(node, event);
      view.flush();
      return event;
    },
  };
  return api;
}

/**
 * 挂载「线路与模型」页。
 * - accounts：官方账号（可只给部分字段）；profiles 缺省时每个有效账号对应一条官方线路。
 * - listAccounts：自定义账号列表的读取（返回 Promise），用于构造读取与变更的先后顺序。
 * - adoptAccountResults：账号变更后是否像控制台一样把线路配置同步给页面（默认开启）。
 */
export async function mountRoutesPage(t, {
  accounts = [],
  profiles,
  configOverrides = {},
  props: propOverrides = {},
  listAccounts,
  adoptAccountResults = true,
  stubs = {},
  settle = true,
} = {}) {
  const accountList = accounts.map((entry) => accountFixture({
    isDefault: false, planType: undefined, email: `${entry.id}@example.test`, ...entry,
  }));
  const live = createLiveReact();
  const ipc = deferredInvoke();
  const notices = [];
  const confirmations = [];
  const changed = [];
  const remembered = [];
  const downloads = [];
  const events = [];
  const frames = [];
  const record = (name, result) => (...args) => {
    events.push([name, ...args]);
    return typeof result === "function" ? result(...args) : result;
  };

  const previous = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    raf: Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame"),
  };
  globalThis.window = { setTimeout, clearTimeout, getSelection: () => null };
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };

  const sharedStubs = {
    ...everywhere({
      api: { invoke: ipc.invoke },
      officialAccountsRequests: {
        listOfficialAccounts: listAccounts ?? (async () => ({ accounts: accountList })),
        rememberOfficialAccounts: (result) => remembered.push(result),
      },
      "codex-extensions/download": { downloadResource: (...args) => downloads.push(args) },
    }),
    ...stubs,
  };
  // 页面用的仍是真实的遥测钩子；这里只在它返回时记一笔，便于直接断言额度、窗口用量等状态，
  // 以及窗口用量这份状态一共变化了几次（每次变化都会带动页面重新渲染）。
  const telemetryGraph = routesGraph("data/useOfficialTelemetry.ts", { react: live.react, stubs: sharedStubs });
  const telemetryLog = { latest: null, windowUsages: [] };
  const useOfficialTelemetry = (options) => {
    const value = telemetryGraph.exports.useOfficialTelemetry(options);
    telemetryLog.latest = value;
    if (telemetryLog.windowUsages.at(-1) !== value.windowUsages) telemetryLog.windowUsages.push(value.windowUsages);
    return value;
  };
  const graph = routesGraph("RoutesPage.tsx", {
    react: live.react,
    stubs: { ...sharedStubs, "./data/useOfficialTelemetry": { useOfficialTelemetry } },
  });

  const otherProfiles = () => props.config.profiles.filter((profile) => profile.authMode !== "officialAccount");
  const props = {
    active: true,
    config: configFixture(profiles ?? officialRoutesFor(accountList), configOverrides),
    remoteCompaction: undefined,
    currentProvider: null,
    officialAccountAvailable: true,
    popupContainer: null,
    modelState: emptyModelState(),
    canSyncCurrentProvider: true,
    isBusy: false,
    busy: null,
    subagentModelOptions: [],
    catalog: closedCatalog(),
    onOpenUsageAnalysis: record("openUsageAnalysis"),
    onOpenRequestLogs: record("openRequestLogs"),
    onSaveRoute: record("saveRoute", async () => true),
    onSetRouteEnabled: record("setRouteEnabled", async () => true),
    onReorderRoute: record("reorderRoute", async () => {}),
    onReorderRouteModels: record("reorderRouteModels", async () => {}),
    onDeleteRoute: record("deleteRoute"),
    onFetchRouteModels: record("fetchRouteModels"),
    onOpenRouteCatalog: record("openRouteCatalog"),
    onSaveRouteModel: record("saveRouteModel", async () => true),
    onOfficialAccountsChanged(result) {
      changed.push(result);
      if (!adoptAccountResults || !Array.isArray(result.accounts)) return;
      // 后端在账号变更的同一次响应里返回重算后的线路配置，控制台随即采用。
      update({ config: { ...props.config, profiles: [...officialRoutesFor(result.accounts), ...otherProfiles()] } }, false);
    },
    onNotice: (notice) => notices.push(notice),
    onSaveOfficialRouteSettings: record("saveOfficialRouteSettings", async () => true),
    onSetDefaultModel: record("setDefaultModel"),
    onSaveRoutingSettings: record("saveRoutingSettings", async () => true),
    onRequestConfirmation: (confirmation) => confirmations.push(confirmation),
    ...propOverrides,
  };

  let page;
  let pendingProps = false;
  /** 合并新的 props；render 为 false 时留到下一次 flush 再渲染（回调里不能同步重渲染）。 */
  function update(patch, render = true) {
    Object.assign(props, patch);
    if (!page || !render) {
      pendingProps = true;
      return;
    }
    pendingProps = false;
    page.render({ ...props });
  }
  const applyPending = () => {
    if (!pendingProps) return;
    pendingProps = false;
    page.render({ ...props });
  };

  page = live.mount(graph.exports.RoutesPage, { ...props });
  t.after(() => {
    live.unmountAll();
    for (const [name, descriptor] of [["window", previous.window], ["requestAnimationFrame", previous.raf]]) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });

  const view = {
    find: (predicate) => page.find(predicate),
    host: (predicate) => page.host(predicate),
    flush() {
      page.flush();
      applyPending();
      return view;
    },
  };
  const h = {
    live,
    graph,
    ui: graph.ui,
    page,
    props,
    notices,
    confirmations,
    changed,
    remembered,
    downloads,
    events,
    frames,
    requests: ipc.requests,
    calls: ipc.calls,
    /** 记录到的某个页面回调的全部调用参数。 */
    emitted: (name) => events.filter(([event]) => event === name).map(([, ...args]) => args),
    component,
    get tree() { return page.tree; },
    text: () => page.text(),
    find: view.find,
    host: view.host,
    byLabel: (label) => page.byLabel(label),
    byLabelPrefix: (prefix) => page.byLabelPrefix(prefix),
    byId: (id) => page.byId(id),
    byClass: (name) => page.byClass(name),
    byRole: (role) => page.byRole(role),
    byType: (type) => page.byType(type),
    button: (text) => page.button(text),
    buttons: (text) => page.buttons(text),
    flush: view.flush,
    /** 等待已排队的异步回调，并处理它们引起的重新渲染。 */
    async settle(rounds = 1) {
      for (let round = 0; round < rounds; round += 1) {
        await page.settle();
        applyPending();
      }
      return h;
    },
    /** 以新的 props 重新渲染页面。 */
    update(patch) {
      update(patch);
      return h;
    },
    setActive: (active) => h.update({ active }),
    unmount: () => page.unmount(),
    /** 卸载后用同样的 props 重新挂载，模拟设置弹窗关闭后再次打开。 */
    async remount() {
      page.unmount();
      page = live.mount(graph.exports.RoutesPage, { ...props });
      h.page = page;
      return h.settle();
    },
    /** 遥测钩子最近一次返回的状态。 */
    telemetry: () => telemetryLog.latest,
    /** 窗口用量状态自挂载以来变化的次数。 */
    windowUsageChanges: () => telemetryLog.windowUsages.length - 1,
    rows: () => page.byClass("rt-row"),
    row: (routeId) => page.host((rowProps) => rowProps["data-route-id"] === routeId)[0],
    /** 展开或收起一条线路。 */
    toggleRow(label) {
      const [chevron] = page.host((rowProps) => rowProps["aria-label"] === `展开线路 ${label}` || rowProps["aria-label"] === `收起线路 ${label}`);
      if (!chevron) throw new Error(`找不到线路：${label}`);
      click(chevron);
      return view.flush();
    },
    ...interactions(view),
  };
  if (settle) await h.settle();
  return h;
}

export { createElement, fakeEvent };
