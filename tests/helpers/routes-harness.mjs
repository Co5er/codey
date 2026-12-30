import {
  autoStubModule,
  collectElements,
  createElement,
  createModuleGraph,
  elementProps,
  elementType,
  isElement,
  isStub,
  textContent,
} from "./jsx-tree.mjs";
import { flushMicrotasks } from "./flush.mjs";

// 「线路与模型」页的测试支架：真实执行 src/features/routes 下的组件与钩子，
// 只把 UI 组件库、图标、传送门和 IPC 换成桩，断言落在渲染出的元素树与发出的请求上。

const ROUTES_ROOT = new URL("../../src/features/routes/", import.meta.url);

/** 同一个模块在不同目录深度下的相对导入写法都指向同一份桩。 */
export function everywhere(modules) {
  const stubs = {};
  for (const [name, value] of Object.entries(modules)) {
    for (const prefix of ["./", "../", "../../", "../../../"]) stubs[prefix + name] = value;
  }
  return stubs;
}

const shallowEqual = (left, right) => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.is(left[key], right[key]));
};

/** 宿主元素：原生标签、Fragment 与桩组件。真实组件会被展开成它渲染出的内容。 */
const isHostType = (type) => typeof type !== "function" || isStub(type);

/**
 * 递归渲染的极简 React：每个组件实例按它在树里的位置（与 key）保留自己的状态，
 * 状态变化只重新渲染所在的组件及其子树，memo 组件在 props 未变时沿用上次的结果，
 * effect 在提交后按依赖变化执行，实例从树里消失时运行清理函数。
 * 渲染结果里，真实组件对应的元素仍然保留（props 为调用方传入的 props），
 * 只是 children 换成了它渲染出的内容，因此既能按组件类型定位，也能看到完整的宿主元素树。
 *
 * 默认不挂载任何节点，组件拿到的 ref 都是空的。需要测量或查询节点的逻辑可以传入 refs：
 * 每次提交后、effect 执行前，对带对象 ref 的宿主元素调用它，返回值（非 undefined）写入 ref.current。
 */
