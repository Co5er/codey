import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  IconAdjustmentsHorizontal,
  IconChartDonut,
  IconDownload,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconListDetails,
  IconListSearch,
  IconLogin2,
  IconRefresh,
  IconRoute,
  IconTrash,
  IconUserCheck,
} from "@tabler/icons-react";

import type {
  Confirmation,
  Config,
  ModelState,
  OfficialAccountsResult,
  Profile,
  ProviderStatus,
  RuntimeStatus,
} from "../../App.types";
import { Button } from "../../components/ui";
import { modelKey, uniqueModelIds } from "../../modelIds";
import { routeProviderId } from "../../modelRoutes";
import { isAccountFailoverEnabled, selectRecentClearedForAccount } from "../../officialAccountCooldown";
import { getRouteCompactionStatus } from "../../remoteCompactionStatus";
import { SettingsPageHeader } from "../../SettingsPageHeader";
import type { SubagentModelOption } from "../../subagentModels";
import { useOfficialTelemetry } from "./data/useOfficialTelemetry";
import { useRoute24hStats } from "./data/useRoute24hStats";
import { CustomDetailCard } from "./detail/CustomDetailCard";
import { ModelInlineTable } from "./detail/ModelInlineTable";
import { OfficialDetailCard } from "./detail/OfficialDetailCard";
import { PluginDetailCard } from "./detail/PluginDetailCard";
import { AccountAuthDialogs, useAccountAuth } from "./drawers/AccountAuthDialogs";
import { ModelCatalogDrawer, type ModelCatalogDrawerProps } from "./drawers/ModelCatalogDrawer";
import { RouteEditorDrawer, type SaveOfficialRouteSettings } from "./drawers/RouteEditorDrawer";
import { RoutingSettingsDrawer, routingSettingsOf, type RoutingSettings } from "./drawers/RoutingSettingsDrawer";
import { ContextBar } from "./list/ContextBar";
import { QuotaSources } from "./list/QuotaSources";
import { RouteList } from "./list/RouteList";
import type { CooldownClock, RowStatsMode } from "./list/RouteRow";
import { RouteToolbar, type RoutesView } from "./list/RouteToolbar";
import { buildCoverageMatrix } from "./model/coverageMatrix";
import { buildModelRows } from "./model/modelRows";
import { describeRouteModelPatch, type RouteModelPatch } from "./model/modelWrites";
import {
  buildRouteRows,
  countRouteRows,
  filterRouteRows,
  findDefaultSelection,
  summarizeRouteRows,
  visibleRouteProfiles,
  type RouteFilter,
  type RouteRow,
} from "./model/routeRows";
import type { FailoverBrief } from "./model/types";
import { ModelCoverageView } from "./models/ModelCoverageView";
import { NativeRouteView } from "./NativeRouteView";
import { useDrawerHost } from "./ui/RtDrawer";
import type { RtMenuItem } from "./ui/RtPopover";

type Notice = { tone: "success" | "info" | "error"; text: string };

/** 模型目录抽屉的状态与回调，由控制台的模型选择钩子提供。 */
export type ModelCatalogBinding = Omit<ModelCatalogDrawerProps, "container" | "route" | "onSync"> & {
  /** 目录所属的线路；null 表示当前线路。 */
  routeId: string | null;
};

