import { useLayoutEffect } from "react";
import ReactDOM from "react-dom/client";
// react-aria 用同一份模块实例读取该开关，必须从 react-stately 内部路径导入才能生效。
import { enableShadowDOM } from "react-stately/private/flags/flags";
import { UiProvider } from "./UiProvider";
import utilityStyles from "./tailwind.css?inline";
import { createShadowStyleRegistry, shadowStyleSheet } from "./shadowStyles";
import { App } from "./App";
import coreStyles from "./styles.css?inline";
import operationsStyles from "./styles.operations.css?inline";
import modelStyles from "./styles.models.css?inline";
import featureStyles from "./styles.features.css?inline";
import diagnosticStyles from "./styles.diagnostics.css?inline";
import usageAnalysisStyles from "./styles.usage-analysis.css?inline";
import responsiveStyles from "./styles.responsive.css?inline";
import { codeyApiPath } from "./api";
import { SETTINGS_OVERLAY_Z_INDEX_CSS } from "./overlay.constants";
import { SETTINGS_OPENED_EVENT } from "./useRuntimeStatus";
import { installOverlayTheme } from "./overlayTheme";

type OverlayController = {
  open: (clickedAt?: number) => void;
  close: () => void;
  toggle: () => void;
  isOpen: () => boolean;
};

type OpenTiming = {
  clickedAt: number;
  openStartedAt: number;
  firstCommitAt: number | null;
  firstFrameAt: number | null;
  preloaded: boolean;
};

type LoaderTiming = {
  clickedAt: number | null;
  loadStartedAt: number | null;
  passiveLoad: boolean;
  preloadTrigger: "click" | "hover" | "press" | "focus" | "passive" | null;
};

const now = () => typeof window.performance?.now === "function" ? window.performance.now() : Date.now();