export function createLiveReact({ refs } = {}) {
  let current = null;
  let nextId = 0;
  const typeIds = new WeakMap();
  const memoized = new WeakMap();
  const roots = [];
  const typeId = (type) => {
    if (!typeIds.has(type)) typeIds.set(type, ++nextId);
    return typeIds.get(type);
  };
  const slot = () => current.slots[current.cursor++] ??= {};
  const changed = (cell, deps) => !cell.deps || !deps || deps.length !== cell.deps.length
    || deps.some((value, index) => !Object.is(value, cell.deps[index]));
  const stateCell = (create) => {
    const owner = current;
    const cell = slot();
    if (!cell.write) {
      cell.value = create();
      cell.write = (next) => {
        if (Object.is(next, cell.value)) return;
        cell.value = next;
        // 已卸载的实例不再触发渲染，与 React 一致。
        if (owner.alive) owner.root.dirty.add(owner);
      };
    }
    return cell;
  };
  const effect = (run, deps) => {
    const cell = slot();
    if (!changed(cell, deps)) return;
    cell.deps = deps;
    current.pending.push(() => {
      cell.cleanup?.();
      cell.cleanup = run();
    });
  };

  const contextDefaults = new WeakMap();
  const react = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => createElement(type, {
      ...props,
      ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}),
    }),
    memo(component, areEqual) {
      memoized.set(component, areEqual ?? shallowEqual);
      return component;
    },
    forwardRef: (component) => component,
    useState(initial) {
      const cell = stateCell(() => (typeof initial === "function" ? initial() : initial));
      cell.set ??= (update) => cell.write(typeof update === "function" ? update(cell.value) : update);
      return [cell.value, cell.set];
    },
    useReducer(reducer, initialArg, init) {
      const cell = stateCell(() => (init ? init(initialArg) : initialArg));
      cell.dispatch ??= (action) => cell.write(reducer(cell.value, action));
      return [cell.value, cell.dispatch];
    },
    useRef(initial) {
      const cell = slot();
      return cell.ref ??= { current: initial };
    },
    useMemo(create, deps) {
      const cell = slot();
      if (changed(cell, deps)) {
        cell.value = create();
        cell.deps = deps;
      }
      return cell.value;
    },
    useCallback: (callback, deps) => react.useMemo(() => callback, deps),
    useEffect: effect,
    useLayoutEffect: effect,
    useInsertionEffect: effect,
    useId() {
      const cell = slot();
      return cell.id ??= `:t${++nextId}:`;
    },
    useDeferredValue: (value) => value,
    useTransition: () => [false, (callback) => callback()],
    startTransition: (callback) => callback(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    createContext(defaultValue) {
      const context = {};
      context.Provider = context;
      contextDefaults.set(context, defaultValue);
      return context;
    },
    useContext: (context) => contextDefaults.get(context),
  };

  const childPath = (path, child, index) =>
    isElement(child) && child.props.key != null ? `${path}.k:${child.props.key}` : `${path}.${index}`;
  const resolveChildren = (value, path, ctx) =>
    Array.isArray(value) ? resolve(value, path, ctx) : resolve(value, childPath(path, value, 0), ctx);

  function resolve(node, path, ctx) {
    if (Array.isArray(node)) return node.map((child, index) => resolve(child, childPath(path, child, index), ctx));
    if (!isElement(node)) return node;
    if (!isHostType(node.type)) return renderComponent(node, `${path}<${typeId(node.type)}>`, ctx);
    const copy = { ...node, props: { ...node.props } };
    if ("children" in copy.props) copy.props.children = resolveChildren(copy.props.children, `${path}/c`, ctx);
    return copy;
  }

  function renderComponent(element, path, ctx) {
    const { root } = ctx;
    let fiber = root.fibers.get(path);
    const equal = fiber ? memoized.get(element.type) : undefined;
    // memo 组件在 props 等价时沿用上次的 props：没有待处理的状态更新就整棵复用，
    // 有的话只因状态重渲染，看到的仍是上次渲染时的 props（与 React 一致）。
    const sameProps = Boolean(fiber && equal && equal(fiber.props, element.props));
    if (sameProps && !root.dirty.has(fiber)) {
      ctx.seen.add(path);
      for (const key of root.fibers.keys()) if (key.startsWith(`${path}/`)) ctx.seen.add(key);
      return fiber.node;
    }
    if (!fiber) {
      fiber = { path, type: element.type, root, slots: [], alive: true };
      root.fibers.set(path, fiber);
    }
    ctx.seen.add(path);
    if (!sameProps) fiber.props = element.props;
    fiber.node = { ...element, props: { ...fiber.props } };
    run(fiber, ctx);
    return fiber.node;
  }

  function run(fiber, ctx) {
    const { root } = fiber;
    const previous = current;
    current = fiber;
    fiber.cursor = 0;
    fiber.pending = [];
    root.dirty.delete(fiber);
    root.counts.set(fiber.type, (root.counts.get(fiber.type) ?? 0) + 1);
    let output;
    try {
      output = fiber.type(fiber.props);
    } finally {
      current = previous;
    }
    fiber.node.props.children = resolveChildren(output, `${fiber.path}/r`, ctx);
    // 子组件的 effect 先于父组件执行。
    ctx.effects.push(...fiber.pending);
  }

  function release(fiber) {
    fiber.alive = false;
    fiber.root.fibers.delete(fiber.path);
    fiber.root.dirty.delete(fiber);
    for (const cell of fiber.slots) {
      const { cleanup } = cell;
      cell.cleanup = undefined;
      cleanup?.();
    }
  }

  /** 重新渲染一个实例及其子树，卸载不再出现的后代，然后执行 effect。 */
  function commit(fiber) {
    const { root } = fiber;
    const before = [...root.fibers.keys()].filter((key) => key.startsWith(`${fiber.path}/`));
    const ctx = { root, seen: new Set(), effects: [] };
    run(fiber, ctx);
    for (const key of before) {
      const stale = root.fibers.get(key);
      if (stale && !ctx.seen.has(key)) release(stale);
    }
    root.commits += 1;
    if (refs) {
      for (const element of collectElements(fiber.node, (node) => isHostType(node.type) && node.props.ref && typeof node.props.ref === "object")) {
        const value = refs(element);
        if (value !== undefined) element.props.ref.current = value;
      }
    }
    for (const runEffect of ctx.effects) runEffect();
  }

  function mount(type, props = {}) {
    const root = { fibers: new Map(), dirty: new Set(), counts: new Map(), commits: 0 };
    const fiber = { path: "root", type, root, slots: [], alive: true, props, node: createElement(type, props) };
    root.fibers.set(fiber.path, fiber);
    const instance = {
      get tree() { return fiber.node; },
      get props() { return fiber.props; },
      /** 根组件自身的渲染次数。 */
      get renders() { return root.counts.get(type) ?? 0; },
      get commits() { return root.commits; },
      /** 是否还有尚未处理的状态更新（例如定时器刚写入了状态）。 */
      get dirty() { return root.dirty.size > 0; },
      /** 某个组件（所有实例合计）的渲染次数。 */
      rendersOf: (component) => root.counts.get(component) ?? 0,
      /**
       * 以新的 props 重新渲染根组件。memo 根组件在 props 等价时跳过，并继续持有上次渲染时的 props：
       * 此后由状态变化引起的重渲染看到的也是那一份，与 React 一致。
       */
      render(next = fiber.props) {
        if (!fiber.alive) throw new Error("组件已经卸载");
        const equal = memoized.get(type);
        const bail = Boolean(equal && next !== fiber.props && equal(fiber.props, next));
        if (!bail) {
          fiber.props = next;
          fiber.node.props = { ...next };
          commit(fiber);
        }
        instance.flush();
        return instance;
      },
      /** 处理积压的状态更新，直到稳定。 */
      flush() {
        let guard = 0;
        while (root.dirty.size > 0) {
          if (++guard > 200) throw new Error("状态更新没有收敛：组件在反复触发重新渲染");
          // 祖先的路径总是后代路径的前缀：先处理最浅的，后代随它一起渲染。
          const [next] = [...root.dirty].sort((left, right) => left.path.length - right.path.length);
          commit(next);
        }
        return instance;
      },
      /** 等待已排队的异步回调，再处理它们引起的状态更新。 */
      async settle(rounds = 1) {
        for (let round = 0; round < rounds; round += 1) {
          await flushMicrotasks();
          instance.flush();
        }
        return instance;
      },
      unmount() {
        // 先卸载后代，再卸载祖先。
        [...root.fibers.values()].sort((left, right) => right.path.length - left.path.length).forEach(release);
      },
      ...queries(() => fiber.node),
    };
    roots.push(instance);
    commit(fiber);
    instance.flush();
    return instance;
  }

  return { react, mount, roots, unmountAll: () => roots.forEach((instance) => instance.unmount()) };
}