export type RoutesPageProps = {
  /** 该页是否正显示在设置里：额度、冷却与统计只在显示时读取。 */
  active: boolean;
  config: Config;
  remoteCompaction?: RuntimeStatus["remoteCompaction"];
  currentProvider: ProviderStatus["provider"] | null;
  officialAccountAvailable: boolean;
  popupContainer: HTMLElement | null;
  modelState: ModelState;
  /** 只读模式下，其他页面有未保存的更改时暂不能同步当前线路。 */
  canSyncCurrentProvider: boolean;
  isBusy: boolean;
  busy: string | null;
  subagentModelOptions: SubagentModelOption[];
  catalog: ModelCatalogBinding;
  onOpenUsageAnalysis: (trigger: HTMLElement) => void;
  onOpenRequestLogs: () => void;
  onSaveRoute: (route: Profile) => Promise<boolean>;
  onSetRouteEnabled: (routeId: string, enabled: boolean) => Promise<boolean>;
  onReorderRoute: (sourceId: string, targetId: string) => Promise<void>;
  onReorderRouteModels: (routeId: string, models: string[]) => Promise<void>;
  onDeleteRoute: (routeId: string) => void;
  /** 向上游同步线路的模型目录。 */
  onFetchRouteModels: (route: Profile) => void;
  /** 基于已保存的目录直接打开模型目录，不联网。 */
  onOpenRouteCatalog: (route: Profile) => void;
  /** 不联网提交单项模型改动。 */
  onSaveRouteModel: (routeId: string, patch: RouteModelPatch, successText: string) => Promise<boolean>;
  onOfficialAccountsChanged: (result: OfficialAccountsResult) => void;
  onNotice: (notice: Notice) => void;
  onSaveOfficialRouteSettings: SaveOfficialRouteSettings;
  onSetDefaultModel: (routeId: string, model: string) => void;
  onSaveRoutingSettings: (settings: RoutingSettings) => Promise<boolean>;
  onRequestConfirmation: (confirmation: Confirmation) => void;
};

const SHORTCUT_BLOCKERS = "input, textarea, select, [contenteditable='true'], .rt-layer, .rt-pop-panel";

/** 按下「/」时是否把焦点移到搜索框：正在输入、或焦点在抽屉与浮层里时不抢焦点。 */
export function isSearchShortcut(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "target">) {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return false;
  const target = event.target as { closest?: (selector: string) => unknown } | null;
  return !target?.closest?.(SHORTCUT_BLOCKERS);
}

