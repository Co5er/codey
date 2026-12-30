import { startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  IconBrandGithub,
  IconCheck,
  IconCircleArrowUp,
  IconDeviceFloppy as Save,
  IconGitBranch as GitBranch,
  IconLayoutDashboard,
  IconLoader2 as LoaderCircle,
  IconRefresh as RefreshCw,
  IconX,
} from "@tabler/icons-react";
import { invoke } from "./api";
import { rememberOfficialAccounts } from "./officialAccountsRequests";
import { useDraftConfig } from "./useDraftConfig";
import { ModelPickerDialog } from "./AppDialogs";
import { SystemSettingsPage } from "./SystemSettingsDialog";
import { useAppearance } from "./AppearanceProvider";
import { CONSOLE_ACCENTS } from "./appearance";
import { FeaturePolicyCard, SubagentPolicyCard } from "./FeaturePolicyCard";
import { RoutesPage, type ModelCatalogBinding } from "./features/routes/RoutesPage";
import { buildRouteModelWrite, type RouteModelPatch } from "./features/routes/model/modelWrites";
import type { RoutingSettings } from "./features/routes/drawers/RoutingSettingsDrawer";
import { UsageAnalysisHeader, UsageAnalysisPanel } from "./UsageAnalysisPanel";
import { OperationsPanel } from "./OperationsPanel";
import { CodeyPluginsSection } from "./CodeyPluginsSection";
import { CodexExtensionsPage, type ExtensionTransport } from "./features/codex-extensions";
import { StorageCleanupPage } from "./features/storage-cleanup";
import {
  getNotificationChannelDefinition,
} from "./notifications";
import type { NotificationChannel } from "./notifications";
import { errorText, withTimeout } from "./appUtils";
import { includesModelId, modelKey, modelSetting, uniqueModelIds } from "./modelIds";
import { readHostTheme } from "./overlayTheme";
import { enabledModelsForRoute, globalDefaultForRoute, routeProviderId, savedOfficialModelState } from "./modelRoutes";
import { prefixedRouteName } from "./routeShortNames";
import { customContextRestoredNote, modelSelectionNotice, subagentUpdateNote, type ModelRuntimeUpdate } from "./modelSelectionNotice";
import { PromptOptimizationCard } from "./PromptOptimizationCard";
import { PinnedAnnouncementBanner } from "./PinnedAnnouncementBanner";
import { pinnedAnnouncementFor } from "./pinnedAnnouncement";
import { CodeyBrandMark, SettingsModalShell, ToastContainerReadyContext } from "./SettingsModalShell";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { SettingsLayout, type SettingsPageId } from "./SettingsLayout";
import { useModelSelection } from "./useModelSelection";
import { useRuntimeStatus } from "./useRuntimeStatus";
import { configApplyNotice } from "./configApply";
import { applyConfigCommandResult, type ConfigCommandResult } from "./configCommandResult";
import { publicConfigSummary } from "./publicConfigSummary";
import { retryOnRevisionConflict } from "./settingsRevision";
import { useAppUpdates } from "./useAppUpdates";
import {
  ConfigApplyErrorToast,
  NoticeLoadingText,
  NoticeToast,
  useAppNoticeController,
} from "./useAppNotice";
import {
  ConfirmationDialogHost,
  useConfirmationController,
} from "./useConfirmationDialog";
import { useStableEvent } from "./useStableEvent";
import type {
  AppProps,
  ProviderStatus,
  Config,
  LocalOlem,
  OlemStatus,
  ModelState,
  PluginMarketplaceStatus,
  Notice,
  Profile,
} from "./App.types";
import { Button, Tooltip } from "./components/ui";
import type { StyleSection } from "./shadowStyles";

const extensionRequest: ExtensionTransport = request => invoke("codex_extensions", { request });
const X = IconX;
const UNKNOWN_OLEM_STATUS: OlemStatus = {
  userConfigured: false,
  externalServerEnabled: false,
  detectionFailed: true,
  available: false,
};
const CONFIG_LOAD_TIMEOUT_MS = 30_000;
const PLUGIN_MARKETPLACE_STATUS_TIMEOUT_MS = 15_000;

function thirdPartyRouteModelState(
  config: Config,
  route: Profile,
  catalog: ModelState,
): ModelState {
  const providerId = routeProviderId(route);
  const selectedModels = enabledModelsForRoute(config, route, []);
  return {
    officialModels: [],
    officialModelIds: [],
    thirdPartyModels: selectedModels,
    thirdPartyModelMetadata: catalog.thirdPartyModelMetadata,
    manualThirdPartyModels:
      modelSetting(config.manualThirdPartyModelsByProvider, providerId) ?? [],
    upstreamModels: uniqueModelIds([
      ...(modelSetting(config.upstreamModelsByProvider, providerId) ?? []),
      ...selectedModels,
    ]),
    defaultModel:
      globalDefaultForRoute(config, route, selectedModels) || selectedModels[0] || "",
  };
}

/**
 * 线路上次保存的模型目录与勾选：同步失败时回退到它，不联网直接打开模型目录时也用它。
 * 官方线路还没同步过目录时，以线路当前启用的模型作为目录，保证不联网也能调整它们的设置。
 */
function savedRouteModelState(config: Config, route: Profile, catalog: ModelState): ModelState {
  const providerId = routeProviderId(route);
  const savedTiers = modelSetting(config.upstreamSpeedTiersByProvider, providerId);
  const syncedUltrafastModels = route.officialSiwc
    ? []
    : savedTiers
      ? Object.entries(savedTiers).filter(([, tiers]) =>
        tiers.additional_speed_tiers?.includes("ultrafast") ||
        tiers.service_tiers?.some((tier) => tier.id === "ultrafast") ||
        tiers.default_service_tier === "ultrafast").map(([model]) => model)
      : route.id === config.activeProfileId ? catalog.syncedUltrafastModels : undefined;
  if (route.authMode !== "officialAccount") {
    return { ...thirdPartyRouteModelState(config, route, catalog), syncedUltrafastModels };
  }
  const saved = savedOfficialModelState(config, providerId, catalog);
  if (saved.officialModelIds.length > 0) return { ...saved, syncedUltrafastModels };
  const metadata = new Map(catalog.officialModels.map((model) => [modelKey(model.slug), model]));
  const enabled = enabledModelsForRoute(config, route, uniqueModelIds([
    ...catalog.officialModelIds,
    ...catalog.officialModels.map((model) => model.slug),
  ]));
  return {
    ...saved,
    officialModelIds: enabled,
    officialModels: enabled.map((slug) => {
      const model = metadata.get(modelKey(slug));
      return {
        slug,
        displayName: model?.displayName ?? slug,
        supported: true,
        supportedReasoningEfforts: model?.supportedReasoningEfforts ?? [],
        defaultReasoningEffort: model?.defaultReasoningEffort ?? "low",
      };
    }),
    defaultModel: enabled[0] ?? "",
    syncedUltrafastModels,
  };
}

type SavedSettingsResult = {
  restartRequired?: boolean;
  routeRequestLogHealth?: "not_applicable" | "unchanged" | "enabled" | "disabled" | "superseded" | "failed";
  routeRequestLogHotReloadError?: string;
} & ModelRuntimeUpdate;

/** 整份设置保存成功后的提示：按请求日志热更新、子代理配置与重启需求给出最贴切的一句。 */
function savedSettingsNotice(result: SavedSettingsResult, retryCountChanged: boolean): Notice {
  const subagentHotReloaded = Boolean(result.subagentConfigHotReloaded);
  const subagentHotReloadFailed = Boolean(result.subagentConfigHotReloadError);
  const subagentNote = subagentUpdateNote(result);
  const subagentConfigRepaired = Boolean(result.subagentConfigRepaired);
  const requestLogHealth = result.routeRequestLogHealth;
  const requestLogHotReloadFailed = requestLogHealth === "failed";
  const requestLogSuperseded = requestLogHealth === "superseded";
  const restartSuffix = result.restartRequired
    ? "；其他启动参数将在重启 Codex 后生效"
    : "";
  let noticeTone: "success" | "info" | "error" =
    result.restartRequired || subagentHotReloadFailed ? "info" : "success";
  let noticeText = result.restartRequired && !subagentNote
    ? "Codey 设置已保存，启动参数将在重启 Codex 后生效"
    : "Codey 设置已保存";
  if (subagentConfigRepaired) {
    noticeText = "Codey 设置已保存；子代理配置已同步";
  } else if (subagentHotReloaded) {
    noticeText = "Codey 设置已保存；子代理配置已实时更新";
  }
  if (requestLogHotReloadFailed) {
    noticeTone = "error";
    noticeText = `Codey 设置已保存；${result.routeRequestLogHotReloadError || "请求日志记录未能实时更新"}`;
  } else if (requestLogSuperseded) {
    noticeTone = "info";
    noticeText = `Codey 设置已保存；${result.routeRequestLogHotReloadError || "请求日志配置被更新的设置取代，请确认当前开关状态"}`;
  } else if (requestLogHealth === "enabled") {
    noticeText = `Codey 设置已保存；请求日志记录已实时开启，无需重启${restartSuffix}`;
  } else if (requestLogHealth === "disabled") {
    noticeText = `Codey 设置已保存；请求日志记录已实时关闭，无需重启${restartSuffix}`;
  }
  if (retryCountChanged && result.restartRequired) {
    noticeText = "Codey 设置已保存；会话重试次数将在重启 Codex 后生效";
  }
  if (subagentNote) {
    noticeText += `；${subagentNote}`;
    if (noticeTone === "success") noticeTone = "info";
  }
  return { tone: noticeTone, text: noticeText };
}

function ConfigApplyErrorToastHost(props: {
  active: boolean;
  configApply?: import("./App.types").ConfigApplyStatus | null;
  configApplyError?: string | null;
  onRetry: () => void;
}) {
  const ready = useContext(ToastContainerReadyContext);
  return <ConfigApplyErrorToast {...props} ready={ready} />;
}