/** 事件对象的最小替身：记录是否阻止了默认行为与冒泡。 */
export const fakeEvent = (overrides = {}) => ({
  defaultPrevented: false,
  propagationStopped: false,
  preventDefault() { this.defaultPrevented = true; },
  stopPropagation() { this.propagationStopped = true; },
  ...overrides,
});

/** 记录每一次 IPC 调用，由用例决定何时以什么结果返回。 */
export function deferredInvoke() {
  const requests = [];
  return {
    requests,
    invoke(command, args) {
      const request = { command, args, ...Promise.withResolvers() };
      requests.push(request);
      return request.promise;
    },
    calls: (command) => requests.filter((request) => request.command === command),
  };
}

/**
 * 加载 src/features/routes 下的一个模块。组件库、图标与页头换成按名字生成的桩，
 * 传送门与焦点圈定原样返回子节点；其余模块（含本功能的全部组件与纯函数）使用真实实现。
 */
export function routesGraph(path, { stubs = {}, react, ui = autoStubModule("ui") } = {}) {
  const graph = createModuleGraph(new URL(path, ROUTES_ROOT), {
    autoStub: true,
    stubs: {
      ...(react ? { react } : {}),
      "react-dom": { createPortal: (node) => node },
      "react-aria": { FocusScope: ({ children }) => children },
      ...everywhere({
        "components/ui": ui,
        "components/ModelCombobox": autoStubModule("combobox"),
        SettingsPageHeader: autoStubModule("settings-header"),
        overlayTheme: { readHostTheme: () => "light" },
      }),
      ...stubs,
    },
  });
  return { ...graph, ui };
}