function RoutesPageComponent({
  active,
  config,
  remoteCompaction,
  currentProvider,
  officialAccountAvailable,
  popupContainer,
  modelState,
  canSyncCurrentProvider,
  isBusy,
  busy,
  subagentModelOptions,
  catalog,
  onOpenUsageAnalysis,
  onOpenRequestLogs,
  onSaveRoute,
  onSetRouteEnabled,
  onReorderRoute,
  onReorderRouteModels,
  onDeleteRoute,
  onFetchRouteModels,
  onOpenRouteCatalog,
  onSaveRouteModel,
  onOfficialAccountsChanged,
  onNotice,
  onSaveOfficialRouteSettings,
  onSetDefaultModel,
  onSaveRoutingSettings,
  onRequestConfirmation,
}: RoutesPageProps) {
  const readOnly = !config.localRouterEnabled;
  // 脱敏只作用于当前页面显示，每次进入页面默认关闭。
  const [maskSensitive, setMaskSensitive] = useState(false);
  const [view, setView] = useState<RoutesView>("routes");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<RouteFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingToggle, setPendingToggle] = useState<{ id: string; enabled: boolean } | null>(null);
  const [editor, setEditor] = useState<{ key: number; routeId: string | null } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 刚把某个模型设为全局默认后，记下此前的默认，供撤销。
  const [undoDefault, setUndoDefault] = useState<{
    routeId: string;
    model: string;
    previous: { routeId: string; model: string };
  } | null>(null);
  const [syncingRouteId, setSyncingRouteId] = useState<string | null>(null);
  const editorSequence = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef<HTMLElement | null>(null);
  const [drawerHost, drawerHostRef] = useDrawerHost();
  const setPageNode = useCallback((node: HTMLElement | null) => {
    pageRef.current = node;
    drawerHostRef(node);
  }, [drawerHostRef]);

  const telemetry = useOfficialTelemetry({
    active: active && !readOnly,
    isBusy,
    onAccountsChanged: onOfficialAccountsChanged,
    onNotice,
  });
  const auth = useAccountAuth({ telemetry, maskSensitive, onNotice, onRequestConfirmation });
  const logEnabled = !readOnly && config.routeRequestLog.enabled;
  const routeStats = useRoute24hStats({ active: active && !readOnly, enabled: logEnabled });
  const locked = telemetry.disabled;
  const cooldownLocked = telemetry.cooldownMutationBusy;
  const { accounts, usages, cooldown } = telemetry;

  useEffect(() => {
    if (busy !== "fetch-route-models") setSyncingRouteId(null);
  }, [busy]);
  useEffect(() => {
    if (!readOnly) return;
    setEditor(null);
    setExpandedId(null);
  }, [readOnly]);
  useEffect(() => {
    if (!undoDefault) return;
    const timer = setTimeout(() => setUndoDefault(null), 8000);
    return () => clearTimeout(timer);
  }, [undoDefault]);

  const officialCatalog = useMemo(
    () => uniqueModelIds([...modelState.officialModelIds, ...modelState.officialModels.map((model) => model.slug)]),
    [modelState.officialModelIds, modelState.officialModels],
  );
  const officialDisplayNames = useMemo(
    () => new Map(modelState.officialModels.map((model) => [modelKey(model.slug), model.displayName])),
    [modelState.officialModels],
  );
  const failover = useMemo<FailoverBrief>(() => ({
    mode: cooldown.mode,
    groups: telemetry.cooldownGroups,
    disabledAccountIds: cooldown.disabledAccountIds,
  }), [cooldown.disabledAccountIds, cooldown.mode, telemetry.cooldownGroups]);
  const statsByProvider = routeStats.state.status === "ok" ? routeStats.state.byProvider : null;
  const rows = useMemo(() => readOnly ? [] : buildRouteRows({
    config,
    profiles: visibleRouteProfiles(config, officialAccountAvailable, pendingToggle),
    accounts,
    usages,
    failover,
    stats: statsByProvider,
    officialCatalog,
    officialDisplayNames,
    maskSensitive,
  }), [
    accounts, config, failover, maskSensitive, officialAccountAvailable, officialCatalog, officialDisplayNames,
    pendingToggle, readOnly, statsByProvider, usages,
  ]);
  const filteredRows = useMemo(() => filterRouteRows(rows, query, filter), [filter, query, rows]);
  const counts = useMemo(() => countRouteRows(rows), [rows]);
  const summary = useMemo(() => summarizeRouteRows(rows), [rows]);
  const defaultSelection = useMemo(() => findDefaultSelection(rows), [rows]);
  const matrix = useMemo(
    () => view === "models" && !readOnly
      ? buildCoverageMatrix({ config, rows, failover, officialCatalog, officialDisplayNames })
      : null,
    [config, failover, officialCatalog, officialDisplayNames, readOnly, rows, view],
  );
  const filtering = query.trim() !== "" || filter !== "all";
  const clock: CooldownClock = { syncedNowSeconds: cooldown.syncedNowSeconds, syncedAtMs: cooldown.syncedAtMs };
  const statsMode: RowStatsMode = routeStats.state.status === "disabled" ? "disabled"
    : routeStats.state.status === "ok" ? "ok"
      : routeStats.state.status === "loading" ? "loading" : "unavailable";
  const defaultAccount = defaultSelection?.row.account ?? null;
  const defaultExcludedFromFailover = Boolean(
    cooldown.mode === "switch" && defaultAccount && !defaultAccount.invalid &&
    !isAccountFailoverEnabled(defaultAccount.id, cooldown.disabledAccountIds),
  );
  const drawerOpen = editor !== null || settingsOpen || catalog.open;

  // 「/」把焦点移到搜索框。监听挂在控制台外壳上：页面嵌在 ShadowRoot 里，document 上拿不到真实的事件目标。
  useEffect(() => {
    if (!active || readOnly || drawerOpen || !drawerHost) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSearchShortcut(event)) return;
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    drawerHost.addEventListener("keydown", onKeyDown);
    return () => drawerHost.removeEventListener("keydown", onKeyDown);
  }, [active, drawerHost, drawerOpen, readOnly]);

  const openEditor = (routeId: string | null) => {
    editorSequence.current += 1;
    setEditor({ key: editorSequence.current, routeId });
  };
  const showRoute = (routeId: string) => {
    setView("routes");
    setQuery("");
    setFilter("all");
    setExpandedId(routeId);
    requestAnimationFrame(() => {
      const target = Array.from(pageRef.current?.querySelectorAll<HTMLElement>("[data-route-id]") ?? [])
        .find((element) => element.dataset.routeId === routeId);
      target?.scrollIntoView({ block: "nearest" });
    });
  };
  const toggleEnabled = async (row: RouteRow, enabled: boolean) => {
    if (locked || pendingToggle) return;
    setPendingToggle({ id: row.id, enabled });
    try {
      await onSetRouteEnabled(row.id, enabled);
    } finally {
      // 待保存状态仅用于显示，失败后自然恢复后端配置。
      setPendingToggle(null);
    }
  };
  const syncModels = (profile: Profile) => {
    setSyncingRouteId(profile.id);
    onFetchRouteModels(profile);
  };
  const setDefaultModel = (routeId: string, model: string) => {
    if (defaultSelection?.row.profile && !(defaultSelection.row.id === routeId && modelKey(defaultSelection.model.id) === modelKey(model))) {
      setUndoDefault({ routeId, model, previous: { routeId: defaultSelection.row.id, model: defaultSelection.model.id } });
    } else {
      setUndoDefault(null);
    }
    onSetDefaultModel(routeId, model);
  };
  const patchModel = (routeId: string, patch: RouteModelPatch, displayName: string) =>
    void onSaveRouteModel(routeId, patch, describeRouteModelPatch(patch, displayName));
  const enableRequestLog = () =>
    void onSaveRoutingSettings({ ...routingSettingsOf(config), routeRequestLogEnabled: true });
  const saveConcurrency = async (row: RouteRow, maxConcurrency: number) => {
    const { profile, account } = row;
    if (!profile || !account) return;
    const saved = await onSaveOfficialRouteSettings(
      profile.id,
      row.models.map((model) => model.id),
      config.showAccountUsageInHeader,
      profile.enabled !== false,
      undefined,
      profile.upstreamProxy ?? "",
      {
        accountId: account.id,
        routeName: (account.routeName ?? profile.name).trim(),
        routeShortName: (account.routeShortName || profile.shortName).trim(),
        baseUrl: (account.baseUrl ?? "").trim(),
        maxConcurrency,
      },
    );
    if (saved) void telemetry.refreshAccounts();
  };

  const menuItemsFor = (row: RouteRow): RtMenuItem[] => {
    const { profile, account } = row;
    if (!profile) {
      return [
        { key: "relogin", label: "重新登录", icon: <IconLogin2 size={15} />, disabled: locked, onSelect: () => void auth.startLogin() },
        ...(account ? [
          { key: "export", label: "导出账号文件", icon: <IconDownload size={15} />, disabled: locked, onSelect: () => void auth.exportAccount(account) },
          { kind: "separator", key: "sep" } as const,
          { key: "remove", label: "移除账号", icon: <IconTrash size={15} />, tone: "danger" as const, disabled: locked, onSelect: () => auth.askRemove(account) },
        ] : []),
      ];
    }
    const items: RtMenuItem[] = [
      {
        key: "edit",
        label: row.kind === "plugin" ? (row.pluginTransport ? "查看连接" : "调整可编辑项") : "编辑线路",
        icon: <IconEdit size={15} />,
        disabled: locked,
        onSelect: () => openEditor(profile.id),
      },
      { key: "catalog", label: "模型目录", icon: <IconListDetails size={15} />, disabled: locked || !row.enabled, onSelect: () => onOpenRouteCatalog(profile) },
      { key: "sync", label: "同步上游模型", icon: <IconRefresh size={15} />, disabled: locked || !row.enabled, onSelect: () => syncModels(profile) },
    ];
    if (row.kind === "official" && account) {
      items.push(
        { kind: "separator", key: "sep-account" },
        {
          key: "usage",
          label: "刷新额度",
          icon: <IconRefresh size={15} />,
          disabled: locked || account.invalid,
          onSelect: () => void telemetry.refreshUsage(account.id, true),
        },
        {
          key: "login",
          label: account.isDefault ? "当前 Codex 登录身份" : "设为 Codex 登录身份",
          icon: <IconUserCheck size={15} />,
          disabled: locked || account.isDefault || account.invalid,
          onSelect: () => auth.askSetDefault(account),
        },
        { key: "export", label: "导出账号文件", icon: <IconDownload size={15} />, disabled: locked, onSelect: () => void auth.exportAccount(account) },
        { kind: "separator", key: "sep-remove" },
        { key: "remove", label: "移除账号", icon: <IconTrash size={15} />, tone: "danger", disabled: locked, onSelect: () => auth.askRemove(account) },
      );
    } else if (row.kind === "custom") {
      items.push(
        { kind: "separator", key: "sep-remove" },
        {
          key: "delete",
          label: "删除线路",
          icon: <IconTrash size={15} />,
          tone: "danger",
          title: config.profiles.length <= 1 ? "至少需要保留一条线路" : undefined,
          disabled: locked || config.profiles.length <= 1,
          onSelect: () => onDeleteRoute(profile.id),
        },
      );
    }
    return items;
  };

  const renderTray = (row: RouteRow) => {
    const { profile, account } = row;
    if (!profile) return null;
    const models = buildModelRows(config, row, modelState);
    const undo = undoDefault && undoDefault.routeId === row.id && row.defaultModel !== "" &&
      modelKey(row.defaultModel) === modelKey(undoDefault.model)
      ? {
          text: "已设为全局默认模型",
          onUndo: () => {
            const { previous } = undoDefault;
            setUndoDefault(null);
            onSetDefaultModel(previous.routeId, previous.model);
          },
        }
      : null;
    const compaction = getRouteCompactionStatus(profile, { remoteCompaction }, officialAccountAvailable);
    const trend = routeStats.trends[row.providerId];
    return (
      <div className="rt-panes">
        <ModelInlineTable
          routeLabel={row.label}
          official={row.kind === "official"}
          routeEnabled={row.enabled}
          models={models}
          sortable={!locked && !filtering}
          locked={locked}
          syncing={busy === "fetch-route-models" && syncingRouteId === row.id}
          undo={undo}
          onReorder={(next) => void onReorderRouteModels(row.id, next)}
          onSetDefault={(model) => setDefaultModel(row.id, model)}
          onPatch={(patch) => patchModel(row.id, patch, models.find((model) => model.id === patch.model)?.displayName ?? patch.model)}
          onOpenCatalog={() => onOpenRouteCatalog(profile)}
          onSync={() => syncModels(profile)}
        />
        {row.kind === "official" ? (
          <OfficialDetailCard
            row={row}
            usage={account ? usages[account.id] : null}
            usageLoading={Boolean(account && telemetry.usagePending[account.id])}
            windowUsages={telemetry.windowUsages}
            stats={row.stats}
            failoverMode={cooldown.mode}
            failoverEnabled={account ? isAccountFailoverEnabled(account.id, cooldown.disabledAccountIds) : false}
            failoverToggling={Boolean(account && telemetry.togglingFailoverId === account.id)}
            cooldownGroup={account ? telemetry.cooldownGroups[account.id] : undefined}
            recentCleared={account && cooldown.mode !== "off" && !telemetry.cooldownGroups[account.id]
              ? selectRecentClearedForAccount(account.id, cooldown.cooldowns, cooldown.recentlyCleared, telemetry.cooldownReferenceNow)
              : null}
            clock={clock}
            clearingCooldown={Boolean(account && telemetry.clearingCooldownId === account.id)}
            active={active}
            locked={locked}
            cooldownLocked={cooldownLocked}
            pending={telemetry.pending}
            onRefreshUsage={() => { if (account) void telemetry.refreshUsage(account.id, true); }}
            onSetLogin={() => { if (account) auth.askSetDefault(account); }}
            onExport={() => { if (account) void auth.exportAccount(account); }}
            onRelogin={() => void auth.startLogin()}
            onToggleSiwc={() => { if (account) auth.toggleSiwc(account); }}
            onToggleWebsockets={(checked) => void onSaveRoute({ ...profile, officialWebsockets: checked })}
            onToggleFailover={(enabled) => { if (account) void telemetry.setAccountFailoverEnabled(account.id, enabled); }}
            onClearCooldown={(accountId) => void telemetry.clearCooldown(accountId)}
            onCooldownExpired={telemetry.handleCooldownExpired}
            onSaveConcurrency={(value) => void saveConcurrency(row, value)}
          />
        ) : row.kind === "plugin" ? (
          <PluginDetailCard
            row={row}
            statsState={routeStats.state.status}
            trend={trend}
            compaction={compaction}
            maskSensitive={maskSensitive}
            locked={locked}
            onView={() => openEditor(profile.id)}
            onEnableRequestLog={enableRequestLog}
          />
        ) : (
          <CustomDetailCard
            row={row}
            statsState={routeStats.state.status}
            trend={trend}
            compaction={compaction}
            maskSensitive={maskSensitive}
            locked={locked}
            canOpenLogs={!readOnly}
            onEdit={() => openEditor(profile.id)}
            onOpenRequestLogs={onOpenRequestLogs}
            onEnableRequestLog={enableRequestLog}
          />
        )}
      </div>
    );
  };

  // 展开非官方线路时读取它的小时分布；官方线路的右卡展示额度，不需要。
  const expandedRow = expandedId ? rows.find((row) => row.id === expandedId) : undefined;
  const expandedProviderId = expandedRow && expandedRow.kind !== "official" && expandedRow.profile ? expandedRow.providerId : "";
  const loadTrend = routeStats.loadTrend;
  const statsFetchedAt = routeStats.state.status === "ok" ? routeStats.state.fetchedAt : 0;
  useEffect(() => {
    if (expandedProviderId) void loadTrend(expandedProviderId);
  }, [expandedProviderId, loadTrend, statsFetchedAt]);

  const editorProfile = editor?.routeId ? config.profiles.find((profile) => profile.id === editor.routeId) ?? null : null;
  const editorAccount = editorProfile?.authMode === "officialAccount"
    ? (editorProfile.officialAccountId
      ? accounts?.find((account) => account.id === editorProfile.officialAccountId)
      : accounts?.find((account) => account.isDefault)) ?? null
    : null;
  const catalogRow = catalog.routeId ? rows.find((row) => row.id === catalog.routeId) : undefined;
  const catalogProfile = catalog.routeId ? config.profiles.find((profile) => profile.id === catalog.routeId) : undefined;
  const { routeId: _catalogRouteId, ...catalogProps } = catalog;
  const preferredProviderId = defaultSelection?.row.providerId
    ?? (config.profiles[0] ? routeProviderId(config.profiles[0]) : undefined);

  return (
    <section className="rt-page rt-scope route-section" aria-labelledby="route-title" ref={setPageNode}>
      <SettingsPageHeader
        id="route-title"
        title="线路与模型"
        icon={<IconRoute size={15} />}
        badge={readOnly ? undefined : (
          <span className="rt-scope rt-head-count">{summary.routeCount} 条线路 · {summary.modelCount} 个模型</span>
        )}
        actions={
          <div className="rt-scope rt-head-actions">
            <Button
              variant="outline"
              size="sm"
              className="rt-head-btn"
              title={`路由设置，本地路由${readOnly ? "已关闭" : "已开启"}`}
              aria-label={`路由设置，本地路由${readOnly ? "已关闭" : "已开启"}`}
              onClick={() => setSettingsOpen(true)}
            >
              <span className={readOnly ? "rt-dot is-muted" : "rt-dot is-success"} aria-hidden="true" />
              <span className="rt-head-btn-text">{readOnly ? "本地路由已关闭" : "路由设置"}</span>
              <IconAdjustmentsHorizontal size={14} className="rt-head-btn-icon" aria-hidden="true" />
            </Button>
            {!readOnly && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  className="rt-head-btn"
                  title="在浏览器打开请求日志"
                  aria-label="打开请求日志"
                  onClick={onOpenRequestLogs}
                >
                  <IconListSearch size={14} aria-hidden="true" />
                  <span className="rt-head-btn-text">请求日志</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="rt-head-btn"
                  title="用量分析"
                  aria-label="用量分析"
                  onClick={(event) => {
                    if (event.currentTarget instanceof HTMLElement) onOpenUsageAnalysis(event.currentTarget);
                  }}
                >
                  <IconChartDonut size={14} aria-hidden="true" />
                  <span className="rt-head-btn-text">用量分析</span>
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={maskSensitive ? "显示线路 URL 与邮箱" : "隐藏线路 URL 与邮箱"}
              title={maskSensitive ? "显示线路 URL 与邮箱" : "隐藏线路 URL 与邮箱"}
              aria-pressed={maskSensitive}
              onClick={() => setMaskSensitive((previous) => !previous)}
            >
              {maskSensitive ? <IconEyeOff size={15} aria-hidden="true" /> : <IconEye size={15} aria-hidden="true" />}
            </Button>
          </div>
        }
      />

      {readOnly ? (
        <NativeRouteView
          config={config}
          currentProvider={currentProvider}
          modelState={modelState}
          accounts={accounts}
          officialAccountAvailable={officialAccountAvailable}
          remoteCompaction={remoteCompaction}
          maskSensitive={maskSensitive}
          canSync={canSyncCurrentProvider}
          isBusy={isBusy}
          syncing={busy === "sync-provider"}
          onSync={onFetchRouteModels}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <>
          <div className="rt-sticky">
            <ContextBar
              rows={rows}
              defaultSelection={defaultSelection}
              defaultExcludedFromFailover={defaultExcludedFromFailover}
              accounts={accounts}
              usages={usages}
              officialAccountAvailable={officialAccountAvailable}
              failoverMode={cooldown.mode}
              maskSensitive={maskSensitive}
              locked={locked}
              failoverLocked={locked || cooldownLocked}
              onSetDefaultModel={setDefaultModel}
              onSetLoginAccount={auth.askSetDefault}
              onAddAccount={() => void auth.startLogin()}
              onImportCurrentLogin={() => void auth.importCurrent()}
              onSetFailoverMode={(mode) => void telemetry.setFailoverMode(mode)}
              onShowRoute={showRoute}
            />
            <RouteToolbar
              view={view}
              query={query}
              filter={filter}
              counts={counts}
              locked={locked}
              searchRef={searchRef}
              onViewChange={setView}
              onQueryChange={setQuery}
              onFilterChange={setFilter}
              onAddRoute={() => openEditor(null)}
              onAddAccount={() => void auth.startLogin()}
              onImportCurrentLogin={() => void auth.importCurrent()}
              onManualAccount={auth.openManual}
            />
          </div>
          {telemetry.loadError ? <p className="rt-alert is-danger" role="alert">官方账号读取失败：{telemetry.loadError}</p> : null}
          {view === "routes" ? (
            <>
              {filtering && filteredRows.length > 0 ? (
                <p className="rt-filter-note" role="status">
                  匹配 {filteredRows.length} 条线路，筛选时排序已暂停
                  <button
                    type="button"
                    className="rt-link"
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    清除筛选
                  </button>
                </p>
              ) : null}
              <RouteList
                rows={filteredRows}
                allRows={rows}
                expandedId={expandedId}
                filtering={filtering}
                locked={locked}
                togglingId={pendingToggle?.id ?? null}
                statsMode={statsMode}
                clock={clock}
                active={active}
                menuItemsFor={menuItemsFor}
                renderTray={renderTray}
                onToggleExpand={(row) => setExpandedId((current) => (current === row.id ? null : row.id))}
                onToggleEnabled={(row, enabled) => void toggleEnabled(row, enabled)}
                onReorder={(sourceId, targetId) => void onReorderRoute(sourceId, targetId)}
                onRelogin={() => void auth.startLogin()}
                onRemoveAccount={(row) => { if (row.account) auth.askRemove(row.account); }}
                onClearFilter={() => {
                  setQuery("");
                  setFilter("all");
                }}
                onAddRoute={() => openEditor(null)}
              />
              {accounts && accounts.length > 0 ? (
                <QuotaSources
                  native={telemetry.native}
                  pricing={telemetry.pricing}
                  syncing={telemetry.syncingPrices}
                  onSync={() => void telemetry.syncPrices(true)}
                />
              ) : null}
            </>
          ) : matrix ? (
            <ModelCoverageView
              matrix={matrix}
              query={query}
              locked={locked}
              onEnable={(routeId, model) => patchModel(routeId, { kind: "enable", model }, model)}
              onShowRoute={showRoute}
            />
          ) : null}
        </>
      )}

      {editor && !readOnly ? (
        <RouteEditorDrawer
          key={editor.key}
          profile={editorProfile}
          config={config}
          account={editorAccount}
          accounts={accounts}
          officialCatalog={officialCatalog}
          container={drawerHost}
          maskSensitive={maskSensitive}
          isBusy={isBusy}
          onClose={() => setEditor(null)}
          onSaveRoute={onSaveRoute}
          onSaveOfficialRouteSettings={onSaveOfficialRouteSettings}
          onOfficialSaved={() => void telemetry.refreshAccounts()}
        />
      ) : null}
      {settingsOpen ? (
        <RoutingSettingsDrawer
          container={drawerHost}
          saved={routingSettingsOf(config)}
          subagentModelOptions={subagentModelOptions}
          preferredProviderId={preferredProviderId}
          isBusy={isBusy}
          onClose={() => setSettingsOpen(false)}
          onSave={onSaveRoutingSettings}
        />
      ) : null}
      {!readOnly ? (
        <ModelCatalogDrawer
          {...catalogProps}
          container={drawerHost}
          route={catalogRow
            ? { title: catalogRow.title, shortName: catalogRow.shortName, hue: catalogRow.hue }
            : catalogProfile ? { title: catalogProfile.name || catalogProfile.shortName, shortName: catalogProfile.shortName || "?", hue: 255 } : null}
          onSync={() => { if (catalogProfile) syncModels(catalogProfile); }}
        />
      ) : null}
      <AccountAuthDialogs auth={auth} popupContainer={popupContainer} />
    </section>
  );
}

export const RoutesPage = memo(RoutesPageComponent, (previous, next) => {
  // 页面不在显示时不随控制台的其他状态重渲染。
  if (previous.active === false && next.active === false) return true;
  const keys = Object.keys(next) as Array<keyof RoutesPageProps>;
  return keys.length === Object.keys(previous).length && keys.every((key) => previous[key] === next[key]);
});