function useRetainedDialog(open: boolean) {
  const [retained, setRetained] = useState(open);
  useEffect(() => {
    if (open === retained) return;
    if (open) {
      setRetained(true);
      return;
    }
    const timer = window.setTimeout(() => setRetained(false), 150);
    return () => window.clearTimeout(timer);
  }, [open, retained]);
  return open || retained;
}

export function App({
  embedded = false,
  modalContainer,
  modalVisible = true,
  onAfterClose,
  onClose,
  onEnsureStyleSection,
}: AppProps & { onEnsureStyleSection?: (section: StyleSection) => void }) {
  const {
    config,
    dirty,
    setDirty,
    persistedConfigRef,
    draftConfigRef,
    setPersistedConfig,
    canSyncCurrentProvider,
    editConfig,
    updateDraft,
    isOnlyNativeRouterToggle,
    adoptRouteConfig,
    adoptSavedConfig,
    discardDraft,
  } = useDraftConfig();
  const overlayActive = !embedded || modalVisible;
  const activeRef = useRef(overlayActive);
  activeRef.current = overlayActive;
  const { status, setStatus, markRestartInProgress, refreshStatus, refreshStatusForLoad,
    restartStatusError, setRestartStatusError, acceptConfigApply, configApplyError, retryConfigApply } =
    useRuntimeStatus({
      active: overlayActive,
      embedded,
    });
  const [pluginMarketplaceStatus, setPluginMarketplaceStatus] =
    useState<PluginMarketplaceStatus | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(
    null,
  );
  const [olemStatus, setOlemStatus] =
    useState<OlemStatus>(UNKNOWN_OLEM_STATUS);
  const olemOperationRef = useRef(false);
  const olemDraftGeneration = useRef(0);
  useEffect(() => {
    if (!overlayActive) olemDraftGeneration.current += 1;
  }, [overlayActive]);
  const [usageAnalysisOpen, setUsageAnalysisOpen] = useState(false);
  const loadGenerationRef = useRef(0);
  const settingsScroll = useRef<HTMLDivElement>(null);
  const usageReturn = useRef<{ trigger: HTMLElement; scrollTop: number } | null>(null);
  const handleOpenUsageAnalysis = useCallback((trigger: HTMLElement) => {
    usageReturn.current = { trigger, scrollTop: settingsScroll.current?.scrollTop ?? 0 };
    setUsageAnalysisOpen(true);
  }, []);
  useEffect(() => {
    if (usageAnalysisOpen || !usageReturn.current) return;
    const previous = usageReturn.current;
    const frame = requestAnimationFrame(() => {
      if (settingsScroll.current) settingsScroll.current.scrollTop = previous.scrollTop;
      previous.trigger.focus({ preventScroll: true });
      usageReturn.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [usageAnalysisOpen]);
  const [busy, setBusy] = useState<string | null>(null);
  const saveInFlightRef = useRef(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [configRepairNotice, setConfigRepairNotice] = useState<{ tone: "info" | "success" | "error"; text: string } | null>(null);
  const [navRequest, setNavRequest] = useState<{ page: SettingsPageId; seq: number } | null>(null);
  const [systemUpdateFocusSeq, setSystemUpdateFocusSeq] = useState(0);
  const { accent, setAccent } = useAppearance();
  const handleOpenSystemUpdates = useCallback(() => {
    setUsageAnalysisOpen(false);
    setNavRequest((prev) => ({ page: "system", seq: (prev?.seq ?? 0) + 1 }));
    setSystemUpdateFocusSeq((seq) => seq + 1);
  }, []);
  const popupContainer = modalContainer ?? null;
  const noticeController = useAppNoticeController();
  const confirmationController = useConfirmationController();
  const setNotice = noticeController.set;
  const setConfirmation = confirmationController.set;
  const latestConfigApplyRef = useRef(status.configApply);
  latestConfigApplyRef.current = status.configApply;
  const notifyConfigApply = useCallback((
    next: import("./App.types").ConfigApplyStatus,
    extraText = "",
  ) => {
    if (next.state === "failed") {
      // 配置应用失败统一由 ConfigApplyErrorToast 以 danger Toast 展示，避免重复提示。
      const note = extraText.replace(/^；/, "").trim();
      if (note) setNotice({ tone: "info", text: note });
      return;
    }
    const notice = configApplyNotice(next);
    setNotice(extraText ? { ...notice, text: `${notice.text}${extraText}` } : notice);
  }, [setNotice]);
  const handleModelSelectionNotice = useCallback((nextNotice: import("react").SetStateAction<Notice>) => {
    const resolved = typeof nextNotice === "function"
      ? nextNotice(noticeController.getSnapshot())
      : nextNotice;
    const currentApply = latestConfigApplyRef.current;
    if (
      resolved.tone === "error" &&
      currentApply?.state === "failed" &&
      resolved.text === configApplyNotice(currentApply).text
    ) {
      return;
    }
    setNotice(resolved);
  }, [noticeController, setNotice]);
  const handleRetryConfigApply = useCallback(() => {
    void retryConfigApply();
  }, [retryConfigApply]);
  useEffect(() => {
    if (restartStatusError) setNotice({ tone: "error", text: restartStatusError });
  }, [restartStatusError, setNotice]);

  const provider = providerStatus?.provider;
  const [panelReady, setPanelReady] = useState(!embedded);
  const canShowPanel = Boolean(config && provider && overlayActive);
  useEffect(() => {
    if (panelReady || !canShowPanel) return;
    // 给已提交的外壳一次绘制机会，再挂载概览里的控件。重新打开时保留现有状态。
    let timer: number | undefined;
    const schedulePanel = () => {
      timer = window.setTimeout(() => startTransition(() => setPanelReady(true)), 0);
    };
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(schedulePanel) : undefined;
    if (frame === undefined) schedulePanel();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [canShowPanel, panelReady]);
  const isBusy = busy !== null;
  const configLoaded = config !== null;
  // 后台检查或旧版升级补装可能先于控制台开始。仅有进行中的任务才继续查询。
  useEffect(() => {
    if (!overlayActive || !configLoaded || olemOperationRef.current) return;
    let cancelled = false;
    let timer: number | undefined;
    async function readStatus() {
      try {
        const next = await invoke<OlemStatus>("get_olem_status");
        if (cancelled || olemOperationRef.current) return;
        setOlemStatus(next);
        if (next.installing || next.checking) timer = window.setTimeout(readStatus, 500);
      } catch (reason) {
        if (!cancelled && !olemOperationRef.current) {
          setOlemStatus((old) => ({ ...old, installing: false, checking: false, installError: errorText(reason) }));
        }
      }
    }
    void readStatus();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [overlayActive, configLoaded]);
  const setSubagentOptimization = useCallback((enabled: boolean) => {
    updateDraft((current) => ({ ...current, subagentOptimization: enabled }));
  }, [updateDraft]);
  const runOperation = useCallback(
    async (name: string, action: () => Promise<void>) => {
      if (isBusy) return;
      setBusy(name);
      try {
        await action();
      } catch (error) {
        setNotice({ tone: "error", text: errorText(error) });
      } finally {
        setBusy(null);
      }
    },
    [isBusy, setNotice],
  );
  const operationsStatus = useMemo(
    () => ({
      running: status.running,
      codexAppVersion: status.codexAppVersion,
      clientPlatform: status.clientPlatform,
      restartRequired: status.restartRequired,
      restartInProgress: status.restartInProgress,
      maintenance: status.maintenance,
      injectionScripts: status.injectionScripts,
      olemActive: status.olemActive,
      olemLocalActive: status.olemLocalActive,
      subagentOptimizationActive: status.subagentOptimizationActive,
      notificationChannelsActive: status.notificationChannelsActive,
      activeNotificationChannelCount: status.activeNotificationChannelCount,
    }),
    [
      status.running,
      status.codexAppVersion,
      status.clientPlatform,
      status.restartRequired,
      status.restartInProgress,
      status.maintenance,
      status.injectionScripts,
      status.olemActive,
      status.olemLocalActive,
      status.subagentOptimizationActive,
      status.notificationChannelsActive,
      status.activeNotificationChannelCount,
    ],
  );
  const {
    subagentModelOptions,
    modelState,
    modelEditorState,
    officialOnly,
    setModelState,
    modelPickerVisible,
    modelPickerLoading,
    setModelPickerVisible,
    beginModelPickerLoad,
    completeModelPickerLoad,
    discardModelPickerLoad,
    awaitModelPickerLoad,
    customModelInput,
    modelInputError,
    modelSyncWarning,
    draftAutoReviewSupported,
    setDraftAutoReviewSupported,
    draftModelSet,
    draftModelContexts,
    updateDraftModelContext,
    draftReasoningEfforts,
    draftModelUltrafast,
    updateDraftModelUltrafast,
    reasoningEffortAutoByModel,
    modelPickerReasoningCapabilities,
    updateDraftReasoningEffort,
    resetDraftReasoningEffort,
    draftManualThirdPartyModelKeys,
    thirdPartyModelOptions,
    modelPickerRouteId,
    openModelPicker,
    toggleDraftModel,
    deleteDraftThirdPartyModel,
    updateCustomModelInput,
    addCustomModel,
    saveModelSelection,
  } = useModelSelection({
    config,
    currentProvider: provider ?? null,
    officialAccountAvailable: status.officialAccountAvailable === true,
    runOperation,
    applyConfigResult: (result) => applyCommandResult(result, adoptRouteConfig),
    withRevisionRetry: config ? (run) => withLatestRevision(config, run) : undefined,
    setNotice: handleModelSelectionNotice,
  });
  const mountModelPicker = useRetainedDialog(modelPickerVisible);
  // 上游同步可能长时间无响应，等待期间仍允许取消弹窗或关闭设置窗口。
  const modelSyncPending = modelPickerLoading || busy === "fetch-route-models";
  const {
    automaticallyChecking,
    updateResult,
    updateCheck,
    downloadedUpdate,
    checkForUpdates,
  } = useAppUpdates({
    active: overlayActive,
    embedded,
    configLoaded,
    codeyUpdatePolicy: persistedConfigRef.current?.codeyUpdatePolicy ?? "stable",
    isBusy,
    setBusy,
    setNotice,
    setConfirmation,
    beforeInstall: async () => {
      if (config && dirty) await persistLatest(config);
    },
  });

  useEffect(() => {
    void load();
    return () => {
      loadGenerationRef.current += 1;
    };
  }, []);

  // 重新读取已保存的配置并与当前草稿三方合并，返回合并后的最新草稿。
  // 读到的配置比已接纳的旧时不覆盖现状，沿用当前草稿。
  async function reloadMergedConfig() {
    const result = await invoke<{
      config: Config;
      providerStatus?: ProviderStatus;
      modelState?: ModelState;
    }>("load_codey_config");
    const merged = adoptRouteConfig(result.config);
    if (!merged) return draftConfigRef.current ?? result.config;
    setDirty(merged.dirty);
    if (result.providerStatus) setProviderStatus(result.providerStatus);
    if (result.modelState) setModelState(result.modelState);
    return merged.config;
  }

  const refreshPluginRoutesRef = useRef<() => void>(() => undefined);
  refreshPluginRoutesRef.current = () => {
    void reloadMergedConfig().catch((error) => setNotice({
      tone: "error",
      text: `未能刷新插件线路：${errorText(error)}。请重新加载设置页面；已完成的插件操作无需重复。`,
    }));
  };
  useEffect(() => {
    const refresh = () => refreshPluginRoutesRef.current();
    window.addEventListener("codey:plugin-routes-changed", refresh);
    return () => window.removeEventListener("codey:plugin-routes-changed", refresh);
  }, []);

  // 嵌入态关闭后组件保持挂载。重新打开时读取最新配置，避免沿用已被账号、插件等
  // 其他入口推进过的旧修订号，否则之后的每次保存都会被后端拒绝。
  const overlayWasActiveRef = useRef(overlayActive);
  useEffect(() => {
    const wasActive = overlayWasActiveRef.current;
    overlayWasActiveRef.current = overlayActive;
    if (!overlayActive || wasActive || !persistedConfigRef.current) return;
    void reloadMergedConfig().catch((error) => setNotice({
      tone: "error",
      text: `未能读取最新设置：${errorText(error)}。当前显示的配置可能不是最新的。`,
    }));
  }, [overlayActive]);

  async function load() {
    const generation = ++loadGenerationRef.current;
    const current = () => generation === loadGenerationRef.current;
    setLoadFailed(false);
    const timer = window.setTimeout(() => {
      if (!current()) return;
      setLoadFailed(true);
      setNotice({ tone: "error", text: "加载配置超时，请重新检查" });
    }, CONFIG_LOAD_TIMEOUT_MS);
    try {
      const result = await invoke<{
        config: Config;
        modelState?: ModelState;
        startupError?: string;
        configLoadError?: string;
        officialAccountAvailable?: boolean;
        providerStatus?: ProviderStatus;
        olemStatus?: OlemStatus;
      }>("load_codey_config");
      window.clearTimeout(timer);
      if (!current()) return;
      setLoadFailed(false);
      setPersistedConfig(result.config);
      setProviderStatus(result.providerStatus ?? null);
      if (!result.providerStatus) throw new Error("未能读取当前服务配置，请重新检查");
      if (typeof result.officialAccountAvailable === "boolean") {
        setStatus((currentStatus) => ({
          ...currentStatus,
          officialAccountAvailable: result.officialAccountAvailable,
        }));
      }
      setOlemStatus(
        result.olemStatus ?? UNKNOWN_OLEM_STATUS,
      );
      if (result.modelState) setModelState(result.modelState);
      if (!activeRef.current) {
        await refreshPluginMarketplaceStatus(current);
        if (!current()) return;
        const loadErrors = [
          result.startupError && `自动启动失败：${result.startupError}`,
          result.configLoadError,
        ].filter(Boolean);
        if (loadErrors.length > 0) {
          setNotice({ tone: "error", text: loadErrors.join("；") });
        }
        return;
      }
      const [next] = await Promise.all([
        refreshStatusForLoad(),
        refreshPluginMarketplaceStatus(current),
      ]);
      if (!current()) return;
      const startupError = next.startupError || result.startupError;
      const loadErrors = [
        startupError && `自动启动失败：${startupError}`,
        result.configLoadError,
      ].filter(Boolean);
      if (loadErrors.length > 0) {
        setNotice({ tone: "error", text: loadErrors.join("；") });
      } else if (next.restartRequired) {
        setNotice({ tone: "info", text: "已保存的配置需重启 Codex 后生效" });
      } else if (!next.running) {
        setNotice({ tone: "info", text: "Codey 运行时已就绪" });
      }
    } catch (error) {
      window.clearTimeout(timer);
      if (!current()) return;
      setLoadFailed(true);
      setNotice({ tone: "error", text: errorText(error) });
    }
  }

  async function refreshPluginMarketplaceStatus(isCurrent: () => boolean = () => true) {
    try {
      const next = await withTimeout(
        invoke<PluginMarketplaceStatus>("plugin_marketplace_status"),
        PLUGIN_MARKETPLACE_STATUS_TIMEOUT_MS,
        "插件市场状态查询超时",
      );
      if (!isCurrent()) return next;
      setPluginMarketplaceStatus(next);
      return next;
    } catch (error) {
      const next: PluginMarketplaceStatus = {
        status: "error",
        needsRepair: true,
        message: errorText(error),
      };
      if (!isCurrent()) return next;
      setPluginMarketplaceStatus(next);
      return next;
    }
  }

  function changeUpdatePolicy(policy: Config["codeyUpdatePolicy"]) {
    if (!config || isBusy) return;
    if (policy !== "experimental" || config.codeyUpdatePolicy === "experimental") {
      editConfig({ ...config, codeyUpdatePolicy: policy });
      return;
    }
    setConfirmation({
      action: "enable-experimental-updates",
      title: "切换到实验版更新？",
      description: "实验版尚未经过充分验证，可能出现功能异常、启动失败或数据兼容问题。请先备份重要数据，避免在关键工作环境使用。确认并保存设置后生效；取消会保留原设置。",
      confirmLabel: "了解风险，使用实验版",
      run: () => updateDraft((current) => ({ ...current, codeyUpdatePolicy: policy })),
    });
  }

  async function persist(next: Config, submittedDraft: Config | null = config) {
    const result = await invoke<{
      config: Config;
      providerStatus?: ProviderStatus;
      modelState?: ModelState;
      configApply?: import("./App.types").ConfigApplyStatus | null;
      restartRequired?: boolean;
      modelHotReloaded?: boolean;
      modelHotReloadError?: string;
      routeRequestLogHotReloaded?: boolean;
      routeRequestLogHealth?:
        | "not_applicable"
        | "unchanged"
        | "enabled"
        | "disabled"
        | "superseded"
        | "failed";
      routeRequestLogHotReloadError?: string;
      subagentConfigHotReloaded?: boolean;
      subagentConfigRepaired?: boolean;
      subagentConfigHealth?: string;
      subagentConfigRepairReasons?: string[];
      subagentConfigHotReloadError?: string;
      olemStatus?: OlemStatus;
    }>("save_codey_config", { config: next });
    if (!applyCommandResult(result, (incoming) => adoptSavedConfig(incoming, submittedDraft))) return result;
    setOlemStatus(
      result.olemStatus ?? UNKNOWN_OLEM_STATUS,
    );
    window.dispatchEvent(
      new CustomEvent("codey:config-changed", {
        detail: { config: publicConfigSummary(result.config) },
      }),
    );
    // 保存结果已包含配置、模型和重启状态；其余运行状态在后台补充。
    void refreshStatus().catch(() => undefined);
    return result;
  }

  // 以草稿为基准构造并保存配置。修订号冲突时重载合并，再从最新草稿重建并重试一次。
  function persistLatest(draft: Config, build: (latest: Config) => Config = (latest) => latest) {
    return retryOnRevisionConflict(
      draft,
      (latest) => persist(build(latest), latest),
      reloadMergedConfig,
    );
  }

  // 线路与路由设置的独立保存：以已保存的配置为基线提交，不夹带其他页面尚未保存的草稿。
  // 修订号冲突时重载合并，再从最新的已保存配置重建并重试一次。
  function persistSaved(build: (saved: Config) => Config) {
    const saved = persistedConfigRef.current;
    if (!saved) throw new Error("Codey 设置尚未加载，请稍后重试");
    return retryOnRevisionConflict(
      saved,
      (latest) => persist(build(latest), latest),
      async () => {
        const merged = await reloadMergedConfig();
        return persistedConfigRef.current ?? merged;
      },
    );
  }

  async function persistNotificationChannels(
    current: Config,
    update: (channels: NotificationChannel[]) => NotificationChannel[],
    successText: string,
  ) {
    if (isBusy) return false;
    setBusy("save-notification-channel");
    try {
      const result = await persistLatest(current, (latest) => ({
        ...latest,
        webhook: {
          ...latest.webhook,
          channels: update(latest.webhook.channels),
        },
      }));
      if (result.configApply) {
        notifyConfigApply(result.configApply);
      } else {
        setNotice({ tone: "success", text: successText });
      }
      return true;
    } catch (error) {
      setNotice({ tone: "error", text: errorText(error) });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function addNotificationChannel(channel: NotificationChannel) {
    if (!config) return false;
    return persistNotificationChannels(
      config,
      (channels) => channels.some((existing) => existing.id === channel.id)
        ? channels
        : [...channels, channel],
      "通知渠道已保存，自动通知已生效",
    );
  }

  async function updateNotificationChannel(
    channelId: string,
    patch: Partial<NotificationChannel>,
  ) {
    if (!config) return false;
    return persistNotificationChannels(
      config,
      (channels) => channels.map((channel) =>
        channel.id === channelId ? { ...channel, ...patch } : channel,
      ),
      "通知渠道已更新，自动通知已生效",
    );
  }

  async function removeNotificationChannel(channelId: string) {
    if (!config) return false;
    return persistNotificationChannels(
      config,
      (channels) => channels.filter((channel) => channel.id !== channelId),
      "通知渠道已删除",
    );
  }

  async function syncCurrentProvider() {
    if (!config || isBusy) return;
    const nativeMode = config?.localRouterEnabled === false;
    const shouldPersistNativeToggle = Boolean(
      nativeMode && dirty && isOnlyNativeRouterToggle(config),
    );
    if (dirty && !shouldPersistNativeToggle) return;
    await runOperation("sync-provider", async () => {
      if (shouldPersistNativeToggle) {
        await persistLatest(config);
      }
      const session = nativeMode
        ? beginModelPickerLoad(provider?.official ? null : provider?.id ?? null, false)
        : 0;
      const request = invoke<{
        config: Config;
        providerStatus: ProviderStatus;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
      }>("sync_current_provider");
      try {
        // 只有原生模式会打开等待中的模型弹窗，也只有它可以被用户放弃。
        const settled = nativeMode
          ? await awaitModelPickerLoad(session, request)
          : { value: await request };
        if (!settled) {
          settleAbandonedSync(request);
          return;
        }
        const result = settled.value;
        if (!applyRouteResult(result)) {
          dismissStaleModelSync(nativeMode ? session : null);
          return;
        }
        if (nativeMode) {
          completeModelPickerLoad(
            session,
            result.providerStatus.provider.official
              ? result.modelState
              : { ...result.modelState, officialModels: [], officialModelIds: [] },
            "",
            result.providerStatus.provider.official ? null : result.providerStatus.provider.id,
          );
        }
        setNotice({
          tone: result.restartRequired ? "info" : "success",
          text: nativeMode
            ? `已同步当前线路「${result.providerStatus.provider.name}」，请勾选要启用的模型`
            : result.restartRequired
              ? "已重新读取 Codex 配置，重启后应用当前线路"
              : "已重新读取 Codex 配置",
        });
      } catch (error) {
        if (nativeMode) {
          const shown = completeModelPickerLoad(
            session,
            provider?.official
              ? savedOfficialModelState(config, provider.id, modelState)
              : { ...modelState, officialModels: [], officialModelIds: [] },
            `自动同步失败：${errorText(error)}。请重试以读取当前账号可用模型。`,
            provider?.official ? null : provider?.id ?? null,
          );
          // 失败与放弃可能同时发生；弹窗已不再等待这次同步时不再提示。
          if (!shown) return;
        }
        throw error;
      }
    });
  }

  function applyCommandResult(
    result: ConfigCommandResult,
    adoptConfig: (incoming: Config) => { dirty: boolean } | null,
  ) {
    const applied = applyConfigCommandResult(result, {
      adoptConfig, acceptConfigApply, setDirty, setProviderStatus, setModelState, setStatus,
    });
    if (applied && result.configApply) {
      latestConfigApplyRef.current = result.configApply;
    }
    return applied;
  }

  function applyRouteResult(result: ConfigCommandResult) {
    if (!applyCommandResult(result, adoptRouteConfig)) return false;
    window.dispatchEvent(
      new CustomEvent("codey:config-changed", {
        detail: { config: publicConfigSummary(result.config) },
      }),
    );
    return true;
  }

  // 线路与模型的即时写操作：带上最新修订号提交，冲突时重载合并后重试一次。
  function withLatestRevision<T>(current: Config, run: (latest: Config) => Promise<T>) {
    return retryOnRevisionConflict(current, run, reloadMergedConfig);
  }

  // 用户已放弃等待的模型同步：对应操作提前结束以解除忙碌状态。请求稍后成功时仍接纳
  // 其配置，让修订号保持同步；它的失败属于已取消的操作，不再提示。
  function settleAbandonedSync(request: Promise<ConfigCommandResult>) {
    void request.then(applyRouteResult, () => undefined);
  }

  // 同步结果的配置修订号落后于已接纳的配置时，随附的模型列表可能与最新配置不符：
  // 不填进模型弹窗，结束这次等待并提示重新同步。session 为 null 表示这次同步没有打开弹窗。
  function dismissStaleModelSync(session: number | null) {
    // 弹窗已被关闭或被新的同步取代时，这份过期结果与当前界面无关，不再提示。
    if (session !== null && !discardModelPickerLoad(session)) return;
    setNotice({ tone: "info", text: "设置已被其他操作更新，本次同步结果已失效，请重新同步" });
  }

  async function saveRoute(route: Profile) {
    if (!config) return false;
    let saved = false;
    await runOperation("save-route", async () => {
      const result = await persistSaved((latest) => ({
        ...latest,
        profiles: latest.profiles.some((profile) => profile.id === route.id)
          ? latest.profiles.map((profile) =>
              profile.id === route.id ? route : profile
            )
          : [...latest.profiles, route],
      }));
      saved = true;
      if (result.configApply) {
        notifyConfigApply(result.configApply);
        return;
      }
      const routeLabel = prefixedRouteName(route);
      setNotice({
        tone: result.restartRequired ? "info" : "success",
        text: result.restartRequired
          ? `线路「${routeLabel}」已保存，重启 Codex 后注册新的接入配置`
          : `线路「${routeLabel}」已保存，模型选择器已刷新`,
      });
    });
    return saved;
  }

  async function setRouteEnabled(routeId: string, enabled: boolean) {
    if (!config || isBusy || !config.localRouterEnabled) return false;
    const route = config.profiles.find((profile) => profile.id === routeId);
    if (!route) return false;
    let saved = false;
    await runOperation("set-route-enabled", async () => {
      const result = await withLatestRevision(config, (latest) => invoke<{
        config: Config;
        providerStatus?: ProviderStatus;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
        modelHotReloadError?: string;
        subagentConfigHotReloadError?: string;
      }>("set_route_enabled", {
        routeId,
        enabled,
        expectedRevision: latest.settingsRevision,
      }));
      applyRouteResult(result);
      saved = true;
      if (result.configApply) {
        notifyConfigApply(result.configApply);
        return;
      }
      const reloadError = result.modelHotReloadError || result.subagentConfigHotReloadError;
      setNotice({
        tone: reloadError || result.restartRequired ? "info" : "success",
        text: `线路「${prefixedRouteName(route)}」已${enabled ? "启用" : "停用"}${reloadError
          ? `，部分运行配置未更新：${reloadError}`
          : result.restartRequired ? "，重启 Codex 后完全生效" : ""}`,
      });
    });
    return saved;
  }

  // 把 sourceId 移到 targetId 的位置；任一线路不存在或启用状态不同则不调整。
  function reorderedProfiles(profiles: Profile[], sourceId: string, targetId: string) {
    const next = [...profiles];
    const sourceIndex = next.findIndex((profile) => profile.id === sourceId);
    const targetIndex = next.findIndex((profile) => profile.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return null;
    if ((next[sourceIndex].enabled === false) !== (next[targetIndex].enabled === false)) return null;
    next.splice(targetIndex, 0, next.splice(sourceIndex, 1)[0]);
    return next;
  }

  async function reorderRoute(sourceId: string, targetId: string) {
    if (!config || isBusy || !config.localRouterEnabled) return;
    if (!reorderedProfiles(config.profiles, sourceId, targetId)) return;
    await runOperation("reorder-routes", async () => {
      const result = await persistSaved((latest) => {
        const profiles = reorderedProfiles(latest.profiles, sourceId, targetId);
        if (!profiles) throw new Error("线路列表已变化，请重新调整顺序");
        return { ...latest, profiles };
      });
      if (result.configApply) {
        notifyConfigApply(result.configApply);
      } else {
        setNotice({ tone: "success", text: "线路顺序已保存" });
      }
    });
  }

  async function reorderRouteModels(routeId: string, models: string[]) {
    if (!config || isBusy || !config.localRouterEnabled) return;
    const route = config.profiles.find((profile) => profile.id === routeId);
    if (!route) return;
    await runOperation("reorder-route-models", async () => {
      const result = await withLatestRevision(config, (latest) => invoke<{
        config: Config;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
      } & ModelRuntimeUpdate>("reorder_route_models", {
        routeId,
        models,
        expectedRevision: latest.settingsRevision,
      }));
      applyRouteResult(result);
      // 顺序调整即时生效，不按重启状态提示；只有推送到选择器失败时才提醒。
      if (result.configApply) {
        notifyConfigApply(result.configApply);
      } else {
        setNotice(
          result.modelHotReloadError
            ? {
                tone: "info",
                text: `模型顺序已保存，但模型列表未刷新：${result.modelHotReloadError}`,
              }
            : { tone: "success", text: "模型顺序已保存" },
        );
      }
    });
  }

  async function deleteRoute(routeId: string) {
    if (!config) return;
    await runOperation("delete-route", async () => {
      const result = await withLatestRevision(config, (latest) => invoke<{
        config: Config;
        providerStatus: ProviderStatus;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
        modelHotReloaded?: boolean;
      }>("delete_route", {
        routeId,
        expectedRevision: latest.settingsRevision,
      }));
      applyRouteResult(result);
      if (result.configApply) {
        notifyConfigApply(result.configApply);
        return;
      }
      setNotice({
        tone: result.modelHotReloaded === false ? "info" : "success",
        text: "线路已删除，相关模型已从选择器移除",
      });
    });
  }

  function requestDeleteRoute(routeId: string) {
    if (!config) return;
    const persisted = persistedConfigRef.current;
    const persistedRoute = persisted?.profiles.some(
      (profile) => profile.id === routeId,
    );
    if (!persistedRoute) {
      const profiles = config.profiles.filter((profile) => profile.id !== routeId);
      if (profiles.length === 0) return;
      const next = {
        ...config,
        activeProfileId:
          config.activeProfileId === routeId
            ? profiles[0].id
            : config.activeProfileId,
        profiles,
      };
      editConfig(next);
      return;
    }
    const route = config.profiles.find((profile) => profile.id === routeId);
    setConfirmation({
      action: "delete-route",
      title: `删除线路「${route ? prefixedRouteName(route) : "未命名线路"}」？`,
      description: "该线路及其模型选择会立即从对话模型选择器移除。此操作无法撤销。",
      confirmLabel: "删除线路",
      run: () => void deleteRoute(routeId),
    });
  }

  async function fetchRouteModels(route: Profile) {
    if (!config) return;
    const nativeMode = !config.localRouterEnabled;
    if (nativeMode) {
      await syncCurrentProvider();
      return;
    }
    await runOperation("fetch-route-models", async () => {
      const savedConfig = config;
      const savedRoute = savedConfig.profiles.find((profile) => profile.id === route.id);
      if (!savedRoute) throw new Error("找不到要同步模型的线路");
      const session = beginModelPickerLoad(
        savedRoute.id,
        savedRoute.supportsAutoReview === true,
      );
      const request = withLatestRevision(savedConfig, (latest) => invoke<{
        config: Config;
        providerStatus: ProviderStatus;
        modelState: ModelState;
        routeModelState: ModelState;
        models: string[];
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
        modelHotReloaded?: boolean;
      }>("fetch_route_models", {
        routeId: savedRoute.id,
        expectedRevision: latest.settingsRevision,
      }));
      try {
        const settled = await awaitModelPickerLoad(session, request);
        if (!settled) {
          settleAbandonedSync(request);
          return;
        }
        const result = settled.value;
        if (!applyRouteResult(result)) {
          dismissStaleModelSync(session);
          return;
        }
        completeModelPickerLoad(
          session,
          savedRoute.authMode === "officialAccount"
            ? result.routeModelState
            : { ...result.routeModelState, officialModels: [], officialModelIds: [] },
          "",
          savedRoute.id,
          result.config.profiles.find((profile) => profile.id === savedRoute.id)
            ?.supportsAutoReview === true,
        );
      } catch (error) {
        const warning = savedRoute.authMode === "officialAccount"
          ? `自动同步失败：${errorText(error)}。请重试以读取当前账号可用模型。`
          : `自动同步失败：${errorText(error)}。仍可手动录入当前线路支持的模型 ID。`;
        // 失败与放弃可能同时发生；弹窗已不再等待这次同步时不打开手动配置，也不提示。
        const shown = completeModelPickerLoad(
          session,
          savedRouteModelState(savedConfig, savedRoute, modelState),
          warning,
          savedRoute.id,
          savedRoute.supportsAutoReview === true,
        );
        if (shown) {
          setNotice({
            tone: "error",
            text: savedRoute.authMode === "officialAccount" ? "官方模型同步失败" : "模型同步失败，已打开手动配置",
          });
        }
      }
    });
  }

  // 不联网直接打开线路的模型目录：内容取自上次保存的目录与勾选，同步上游是目录里的显式动作。
  function openRouteCatalog(route: Profile) {
    if (!config || isBusy || !config.localRouterEnabled) return;
    const savedRoute = config.profiles.find((profile) => profile.id === route.id);
    if (!savedRoute) return;
    openModelPicker(
      savedRouteModelState(config, savedRoute, modelState),
      "",
      savedRoute.id,
      savedRoute.supportsAutoReview === true,
    );
  }

  // 不联网提交单项模型改动（启用、移除、上下文预算、思考强度），以最新配置里已保存的目录为基准。
  async function saveRouteModel(routeId: string, patch: RouteModelPatch, successText: string) {
    if (!config || !config.localRouterEnabled) return false;
    let saved = false;
    await runOperation("save-route-model", async () => {
      const officialCatalog = uniqueModelIds([
        ...modelState.officialModelIds,
        ...modelState.officialModels.map((model) => model.slug),
      ]);
      const result = await withLatestRevision(config, (latest) => {
        // 修订号随 latest 进入请求：冲突重试时按重载后的目录重新展开这项改动。
        const write = buildRouteModelWrite(latest, routeId, patch, officialCatalog);
        return invoke<{ config: Config; modelState: ModelState } & ModelRuntimeUpdate>(write.command, write.args);
      });
      if (!applyRouteResult(result)) return;
      saved = true;
      setNotice(modelSelectionNotice(result, successText));
    });
    return saved;
  }

  // 路由设置抽屉的独立保存：只提交本地路由、请求日志、杂事模型与会话重试四项。
  async function saveRoutingSettings(settings: RoutingSettings) {
    const before = persistedConfigRef.current;
    if (!before) return false;
    let saved = false;
    await runOperation("save-routing-settings", async () => {
      const retryCountChanged = before.streamMaxRetries !== settings.streamMaxRetries;
      const routerChanged = before.localRouterEnabled !== settings.localRouterEnabled;
      const result = await persistSaved((latest) => ({
        ...latest,
        localRouterEnabled: settings.localRouterEnabled,
        routeRequestLog: {
          ...latest.routeRequestLog,
          enabled: settings.routeRequestLogEnabled,
          ...(settings.routeRequestLogEnabled ? { backend: "sqlite" as const } : {}),
        },
        miscModel: settings.miscModel,
        streamMaxRetries: settings.streamMaxRetries,
      }));
      saved = true;
      if (result.configApply) {
        notifyConfigApply(result.configApply);
        return;
      }
      const notice = savedSettingsNotice(result, retryCountChanged);
      setNotice(routerChanged && notice.tone !== "error"
        ? { tone: "info", text: `${notice.text}；本地路由将在重启 Codex 后${settings.localRouterEnabled ? "开启" : "关闭"}` }
        : notice);
    });
    return saved;
  }

  // 请求日志是独立页面，由本地路由提供；在系统浏览器里按宿主当前的明暗主题打开。
  async function openRequestLogs() {
    try {
      await invoke("open_route_request_logs", { theme: readHostTheme() });
    } catch (error) {
      setNotice({ tone: "error", text: `无法打开请求日志：${errorText(error)}` });
    }
  }

  async function saveOfficialRouteSettings(
    routeId: string,
    models: string[],
    showAccountUsageInHeader: boolean,
    enabled: boolean,
    modelContexts: Record<string, import("./App.types").ModelContextConfig> | undefined,
    upstreamProxy?: string,
    routeSettings?: {
      accountId: string;
      routeName: string;
      routeShortName: string;
      baseUrl: string;
      maxConcurrency: number;
    },
  ) {
    if (!config) return false;
    const profile = config.profiles.find((candidate) => candidate.id === routeId);
    if (!profile || profile.authMode !== "officialAccount") return false;
    if (models.length === 0) {
      setNotice({ tone: "info", text: "官方账号线路至少需要保留一个模型" });
      return false;
    }
    let saved = false;
    await runOperation("save-official-route-settings", async () => {
      const modelResult = await withLatestRevision(config, (latest) => invoke<{
        config: Config;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
        modelHotReloaded?: boolean;
        customContextsRestored?: boolean;
      } & import("./App.types").OfficialAccountsResult>("save_official_route_models", {
        routeId,
        models,
        expectedRevision: latest.settingsRevision,
        ...(modelContexts === undefined ? {} : { modelContexts }),
        enabled,
        showAccountUsageInHeader,
        // undefined 表示保持现状（如只同步模型），空字符串表示清除代理。
        ...(upstreamProxy === undefined ? {} : { upstreamProxy }),
        // 账号连接设置与线路选项一并保存，避免重复派生和热更新。
        ...(routeSettings
          ? {
              accountId: routeSettings.accountId,
              routeName: routeSettings.routeName,
              routeShortName: routeSettings.routeShortName,
              baseUrl: routeSettings.baseUrl,
              maxConcurrency: routeSettings.maxConcurrency,
            }
          : {}),
      }));
      // 旧响应已被配置版本检查拒绝时，也不能回写账号缓存或关闭当前草稿。
      if (!applyRouteResult(modelResult)) return;
      if (routeSettings) handleOfficialAccountsChanged(modelResult);
      saved = true;
      if (modelResult.configApply) {
        notifyConfigApply(modelResult.configApply, customContextRestoredNote(modelResult));
        return;
      }
      const restartNote = modelResult.restartRequired
        ? "，重启 Codex 后完全生效"
        : "，模型与额度展示已更新";
      setNotice({
        tone:
          modelResult.restartRequired || modelResult.customContextsRestored
            ? "info"
            : "success",
        text: `官方账号设置已保存${restartNote}${customContextRestoredNote(modelResult)}`,
      });
    });
    return saved;
  }

  async function setRouteDefaultModel(routeId: string, model: string) {
    if (!config) return;
    const profile = config.profiles.find((candidate) => candidate.id === routeId);
    if (!profile) return;
    const enabledModels = enabledModelsForRoute(config, profile, modelState.officialModelIds);
    if (!includesModelId(enabledModels, model)) {
      setNotice({ tone: "error", text: `模型 ${model} 不属于该线路` });
      return;
    }
    await runOperation("save-default-model", async () => {
      const result = await withLatestRevision(config, (latest) => invoke<{
        config: Config;
        modelState: ModelState;
        configApply?: import("./App.types").ConfigApplyStatus | null;
        restartRequired?: boolean;
      }>("save_default_model", {
        routeId,
        model,
        expectedRevision: latest.settingsRevision,
      }));
      applyRouteResult(result);
      if (result.configApply) {
        notifyConfigApply(result.configApply);
        return;
      }
      setNotice({
        tone: result.restartRequired ? "info" : "success",
        text: `已将全局默认模型设为「${prefixedRouteName(profile)} / ${model}」`,
      });
    });
  }

  async function saveCurrent() {
    if (!config || !dirty || saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    const submitted = config;
    try {
      await runOperation("save", async () => {
        const retryCountChanged =
          persistedConfigRef.current?.streamMaxRetries !== submitted.streamMaxRetries;
        const result = await persistLatest(submitted);
        if (result.configApply) {
          notifyConfigApply(result.configApply);
          return;
        }
        setNotice(savedSettingsNotice(result, retryCountChanged));
      });
    } finally {
      saveInFlightRef.current = false;
    }
  }

  function discardSettings() {
    olemDraftGeneration.current += 1;
    discardDraft();
  }

  // 其他操作进行中时不允许关闭；等待上游同步模型除外，关闭即放弃这次同步。
  const closeLocked = isBusy && !modelSyncPending;

  function closeSettings() {
    if (closeLocked) return;
    discardSettings();
    setModelPickerVisible(false);
    setUsageAnalysisOpen(false);
    usageReturn.current = null;
    setConfirmation(null);
    onClose?.();
  }

  function requestCloseSettings() {
    if (closeLocked) return;
    if (!dirty) {
      closeSettings();
      return;
    }
    setConfirmation({
      action: "discard-settings-changes",
      title: "放弃未保存的更改？",
      description: "关闭后将丢弃尚未保存的配置修改。你可以取消关闭，继续编辑或保存。",
      confirmLabel: "放弃更改并关闭",
      run: closeSettings,
    });
  }

  function askRestartCodex() {
    if (restartStatusError) {
      void runOperation("restart", async () => {
        const next = await refreshStatus();
        setNotice({
          tone: next.startupError ? "error" : "info",
          text: next.startupError || (next.restartInProgress
            ? "Codex 仍在重启，请稍候"
            : next.running ? "Codex 已运行" : "Codex 未运行"),
        });
      });
      return;
    }
    setConfirmation({
      action: "restart",
      title: "重启 Codex？",
      description:
        "当前 Codex 客户端将被关闭并由 Codey 自动重新拉起，正在执行的本地任务会被中断。",
      confirmLabel: "重启 Codex",
      run: () => void restartCodex(),
    });
  }

  function askRemoveNotificationChannel(channel: NotificationChannel) {
    const channelName = getNotificationChannelDefinition(channel.kind).addLabel;
    setConfirmation({
      action: "delete-notification-channel",
      title: `删除${channelName}通知渠道？`,
      description:
        "将立即移除这个通知渠道，删除后不会再接收自动通知。",
      confirmLabel: "删除渠道",
      run: () => void removeNotificationChannel(channel.id),
    });
  }

  async function restartCodex() {
    if (!config) return;
    await runOperation("restart", async () => {
      if (dirty) await persistLatest(config);
      setNotice({
        tone: "info",
        text: "正在重启 Codex，Codey 将自动重新拉起客户端…",
      });
      try {
        await withTimeout(invoke("restart_codey"), 10_000,
          "重启请求超时，暂时无法确认执行状态，请点击重新查询状态");
      } catch (error) {
        setRestartStatusError("暂时无法确认重启请求的执行状态，请点击重新查询状态");
        throw error;
      }
      markRestartInProgress();
    });
  }

  async function repairPluginMarketplace() {
    await runOperation("repair-plugin-marketplace", async () => {
      const result = await withTimeout(
        invoke<PluginMarketplaceStatus>("repair_plugin_marketplace"),
        30_000,
        "插件市场修复超时，请稍后重试",
      );
      setPluginMarketplaceStatus(result);
      if (result.status === "ready") {
        setNotice({
          tone: "success",
          text:
            result.configChanged ||
            result.initializedRemote ||
            result.configuredRemote
              ? "插件市场已修复并立即生效，无需重启 Codex"
              : "插件市场状态正常，无需修改",
        });
        return;
      }
      setNotice({
        tone: "error",
        text: "插件市场仍有缺失项，请检查本地市场文件后重试",
      });
    });
  }

  function askRepairCodexConfig() {
    if (isBusy) return;
    setConfirmation({
      action: "repair-codex-config",
      title: "修复 Codex 配置？",
      description: "将检查配置文件及相关路径，修改已有配置前自动备份，并修复能够确认的问题。修复成功后，请从 Codey 重启 Codex 使修改生效。",
      confirmLabel: "确认修复",
      run: () => void repairCodexConfig(),
    });
  }

  async function repairCodexConfig() {
    await runOperation("repair-codex-config", async () => {
      const report = (notice: { tone: "info" | "success" | "error"; text: string }) => {
        setConfigRepairNotice(notice);
        setNotice(notice);
      };
      report({ tone: "info", text: "正在检查并修复 Codex 配置…" });
      try {
        const result = await invoke<{
          message: string;
          configPath: string;
          repaired: boolean;
          backupPath?: string | null;
        }>("repair_codex_config");
        const summary = result.message || (result.repaired
          ? "Codex 配置已修复"
          : "Codex 配置检查通过，无需修改");
        report({
          tone: "success",
          text: [result.repaired ? "修复成功，请从 Codey 重启 Codex 使修改生效。" : null, summary, `配置文件：${result.configPath}`, result.backupPath ? `备份文件：${result.backupPath}` : null].filter(Boolean).join("\n"),
        });
      } catch (error) {
        report({ tone: "error", text: `Codex 配置修复未完成：${errorText(error)}。请查看 Codey 错误日志；连接中断时可重新检查执行结果。` });
      }
    });
  }

  const handleCloseSettings = useStableEvent(requestCloseSettings);
  const handleSaveCurrent = useStableEvent(() => void saveCurrent());
  const handleDiscardChanges = useStableEvent(discardSettings);
  // 仅响应设置页内的快捷键；弹窗各自管理保存动作。
  const handleSaveShortcut = useStableEvent((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    if (!dirty || !(event.target as Element).closest?.(".settings-layout")) return;
    event.preventDefault();
    if (!isBusy) void saveCurrent();
  });
  const handleRepairPluginMarketplace = useStableEvent(
    () => void repairPluginMarketplace(),
  );
  const handleRestartCodex = useStableEvent(askRestartCodex);
  const handleFooterUpdateClick = useStableEvent(() => {
    handleOpenSystemUpdates();
    void checkForUpdates();
  });
  const handleCheckForUpdates = useStableEvent(() => void checkForUpdates());
  const handleConfigChange = useStableEvent(editConfig);
  const handleAddNotificationChannel = useStableEvent(addNotificationChannel);
  const handleNotificationChannelChange = useStableEvent(
    updateNotificationChannel,
  );
  const handleRequestRemoveNotificationChannel = useStableEvent(
    askRemoveNotificationChannel,
  );
  const handleSubagentOptimizationChange = useStableEvent(
    (checked: boolean) => setSubagentOptimization(checked),
  );
  const handleSaveRoute = useStableEvent(saveRoute);
  const handleSetRouteEnabled = useStableEvent(setRouteEnabled);
  const handleReorderRoute = useStableEvent(reorderRoute);
  const handleReorderRouteModels = useStableEvent(reorderRouteModels);
  const handleDeleteRoute = useStableEvent(requestDeleteRoute);
  const handleFetchRouteModels = useStableEvent((route: Profile) => {
    void fetchRouteModels(route);
  });
  const handleOpenRouteCatalog = useStableEvent(openRouteCatalog);
  const handleSaveRouteModel = useStableEvent(saveRouteModel);
  const handleSaveRoutingSettings = useStableEvent(saveRoutingSettings);
  const handleOpenRequestLogs = useStableEvent(() => void openRequestLogs());
  async function runOlemOperation(
    command: "check_olem_update" | "install_olem",
    args: Record<string, unknown> = {},
  ) {
    if (olemOperationRef.current) return false;
    olemOperationRef.current = true;
    setOlemStatus((current) => ({
      ...current,
      checking: command === "check_olem_update",
      installing: command === "install_olem",
      installError: undefined,
    }));
    try {
      let next = await invoke<OlemStatus>(command, args);
      setOlemStatus(next);
      while (next.installing || next.checking) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
        next = await invoke<OlemStatus>("get_olem_status");
        setOlemStatus(next);
      }
      if (next.installError) throw new Error(next.installError);
      if (command === "install_olem") {
        if (!next.available) throw new Error("Olem 安装完成后仍不可用，请重试安装");
        if (next.userConfigured || next.detectionFailed) throw new Error("Codex 配置已变化，未启用 Olem");
        void refreshStatus().catch(() => undefined);
      }
      if (command === "check_olem_update") {
        setNotice({
          tone: "success",
          text: next.latestVersion ? `发现 Olem 更新 v${next.latestVersion}` : "Olem 已是最新版本",
        });
      }
      return true;
    } catch (error) {
      const message = errorText(error);
      setOlemStatus((current) => ({
        ...current,
        checking: false,
        installing: false,
        installError: message,
      }));
      setNotice({ tone: "error", text: `Olem 操作失败：${message}` });
      return false;
    } finally {
      olemOperationRef.current = false;
    }
  }

  const handleToggleOlem = useStableEvent(async (checked: boolean, source?: { localPath: string | null }) => {
    const generation = olemDraftGeneration.current;
    let local = config?.olemLocal ?? null;
    if (source) {
      local = source.localPath
        ? await invoke<LocalOlem>("verify_local_olem", { path: source.localPath })
        : null;
    }
    if (checked && !local && !olemStatus.available) {
      const installed = await runOlemOperation("install_olem");
      if (!installed) return false;
    }
    // 下载可以继续完成，但不能重新启用用户已经放弃的设置。
    if (generation !== olemDraftGeneration.current || !activeRef.current) return false;
    updateDraft((current) => ({ ...current, olemEnabled: checked, olemLocal: local }));
    return true;
  });
  const handleCheckOlemUpdate = useStableEvent(async () =>
    runOlemOperation("check_olem_update"));
  const handleUpdateOlem = useStableEvent(async () => {
    if (!olemStatus.latestVersion) return;
    await runOlemOperation("install_olem", { version: olemStatus.latestVersion });
  });

  const handleOfficialAccountsChanged = useStableEvent(
    (result: import("./App.types").OfficialAccountsResult) => {
      rememberOfficialAccounts(result);
      if (result.config) {
        applyRouteResult({
          config: result.config,
          modelState: result.modelState,
          restartRequired: result.restartRequired,
          configApply: result.configApply,
        });
      }
      if (typeof result.officialAccountAvailable === "boolean") {
        setStatus((current) => ({
          ...current,
          officialAccountAvailable: result.officialAccountAvailable,
        }));
      }
    },
  );
  const handleNotice = useStableEvent(
    (notice: { tone: "success" | "info" | "error"; text: string }) => setNotice(notice),
  );
  const handleSaveOfficialRouteSettings = useStableEvent(
    saveOfficialRouteSettings,
  );
  const handleSetRouteDefaultModel = useStableEvent(
    (routeId: string, model: string) => {
      void setRouteDefaultModel(routeId, model);
    },
  );
  const handleRepairCodexConfig = useStableEvent(askRepairCodexConfig);
  const handleChangeUpdatePolicy = useStableEvent(changeUpdatePolicy);
  const handleModelPickerOpenChange = useStableEvent((open: boolean) => {
    if (open || !isBusy || modelSyncPending) setModelPickerVisible(open);
  });
  const brand = (
    <div className="sidebar-brand">
      <CodeyBrandMark />
      <div className="sidebar-brand-text">
        <h1>Codey</h1>
        <span>控制台</span>
      </div>
    </div>
  );
  const closeButton = embedded && (
    <Button
      key="settings-close"
      aria-label="关闭配置"
      className="settings-close-button"
      disabled={closeLocked}
      onClick={handleCloseSettings}
      size="icon"
      variant="ghost"
    >
      <X size={16} aria-hidden="true" />
    </Button>
  );
  if (!config || !provider || !panelReady) {
    const LoadingShell = embedded ? "div" : "main";
    const loadingContent = (
      <LoadingShell className={`app-shell loading-shell${loadFailed ? " is-error" : ""}`}>
        <div className="loading-card">
          <div className="loading-mark">
            <GitBranch size={18} />
          </div>
          <div className="loading-body">
            <strong>{loadFailed ? "Codey 加载失败" : "正在载入 Codey"}</strong>
            <p>
              <NoticeLoadingText controller={noticeController} />
            </p>
            {loadFailed && (
              <div className="flex flex-wrap gap-2 mt-3.5">
                <Button variant="outline" size="sm" disabled={isBusy} onClick={handleRepairCodexConfig}>
                  {busy === "repair-codex-config" ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
                  {busy === "repair-codex-config" ? "检查修复中…" : "修复 Codex 配置"}
                </Button>
                <Button variant="secondary" size="sm" disabled={isBusy} onClick={() => void runOperation("reload-config", load)}>
                  重新检查
                </Button>
              </div>
            )}
          </div>
          {!loadFailed && <LoaderCircle
            className="animate-spin loading-animate-spin"
            size={18}
            aria-hidden="true"
          />}
        </div>
        <ConfirmationDialogHost
          container={popupContainer}
          controller={confirmationController}
        />
      </LoadingShell>
    );
    return embedded ? (
      <SettingsModalShell
        afterClose={onAfterClose}
        container={modalContainer}
        onCancel={handleCloseSettings}
        header={null}
        visible={modalVisible}
      >
        <main className="app-shell embedded">
          {closeButton}
          <div className="settings-layout">
            <div className="settings-sidebar" aria-hidden="true">
              <div className="settings-sidebar-header">{brand}</div>
            </div>
            {loadingContent}
          </div>
        </main>
      </SettingsModalShell>
    ) : (
      loadingContent
    );
  }

  const hasUpdate =
    updateCheck?.updateAvailable === true &&
    Boolean(updateCheck.selectedAsset);
  const isCheckingUpdate = busy === "check-update" || automaticallyChecking;
  const isDownloadingUpdate = busy === "download-update";
  const isInstallingUpdate = busy === "install-update";
  const autoUpdateDisabled =
    (persistedConfigRef.current?.codeyUpdatePolicy ?? config.codeyUpdatePolicy) === "off";
  const updateTooltipText = downloadedUpdate
    ? `新版本 v${downloadedUpdate.latestVersion} 已下载，点击检查更新并安装`
    : hasUpdate
      ? `发现新版本 v${updateCheck?.latestVersion}，点击重新检查并更新`
      : isCheckingUpdate
        ? "正在检查更新…"
        : updateResult?.text
          ? `${updateResult.text}（点击再次检查）`
          : autoUpdateDisabled
            ? "自动检查已关闭，点击手动检查稳定版更新"
            : "检查 Codey 在线更新";

  const codexStatusText = restartStatusError
    ? "状态未知"
    : status.restartInProgress
      ? "正在重启"
      : status.running
        ? "运行中"
        : "未运行";
  const codexStatusTone = restartStatusError
    ? "warning"
    : status.restartInProgress
      ? "pending"
      : status.running
        ? "running"
        : "stopped";

  const pinnedAnnouncement = pinnedAnnouncementFor(status.codexAppVersion);

  const saving = busy === "save";
  const saveShortcut = status.clientPlatform === "macos" ? "⌘S" : "Ctrl+S";
  const saveBar = (dirty || saving) && (
    <div className="settings-save-bar" role="region" aria-label="未保存的更改">
      <span className="settings-save-bar-text" role="status">
        <span aria-hidden="true" />
        有未保存的更改
      </span>
      <Button disabled={isBusy} onClick={handleDiscardChanges} size="sm" variant="ghost">
        放弃
      </Button>
      <Button
        aria-keyshortcuts={status.clientPlatform === "macos" ? "Meta+S" : "Control+S"}
        aria-label={saving ? "正在保存设置" : "保存更改"}
        disabled={isBusy}
        loading={saving}
        onClick={handleSaveCurrent}
        size="sm"
      >
        {!saving && <Save size={14} aria-hidden="true" />}
        <span>{saving ? "保存中" : "保存更改"}</span>
        {!saving && <kbd className="settings-save-bar-kbd" aria-hidden="true">{saveShortcut}</kbd>}
      </Button>
    </div>
  );

  const restarting = busy === "restart" || (status.restartInProgress && !restartStatusError);
  const waitingForRestart = !restartStatusError && !restarting && status.restartRequired === true;
  const restartButtonText = restartStatusError
    ? "重新查询"
    : restarting ? "正在重启" : waitingForRestart ? "等待重启" : "重启";
  const restartButtonLabel = restartStatusError
    ? "重新查询状态"
    : restarting ? "正在重启 Codex"
      : waitingForRestart ? "等待重启 Codex，点击重启以应用配置"
        : status.running ? "重启 Codex" : "Codex 未运行";

  const restartButton = (
    <Button
      aria-label={restartButtonLabel}
      title={restartButtonLabel}
      className={`codex-status-action${waitingForRestart ? " is-warning" : ""}`}
      disabled={isBusy || (!restartStatusError && (status.restartInProgress || !status.running))}
      onClick={handleRestartCodex}
      size="sm"
      variant="ghost"
    >
      {restarting ? (
        <LoaderCircle className="animate-spin" size={13} aria-hidden="true" />
      ) : (
        <RefreshCw size={13} aria-hidden="true" />
      )}
      <span>{restartButtonText}</span>
    </Button>
  );

  const sidebarFooter = (
    <>
      {embedded && (
        <div className={`codex-status-card is-${codexStatusTone}`}>
          <span className="codex-status-dot" aria-hidden="true" />
          <div className="codex-status-text">
            <strong>Codex</strong>
            <span>{codexStatusText}</span>
          </div>
          {restartButton}
        </div>
      )}
      <div className="sidebar-footer-bar">
        <div className="sidebar-footer-left">
          <button
            type="button"
            className="sidebar-footer-version-btn font-mono"
            aria-label={`Codey v${status.appVersion || "0.0.1"}，查看版本与更新`}
            title="前往系统设置查看版本与更新"
            onClick={handleOpenSystemUpdates}
          >
            <span>v{status.appVersion || "0.0.1"}</span>
            {(updateCheck?.updateAvailable === true || Boolean(downloadedUpdate)) && (
              <span
                className="ml-1.5 inline-flex shrink-0"
                role="img"
                aria-label={downloadedUpdate ? "新版本已下载，待安装" : "有新版本可用"}
                title={downloadedUpdate ? "新版本已下载，待安装" : "有新版本可用"}
              >
                <span className="size-1.5 rounded-full bg-[var(--codey-red)]" aria-hidden="true" />
              </span>
            )}
          </button>
          <Tooltip content={updateTooltipText} position="top">
            <Button
              size="icon-sm"
              variant="ghost"
              className="sidebar-footer-icon-btn"
              disabled={isBusy && !isCheckingUpdate}
              aria-label={updateTooltipText}
              onClick={handleFooterUpdateClick}
            >
              {isCheckingUpdate || isDownloadingUpdate || isInstallingUpdate ? (
                <LoaderCircle className="animate-spin" size={14} aria-hidden="true" />
              ) : downloadedUpdate ? (
                <IconCheck size={14} className="text-success" aria-hidden="true" />
              ) : hasUpdate ? (
                <span className="relative inline-flex items-center justify-center">
                  <IconCircleArrowUp size={15} className="text-primary" aria-hidden="true" />
                  <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary animate-pulse" />
                </span>
              ) : (
                <IconCircleArrowUp size={15} aria-hidden="true" />
              )}
            </Button>
          </Tooltip>
        </div>

        <div className="sidebar-footer-right">
          <div className="sidebar-accent-palette" role="group" aria-label="强调色">
            {CONSOLE_ACCENTS.map((item) => (
              <button
                key={item.value}
                type="button"
                className="sidebar-accent-dot"
                aria-label={`切换强调色为${item.label}`}
                title={item.label}
                aria-pressed={accent === item.value}
                style={{ ["--swatch" as string]: item.swatch }}
                onClick={() => setAccent(item.value)}
              />
            ))}
          </div>
          {embedded && (
            <Tooltip content="GitHub 仓库" position="top">
              <Button
                aria-label="打开 Codey GitHub 仓库"
                className="sidebar-footer-icon-btn"
                onClick={() => window.open("https://github.com/Co5er/codey", "_blank", "noopener,noreferrer")}
                size="icon-sm"
                variant="ghost"
              >
                <IconBrandGithub size={15} aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
    </>
  );

  // SettingsLayout 只调用已访问页的渲染函数，子组件第一次渲染前即已具备对应样式。
  function styled(section: StyleSection, children: ReactNode) {
    onEnsureStyleSection?.(section);
    return children;
  }
  if (usageAnalysisOpen) onEnsureStyleSection?.("usageAnalysis");

  // 本地路由开启时，模型选择以右侧抽屉的形态出现在「线路与模型」页里。
  const modelCatalog: ModelCatalogBinding = {
    routeId: modelPickerRouteId,
    open: modelPickerVisible && config.localRouterEnabled,
    officialOnly,
    isBusy,
    busy,
    loading: modelPickerLoading,
    customModelInput,
    modelInputError,
    modelSyncWarning,
    autoReviewSupported: draftAutoReviewSupported,
    reasoningEffortCapabilities: modelPickerReasoningCapabilities,
    thirdPartyModelOptions,
    modelState: modelEditorState,
    draftModelSet,
    draftModelContexts,
    draftModelUltrafast,
    draftReasoningEfforts,
    reasoningEffortAutoByModel,
    manualThirdPartyModelKeys: draftManualThirdPartyModelKeys,
    onOpenChange: handleModelPickerOpenChange,
    onCustomModelInputChange: updateCustomModelInput,
    onAddCustomModel: addCustomModel,
    onToggleDraftModel: toggleDraftModel,
    onDeleteThirdPartyModel: deleteDraftThirdPartyModel,
    onAutoReviewSupportedChange: setDraftAutoReviewSupported,
    onUpdateDraftModelContext: updateDraftModelContext,
    onUpdateDraftReasoningEffort: updateDraftReasoningEffort,
    onResetDraftReasoningEffort: resetDraftReasoningEffort,
    onUpdateDraftModelUltrafast: updateDraftModelUltrafast,
    onSave: saveModelSelection,
  };

  const appContent = (
    <main className={`app-shell${embedded ? " embedded" : ""}`} onKeyDown={handleSaveShortcut}>
      <a
        className="skip-link"
        href={usageAnalysisOpen ? "#usage-analysis-title" : "#codey-settings-content"}
        onClick={(event) => {
          // 页内锚点无法跨越 ShadowRoot，直接在当前控制台内移动焦点。
          const target = event.currentTarget.closest(".app-shell")?.querySelector<HTMLElement>(
            usageAnalysisOpen ? "#usage-analysis-title" : "#codey-settings-content",
          );
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        {usageAnalysisOpen ? "跳至用量分析" : "跳至设置内容"}
      </a>

      {closeButton}

      {usageAnalysisOpen && (
        <>
          <UsageAnalysisHeader onBack={() => setUsageAnalysisOpen(false)} />
          <div className="page-scroll">
            <UsageAnalysisPanel />
          </div>
        </>
      )}
      <SettingsLayout
        active={!embedded || modalVisible}
        hidden={usageAnalysisOpen}
        brand={brand}
        contentRef={settingsScroll}
        contentHeader={
          <PinnedAnnouncementBanner announcement={pinnedAnnouncement} launchId={status.codeyLaunchId} />
        }
        contentFooter={saveBar}
        sidebarFooter={sidebarFooter}
        navigationRequest={navRequest}
        sections={{
          overview: (active) => (
            <>
              <SettingsPageHeader
                id="overview-title"
                title="基础功能"
                icon={<IconLayoutDashboard size={15} />}
                description="查看 Codex 运行状态，管理客户端功能与通知。"
              />
              <OperationsPanel
                active={active}
                olemStatus={olemStatus}
                status={operationsStatus}
                busy={busy}
                isBusy={isBusy}
                pluginMarketplaceStatus={pluginMarketplaceStatus}
                onRepairPluginMarketplace={handleRepairPluginMarketplace}
                configRepairNotice={configRepairNotice}
              />
              <div className="overview-config">
              <FeaturePolicyCard
                config={config}
                olemStatus={olemStatus}
                olemActive={status.running && status.olemActive === true}
                olemLocalActive={status.olemLocalActive}
                savedOlemLocal={persistedConfigRef.current?.olemLocal}
                isWindowsClient={status.clientPlatform === "windows"}
                active={active && overlayActive}
                popupContainer={popupContainer}
                isBusy={isBusy}
                configEditingDisabled={isBusy && busy !== "save"}
                onConfigChange={handleConfigChange}
                onToggleOlem={handleToggleOlem}
                onCheckOlemUpdate={handleCheckOlemUpdate}
                onUpdateOlem={handleUpdateOlem}
                onAddChannel={handleAddNotificationChannel}
                onChannelChange={handleNotificationChannelChange}
                onRequestRemoveChannel={handleRequestRemoveNotificationChannel}
              />
              </div>
            </>
          ),
          models: (active) => styled("routes",
            <RoutesPage
              active={active}
              config={config}
              remoteCompaction={status.remoteCompaction}
              currentProvider={provider ?? null}
              officialAccountAvailable={status.officialAccountAvailable === true}
              popupContainer={popupContainer}
              modelState={modelState}
              canSyncCurrentProvider={canSyncCurrentProvider}
              isBusy={isBusy}
              busy={busy}
              subagentModelOptions={subagentModelOptions}
              catalog={modelCatalog}
              onOpenUsageAnalysis={handleOpenUsageAnalysis}
              onOpenRequestLogs={handleOpenRequestLogs}
              onSaveRoute={handleSaveRoute}
              onSetRouteEnabled={handleSetRouteEnabled}
              onReorderRoute={handleReorderRoute}
              onReorderRouteModels={handleReorderRouteModels}
              onDeleteRoute={handleDeleteRoute}
              onFetchRouteModels={handleFetchRouteModels}
              onOpenRouteCatalog={handleOpenRouteCatalog}
              onSaveRouteModel={handleSaveRouteModel}
              onOfficialAccountsChanged={handleOfficialAccountsChanged}
              onNotice={handleNotice}
              onSaveOfficialRouteSettings={handleSaveOfficialRouteSettings}
              onSetDefaultModel={handleSetRouteDefaultModel}
              onSaveRoutingSettings={handleSaveRoutingSettings}
              onRequestConfirmation={setConfirmation}
            />
          ),
          prompt: (active) => styled("features",
            <PromptOptimizationCard
              active={active}
              config={config}
              isBusy={isBusy}
              subagentModelOptions={subagentModelOptions}
              onConfigChange={handleConfigChange}
              onNotice={setNotice}
            />
          ),
          subagents: (active) => styled("features",
            <SubagentPolicyCard
              active={active}
              config={config}
              isBusy={isBusy}
              subagentModelOptions={subagentModelOptions}
              onConfigChange={handleConfigChange}
              onSubagentOptimizationChange={handleSubagentOptimizationChange}
            />
          ),
          plugins: (active) => styled("features",
            <CodeyPluginsSection active={active} container={popupContainer} />
          ),
          mcp: (active) => styled("features",
            <CodexExtensionsPage kind="mcp" active={active} request={extensionRequest} container={popupContainer} />
          ),
          skills: (active) => styled("features",
            <CodexExtensionsPage kind="skill" active={active} request={extensionRequest} container={popupContainer} />
          ),
          storageCleanup: (active) => (
            <StorageCleanupPage active={active} container={popupContainer} />
          ),
          system: (active) => (
            <SystemSettingsPage
              active={active}
              appVersion={status.appVersion}
              codexAppVersion={status.codexAppVersion}
              codexAppPath={status.codexAppPath || config.codexAppPath}
              isBusy={isBusy}
              busy={busy}
              onRepairCodexConfig={handleRepairCodexConfig}
              configRepairNotice={configRepairNotice}
              codeyUpdatePolicy={config.codeyUpdatePolicy}
              onCodeyUpdatePolicyChange={handleChangeUpdatePolicy}
              hasUpdate={hasUpdate}
              downloadedUpdate={Boolean(downloadedUpdate)}
              latestVersion={downloadedUpdate?.latestVersion || updateCheck?.latestVersion}
              updateStatusText={updateResult?.text}
              isCheckingUpdate={isCheckingUpdate}
              isDownloadingUpdate={isDownloadingUpdate}
              isInstallingUpdate={isInstallingUpdate}
              onCheckForUpdates={handleCheckForUpdates}
              highlightUpdatesSeq={systemUpdateFocusSeq}
            />
          ),
        }}
      />

      <NoticeToast controller={noticeController} />
      <ConfigApplyErrorToastHost
        active={!embedded || modalVisible}
        configApply={status.configApply}
        configApplyError={configApplyError}
        onRetry={handleRetryConfigApply}
      />

      {mountModelPicker && !config.localRouterEnabled && <ModelPickerDialog
        open={modelPickerVisible}
        routeConfigReadOnly
        officialOnly={officialOnly}
        isBusy={isBusy}
        busy={busy}
        container={popupContainer}
        customModelInput={customModelInput}
        modelInputError={modelInputError}
        modelSyncWarning={modelSyncWarning}
        loading={modelPickerLoading}
        autoReviewSupported={draftAutoReviewSupported}
        reasoningEffortCapabilities={modelPickerReasoningCapabilities}
        thirdPartyModelOptions={thirdPartyModelOptions}
        modelState={modelEditorState}
        draftModelSet={draftModelSet}
        draftModelContexts={draftModelContexts}
        draftReasoningEfforts={draftReasoningEfforts}
        draftModelUltrafast={draftModelUltrafast}
        onUpdateDraftModelUltrafast={updateDraftModelUltrafast}
        reasoningEffortAutoByModel={reasoningEffortAutoByModel}
        onUpdateDraftModelContext={updateDraftModelContext}
        onUpdateDraftReasoningEffort={updateDraftReasoningEffort}
        onResetDraftReasoningEffort={resetDraftReasoningEffort}
        manualThirdPartyModelKeys={draftManualThirdPartyModelKeys}
        onOpenChange={handleModelPickerOpenChange}
        onCustomModelInputChange={updateCustomModelInput}
        onAddCustomModel={addCustomModel}
        onToggleDraftModel={toggleDraftModel}
        onDeleteThirdPartyModel={deleteDraftThirdPartyModel}
        onAutoReviewSupportedChange={setDraftAutoReviewSupported}
        onSave={saveModelSelection}
      />}

      <ConfirmationDialogHost
        container={popupContainer}
        controller={confirmationController}
      />
    </main>
  );
  return embedded ? (
    <SettingsModalShell
      afterClose={onAfterClose}
      container={modalContainer}
      header={null}
      onCancel={handleCloseSettings}
      visible={modalVisible}
    >
      {appContent}
    </SettingsModalShell>
  ) : (
    appContent
  );
}