/** 元素树上的常用查询。按标签、ID、类名与文字查找时只看宿主元素，避免把组件自身的 props 算进去。 */
export function queries(getTree) {
  const find = (predicate = () => true) => collectElements(getTree(), predicate);
  const host = (predicate) => find((node) => isHostType(elementType(node)) && predicate(elementProps(node), node));
  const classes = (props) => String(props.className ?? "").split(/\s+/).filter(Boolean);
  return {
    find,
    host,
    byType: (type) => find((node) => elementType(node) === type),
    byLabel: (label) => host((props) => props["aria-label"] === label),
    byLabelPrefix: (prefix) => host((props) => String(props["aria-label"] ?? "").startsWith(prefix)),
    byId: (id) => host((props) => props.id === id)[0],
    byClass: (name) => host((props) => classes(props).includes(name)),
    byRole: (role) => host((props) => props.role === role),
    /** 可点击且文字完全一致的第一个元素。 */
    button: (text) => host((props, node) => typeof props.onClick === "function" && textContent(node).trim() === text)[0],
    buttons: (text) => host((props, node) => typeof props.onClick === "function" && textContent(node).trim() === text),
    text: () => textContent(getTree()),
  };
}

/** 子树里的可见文字。 */
export const textOf = (node) => textContent(node);

/** 在一棵子树上做同样的查询。 */
export const within = (node) => queries(() => node);

/** 触发元素上的事件处理函数，默认带一个可记录的事件对象。 */
export function fire(node, handler, event) {
  const props = elementProps(node);
  if (!props) throw new Error(`找不到要触发 ${handler} 的元素`);
  if (typeof props[handler] !== "function") throw new Error(`元素没有 ${handler} 处理函数`);
  const payload = event ?? fakeEvent();
  const result = props[handler](payload);
  return { event: payload, result };
}
export const click = (node, event) => fire(node, "onClick", event);

/** 桩组件通过属性接收的内容（如提示浮层的 content）不在 children 里，需要时单独渲染。 */
export function renderProp(live, element) {
  if (!isElement(element)) return element;
  return isHostType(elementType(element)) ? element : live.mount(elementType(element), elementProps(element)).tree;
}

export const route = (overrides = {}) => ({
  apiKey: "",
  apiKeyConfigured: true,
  authMode: "apiKey",
  baseUrl: "https://a.example.com/v1",
  clearApiKey: false,
  enabled: true,
  id: "route-a",
  modelRequestHeaders: {},
  name: "线路 A",
  officialAccount: false,
  shortName: "主",
  supportsNativeWebSearch: false,
  supportsRemoteCompaction: false,
  supportsWebsockets: false,
  upstreamProtocol: "openaiResponses",
  upstreamProxy: "",
  ...overrides,
});

export const officialRoute = (overrides = {}) => route({
  id: "official-a",
  name: "官方线路",
  shortName: "官1",
  baseUrl: "",
  apiKeyConfigured: false,
  authMode: "officialAccount",
  officialAccount: true,
  officialAccountId: "account-a",
  upstreamProtocol: "official",
  ...overrides,
});

export const pluginRoute = (overrides = {}) => route({
  id: "plugin-route",
  name: "插件线路",
  shortName: "插",
  baseUrl: "https://plugin.example.com/v1",
  apiKeyConfigured: false,
  modelRequestHeaders: { "x-plugin-channel": "stable" },
  pluginOwnerId: "dev.example.gateway",
  pluginRouteSpec: {
    name: "插件线路",
    baseUrl: "https://plugin.example.com/v1",
    upstreamProtocol: "openaiResponses",
    models: [],
    headers: { "x-plugin-channel": "stable" },
    shortName: "插",
  },
  ...overrides,
});

export const account = (overrides = {}) => ({
  id: "account-a",
  email: "a@example.com",
  planType: "plus",
  addedAt: 1,
  isDefault: true,
  ...overrides,
});

export const config = (profiles, overrides = {}) => ({
  settingsRevision: 1,
  activeProfileId: profiles[0]?.id ?? "",
  declaredOfficialModelsByProvider: {},
  defaultModel: "",
  localRouterEnabled: true,
  manualThirdPartyModelsByProvider: {},
  miscModel: "",
  modelContextByProvider: {},
  modelReasoningEffortsByProvider: {},
  profiles,
  routeRequestLog: { enabled: false, backend: "sqlite" },
  selectedModelsByProvider: {},
  showAccountUsageInHeader: false,
  streamMaxRetries: 3,
  upstreamModelsByProvider: {},
  ...overrides,
});

export const emptyModelState = () => ({
  officialModels: [],
  officialModelIds: [],
  thirdPartyModels: [],
  manualThirdPartyModels: [],
  upstreamModels: [],
  defaultModel: "",
});

export { autoStubModule, collectElements, createElement, elementProps, elementType, isElement, isStub, textContent };