function CommitTiming({ timing }: { timing: OpenTiming | null }) {
  useLayoutEffect(() => {
    if (!timing) return;
    timing.firstCommitAt = now();
    if (typeof window.requestAnimationFrame !== "function") return;
    let channel: MessageChannel | undefined;
    let timer: number | undefined;
    const painted = () => {
      timing.firstFrameAt = now();
      channel?.port1.close();
      channel?.port2.close();
    };
    const frame = window.requestAnimationFrame(() => {
      if (typeof window.MessageChannel === "function") {
        channel = new window.MessageChannel();
        channel.port1.onmessage = painted;
        channel.port2.postMessage(null);
      } else {
        timer = window.setTimeout(painted, 0);
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      channel?.port1.close();
      channel?.port2.close();
    };
  }, [timing]);
  return null;
}

declare global {
  interface Window {
    __codexSessionDeleteBridge?: (
      path: string,
      payload: unknown,
    ) => Promise<unknown>;
    __codeySettingsOverlay?: OverlayController;
  }
}

function getOverlayMountTarget() {
  return document.body ?? document.documentElement;
}

window.__codeyInvokeApi = async (command, args) => {
  if (typeof window.__codexSessionDeleteBridge !== "function") {
    throw new Error("Codey bridge 尚未就绪");
  }
  return window.__codexSessionDeleteBridge(codeyApiPath(command), args);
};

if (!window.__codeySettingsOverlay) {
  const loader = Object.getOwnPropertyDescriptor(window, "__codeyOverlayTimings")?.get?.call(window) as LoaderTiming | undefined;
  let firstOpen: OpenTiming | null = null;
  const reopens: OpenTiming[] = [];
  let currentOpen: OpenTiming | null = null;
  const host = document.createElement("div");
  host.id = "codey-settings-overlay-host";
  host.style.display = "none";
  host.style.setProperty("inset", "0", "important");
  host.style.setProperty("position", "fixed", "important");
  host.style.setProperty(
    "--codey-settings-overlay-z-index",
    SETTINGS_OVERLAY_Z_INDEX_CSS,
  );
  host.style.setProperty(
    "z-index",
    SETTINGS_OVERLAY_Z_INDEX_CSS,
    "important",
  );
  host.style.setProperty("background", "transparent", "important");
  host.setAttribute("aria-hidden", "true");
  const shadow = host.attachShadow({ mode: "open" });
  const stylesStartedAt = now();
  const baseSheets = [coreStyles, operationsStyles];
  const sectionSheets = {
    models: modelStyles, features: featureStyles, diagnostics: diagnosticStyles, usageAnalysis: usageAnalysisStyles,
  };
  const registry = typeof createShadowStyleRegistry === "function"
    ? createShadowStyleRegistry(shadow, { utilityCss: utilityStyles, baseSheets, sectionSheets, responsiveCss: responsiveStyles })
    : undefined;
  if (!registry) {
    shadow.adoptedStyleSheets = [shadowStyleSheet(utilityStyles, ...baseSheets, ...Object.values(sectionSheets), responsiveStyles)];
  }
  const stylesInstalledAt = now();
  // HeroUI 的主题变量声明在 :root / [data-theme] 上，ShadowRoot 内没有 :root，
  // 因此在两个挂载容器上显式声明主题；react-aria 也需要开启 Shadow DOM 感知。
  enableShadowDOM();
  const rootElement = document.createElement("div");
  rootElement.id = "codey-overlay-root";
  rootElement.style.inset = "0";
  rootElement.style.pointerEvents = "none";
  rootElement.style.position = "fixed";
  rootElement.style.width = "100%";
  const modalContainer = document.createElement("div");
  modalContainer.id = "codey-overlay-modal-container";
  modalContainer.style.inset = "0";
  modalContainer.style.position = "fixed";
  modalContainer.style.width = "100%";
  shadow.append(rootElement, modalContainer);
  const theme = installOverlayTheme([rootElement, modalContainer], document, { connected: false });

  let hideTimer: number | undefined;
  let visible = false;
  let mounted = false;

  // 关闭或预加载期间让宿主脱离文档，避免 ShadowRoot 的大样式表常驻主文档的全局样式失效集。
  const hide = () => {
    window.clearTimeout(hideTimer);
    hideTimer = undefined;
    if (visible) return;
    theme.disconnect?.();
    host.style.display = "none";
    host.setAttribute("aria-hidden", "true");
    host.remove();
  };
  const reactRoot = ReactDOM.createRoot(rootElement);
  const render = (nextVisible: boolean) => {
    mounted = true;
    reactRoot.render(
      <UiProvider container={modalContainer} appearanceRoot={host} active={nextVisible}>
        <App
          embedded
          modalContainer={modalContainer}
          modalVisible={nextVisible}
          onAfterClose={hide}
          onClose={close}
          onEnsureStyleSection={registry?.ensureSection}
        />
        <CommitTiming timing={nextVisible ? currentOpen : null} />
      </UiProvider>,
    );
  };
  const close = () => {
    if (!visible) return;
    visible = false;
    theme.disconnect?.();
    render(false);
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hide, 450);
  };
  const scriptEvaluatedAt = now();
  const open = (buttonClick?: number) => {
    if (visible) return;
    const openStartedAt = now();
    const clickedAt = buttonClick ?? openStartedAt;
    currentOpen = {
      clickedAt, openStartedAt, firstCommitAt: null, firstFrameAt: null,
      preloaded: !firstOpen && loader?.passiveLoad === true && scriptEvaluatedAt <= clickedAt,
    };
    if (firstOpen) {
      if (reopens.length >= 19) reopens.shift();
      reopens.push(currentOpen);
    } else {
      firstOpen = currentOpen;
    }
    const alreadyMounted = mounted;
    visible = true;
    window.clearTimeout(hideTimer);
    hideTimer = undefined;
    getOverlayMountTarget().appendChild(host);
    if (theme.connect) theme.connect();
    else theme.sync();
    host.style.display = "block";
    host.setAttribute("aria-hidden", "false");
    render(true);
    if (alreadyMounted) {
      window.dispatchEvent(new CustomEvent(SETTINGS_OPENED_EVENT));
    }
  };
  const isOpen = () => visible;

  // 预加载阶段仅准备 ShadowRoot 与样式表，首次打开时再挂载 React 树，
  // 避免未打开设置页就触发 runtime_status 探针和配置/更新请求。
  window.__codeySettingsOverlay = {
    open,
    close,
    isOpen,
    toggle: () => (visible ? close() : open(now())),
  };
  const loadStartedAt = loader?.loadStartedAt ?? null;
  const loadTiming = {
    loadStartedAt, scriptEvaluatedAt, stylesInstalledAt, preloadTrigger: loader?.preloadTrigger ?? null,
    scriptLoadMs: loadStartedAt === null ? null : scriptEvaluatedAt - loadStartedAt,
    stylesInstallMs: stylesInstalledAt - stylesStartedAt,
  };
  // Build immutable views on demand, outside the open/commit/frame paths.
  const snapshot = (entry: OpenTiming) => Object.freeze({
    ...entry,
    clickToOpenMs: entry.openStartedAt - entry.clickedAt,
    openToCommitMs: entry.firstCommitAt === null ? null : entry.firstCommitAt - entry.openStartedAt,
    commitToFrameMs: entry.firstFrameAt === null || entry.firstCommitAt === null ? null : entry.firstFrameAt - entry.firstCommitAt,
    clickToFrameMs: entry.firstFrameAt === null ? null : entry.firstFrameAt - entry.clickedAt,
  });
  Object.defineProperty(window, "__codeyOverlayTimings", {
    configurable: true,
    get: () => Object.freeze({
      ...loadTiming,
      ...(currentOpen ? snapshot(currentOpen) : {
        clickedAt: loader?.clickedAt ?? null, preloaded: loader?.passiveLoad === true,
        openStartedAt: null, firstCommitAt: null, firstFrameAt: null,
      }),
      firstOpen: firstOpen && Object.freeze({ ...loadTiming, ...snapshot(firstOpen) }),
      reopens: Object.freeze(reopens.map(snapshot)),
    }),
  });
}
