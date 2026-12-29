import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  IconCheck as Check,
  IconAdjustmentsHorizontal,
  IconArchive,
  IconBolt,
  IconChartDonut,
  IconChevronDown,
  IconChevronRight,
  IconClipboard,
  IconClock,
  IconCpu,
  IconEdit as Edit,
  IconEye,
  IconEyeOff,
  IconGripVertical,
  IconHelpCircle,
  IconInfoCircle,
  IconListDetails,
  IconPlus as Plus,
  IconRefresh as RefreshCw,
  IconRoute,
  IconSearch,
  IconServer as Server,
  IconShieldCheck,
  IconSparkles,
  IconStarFilled,
  IconTrash as Trash,
  IconUserCheck,
  IconUserCircle,
  IconWorld,
  IconX,
} from "@tabler/icons-react";

import type { Confirmation, Config, ModelContextConfig, ModelState, OfficialAccount, OfficialAccountsResult, Profile, ProviderStatus, RuntimeStatus } from "./App.types";
import { OfficialAccountsPanel, type AccountUsageSnapshot, type OfficialAccountFailoverBrief } from "./OfficialAccountsPanel";
import { isAccountFailoverEnabled } from "./officialAccountCooldown";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { ModelCombobox } from "./components/ModelCombobox";
import { ModelSettingsFields } from "./components/ModelSettingsFields";
import type { SubagentModelOption } from "./subagentModels";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  NumberInput,
  PasswordInput,
  Select,
  Switch,
  TextArea,
  Tooltip,
} from "./components/ui";
import { indexModelSettings, modelIdsEqual, modelKey, modelSetting, moveModelId, uniqueModelIds } from "./modelIds";
import {
  MAX_ROUTE_NAME_CHARACTERS,
  validateOfficialRouteSettings,
  type OfficialRouteSettingsDraft,
} from "./officialRouteSettings";
import { headersTextFromMap, parseHeadersText } from "./requestHeaders";
import { enabledModelsForRoute, globalDefaultForRoute, routeProviderId, sortRoutesByEnabled } from "./modelRoutes";
import { maskEmail, maskUrl } from "./sensitiveText";
import {
  MAX_ROUTE_SHORT_NAME_CHARACTERS,
  fallbackRouteShortName,
  prefixedRouteName,
  validateThirdPartyRouteShortName,
} from "./routeShortNames";
import { validateOutboundApiUrl, validateOutboundProxyUrl } from "./urlValidation";
import {
  parseNewApiConnectionInfo,
  suggestRouteNamesFromUrl,
  type NewApiConnectionInfo,
} from "./routeConnectionImport";
import { listOfficialAccounts, rememberOfficialAccounts } from "./officialAccountsRequests";
import { getRouteCompactionStatus } from "./remoteCompactionStatus";

type ModelSectionProps = {
  config: Config;
  remoteCompaction?: RuntimeStatus["remoteCompaction"];
  currentProvider: ProviderStatus["provider"] | null;
  officialAccountAvailable: boolean;
  popupContainer: HTMLElement | null;
  /** 该页是否正显示在设置里：额度等官方数据只在打开「线路与模型」时获取。 */
  active: boolean;
  modelState: ModelState;
  dirty: boolean;
  canSyncCurrentProvider: boolean;
  isBusy: boolean;
  busy: string | null;
  showAccountUsageInHeader: boolean;
  subagentModelOptions?: SubagentModelOption[];
  onToggleLocalRouter: (checked: boolean) => void;
  onToggleRouteRequestLog: (checked: boolean) => void;
  onOpenUsageAnalysis: (trigger: HTMLElement) => void;
  onSaveRoute: (route: Profile) => Promise<boolean>;
  onSetRouteEnabled: (routeId: string, enabled: boolean) => Promise<boolean>;
  onReorderRoute: (sourceId: string, targetId: string) => Promise<void>;
  onReorderRouteModels: (routeId: string, models: string[]) => Promise<void>;
  onDeleteRoute: (routeId: string) => void;
  onFetchRouteModels: (route: Profile) => void;
  onOfficialAccountsChanged: (result: OfficialAccountsResult) => void;
  onNotice: (notice: { tone: "success" | "info" | "error"; text: string }) => void;
  onSaveOfficialRouteSettings?: (
    routeId: string,
    models: string[],
    showAccountUsageInHeader: boolean,
    enabled: boolean,
    modelContexts: Record<string, ModelContextConfig> | undefined,
    upstreamProxy?: string,
    routeSettings?: {
      accountId: string;
      routeName: string;
      routeShortName: string;
      baseUrl: string;
      maxConcurrency: number;
    },
  ) => Promise<boolean>;
  onSetDefaultModel: (routeId: string, model: string) => void;
  onConfigChange?: (config: Config) => void;
  onRequestConfirmation?: (confirmation: Confirmation) => void;
};

type RouteModelRef = { routeId: string; model: string };

type RouteModelGroup = {
  profile: Profile;
  providerId: string;
  models: string[];
  defaultModel: string;
  official: boolean;
};

function createRoute(): Profile {
  const id = `route-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    enabled: true,
    name: "",
    shortName: "",
    baseUrl: "",
    apiKey: "",
    upstreamProtocol: "openaiResponses",
    authMode: "apiKey",
    apiKeyConfigured: false,
    modelRequestHeaders: {},
    upstreamProxy: "",
    clearApiKey: false,
    officialAccount: false,
    supportsRemoteCompaction: false,
    remoteCompactionProtocol: "responses",
    supportsWebsockets: false,
    supportsNativeWebSearch: false,
  };
}

type RouteDraftErrors = {
  name: string;
  shortName: string;
  baseUrl: string;
  apiKey: string;
  upstreamProxy: string;
};

// 官方线路的编辑入口调整线路设置，模型列举交给同步入口。
type OfficialRouteDialogScope = "settings" | "models";

const UPSTREAM_PROXY_TOOLTIP_CONTENT = (
  <div className="space-y-1.5 text-xs text-left leading-relaxed">
    <div className="font-semibold">上游代理格式与提示</div>
    <div>
      支持协议：<code className="rounded bg-[rgb(var(--codey-ink-rgb,0,0,0))]/10 px-1 py-0.5 font-mono text-[11px] dark:bg-[var(--codey-surface,#fff)]/15">http://</code>、<code className="rounded bg-[rgb(var(--codey-ink-rgb,0,0,0))]/10 px-1 py-0.5 font-mono text-[11px] dark:bg-[var(--codey-surface,#fff)]/15">https://</code>、<code className="rounded bg-[rgb(var(--codey-ink-rgb,0,0,0))]/10 px-1 py-0.5 font-mono text-[11px] dark:bg-[var(--codey-surface,#fff)]/15">socks5://</code>、<code className="rounded bg-[rgb(var(--codey-ink-rgb,0,0,0))]/10 px-1 py-0.5 font-mono text-[11px] dark:bg-[var(--codey-surface,#fff)]/15">socks5h://</code>
    </div>
    <div>
      支持代理认证：允许携带用户名与密码（如 <code className="rounded bg-[rgb(var(--codey-ink-rgb,0,0,0))]/10 px-1 py-0.5 font-mono text-[11px] dark:bg-[var(--codey-surface,#fff)]/15">user:pass@host:port</code>）。
    </div>
    <div className="pt-0.5">
      <div className="font-semibold text-[11px] opacity-80">常见示例：</div>
      <div className="mt-0.5 space-y-0.5 font-mono text-[11px] opacity-90">
        <div>http://127.0.0.1:7890</div>
        <div>socks5://127.0.0.1:7890</div>
        <div>http://user:pass@192.168.1.100:8080</div>
      </div>
    </div>
    <div className="border-t border-current/15 pt-1 text-[11px] opacity-80">
      留空使用系统代理；设置后该线路改用流式 HTTP 传输。
    </div>
  </div>
);

function validateRouteDraft(route: Profile, profiles: readonly Profile[]): RouteDraftErrors {
  if (route.authMode === "officialAccount") {
    return {
      name: "",
      shortName: "",
      baseUrl: "",
      apiKey: "",
      upstreamProxy: validateOutboundProxyUrl(route.upstreamProxy || ""),
    };
  }
  const errors: RouteDraftErrors = {
    name: Array.from(route.name.trim()).length > MAX_ROUTE_NAME_CHARACTERS
        ? `线路名最多 ${MAX_ROUTE_NAME_CHARACTERS} 个字符`
        : "",
    shortName: validateThirdPartyRouteShortName(route.shortName, profiles, route.id),
    baseUrl: "",
    apiKey: "",
    upstreamProxy: validateOutboundProxyUrl(route.upstreamProxy || ""),
  };
  errors.baseUrl = validateOutboundApiUrl(route.baseUrl);
  if (route.apiKey.trim() === "" && !route.apiKeyConfigured) errors.apiKey = "请输入 API Key";
  return errors;
}

const routeProtocolOptions: Array<{
  label: string;
  value: Profile["upstreamProtocol"];
}> = [
  { label: "OpenAI Responses", value: "openaiResponses" },
  { label: "OpenAI Chat Completions", value: "openaiChatCompletions" },
  { label: "Anthropic Messages", value: "anthropicMessages" },
];

const REQUIRED_FIELD_MARKER = <span aria-hidden="true" className="text-[var(--codey-red,#d70015)]">*</span>;

type RouteTab = "accounts" | "routes" | "advanced";
type RouteFilterKind = "all" | "official" | "thirdParty" | "disabled";

const ROUTE_TABS: { id: RouteTab; label: string; icon: typeof IconRoute }[] = [
  { id: "routes", label: "供应商线路", icon: IconRoute },
  { id: "accounts", label: "官方账号", icon: IconUserCircle },
  { id: "advanced", label: "高级设置", icon: IconAdjustmentsHorizontal },
];

const EMPTY_FAILOVER_BRIEF: OfficialAccountFailoverBrief = {
  mode: "off",
  coolingAccountIds: new Set<string>(),
  disabledAccountIds: [],
};

function formatRoutePlanLabel(plan?: string) {
  const raw = plan?.trim().toLowerCase() || "";
  if (!raw) return "";
  const compact = raw.includes("0") ? raw.replace(/[\s_$-]/g, "") : raw;
  if (compact === "pro100" || compact === "prolite") return "Pro 100";
  if (compact === "pro200" || compact === "pro") return "Pro 200";
  if (compact === "pro500" || compact === "promax") return "Pro 500";
  const known: Record<string, string> = {
    free: "Free",
    plus: "Plus",
    team: "Team",
    business: "Business",
    enterprise: "Enterprise",
    edu: "Edu",
  };
  return known[raw] ?? plan?.trim() ?? "";
}

function routePlanTone(plan?: string) {
  const raw = plan?.trim().toLowerCase() || "";
  const compact = raw.includes("0") ? raw.replace(/[\s_$-]/g, "") : raw;
  if (compact === "plus") return "is-plus";
  if (compact === "pro100" || compact === "prolite") return "is-pro is-pro-100";
  if (compact === "pro200" || compact === "pro") return "is-pro is-pro-200";
  if (compact === "pro500" || compact === "promax") return "is-pro is-pro-500";
  if (raw === "team" || raw === "business" || raw === "enterprise") return "is-team";
  return "is-default";
}

function routeProtocolShortLabel(protocol: Profile["upstreamProtocol"]) {
  if (protocol === "anthropicMessages") return "Anthropic";
  if (protocol === "openaiChatCompletions") return "Chat Completions";
  return "OpenAI Responses";
}

function routeWindowCode(minutes: number) {
  if (minutes === 300) return "5H";
  if (minutes === 10080) return "7D";
  if (minutes === 43200) return "30D";
  if (minutes % 1440 === 0) return `${minutes / 1440}D`;
  if (minutes % 60 === 0) return `${minutes / 60}H`;
  return `${minutes}M`;
}

function formatRouteAddress(url: string, masked: boolean) {
  const trimmed = url.trim();
  if (!trimmed) return "待填写 URL";
  if (masked) return maskUrl(trimmed);
  try {
    return new URL(trimmed).host || trimmed;
  } catch {
    return trimmed;
  }
}

function ModelSectionComponent({
  config,
  remoteCompaction,
  currentProvider,
  officialAccountAvailable,
  popupContainer,
  active,
  modelState,
  dirty,
  canSyncCurrentProvider,
  isBusy,
  busy,
  showAccountUsageInHeader,
  subagentModelOptions = [],
  onToggleLocalRouter,
  onToggleRouteRequestLog,
  onOpenUsageAnalysis,
  onSaveRoute,
  onSetRouteEnabled,
  onReorderRoute,
  onReorderRouteModels,
  onDeleteRoute,
  onFetchRouteModels,
  onOfficialAccountsChanged,
  onNotice,
  onSaveOfficialRouteSettings,
  onSetDefaultModel,
  onConfigChange,
  onRequestConfirmation,
}: ModelSectionProps) {
  const [routeDialogOpen, setRouteDialogOpen] = useState(false);
  const [draggedRouteId, setDraggedRouteId] = useState<string | null>(null);
  const [dropRouteId, setDropRouteId] = useState<string | null>(null);
  // 模型只能在所属线路内拖动排序，因此拖动状态同时记录线路和模型。
  const [draggedModel, setDraggedModel] = useState<RouteModelRef | null>(null);
  const [dropModel, setDropModel] = useState<RouteModelRef | null>(null);
  const [pendingRouteToggle, setPendingRouteToggle] = useState<{
    id: string;
    enabled: boolean;
  } | null>(null);
  const [routeDraft, setRouteDraft] = useState<Profile | null>(null);
  const [routeValidationAttempted, setRouteValidationAttempted] = useState(false);
  const [routeApiKeyVisible, setRouteApiKeyVisible] = useState(false);
  const [syncingRouteId, setSyncingRouteId] = useState<string | null>(null);
  const [routeHeadersText, setRouteHeadersText] = useState("{}");
  const [headerDialogProfile, setHeaderDialogProfile] = useState<Profile | null>(null);
  const [headerError, setHeaderError] = useState("");
  const [officialModelDraft, setOfficialModelDraft] = useState<string[]>([]);
  const [officialModelContextDraft, setOfficialModelContextDraft] =
    useState<Record<string, ModelContextConfig>>({});
  const [officialAccounts, setOfficialAccounts] = useState<OfficialAccount[] | null>(null);
  const [accountUsages, setAccountUsages] = useState<Record<string, AccountUsageSnapshot | null>>({});
  const [failoverBrief, setFailoverBrief] = useState<OfficialAccountFailoverBrief>(EMPTY_FAILOVER_BRIEF);
  const [highlightedAccountId, setHighlightedAccountId] = useState<string | null>(null);
  // 脱敏只作用于当前页面显示，每次进入页面默认关闭。
  const [maskSensitive, setMaskSensitive] = useState(false);
  const [routeTab, setRouteTab] = useState<RouteTab>("routes");
  const [expandedRouteId, setExpandedRouteId] = useState<string | null>(null);
  const [routeQuery, setRouteQuery] = useState("");
  const [routeFilter, setRouteFilter] = useState<RouteFilterKind>("all");
  const [defaultPickerOpen, setDefaultPickerOpen] = useState(false);
  const [defaultPickerQuery, setDefaultPickerQuery] = useState("");
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [officialRouteDraft, setOfficialRouteDraft] =
    useState<OfficialRouteSettingsDraft | null>(null);
  const [officialDialogScope, setOfficialDialogScope] =
    useState<OfficialRouteDialogScope | null>(null);
  // 「快速导入」粘贴面板与一次性状态；新建第三方线路时可用。
  const [routeImportOpen, setRouteImportOpen] = useState(false);
  const [routeImportText, setRouteImportText] = useState("");
  const [routeImportError, setRouteImportError] = useState("");
  const [routeImportApplied, setRouteImportApplied] = useState(false);
  const routeImportGeneration = useRef(0);
  const routeConfigReadOnly = !config.localRouterEnabled;
  const compactionRuntimeStatus = useMemo(
    () => ({ remoteCompaction }),
    [remoteCompaction],
  );

  const resetRouteImport = useCallback(() => {
    routeImportGeneration.current += 1;
    setRouteImportOpen(false);
    setRouteImportText("");
    setRouteImportError("");
    setRouteImportApplied(false);
  }, []);

  useEffect(() => () => {
    routeImportGeneration.current += 1;
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
  }, []);

  const jumpToOfficialAccount = useCallback((accountId?: string | null) => {
    setRouteTab("accounts");
    if (!accountId) return;
    setHighlightedAccountId(accountId);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedAccountId(null);
    }, 2200);
  }, []);

  useEffect(() => {
    if (busy !== "fetch-route-models") setSyncingRouteId(null);
  }, [busy]);

  useEffect(() => {
    if (!routeConfigReadOnly) return;
    setRouteDialogOpen(false);
    setRouteDraft(null);
    setOfficialRouteDraft(null);
    setOfficialDialogScope(null);
    setRouteApiKeyVisible(false);
    resetRouteImport();
  }, [resetRouteImport, routeConfigReadOnly]);

  // 官方线路的线路名、短名称、网关和代理保存在所属账号记录里，保存入口在线路卡片上。
  const refreshOfficialAccounts = useCallback(async () => {
    try {
      const result = await listOfficialAccounts();
      setOfficialAccounts(result.accounts ?? []);
    } catch {
      setOfficialAccounts(null);
    }
  }, []);

  const handleOfficialAccountsChanged = useCallback(
    (result: OfficialAccountsResult) => {
      if (Array.isArray(result.accounts)) {
        rememberOfficialAccounts(result);
        setOfficialAccounts(result.accounts);
      }
      onOfficialAccountsChanged(result);
    },
    [onOfficialAccountsChanged],
  );

  // 账号面板只在开启本地路由时挂载，只读模式下线路卡片仍要显示所属账号邮箱。
  useEffect(() => {
    if (!routeConfigReadOnly) return;
    void refreshOfficialAccounts();
  }, [refreshOfficialAccounts, routeConfigReadOnly]);

  const defaultOfficialAccount = useMemo(
    () => officialAccounts?.find((account) => account.isDefault) ?? null,
    [officialAccounts],
  );
  // 每条官方线路对应一个账号记录，线路卡片和编辑弹窗都显示所属账号。
  const accountForRoute = useCallback(
    (profile: Profile | null | undefined): OfficialAccount | null => {
      if (!profile) return null;
      if (profile.officialAccountId) {
        return officialAccounts?.find((account) => account.id === profile.officialAccountId) ?? null;
      }
      return defaultOfficialAccount;
    },
    [defaultOfficialAccount, officialAccounts],
  );
  const displayedEmail = useCallback(
    (account: OfficialAccount | null) => {
      const email = account?.email?.trim();
      if (!email) return "";
      return maskSensitive ? maskEmail(email) : email;
    },
    [maskSensitive],
  );
  const officialLoginLabelFor = useCallback(
    (account: OfficialAccount | null) => {
      const email = displayedEmail(account);
      return email ? `官方账号登录 · ${email}` : "官方账号登录";
    },
    [displayedEmail],
  );
  const hideUrl = useCallback(
    (value: string) => (maskSensitive ? maskUrl(value) : value),
    [maskSensitive],
  );

  const nativeProfile = useMemo<Profile | null>(() => {
    if (!routeConfigReadOnly || !currentProvider) return null;
    const matchingProfile = config.profiles.find(
      (profile) =>
        profile.id === currentProvider.id ||
        routeProviderId(profile) === currentProvider.id,
    );
    const official = currentProvider.official;
    if (matchingProfile?.enabled === false) return null;
    return {
      id: matchingProfile?.id || currentProvider.id,
      name: matchingProfile
        ? matchingProfile.name.trim()
        : currentProvider.name.trim() || currentProvider.id,
      shortName: matchingProfile?.shortName || "",
      baseUrl: currentProvider.baseUrl || matchingProfile?.baseUrl || "",
      apiKey: "",
      upstreamProtocol:
        matchingProfile?.upstreamProtocol ||
        (official ? "official" : "openaiResponses"),
      authMode: official ? "officialAccount" : "apiKey",
      apiKeyConfigured: matchingProfile?.apiKeyConfigured === true,
      sourceProviderId: currentProvider.id,
      officialAccount: official,
      supportsRemoteCompaction: matchingProfile?.supportsRemoteCompaction,
      supportsWebsockets: matchingProfile?.supportsWebsockets,
      supportsNativeWebSearch: matchingProfile?.supportsNativeWebSearch,
      supportsAutoReview: matchingProfile?.supportsAutoReview,
      modelRequestHeaders: matchingProfile?.modelRequestHeaders || {},
      upstreamProxy: matchingProfile?.upstreamProxy || "",
    };
  }, [config.profiles, currentProvider, routeConfigReadOnly]);
  const visibleProfiles = useMemo(
    () => {
      if (routeConfigReadOnly) return nativeProfile ? [nativeProfile] : [];
      const profiles = config.profiles.filter(
        (profile) =>
          profile.enabled === false ||
          profile.authMode !== "officialAccount" ||
          officialAccountAvailable ||
          // 存储账号的官方线路自带凭据，默认登录缺失时仍由本地路由提供服务。
          Boolean(profile.officialAccountId),
      );
      return sortRoutesByEnabled(pendingRouteToggle
        ? profiles.map((profile) => profile.id === pendingRouteToggle.id
          ? { ...profile, enabled: pendingRouteToggle.enabled }
          : profile)
        : profiles);
    },
    [config.profiles, nativeProfile, officialAccountAvailable, routeConfigReadOnly, pendingRouteToggle],
  );
  const officialContexts = indexModelSettings(officialModelContextDraft);
  const officialDisplayNames = useMemo(
    () =>
      new Map(
        modelState.officialModels.map((model) => [
          modelKey(model.slug),
          model.displayName,
        ]),
      ),
    [modelState.officialModels],
  );
  const officialCatalog = useMemo(
    () =>
      uniqueModelIds([
        ...modelState.officialModelIds,
        ...modelState.officialModels.map((model) => model.slug),
      ]),
    [modelState.officialModelIds, modelState.officialModels],
  );
  const officialModelDraftKeys = useMemo(
    () => new Set(officialModelDraft.map(modelKey)),
    [officialModelDraft],
  );
  const modelGroups = useMemo<RouteModelGroup[]>(
    () => {
      const nativeOfficialModels = routeConfigReadOnly
        ? modelState.officialModels.filter((model) => model.supported).map((model) => model.slug)
        : [];
      return visibleProfiles.filter((profile) => profile.enabled !== false).map((profile) => {
        const providerId = routeProviderId(profile);
        const official = profile.authMode === "officialAccount";
        const models = routeConfigReadOnly
          ? official
            ? uniqueModelIds(nativeOfficialModels.length ? nativeOfficialModels : modelState.officialModelIds)
            : modelState.thirdPartyModels
          : enabledModelsForRoute(config, profile, officialCatalog);
        return {
          profile,
          providerId,
          models,
          defaultModel: routeConfigReadOnly
            ? modelState.defaultModel
            : globalDefaultForRoute(config, profile, models),
          official,
        };
      });
    },
    [config, modelState, officialCatalog, routeConfigReadOnly, visibleProfiles],
  );
  const modelGroupByProviderId = useMemo(
    () => new Map(modelGroups.map((group) => [group.providerId, group])),
    [modelGroups],
  );

  const totalModelCount = useMemo(
    () => modelGroups.reduce((count, group) => count + group.models.length, 0),
    [modelGroups],
  );
  const routeDraftErrors = useMemo(
    () => routeDraft ? validateRouteDraft(routeDraft, config.profiles) : null,
    [config.profiles, routeDraft],
  );
  const routeDraftHasErrors = Boolean(
    routeDraftErrors && Object.values(routeDraftErrors).some(Boolean),
  );
  const officialRouteDraftErrors = useMemo(
    () =>
      officialRouteDraft
        ? validateOfficialRouteSettings(
            officialRouteDraft,
            config.profiles,
            officialAccounts,
            routeDraft?.officialAccountId ?? defaultOfficialAccount?.id ?? "",
          )
        : null,
    [config.profiles, defaultOfficialAccount, officialAccounts, officialRouteDraft, routeDraft],
  );

  const openNewRouteDialog = () => {
    setRouteDraft(createRoute());
    setRouteValidationAttempted(false);
    setRouteApiKeyVisible(false);
    setRouteHeadersText(JSON.stringify({}, null, 2));
    setHeaderError("");
    setOfficialModelDraft([]);
    setOfficialDialogScope(null);
    resetRouteImport();
    setRouteDialogOpen(true);
  };
  const openRouteDialog = (
    profile: Profile,
    officialScope: OfficialRouteDialogScope | null = null,
  ) => {
    const official = profile.authMode === "officialAccount";
    setRouteDraft({ ...profile, shortName: profile.shortName || fallbackRouteShortName(profile.name) });
    setRouteValidationAttempted(false);
    setRouteApiKeyVisible(false);
    setRouteHeadersText(headersTextFromMap(profile.modelRequestHeaders));
    setHeaderError("");
    const routeAccount = official ? accountForRoute(profile) : null;
    setOfficialRouteDraft(
      official && officialScope === "settings"
        ? {
            routeName: routeAccount?.routeName ?? profile.name,
            routeShortName: routeAccount?.routeShortName || profile.shortName || fallbackRouteShortName(profile.name),
            baseUrl: routeAccount?.baseUrl ?? "",
            upstreamProxy: profile.upstreamProxy ?? "",
            maxConcurrency: String(profile.maxConcurrency ?? routeAccount?.maxConcurrency ?? 0),
          }
        : null,
    );
    if (official && officialScope === "models") {
      const providerId = routeProviderId(profile);
      const configuredModels = modelSetting(config.selectedModelsByProvider, providerId) ?? [];
      const catalogKeys = new Set(officialCatalog.map(modelKey));
      const enabledModels = configuredModels.filter((model) => catalogKeys.has(modelKey(model)));
      setOfficialModelDraft(
        uniqueModelIds(enabledModels.length > 0 ? enabledModels : officialCatalog),
      );
      setOfficialModelContextDraft(
        modelSetting(config.modelContextByProvider, providerId) ?? {},
      );
    } else {
      setOfficialModelDraft([]);
      setOfficialModelContextDraft({});
    }
    setOfficialDialogScope(official ? officialScope : null);
    resetRouteImport();
    setRouteDialogOpen(true);
  };
  const updateRouteDraft = (patch: Partial<Profile>) => {
    setRouteDraft((current) => current ? { ...current, ...patch } : current);
  };
  const updateOfficialRouteDraft = (patch: Partial<OfficialRouteSettingsDraft>) => {
    setOfficialRouteDraft((current) => current ? { ...current, ...patch } : current);
  };
  // 解析成功即写入草稿；空缺的线路名和短名称按连接地址补建议值。
  const applyRouteConnectionInfo = (info: NewApiConnectionInfo) => {
    const suggestions = suggestRouteNamesFromUrl(
      info.url,
      MAX_ROUTE_NAME_CHARACTERS,
      MAX_ROUTE_SHORT_NAME_CHARACTERS,
    );
    setRouteDraft((current) => {
      if (!current) return current;
      const suggestedShortName =
        suggestions.shortName &&
        !validateThirdPartyRouteShortName(
          suggestions.shortName,
          config.profiles,
          current.id,
        )
          ? suggestions.shortName
          : "";
      return {
        ...current,
        baseUrl: info.url,
        apiKey: info.key,
        name: current.name || suggestions.name,
        shortName: current.shortName || suggestedShortName,
      };
    });
    setRouteImportOpen(false);
    setRouteImportText("");
    setRouteImportError("");
    setRouteImportApplied(true);
  };
  // 优先读剪贴板，命中连接信息直接填入；读不到或不匹配时展开手动粘贴面板。
  const handleRouteQuickImport = async () => {
    const generation = ++routeImportGeneration.current;
    if (routeImportOpen) {
      setRouteImportOpen(false);
      return;
    }
    setRouteImportApplied(false);
    let clipboardText: string | null = null;
    try {
      clipboardText = await navigator.clipboard.readText();
    } catch {
      clipboardText = null;
    }
    if (generation !== routeImportGeneration.current) return;
    const info = parseNewApiConnectionInfo(clipboardText);
    if (info) {
      applyRouteConnectionInfo(info);
      return;
    }
    setRouteImportError(
      clipboardText?.trim()
        ? "剪贴板内容不是有效的线路连接信息，请手动粘贴"
        : "",
    );
    setRouteImportOpen(true);
  };
  const handleRouteImportTextChange = (value: string) => {
    routeImportGeneration.current += 1;
    setRouteImportText(value);
    const info = parseNewApiConnectionInfo(value);
    if (info) {
      applyRouteConnectionInfo(info);
    } else {
      setRouteImportError(value.trim() ? "不是有效的线路连接信息" : "");
    }
  };
  const openHeadersDialog = (profile: Profile) => {
    setHeaderDialogProfile(profile);
    setRouteHeadersText(headersTextFromMap(profile.modelRequestHeaders));
    setHeaderError("");
  };
  const saveHeaders = async () => {
    if (!headerDialogProfile) return;
    let modelRequestHeaders: Record<string, string>;
    try {
      modelRequestHeaders = parseHeadersText(routeHeadersText);
    } catch (error) {
      setHeaderError((error as Error).message);
      return;
    }
    setHeaderError("");
    if (!await onSaveRoute({ ...headerDialogProfile, modelRequestHeaders })) return;
    setHeaderDialogProfile(null);
  };
  const toggleRouteApiKeyVisibility = () => {
    setRouteApiKeyVisible((visible) => !visible);
  };
  const saveRouteDraft = async () => {
    if (!routeDraft) return;
    let modelRequestHeaders: Record<string, string>;
    try {
      modelRequestHeaders = parseHeadersText(routeHeadersText);
    } catch (error) {
      setHeaderError((error as Error).message);
      setRouteValidationAttempted(true);
      return;
    }
    if (routeDraft.authMode === "officialAccount") {
      if (officialDialogScope === "models") {
        if (officialModelDraft.length === 0) return;
      } else if (officialRouteDraftErrors && Object.values(officialRouteDraftErrors).some(Boolean)) {
        setRouteValidationAttempted(true);
        requestAnimationFrame(() => {
          const firstInvalid = document.querySelector<HTMLInputElement>(
            ".official-route-editor [aria-invalid='true']",
          );
          firstInvalid?.focus();
        });
        return;
      }
    } else if (routeDraftHasErrors) {
      setRouteValidationAttempted(true);
      requestAnimationFrame(() => {
        const firstInvalid = document.querySelector<HTMLInputElement>(
          ".route-editor-form [aria-invalid='true']",
        );
        firstInvalid?.focus();
      });
      return;
    }
    const accountId = routeDraft.officialAccountId ?? defaultOfficialAccount?.id ?? "";
    const officialProviderId = routeProviderId(routeDraft);
    const configuredOfficialModels = modelSetting(config.selectedModelsByProvider, officialProviderId) ?? [];
    const currentOfficialModels = configuredOfficialModels.length > 0
      ? configuredOfficialModels
      : officialCatalog;
    const savingOfficialSettings =
      routeDraft.authMode === "officialAccount" && officialDialogScope === "settings";
    // 同步入口只改模型，代理等设置保持现状，因此不传代理值。
    const upstreamProxy = savingOfficialSettings
      ? officialRouteDraft?.upstreamProxy ?? routeDraft.upstreamProxy ?? ""
      : undefined;
    const saved = routeDraft.authMode === "officialAccount"
      ? (onSaveOfficialRouteSettings
          ? await onSaveOfficialRouteSettings(
              routeDraft.id,
              officialDialogScope === "models" ? officialModelDraft : currentOfficialModels,
              showAccountUsageInHeader,
              routeDraft.enabled !== false,
              officialDialogScope === "models" ? officialModelContextDraft : undefined,
              upstreamProxy,
              savingOfficialSettings && accountId && officialRouteDraft
                ? {
                    accountId,
                    routeName: officialRouteDraft.routeName.trim(),
                    routeShortName: officialRouteDraft.routeShortName.trim(),
                    baseUrl: officialRouteDraft.baseUrl.trim(),
                    maxConcurrency: Number(officialRouteDraft.maxConcurrency.trim()),
                  }
                : undefined,
            )
          : true)
      : await onSaveRoute({ ...routeDraft, modelRequestHeaders });
    if (saved) {
      if (routeDraft.authMode === "officialAccount") void refreshOfficialAccounts();
      resetRouteImport();
      setRouteDialogOpen(false);
      setRouteDraft(null);
      setOfficialRouteDraft(null);
      setOfficialDialogScope(null);
    }
  };

  const handleToggleRouteEnabled = async (profile: Profile, enabled: boolean) => {
    if (isBusy || dirty || routeConfigReadOnly || pendingRouteToggle) return;
    setPendingRouteToggle({ id: profile.id, enabled });
    try {
      await onSetRouteEnabled(profile.id, enabled);
    } finally {
      // 待保存状态仅用于显示，失败后自然恢复后端配置，避免改动设置草稿。
      setPendingRouteToggle(null);
    }
  };

  const draftOfficialAccount = accountForRoute(routeDraft);
  const draggedProfile = draggedRouteId
    ? visibleProfiles.find((profile) => profile.id === draggedRouteId)
    : undefined;
  const draftOfficialAccountLabel =
    displayedEmail(draftOfficialAccount) || draftOfficialAccount?.id || "";
  const isNewRouteDraft = Boolean(
    routeDraft &&
    routeDraft.authMode !== "officialAccount" &&
    !config.profiles.some((profile) => profile.id === routeDraft.id),
  );

  const preferredProfile =
    config.profiles.find((profile) => profile.id === config.activeProfileId) ??
    config.profiles[0];
  const preferredProviderId = preferredProfile
    ? routeProviderId(preferredProfile)
    : undefined;
  const miscModelDisabled = isBusy || subagentModelOptions.length === 0;
  const selectedMiscModelKey = config.miscModel.trim().toLowerCase();
  const miscModelUnavailable =
    selectedMiscModelKey !== "" &&
    !subagentModelOptions.some(
      (option) => option.value.toLowerCase() === selectedMiscModelKey,
    );

  const miscModelTooltip = (
    <div className="flex flex-col gap-1 text-xs leading-relaxed max-w-[360px]">
      <div className="font-semibold text-foreground">
        统一指定会话命名与自动复核回退使用的模型
      </div>
      <div className="text-muted">
        留空时，会话命名沿用 Codex 的默认模型选择。选择后，会话命名在重启 Codex 后使用所选模型，自动复核回退在保存后生效；任一线路提供 codex-auto-review 时，自动复核仍优先使用专用模型。
      </div>
      {miscModelUnavailable && (
        <div className="text-warning font-medium">
          当前选择不在可用模型列表中，请重新选择；保存后若仍无法解析，将沿用默认行为，自动复核回退不可用。
        </div>
      )}
      {!config.localRouterEnabled && (
        <div className="text-muted italic">
          本地路由已关闭，自动复核回退不会生效。
        </div>
      )}
    </div>
  );

  const showRouteTabs = !routeConfigReadOnly;
  const routeTabHidden = (tab: RouteTab) => showRouteTabs && routeTab !== tab;
  const routePanelProps = (tab: RouteTab) => showRouteTabs
    ? { role: "tabpanel", id: `route-panel-${tab}`, "aria-labelledby": `route-tab-${tab}`, hidden: routeTab !== tab }
    : {};

  const activeDefaultSelection = useMemo(() => {
    for (const group of modelGroups) {
      if (!group.defaultModel) continue;
      const model = group.models.find((candidate) => modelIdsEqual(candidate, group.defaultModel)) ?? group.defaultModel;
      const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
      const account = group.official ? accountForRoute(group.profile) : null;
      return {
        profile: group.profile,
        model,
        displayName,
        account,
      };
    }
    return null;
  }, [accountForRoute, modelGroups, officialDisplayNames]);

  const defaultRouteExcludedFromFailover = Boolean(
    !routeConfigReadOnly &&
    failoverBrief.mode === "switch" &&
    activeDefaultSelection?.account &&
    !activeDefaultSelection.account.invalid &&
    !isAccountFailoverEnabled(activeDefaultSelection.account.id, failoverBrief.disabledAccountIds),
  );

  const defaultLoginPlanType = useMemo(() => {
    if (!defaultOfficialAccount) return undefined;
    const snap = accountUsages[defaultOfficialAccount.id];
    return (snap?.status === "ok" ? snap.planType : undefined) || defaultOfficialAccount.planType;
  }, [accountUsages, defaultOfficialAccount]);
  const defaultLoginPlanLabel = formatRoutePlanLabel(defaultLoginPlanType);

  const isFilteringRoutes = !routeConfigReadOnly && (routeQuery.trim() !== "" || routeFilter !== "all");
  const filteredProfiles = useMemo(() => {
    if (routeConfigReadOnly) return visibleProfiles;
    const needle = routeQuery.trim().toLowerCase();
    return visibleProfiles.filter((profile) => {
      const isOfficial = profile.authMode === "officialAccount";
      const disabled = profile.enabled === false;
      if (routeFilter === "official" && !isOfficial) return false;
      if (routeFilter === "thirdParty" && isOfficial) return false;
      if (routeFilter === "disabled" && !disabled) return false;
      if (!needle) return true;
      const providerId = routeProviderId(profile);
      const group = modelGroupByProviderId.get(providerId);
      const account = isOfficial ? accountForRoute(profile) : null;
      const snap = account ? accountUsages[account.id] : null;
      const plan = formatRoutePlanLabel((snap?.status === "ok" ? snap.planType : undefined) || account?.planType);
      const haystack = [
        prefixedRouteName(profile),
        profile.name,
        profile.shortName,
        isOfficial ? (account?.email ?? "") : profile.baseUrl,
        isOfficial ? plan : routeProtocolShortLabel(profile.upstreamProtocol),
        ...(group?.models ?? []),
        ...(group?.official ? (group.models.map((m) => officialDisplayNames.get(modelKey(m)) || "")) : []),
      ].join(" ").toLowerCase();
      return haystack.includes(needle);
    });
  }, [accountForRoute, accountUsages, modelGroupByProviderId, officialDisplayNames, routeConfigReadOnly, routeFilter, routeQuery, visibleProfiles]);

  const pickerFilteredGroups = useMemo(() => {
    const needle = defaultPickerQuery.trim().toLowerCase();
    return modelGroups
      .map((group) => {
        const routeText = `${prefixedRouteName(group.profile)} ${group.profile.name}`.toLowerCase();
        const routeMatched = needle !== "" && routeText.includes(needle);
        const models = group.models.filter((model) => {
          if (!needle || routeMatched) return true;
          const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
          return model.toLowerCase().includes(needle) || displayName.toLowerCase().includes(needle);
        });
        return { group, models };
      })
      .filter(({ models }) => models.length > 0);
  }, [defaultPickerQuery, modelGroups, officialDisplayNames]);

  return (
    <section className="route-section" aria-labelledby="route-title">
      <SettingsPageHeader
        id="route-title"
        title="线路与模型"
        icon={<IconRoute size={15} />}
        badge={
          <div className="route-title-meta">
            <button
              type="button"
              className="route-mask-toggle-btn"
              aria-label={maskSensitive ? "显示线路 URL 与邮箱" : "隐藏线路 URL 与邮箱"}
              title={maskSensitive ? "显示线路 URL 与邮箱" : "隐藏线路 URL 与邮箱"}
              onClick={() => setMaskSensitive((previous) => !previous)}
            >
              {maskSensitive ? (
                <IconEyeOff size={16} aria-hidden="true" />
              ) : (
                <IconEye size={16} aria-hidden="true" />
              )}
            </button>
            {!routeConfigReadOnly && (
              <span className="route-title-count">
                <strong>{visibleProfiles.length}</strong> 条线路 · <strong>{totalModelCount}</strong> 个模型
              </span>
            )}
          </div>
        }
        description={routeConfigReadOnly
          ? "查看 Codex 当前线路并同步原始模型目录"
          : "统一管理供应商线路、模型目录与官方账号"}
        actions={
          <div className="route-header-controls">
            <div className="route-header-switch-item">
              <span className="route-header-switch-label">本地路由</span>
              <Switch
                size="sm"
                checked={config.localRouterEnabled}
                disabled={isBusy}
                onCheckedChange={onToggleLocalRouter}
                aria-label="启用本地路由"
              />
            </div>
            {config.localRouterEnabled && (
              <>
                <span className="route-header-divider" aria-hidden="true" />
                <div className="route-header-switch-item">
                  <span className="route-header-switch-label">日志记录</span>
                  <Switch
                    size="sm"
                    checked={config.routeRequestLog.enabled}
                    disabled={isBusy}
                    onCheckedChange={onToggleRouteRequestLog}
                    aria-label="开启请求日志记录"
                  />
                </div>
                <span className="route-header-divider" aria-hidden="true" />
                <div className="route-header-btn-group">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(event) => {
                      if (event.currentTarget instanceof HTMLElement) onOpenUsageAnalysis(event.currentTarget);
                    }}
                  >
                    <IconChartDonut size={14} aria-hidden="true" />
                    <span>用量分析</span>
                  </Button>
                </div>
              </>
            )}
          </div>
        }
      />

      <div className="route-content">
        {!routeConfigReadOnly && (
          <div className="route-identity-strip" role="region" aria-label="默认模型与登录身份">
            <div className="route-identity-block">
              <button
                type="button"
                className="route-identity-hero"
                disabled={isBusy || dirty || modelGroups.length === 0}
                aria-label={activeDefaultSelection
                  ? `切换全局默认模型，当前为 ${activeDefaultSelection.displayName}`
                  : "选择全局默认模型"}
                onClick={() => {
                  setDefaultPickerQuery("");
                  setDefaultPickerOpen(true);
                }}
              >
                <span className="route-identity-art is-default" aria-hidden="true">
                  <IconStarFilled size={18} />
                </span>
                <span className="route-identity-meta">
                  <span className="route-identity-caption">全局默认模型</span>
                  <span className="route-identity-value">
                    <strong className="route-identity-primary">
                      {activeDefaultSelection ? activeDefaultSelection.displayName : "尚未设置"}
                    </strong>
                    {activeDefaultSelection && (
                      <small className="route-identity-secondary">
                        {prefixedRouteName(activeDefaultSelection.profile)}
                      </small>
                    )}
                    <IconChevronDown size={14} className="route-identity-chevron" aria-hidden="true" />
                  </span>
                </span>
              </button>
              {defaultRouteExcludedFromFailover && activeDefaultSelection?.account && (
                <button
                  type="button"
                  className="route-identity-attention"
                  aria-label="默认模型所在账号未参与自动换号，点击查看该账号"
                  onClick={() => jumpToOfficialAccount(activeDefaultSelection.account?.id)}
                >
                  <IconInfoCircle size={13} aria-hidden="true" />
                  <span>未参与换号</span>
                  <IconChevronRight size={12} aria-hidden="true" />
                </button>
              )}
            </div>

            <span className="route-identity-sep" aria-hidden="true" />

            <div className="route-identity-block">
              <button
                type="button"
                className="route-identity-hero"
                aria-label="前往官方账号管理 Codex 登录身份"
                onClick={() => jumpToOfficialAccount(defaultOfficialAccount?.id)}
              >
                <span className="route-identity-art is-login" aria-hidden="true">
                  <IconUserCheck size={18} />
                </span>
                <span className="route-identity-meta">
                  <span className="route-identity-caption">Codex 登录身份</span>
                  <span className="route-identity-value">
                    <strong className="route-identity-primary">
                      {defaultOfficialAccount
                        ? (displayedEmail(defaultOfficialAccount) || defaultOfficialAccount.accountId || defaultOfficialAccount.id)
                        : officialAccountAvailable ? "当前官方账号" : "未导入官方账号"}
                    </strong>
                    {defaultLoginPlanLabel && (
                      <span className={`official-account-plan-badge ${routePlanTone(defaultLoginPlanType)}`}>
                        {defaultLoginPlanLabel}
                      </span>
                    )}
                    <IconChevronRight size={14} className="route-identity-chevron" aria-hidden="true" />
                  </span>
                </span>
              </button>
            </div>
          </div>
        )}

        <div className={`route-studio-panel${routeConfigReadOnly ? " is-readonly" : ""}`}>
          {showRouteTabs && (
            <div className="route-studio-bar">
              <div className="route-tabs" role="tablist" aria-label="线路与模型分区">
                {ROUTE_TABS.map((tab, index) => {
                  const TabIcon = tab.icon;
                  const count = tab.id === "routes"
                    ? visibleProfiles.length
                    : tab.id === "accounts"
                      ? (officialAccounts === null ? "·" : officialAccounts.length)
                      : undefined;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      id={`route-tab-${tab.id}`}
                      aria-selected={routeTab === tab.id}
                      aria-controls={`route-panel-${tab.id}`}
                      tabIndex={routeTab === tab.id ? 0 : -1}
                      className="route-tab"
                      onClick={() => setRouteTab(tab.id)}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                        event.preventDefault();
                        const step = event.key === "ArrowRight" ? 1 : -1;
                        const next = ROUTE_TABS[(index + step + ROUTE_TABS.length) % ROUTE_TABS.length];
                        setRouteTab(next.id);
                        event.currentTarget.parentElement
                          ?.querySelector<HTMLButtonElement>(`#route-tab-${next.id}`)
                          ?.focus();
                      }}
                    >
                      <TabIcon size={15} aria-hidden="true" />
                      <span>{tab.label}</span>
                      {count !== undefined && <span className="route-tab-count">{count}</span>}
                    </button>
                  );
                })}
              </div>

              {routeTab === "routes" && (
                <div className="route-studio-bar-tools">
                  <div className="studio-search-box">
                    <IconSearch size={14} className="studio-search-icon" aria-hidden="true" />
                    <input
                      type="search"
                      className="studio-search-input"
                      aria-label="搜索线路或模型"
                      placeholder="搜索线路或模型"
                      value={routeQuery}
                      onChange={(event) => setRouteQuery(event.target.value)}
                    />
                    {routeQuery && (
                      <button
                        type="button"
                        className="studio-search-clear"
                        aria-label="清空线路搜索"
                        onClick={() => setRouteQuery("")}
                      >
                        <IconX size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={isBusy || dirty}
                    onClick={openNewRouteDialog}
                  >
                    <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
                    <span>新增线路</span>
                  </Button>
                </div>
              )}
            </div>
          )}

          <div className={`route-manager${routeConfigReadOnly ? " route-manager-current" : ""}`}>
            <div className="route-catalog-pane">
              <div {...routePanelProps("accounts")} className="route-tab-pane route-tab-pane-accounts">
              {!routeConfigReadOnly && (
                <OfficialAccountsPanel
                  officialAccountAvailable={officialAccountAvailable}
                  isBusy={isBusy}
                  active={active && !routeTabHidden("accounts")}
                  maskSensitive={maskSensitive}
                  popupContainer={popupContainer}
                  onAccountsLoaded={setOfficialAccounts}
                  onAccountsChanged={handleOfficialAccountsChanged}
                  onNotice={onNotice}
                  onRequestConfirmation={onRequestConfirmation}
                  onUsagesChange={setAccountUsages}
                  onFailoverStateChange={setFailoverBrief}
                  highlightedAccountId={highlightedAccountId}
                />
              )}
              </div>

              <div {...routePanelProps("routes")} className="route-tab-pane route-tab-pane-routes">
              {routeConfigReadOnly ? (
                <div className="catalog-aggregate-heading">
                  <div className="catalog-aggregate-title-wrap">
                    <div className="catalog-aggregate-title">
                      <strong>当前线路模型</strong>
                      <Badge variant="secondary">
                        {visibleProfiles.length} 条线路 · {totalModelCount} 个模型
                      </Badge>
                    </div>
                    <small>模型请求由 Codex 当前 Provider 直接处理</small>
                  </div>
                </div>
              ) : (
                <div className="route-subtoolbar">
                  <div className="studio-filter-pills" role="group" aria-label="筛选线路类型">
                    {(
                      [
                        ["all", "全部线路"],
                        ["official", "官方线路"],
                        ["thirdParty", "第三方线路"],
                        ["disabled", "已停用"],
                      ] as const
                    ).map(([kind, label]) => (
                      <button
                        key={kind}
                        type="button"
                        className={`studio-filter-pill${routeFilter === kind ? " is-active" : ""}`}
                        aria-pressed={routeFilter === kind}
                        onClick={() => setRouteFilter(kind)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <small className="route-subtoolbar-hint">
                    点击行展开模型；拖动线路或模型左侧手柄调整顺序
                  </small>
                </div>
              )}

              {dirty && !routeConfigReadOnly && (
                <div className="route-dirty-lock-banner" role="status">
                  <IconInfoCircle size={15} className="shrink-0" aria-hidden="true" />
                  <span>当前有未保存的全局设置更改，保存后即可新增、排序或修改线路。</span>
                </div>
              )}

              {isFilteringRoutes && (
                <div className="route-filter-note" role="status">
                  <span>匹配 {filteredProfiles.length} 条线路，筛选时排序已暂停</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setRouteQuery("");
                      setRouteFilter("all");
                    }}
                  >
                    清除筛选
                  </Button>
                </div>
              )}

              <div id="provider-model-groups" className={`provider-model-groups${routeConfigReadOnly ? "" : " route-studio-table"}`} role="region" aria-label="供应商与模型列表" tabIndex={0}>
                {!routeConfigReadOnly && filteredProfiles.length > 0 && (
                  <div className="route-table-head" aria-hidden="true">
                    <div className="route-col-name">线路名称</div>
                    <div className="route-col-addr">账号 / 地址</div>
                    <div className="route-col-proto">套餐 / 协议</div>
                    <div className="route-col-status">通道状态</div>
                    <div className="route-col-quota">剩余额度</div>
                    <div className="route-col-models">模型</div>
                    <div className="route-col-enabled">启用</div>
                    <div className="route-col-actions">操作</div>
                  </div>
                )}

                {filteredProfiles.length === 0 && (
                  <div className="provider-model-empty">
                    <div className="provider-empty-content">
                      <IconCpu size={16} className="provider-empty-icon" aria-hidden="true" />
                      <span>
                        {routeConfigReadOnly
                          ? "尚未读取到 Codex 当前线路"
                          : isFilteringRoutes
                            ? "未找到匹配的线路或模型"
                            : "暂无线路，添加后即可配置模型"}
                      </span>
                    </div>
                    {isFilteringRoutes && (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setRouteQuery("");
                          setRouteFilter("all");
                        }}
                      >
                        清除筛选
                      </Button>
                    )}
                  </div>
                )}

                {filteredProfiles.map((profile, rowIndex) => {
                  const providerId = routeProviderId(profile);
                  const group = modelGroupByProviderId.get(providerId);
                  const isOfficial = profile.authMode === "officialAccount";
                  const disabled = profile.enabled === false;
                  const routeAccount = isOfficial ? accountForRoute(profile) : null;
                  const accountSnapshot = routeAccount ? accountUsages[routeAccount.id] ?? null : null;
                  const planType = (accountSnapshot?.status === "ok" ? accountSnapshot.planType : undefined) || routeAccount?.planType;
                  const planLabel = formatRoutePlanLabel(planType);
                  const compaction = getRouteCompactionStatus(profile, compactionRuntimeStatus, officialAccountAvailable);
                  const sortDisabled = isBusy || dirty || isFilteringRoutes;
                  const acceptsRouteDrop = draggedProfile && draggedProfile.id !== profile.id
                    && (draggedProfile.enabled === false) === disabled
                    && !isFilteringRoutes;
                  const officialLoginLabel = officialLoginLabelFor(routeAccount);
                  const accountEmailText = displayedEmail(routeAccount) || (isOfficial ? "官方账号登录" : "");
                  const addressText = isOfficial ? accountEmailText : formatRouteAddress(profile.baseUrl, maskSensitive);
                  const addressFullTitle = isOfficial ? officialLoginLabel : (profile.baseUrl ? hideUrl(profile.baseUrl) : "待填写 URL");
                  const syncModels = () => onFetchRouteModels(profile);
                  const hasDefaultModel = Boolean(!routeConfigReadOnly && group?.defaultModel);
                  const isLoginAccount = Boolean(routeAccount?.isDefault);
                  const isCooling = Boolean(routeAccount && failoverBrief.mode !== "off" && failoverBrief.coolingAccountIds.has(routeAccount.id));
                  const siwcStatus = routeAccount?.siwcStatus ?? "none";
                  const wsEnabled = isOfficial
                    ? profile.officialWebsockets ?? !profile.officialSiwc
                    : Boolean(profile.supportsWebsockets);
                  const canToggleExpand = !routeConfigReadOnly && filteredProfiles.length > 1;
                  const isExpanded = routeConfigReadOnly || filteredProfiles.length === 1 || expandedRouteId === profile.id;
                  const modelCount = group?.models.length || 0;
                  const quotaWindows = accountSnapshot?.status === "ok"
                    ? [accountSnapshot.primary, accountSnapshot.secondary].filter(
                        (window): window is NonNullable<typeof window> => Boolean(window),
                      )
                    : [];
                  const queryNeedle = routeQuery.trim().toLowerCase();
                  const modelMatchesFilter = Boolean(
                    queryNeedle && group?.models.some((model) => {
                      const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
                      return model.toLowerCase().includes(queryNeedle) || displayName.toLowerCase().includes(queryNeedle);
                    }),
                  );
                  const displayedModels = group
                    ? (modelMatchesFilter
                        ? group.models.filter((model) => {
                            const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
                            return model.toLowerCase().includes(queryNeedle) || displayName.toLowerCase().includes(queryNeedle);
                          })
                        : group.models)
                    : [];

                  const toggleExpand = () => {
                    if (!canToggleExpand) return;
                    setExpandedRouteId((current) => (current === profile.id ? null : profile.id));
                  };

                  return (
                    <section
                      className={`provider-model-group${rowIndex % 2 === 1 ? " is-alt" : ""}${isExpanded ? " is-expanded" : ""}${disabled ? " is-disabled" : ""}${dropRouteId === profile.id ? " is-drop-target" : ""}`}
                      key={profile.id}
                      aria-labelledby={`provider-model-${profile.id}`}
                      onDragOver={(event) => {
                        if (routeConfigReadOnly || !acceptsRouteDrop || sortDisabled) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDropRouteId((current) => (current === profile.id ? current : profile.id));
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        if (!routeConfigReadOnly && !sortDisabled && draggedRouteId && acceptsRouteDrop) {
                          void onReorderRoute(draggedRouteId, profile.id);
                        }
                        setDraggedRouteId(null);
                        setDropRouteId(null);
                      }}
                    >
                      <div
                        className={`provider-card-header${routeConfigReadOnly ? "" : " route-table-row"}`}
                        onClick={(event) => {
                          if (!canToggleExpand) return;
                          if ((event.target as HTMLElement).closest("button, a, input, label, [role='switch'], [data-slot='switch']")) return;
                          if (window.getSelection()?.toString()) return;
                          toggleExpand();
                        }}
                      >
                        <div className="provider-heading-main route-col-name">
                          {!routeConfigReadOnly && (
                            <button
                              type="button"
                              className="route-item-drag-handle cursor-grab text-gray-400 dark:text-gray-400 hover:text-gray-600 active:cursor-grabbing disabled:cursor-default"
                              disabled={sortDisabled}
                              draggable={!sortDisabled}
                              aria-label={`调整线路 ${profile.name} 的顺序`}
                              title={isFilteringRoutes ? "清除筛选后可调整顺序" : "在相同启用状态的线路间拖动排序，也可按上下方向键调整"}
                              onDragStart={(event) => {
                                event.dataTransfer.setData("text/plain", profile.id);
                                event.dataTransfer.effectAllowed = "move";
                                setDraggedRouteId(profile.id);
                              }}
                              onDragEnd={() => {
                                setDraggedRouteId(null);
                                setDropRouteId(null);
                              }}
                              onKeyDown={(event) => {
                                if (sortDisabled || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                                event.preventDefault();
                                const index = visibleProfiles.findIndex((route) => route.id === profile.id);
                                const target = visibleProfiles[index + (event.key === "ArrowUp" ? -1 : 1)];
                                if (target && (target.enabled === false) === disabled) void onReorderRoute(profile.id, target.id);
                              }}
                            >
                              <IconGripVertical size={15} aria-hidden="true" />
                            </button>
                          )}
                          <div className={`provider-avatar-pill ${isOfficial ? "official" : "custom"}`} aria-hidden="true">
                            {isOfficial ? <IconShieldCheck size={14} /> : <Server size={14} />}
                          </div>
                          <div className="provider-heading-text">
                            <div className="provider-heading-title-row">
                              <strong id={`provider-model-${profile.id}`} title={profile.name}>{prefixedRouteName(profile)}</strong>
                              {hasDefaultModel && (
                                <span className="route-row-flag is-star" title="包含当前全局默认模型" aria-label="包含全局默认模型">
                                  <IconStarFilled size={12} aria-hidden="true" />
                                </span>
                              )}
                              {isLoginAccount && (
                                <span className="route-row-flag is-login" title="当前 Codex 登录身份" aria-label="当前 Codex 登录身份">
                                  <IconUserCheck size={13} aria-hidden="true" />
                                </span>
                              )}
                              {routeConfigReadOnly && (
                                <div className="route-item-badges">
                                  <Badge variant="secondary">{modelCount} 模型</Badge>
                                  <Tooltip content={compaction.tooltip}>
                                    <span className="inline-flex">
                                      <Badge variant={compaction.badgeVariant} title={compaction.tooltip}>
                                        {compaction.badgeText}
                                      </Badge>
                                    </span>
                                  </Tooltip>
                                </div>
                              )}
                            </div>
                            <small className="route-row-subaddr" title={addressFullTitle}>
                              {addressText}
                            </small>
                          </div>
                        </div>

                        {!routeConfigReadOnly && (
                          <>
                            <div className="route-col-addr" title={addressFullTitle}>
                              <span className="route-cell-clip">{addressText}</span>
                            </div>

                            <div className="route-col-proto">
                              {isOfficial ? (
                                <span className="route-proto-stack">
                                  {planLabel ? (
                                    <span className={`official-account-plan-badge ${routePlanTone(planType)}`}>
                                      {planLabel}
                                    </span>
                                  ) : (
                                    <span className="route-cell-muted">官方</span>
                                  )}
                                  {wsEnabled && (
                                    <span className="route-mini-pill" title="已开启 WS 优先；实际传输方式以请求日志为准">WS</span>
                                  )}
                                </span>
                              ) : (
                                <span className="route-proto-stack">
                                  <span className="route-cell-clip" title={routeProtocolShortLabel(profile.upstreamProtocol)}>
                                    {routeProtocolShortLabel(profile.upstreamProtocol)}
                                  </span>
                                  {wsEnabled && (
                                    <span className="route-mini-pill" title="已开启 WebSocket 长连接">WS</span>
                                  )}
                                </span>
                              )}
                            </div>

                            <div className="route-col-status">
                              {pendingRouteToggle?.id === profile.id ? (
                                <span className="route-status-pill is-neutral">保存中…</span>
                              ) : disabled ? (
                                <span className="route-status-pill is-neutral">已停用</span>
                              ) : isOfficial ? (
                                routeAccount?.invalid ? (
                                  <span className="route-status-pill is-danger" title={routeAccount.invalidReason}>已失效</span>
                                ) : isCooling ? (
                                  <span className="route-status-pill is-warn">
                                    <IconClock size={11} aria-hidden="true" />
                                    冷却中
                                  </span>
                                ) : siwcStatus === "invalid" ? (
                                  <span className="route-status-pill is-warn" title={routeAccount?.siwcInvalidReason}>直连失效</span>
                                ) : siwcStatus === "active" ? (
                                  <span className="route-status-pill is-good">官方直连</span>
                                ) : (
                                  <span className="route-cell-muted">默认通道</span>
                                )
                              ) : (
                                <Tooltip content={compaction.tooltip}>
                                  <span className="route-status-pill is-neutral" title={compaction.tooltip}>
                                    {compaction.badgeText}
                                  </span>
                                </Tooltip>
                              )}
                            </div>

                            <div className="route-col-quota">
                              {!isOfficial ? (
                                <span className="route-cell-muted">供应商管理</span>
                              ) : routeAccount?.invalid ? (
                                <span className="route-cell-danger">凭据失效</span>
                              ) : quotaWindows.length > 0 ? (
                                <div className="route-quota-stack">
                                  {quotaWindows.slice(0, 2).map((window, idx) => {
                                    const left = Math.max(0, Math.min(100, 100 - Math.round(window.usedPercent)));
                                    const barTone = left <= 10 ? "is-danger" : left <= 30 ? "is-warning" : "is-normal";
                                    return (
                                      <div
                                        key={`${window.windowMinutes}-${idx}`}
                                        className="route-quota-row"
                                        title={`${routeWindowCode(window.windowMinutes)} 剩余 ${left}%`}
                                      >
                                        <span className="route-quota-code">{routeWindowCode(window.windowMinutes)}</span>
                                        <div className="route-quota-track" aria-hidden="true">
                                          <div className={`route-quota-fill ${barTone}`} style={{ width: `${left}%` }} />
                                        </div>
                                        <b className={`route-quota-pct${left === 0 ? " is-zero" : ""}`}>{left}%</b>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="route-quota-link"
                                  onClick={() => jumpToOfficialAccount(routeAccount?.id)}
                                >
                                  查看额度
                                </button>
                              )}
                            </div>

                            <div className="route-col-models">
                              <button
                                type="button"
                                className={`route-model-count-btn${isExpanded ? " is-open" : ""}`}
                                aria-expanded={isExpanded}
                                aria-label={`${isExpanded ? "收起" : "查看"} ${profile.name} 的 ${modelCount} 个模型`}
                                onClick={toggleExpand}
                              >
                                <span>{modelCount}</span>
                                <IconChevronDown size={13} className="route-model-count-chevron" aria-hidden="true" />
                              </button>
                            </div>

                            <div className="route-col-enabled">
                              <span
                                title={disabled ? `点击启用线路「${profile.name}」` : `点击停用线路「${profile.name}」`}
                                className="provider-route-toggle-wrap"
                              >
                                <Switch
                                  size="xs"
                                  checked={!disabled}
                                  disabled={isBusy || dirty || pendingRouteToggle !== null}
                                  aria-busy={pendingRouteToggle?.id === profile.id}
                                  onCheckedChange={(checked) => void handleToggleRouteEnabled(profile, checked)}
                                  aria-label={`${disabled ? "启用" : "停用"}线路 ${profile.name}`}
                                  className="route-status-switch"
                                />
                              </span>
                            </div>
                          </>
                        )}

                        <div className="provider-card-toolbar route-col-actions">
                          {!disabled && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              disabled={!canSyncCurrentProvider || isBusy}
                              onClick={() => {
                                setSyncingRouteId(profile.id);
                                syncModels();
                              }}
                              aria-label={`同步 ${profile.name} 模型`}
                              title={`同步 ${profile.name} 模型`}
                            >
                              <RefreshCw size={14} className={busy === "fetch-route-models" && (routeConfigReadOnly || syncingRouteId === profile.id) ? "animate-spin" : ""} aria-hidden="true" />
                            </Button>
                          )}
                          {!routeConfigReadOnly && (
                            <div className="route-item-manage-actions">
                              <Button
                                variant="link"
                                color="primary"
                                size="icon-sm"
                                disabled={isBusy || dirty}
                                onClick={() => openHeadersDialog(profile)}
                                aria-label={`编辑线路 ${profile.name} 的请求头`}
                                title="编辑上游请求头"
                              >
                                <IconListDetails size={14} aria-hidden="true" />
                              </Button>
                              <Button
                                variant="link"
                                color="primary"
                                size="icon-sm"
                                disabled={isBusy || dirty}
                                onClick={() =>
                                  openRouteDialog(profile, isOfficial ? "settings" : null)}
                                aria-label={`编辑线路 ${profile.name}`}
                                title={`编辑线路 ${profile.name}`}
                              >
                                <Edit size={14} aria-hidden="true" />
                              </Button>
                              {!isOfficial && (
                                <Button
                                  variant="link"
                                  color="danger"
                                  size="icon-sm"
                                  disabled={routeConfigReadOnly || isBusy || dirty || config.profiles.length <= 1}
                                  onClick={() => onDeleteRoute(profile.id)}
                                  aria-label={`删除线路 ${prefixedRouteName(profile)}`}
                                  title={config.profiles.length <= 1 ? "至少需要保留一条线路" : `删除线路 ${prefixedRouteName(profile)}`}
                                >
                                  <Trash size={14} aria-hidden="true" />
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="provider-card-body route-expand-tray">
                          <div className={`route-expand-grid${routeConfigReadOnly ? " is-single" : ""}`}>
                            <div className="route-expand-card">
                              <div className="route-expand-card-head">
                                <h4>
                                  已启用模型
                                  <span className="route-expand-count">{disabled ? 0 : modelCount}</span>
                                </h4>
                                {!disabled && (
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    disabled={!canSyncCurrentProvider || isBusy}
                                    onClick={() => {
                                      setSyncingRouteId(profile.id);
                                      syncModels();
                                    }}
                                  >
                                    <RefreshCw size={12} className={busy === "fetch-route-models" && (routeConfigReadOnly || syncingRouteId === profile.id) ? "animate-spin" : ""} aria-hidden="true" />
                                    <span>同步与配置</span>
                                  </Button>
                                )}
                              </div>

                              {disabled ? (
                                <div className="provider-model-empty">
                                  <span className="route-disabled-hint">启用后可使用并调整此线路的模型。</span>
                                </div>
                              ) : group && displayedModels.length > 0 ? (
                                <>
                                  <div className="provider-model-tags route-expand-models">
                                    {displayedModels.map((model) => {
                                      const isDefault = !routeConfigReadOnly && modelIdsEqual(group.defaultModel, model);
                                      const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
                                      const isDraggedModel = draggedModel?.routeId === profile.id
                                        && modelIdsEqual(draggedModel.model, model);
                                      const acceptsModelDrop = Boolean(draggedModel)
                                        && draggedModel?.routeId === profile.id
                                        && !isDraggedModel
                                        && !isFilteringRoutes;
                                      const isModelDropTarget = acceptsModelDrop
                                        && dropModel?.routeId === profile.id
                                        && modelIdsEqual(dropModel.model, model);
                                      const reorderModels = (source: string, target: string) => {
                                        const models = moveModelId(group.models, source, target);
                                        if (models) void onReorderRouteModels(profile.id, models);
                                      };
                                      const customContext = config.modelContextByProvider?.[providerId];
                                      const modelCtx = customContext
                                        ? Object.entries(customContext).find(([candidate]) => modelIdsEqual(candidate, model))?.[1]
                                        : undefined;
                                      const ctxWindowK = modelCtx?.contextWindowTokens
                                        ? `${Math.round(modelCtx.contextWindowTokens / 1000)}K`
                                        : null;
                                      return (
                                        <div
                                          key={`${group.providerId}:${model}`}
                                          className={`model-tag-item${isModelDropTarget ? " is-drop-target" : ""}${isDefault ? " is-default-row" : ""}`}
                                          onDragOver={(event) => {
                                            if (!acceptsModelDrop || sortDisabled) return;
                                            event.preventDefault();
                                            event.dataTransfer.dropEffect = "move";
                                            setDropModel((current) =>
                                              current?.routeId === profile.id && modelIdsEqual(current.model, model)
                                                ? current
                                                : { routeId: profile.id, model },
                                            );
                                          }}
                                          onDrop={(event) => {
                                            if (!draggedModel) return;
                                            event.preventDefault();
                                            if (acceptsModelDrop && !sortDisabled) {
                                              reorderModels(draggedModel.model, model);
                                            }
                                            setDraggedModel(null);
                                            setDropModel(null);
                                          }}
                                        >
                                          {!routeConfigReadOnly && (
                                            <button
                                              type="button"
                                              className="model-tag-drag-handle cursor-grab text-gray-400 dark:text-gray-400 hover:text-gray-600 active:cursor-grabbing disabled:cursor-default"
                                              disabled={sortDisabled}
                                              draggable={!sortDisabled}
                                              aria-label={`调整模型 ${displayName} 的顺序`}
                                              title={isFilteringRoutes ? "清除筛选后可排序" : "在同一线路内拖动排序，也可按方向键调整"}
                                              onDragStart={(event) => {
                                                event.dataTransfer.setData("text/plain", model);
                                                event.dataTransfer.effectAllowed = "move";
                                                setDraggedModel({ routeId: profile.id, model });
                                              }}
                                              onDragEnd={() => {
                                                setDraggedModel(null);
                                                setDropModel(null);
                                              }}
                                              onKeyDown={(event) => {
                                                if (sortDisabled) return;
                                                const step = event.key === "ArrowLeft" || event.key === "ArrowUp"
                                                  ? -1
                                                  : event.key === "ArrowRight" || event.key === "ArrowDown"
                                                    ? 1
                                                    : 0;
                                                if (step === 0) return;
                                                event.preventDefault();
                                                const index = group.models.findIndex((candidate) => modelIdsEqual(candidate, model));
                                                const target = group.models[index + step];
                                                if (target) reorderModels(model, target);
                                              }}
                                            >
                                              <IconGripVertical size={13} aria-hidden="true" />
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            className={`model-tag-pill${isDefault ? " is-default" : ""}`}
                                            disabled={routeConfigReadOnly || isBusy || dirty || isDefault}
                                            onClick={() => onSetDefaultModel(profile.id, model)}
                                            title={routeConfigReadOnly ? displayName : isDefault ? `${displayName}（当前默认模型）` : `点击设为默认模型：${displayName}`}
                                            aria-label={routeConfigReadOnly ? displayName : isDefault ? `${displayName}，当前默认模型` : `设 ${displayName} 为默认模型`}
                                          >
                                            <span className="model-tag-indicator" aria-hidden="true">
                                              {isDefault ? <IconStarFilled size={12} /> : <span className="model-tag-dot" />}
                                            </span>
                                            <span className="model-tag-name">{displayName}</span>
                                            {ctxWindowK && <span className="model-tag-ctx">{ctxWindowK}</span>}
                                            {isDefault && <span className="model-tag-badge">默认</span>}
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                  {!routeConfigReadOnly && (
                                    <p className="route-expand-hint">
                                      点击模型设为全局默认；拖动线路或模型左侧手柄调整顺序
                                    </p>
                                  )}
                                </>
                              ) : (
                                <div className="provider-model-empty">
                                  <div className="provider-empty-content">
                                    <IconCpu size={16} className="provider-empty-icon" aria-hidden="true" />
                                    <span>尚未配置模型</span>
                                  </div>
                                  <Button
                                    variant="secondary"
                                    size="xs"
                                    disabled={!canSyncCurrentProvider || isBusy}
                                    onClick={() => {
                                      setSyncingRouteId(profile.id);
                                      syncModels();
                                    }}
                                  >
                                    <Plus size={12} aria-hidden="true" />
                                    <span>{routeConfigReadOnly ? "同步模型" : isOfficial ? "配置官方模型" : "同步或手动添加"}</span>
                                  </Button>
                                </div>
                              )}
                            </div>

                            {!routeConfigReadOnly && (
                              <div className="route-expand-card">
                                <div className="route-expand-card-head">
                                  <h4>{isOfficial ? "关联账号与通道" : "连接与协议设置"}</h4>
                                  {isOfficial ? (
                                    <button
                                      type="button"
                                      className="route-expand-link"
                                      onClick={() => jumpToOfficialAccount(routeAccount?.id)}
                                    >
                                      查看官方账号
                                      <IconChevronRight size={13} aria-hidden="true" />
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="route-expand-link"
                                      disabled={isBusy || dirty}
                                      onClick={() => openRouteDialog(profile, null)}
                                    >
                                      编辑线路
                                    </button>
                                  )}
                                </div>

                                <div className="route-expand-kv-list">
                                  {isOfficial ? (
                                    <>
                                      <div className="route-expand-kv">
                                        <span>所属账号</span>
                                        <span title={officialLoginLabel}>{accountEmailText}</span>
                                      </div>
                                      <div className="route-expand-kv">
                                        <span>远程压缩</span>
                                        <Tooltip content={compaction.tooltip}>
                                          <span title={compaction.tooltip}>{compaction.badgeText}</span>
                                        </Tooltip>
                                      </div>
                                      <div className="route-expand-kv">
                                        <span>并发上限</span>
                                        <span>{profile.maxConcurrency ? `${profile.maxConcurrency}` : "不限"}</span>
                                      </div>
                                      <div className="route-expand-kv">
                                        <Tooltip content="优先使用 WebSocket 长连接，握手失败或明确不支持时回退 SSE。使用上游代理时保持 SSE；保存后按提示重启 Codex 使传输能力生效。">
                                          <span>WS 优先</span>
                                        </Tooltip>
                                        <Switch
                                          size="xs"
                                          className="route-status-switch"
                                          checked={profile.officialWebsockets ?? !profile.officialSiwc}
                                          disabled={isBusy || dirty}
                                          aria-label={`线路 ${profile.name} WS 优先`}
                                          onCheckedChange={(checked) => void onSaveRoute({
                                            ...profile,
                                            officialWebsockets: checked,
                                          })}
                                        />
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="route-expand-kv">
                                        <span>上游协议</span>
                                        <span>{routeProtocolShortLabel(profile.upstreamProtocol)}</span>
                                      </div>
                                      <div className="route-expand-kv">
                                        <span>服务地址</span>
                                        <span className="font-mono" title={addressFullTitle}>{addressFullTitle}</span>
                                      </div>
                                      <div className="route-expand-kv">
                                        <span>远程压缩</span>
                                        <Tooltip content={compaction.tooltip}>
                                          <span title={compaction.tooltip}>{compaction.badgeText}</span>
                                        </Tooltip>
                                      </div>
                                      {profile.upstreamProtocol === "openaiResponses" && (
                                        <div className="route-expand-kv">
                                          <span>WebSocket</span>
                                          <span>{profile.supportsWebsockets ? "已开启" : "未开启"}</span>
                                        </div>
                                      )}
                                      {profile.upstreamProxy && (
                                        <div className="route-expand-kv">
                                          <span>上游代理</span>
                                          <span className="font-mono">{hideUrl(profile.upstreamProxy)}</span>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
              </div>
            </div>
          </div>

          <div className="route-auxiliary-bar" {...routePanelProps("advanced")}>
          <div className="route-auxiliary-header">
            <div className="route-auxiliary-title-wrap">
              <div className="route-auxiliary-title-row">
                <IconAdjustmentsHorizontal size={15} className="route-auxiliary-icon" aria-hidden="true" />
                <span className="route-auxiliary-title">高级路由与重试设置</span>
              </div>
              <small className="route-auxiliary-subtitle">配置辅助任务专用模型与长会话中断后的自动恢复策略</small>
            </div>
          </div>
          <div className="route-setting-row">
            <div className="route-setting-text">
              <div className="route-setting-title">
                <IconSparkles size={14} className="route-auxiliary-icon" aria-hidden="true" />
                <strong>杂事模型</strong>
                <Tooltip content={miscModelTooltip} position="top" asChild>
                  <span className="route-auxiliary-help-trigger" tabIndex={0} aria-label="杂事模型说明">
                    <IconInfoCircle size={13} className="route-auxiliary-help" aria-hidden="true" />
                  </span>
                </Tooltip>
              </div>
              <p>会话命名、Git 提交消息、环境建议与自动复核回退使用的模型；留空沿用默认选择</p>
              {miscModelUnavailable && (
                <p className="route-setting-warning">当前选择不在可用模型列表中，请重新选择</p>
              )}
            </div>
            <div className="route-setting-control">
              <div className="route-auxiliary-combobox">
                <ModelCombobox
                  aria-label="杂事模型"
                  value={config.miscModel}
                  placeholder={
                    subagentModelOptions.length === 0
                      ? "所有线路均暂无模型"
                      : "默认选择"
                  }
                  disabled={miscModelDisabled}
                  options={subagentModelOptions}
                  preferredProviderId={preferredProviderId}
                  onChange={(value) => {
                    if (!subagentModelOptions.some((option) => option.value === value)) {
                      return;
                    }
                    onConfigChange?.({ ...config, miscModel: value });
                  }}
                />
              </div>
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy || config.miscModel.trim() === ""}
                onClick={() => onConfigChange?.({ ...config, miscModel: "" })}
                className="route-misc-model-reset"
              >
                恢复默认
              </Button>
            </div>
          </div>

          <div className="route-setting-row">
            <div className="route-setting-text">
              <div className="route-setting-title">
                <RefreshCw size={14} className="route-auxiliary-icon" aria-hidden="true" />
                <strong>会话重试</strong>
                <Tooltip content="每轮请求的流式错误重试次数；切换传输方式时可能另行计数，不等于总请求上限。保存并重启 Codex 后生效" position="top" asChild>
                  <span className="route-auxiliary-help-trigger" tabIndex={0} aria-label="会话重试说明">
                    <IconInfoCircle size={13} className="route-auxiliary-help" aria-hidden="true" />
                  </span>
                </Tooltip>
              </div>
              <p>每轮请求的流式错误重试次数（0–100），保存并重启 Codex 后生效</p>
            </div>
            <div className="route-setting-control">
              <NumberInput
                size="sm"
                value={config.streamMaxRetries}
                minValue={0}
                maxValue={100}
                disabled={isBusy}
                onChange={(value) => {
                  if (Number.isInteger(value) && value >= 0 && value <= 100 && value !== config.streamMaxRetries) {
                    onConfigChange?.({ ...config, streamMaxRetries: value });
                  }
                }}
                aria-label="会话错误重试次数"
              />
            </div>
          </div>
        </div>

        </div>

        <div className="readonly-note" hidden={routeTabHidden("routes")}>
          <IconInfoCircle size={14} className="readonly-note-icon" aria-hidden="true" />
          <span className="readonly-note-text">
            {routeConfigReadOnly
              ? "本地路由已关闭；仅展示 Codex 当前线路，可同步模型，线路地址、密钥和协议保持只读"
              : "所有已启用线路同时生效，模型请求会自动分发到所属供应商"}
          </span>
          <Badge
            variant={routeConfigReadOnly ? "secondary" : "brand"}
            className="readonly-note-tag"
          >
            {routeConfigReadOnly ? "当前线路" : "统一路由"}
          </Badge>
        </div>
      </div>

      <Dialog open={defaultPickerOpen} onOpenChange={(open) => { if (!isBusy) setDefaultPickerOpen(open); }}>
        {defaultPickerOpen && (
          <DialogContent className="route-default-picker-dialog" container={popupContainer ?? undefined}>
            <DialogHeader>
              <DialogTitle>切换全局默认模型</DialogTitle>
              <DialogDescription>选择后即时生效，Codex 登录身份保持不变。</DialogDescription>
            </DialogHeader>
            <div className="route-default-picker-body">
              <div className="studio-search-box is-full">
                <IconSearch size={14} className="studio-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="studio-search-input"
                  aria-label="搜索默认模型或线路"
                  placeholder="搜索模型或线路名称"
                  autoFocus
                  value={defaultPickerQuery}
                  onChange={(event) => setDefaultPickerQuery(event.target.value)}
                />
                {defaultPickerQuery && (
                  <button
                    type="button"
                    className="studio-search-clear"
                    aria-label="清空模型搜索"
                    onClick={() => setDefaultPickerQuery("")}
                  >
                    <IconX size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="route-default-picker-list" role="listbox" aria-label="可选全局默认模型">
                {pickerFilteredGroups.length === 0 ? (
                  <div className="studio-filter-empty"><span>未找到匹配的模型</span></div>
                ) : (
                  pickerFilteredGroups.map(({ group, models }) => (
                    <div key={group.providerId} className="route-default-picker-group">
                      <div className="route-default-picker-group-head">
                        <span>{prefixedRouteName(group.profile)}</span>
                        <small>{group.official ? displayedEmail(accountForRoute(group.profile)) : formatRouteAddress(group.profile.baseUrl, maskSensitive)}</small>
                      </div>
                      {models.map((model) => {
                        const isDefault = modelIdsEqual(group.defaultModel, model);
                        const displayName = group.official ? officialDisplayNames.get(modelKey(model)) || model : model;
                        return (
                          <button
                            key={`${group.providerId}:${model}`}
                            type="button"
                            role="option"
                            aria-selected={isDefault}
                            className={`route-default-picker-option${isDefault ? " is-selected" : ""}`}
                            disabled={isBusy || dirty || isDefault}
                            onClick={() => {
                              onSetDefaultModel(group.profile.id, model);
                              setDefaultPickerOpen(false);
                            }}
                          >
                            <span className="route-default-picker-option-name">{displayName}</span>
                            {isDefault && (
                              <span className="route-default-picker-option-mark">
                                <IconStarFilled size={13} aria-hidden="true" />
                                当前默认
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          </DialogContent>
        )}
      </Dialog>

      <Dialog
        open={routeDialogOpen}
        onOpenChange={(open) => {
          if (!isBusy) {
            setRouteDialogOpen(open);
            if (!open) {
              setRouteDraft(null);
              setOfficialRouteDraft(null);
              setOfficialDialogScope(null);
              setRouteApiKeyVisible(false);
              resetRouteImport();
            }
          }
        }}
      >
        {routeDialogOpen && routeDraft && (
          <DialogContent
            className="route-editor-dialog"
            container={popupContainer ?? undefined}
            onEscapeKeyDown={(event) => {
              if (isBusy) event.preventDefault();
            }}
            onPointerDownOutside={(event) => {
              if (isBusy) event.preventDefault();
            }}
          >
            <DialogHeader>
              <div className="route-editor-dialog-title-row">
                <DialogTitle>
                  {routeDraft.authMode === "officialAccount"
                    ? officialDialogScope === "models"
                      ? "同步官方模型"
                      : "编辑官方线路"
                    : config.profiles.some((profile) => profile.id === routeDraft.id)
                      ? "编辑线路"
                      : "新增线路"}
                </DialogTitle>
                {isNewRouteDraft && (
                  <Button
                    size="xs"
                    variant="outline"
                    className="ml-auto shrink-0"
                    disabled={isBusy}
                    title="粘贴 New API JSON 或 Sub2API 的 CC Switch 导入链接，自动填入 URL 与 Key"
                    aria-expanded={routeImportOpen}
                    onClick={() => void handleRouteQuickImport()}
                  >
                    <IconClipboard size={13} aria-hidden="true" />
                    <span>快速导入</span>
                  </Button>
                )}
              </div>
              <DialogDescription>
                {routeDraft.authMode === "officialAccount"
                  ? officialDialogScope === "models"
                    ? draftOfficialAccount
                      ? `当前官方账号：${draftOfficialAccountLabel}。未勾选的模型不会在模型目录和选择器中显示。`
                      : "未勾选的模型不会在模型目录和选择器中显示。"
                    : draftOfficialAccount
                      ? `当前官方账号：${draftOfficialAccountLabel}。调整线路连接与并发设置，模型列表请使用线路卡片上的同步按钮。`
                      : "调整线路连接与并发设置，模型列表请使用线路卡片上的同步按钮。"
                  : "配置第三方服务的接入信息。保存后可在模型目录中同步模型。"}
              </DialogDescription>
            </DialogHeader>

            {routeDraft.authMode === "officialAccount" ? (
              <div className="official-route-editor">
                {officialDialogScope !== "models" && (
                  <>
                    <div className="route-editor-row route-editor-row-names">
                      <label className="route-field">
                        <span>短名称 {REQUIRED_FIELD_MARKER}</span>
                        <Input
                          id="official-route-short-name-input"
                          aria-label="短名称"
                          required
                          aria-required="true"
                          error={Boolean(
                            officialRouteDraftErrors?.shortName &&
                            (routeValidationAttempted ||
                              (officialRouteDraft?.routeShortName.length ?? 0) > 0),
                          )}
                          aria-errormessage={
                            officialRouteDraftErrors?.shortName &&
                            (routeValidationAttempted ||
                              (officialRouteDraft?.routeShortName.length ?? 0) > 0)
                              ? "official-route-short-name-error"
                              : undefined
                          }
                          value={officialRouteDraft?.routeShortName ?? ""}
                          disabled={isBusy || !draftOfficialAccount}
                          placeholder="如：官1、主"
                          maxLength={MAX_ROUTE_SHORT_NAME_CHARACTERS}
                          onChange={(event) =>
                            updateOfficialRouteDraft({ routeShortName: event.target.value })}
                        />
                        {officialRouteDraftErrors?.shortName &&
                        (routeValidationAttempted ||
                          (officialRouteDraft?.routeShortName.length ?? 0) > 0) ? (
                          <small
                            id="official-route-short-name-error"
                            className="text-[var(--codey-red,#d70015)]"
                            role="alert"
                          >
                            {officialRouteDraftErrors.shortName}
                          </small>
                        ) : null}
                      </label>
                      <label className="route-field">
                        <span>线路名（可选）</span>
                        <Input
                          id="official-route-name-input"
                          aria-label="线路名"
                          maxLength={MAX_ROUTE_NAME_CHARACTERS}
                          aria-invalid={Boolean(
                            officialRouteDraftErrors?.routeName &&
                            (routeValidationAttempted ||
                              (officialRouteDraft?.routeName.length ?? 0) > 0),
                          )}
                          aria-describedby={
                            officialRouteDraftErrors?.routeName &&
                            (routeValidationAttempted ||
                              (officialRouteDraft?.routeName.length ?? 0) > 0)
                              ? "official-route-name-error"
                              : undefined
                          }
                          value={officialRouteDraft?.routeName ?? ""}
                          disabled={isBusy || !draftOfficialAccount}
                          placeholder="留空仅显示短名称"
                          onChange={(event) =>
                            updateOfficialRouteDraft({ routeName: event.target.value })}
                        />
                        {officialRouteDraftErrors?.routeName &&
                        (routeValidationAttempted ||
                          (officialRouteDraft?.routeName.length ?? 0) > 0) ? (
                          <small
                            id="official-route-name-error"
                            className="text-[var(--codey-red,#d70015)]"
                            role="alert"
                          >
                            {officialRouteDraftErrors.routeName}
                          </small>
                        ) : !draftOfficialAccount ? (
                          <small className="route-field-hint">
                            未找到该线路对应的官方账号记录。
                          </small>
                        ) : null}
                      </label>
                    </div>

                    <label className="route-field">
                      <span>最高并发数</span>
                      <Input
                        id="official-route-max-concurrency-input"
                        aria-label="最高并发数"
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        value={officialRouteDraft?.maxConcurrency ?? "0"}
                        disabled={isBusy || !draftOfficialAccount}
                        aria-invalid={Boolean(officialRouteDraftErrors?.maxConcurrency)}
                        aria-describedby={officialRouteDraftErrors?.maxConcurrency
                          ? "official-route-max-concurrency-error official-route-max-concurrency-hint"
                          : "official-route-max-concurrency-hint"}
                        onChange={(event) => updateOfficialRouteDraft({ maxConcurrency: event.target.value })}
                      />
                      {officialRouteDraftErrors?.maxConcurrency ? (
                        <small id="official-route-max-concurrency-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                          {officialRouteDraftErrors.maxConcurrency}
                        </small>
                      ) : null}
                      <small id="official-route-max-concurrency-hint" className="route-field-hint">
                        0 表示不限制；达到上限后等待。降低上限不影响正在执行的请求。
                      </small>
                    </label>
                    <label className="route-field">
                      <span>网关地址（可选）</span>
                      <Input
                        id="official-route-base-url-input"
                        aria-label="网关地址（可选）"
                        aria-invalid={Boolean(officialRouteDraftErrors?.baseUrl)}
                        aria-describedby={
                          officialRouteDraftErrors?.baseUrl
                            ? "official-route-base-url-error"
                            : undefined
                        }
                        value={officialRouteDraft?.baseUrl ?? ""}
                        disabled={isBusy || !draftOfficialAccount}
                        placeholder="留空使用官方默认网关"
                        onChange={(event) =>
                          updateOfficialRouteDraft({ baseUrl: event.target.value })}
                      />
                      {officialRouteDraftErrors?.baseUrl ? (
                        <small
                          id="official-route-base-url-error"
                          className="text-[var(--codey-red,#d70015)]"
                          role="alert"
                        >
                          {officialRouteDraftErrors.baseUrl}
                        </small>
                      ) : (
                        <small className="route-field-hint">
                          默认 https://chatgpt.com/backend-api/codex
                        </small>
                      )}
                    </label>

                    <label className="route-field">
                      <span className="route-option-title-group">
                        <span>上游代理（可选）</span>
                        <Tooltip content={UPSTREAM_PROXY_TOOLTIP_CONTENT} asChild>
                          <span
                            className="route-option-info-trigger"
                            tabIndex={0}
                            aria-label="上游代理格式与提示"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                            }}
                          >
                            <IconHelpCircle size={13} aria-hidden="true" />
                          </span>
                        </Tooltip>
                      </span>
                      <Input
                        id="official-route-proxy-input"
                        aria-label="上游代理（可选）"
                        aria-invalid={Boolean(officialRouteDraftErrors?.upstreamProxy)}
                        aria-describedby={
                          officialRouteDraftErrors?.upstreamProxy
                            ? "official-route-proxy-error"
                            : undefined
                        }
                        value={officialRouteDraft?.upstreamProxy ?? routeDraft.upstreamProxy ?? ""}
                        disabled={isBusy}
                        placeholder="留空使用系统代理"
                        onChange={(event) =>
                          updateOfficialRouteDraft({ upstreamProxy: event.target.value })}
                      />
                      {officialRouteDraftErrors?.upstreamProxy ? (
                        <small id="official-route-proxy-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                          {officialRouteDraftErrors.upstreamProxy}
                        </small>
                      ) : null}
                    </label>
                  </>
                )}

                {officialDialogScope !== "settings" && (
                  <>
                    <div className="official-model-editor">
                      <div className="official-model-editor-heading">
                        <span>
                          <strong>支持的模型</strong>
                          <small>已启用 {officialModelDraft.length} 个，至少保留一个。</small>
                        </span>
                        <Badge variant="secondary">
                          {officialModelDraft.length} / {officialCatalog.length}
                        </Badge>
                      </div>
                      <div className="official-model-options">
                        {officialCatalog.map((model) => {
                          const checked = officialModelDraftKeys.has(modelKey(model));
                          return (
                            <div className="official-model-option" style={{ flexWrap: "wrap" }} key={model}>
                              <Checkbox
                                checked={checked}
                                disabled={isBusy || (checked && officialModelDraft.length <= 1)}
                                onCheckedChange={(nextChecked) => {
                                  setOfficialModelDraft((current) =>
                                    nextChecked === true
                                      ? uniqueModelIds([...current, model])
                                      : current.filter(
                                          (candidate) => !modelIdsEqual(candidate, model),
                                        ),
                                  );
                                }}
                                aria-label={`${checked ? "停用" : "启用"}官方模型 ${model}`}
                              />
                              <span>
                                <strong>
                                  {officialDisplayNames.get(modelKey(model)) || model}
                                </strong>
                                <small>{model}</small>
                              </span>
                              {!routeConfigReadOnly && (
                                <ModelSettingsFields
                                  model={model}
                                  disabled={isBusy}
                                  policy={officialContexts.get(modelKey(model))}
                                  onChange={(policy) => {
                                    setOfficialModelContextDraft((current) => {
                                      const next = Object.fromEntries(
                                        Object.entries(current).filter(
                                          ([candidate]) => !modelIdsEqual(candidate, model),
                                        ),
                                      );
                                      return policy ? { ...next, [model]: policy } : next;
                                    });
                                  }}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="route-editor-form">
                {isNewRouteDraft && routeImportOpen && (
                  <div className="route-import-panel">
                    <label className="route-field">
                      <span>快捷导入连接信息</span>
                      <TextArea
                        aria-label="快捷导入连接信息"
                        aria-invalid={Boolean(routeImportError)}
                        aria-describedby={
                          routeImportError ? "route-import-error" : "route-import-hint"
                        }
                        value={routeImportText}
                        disabled={isBusy}
                        rows={2}
                        autoFocus
                        className="route-import-input font-mono text-xs"
                        placeholder="New API JSON 或 Sub2API 的 ccswitch://v1/import?... 链接"
                        onChange={(event) => handleRouteImportTextChange(event.target.value)}
                      />
                      {routeImportError ? (
                        <small
                          id="route-import-error"
                          className="text-[var(--codey-red,#d70015)]"
                          role="alert"
                        >
                          {routeImportError}
                        </small>
                      ) : (
                        <small id="route-import-hint" className="route-field-hint">
                          粘贴 New API JSON 或 Sub2API 的 CC Switch 导入链接，自动填入 URL 与 Key
                        </small>
                      )}
                    </label>
                  </div>
                )}
                {isNewRouteDraft && routeImportApplied && (
                  <div className="route-import-status" role="status">
                    <Check size={13} aria-hidden="true" />
                    <span>已从连接信息填入 URL 与 Key，确认短名称后保存</span>
                  </div>
                )}
                <div className="route-editor-row route-editor-row-names">
                  <label className="route-field">
                    <span>短名称 {REQUIRED_FIELD_MARKER}</span>
                    <Input
                      id="route-short-name-input"
                      aria-label="短名称"
                      required
                      aria-required="true"
                      error={Boolean(
                        routeDraftErrors?.shortName &&
                        (routeValidationAttempted || routeDraft.shortName.length > 0),
                      )}
                      aria-errormessage={
                        routeDraftErrors?.shortName &&
                        (routeValidationAttempted || routeDraft.shortName.length > 0)
                          ? "route-short-name-error"
                          : undefined
                      }
                      value={routeDraft.shortName}
                      disabled={isBusy}
                      placeholder="如：主、备"
                      maxLength={MAX_ROUTE_SHORT_NAME_CHARACTERS}
                      onChange={(event) =>
                        updateRouteDraft({ shortName: event.target.value })}
                    />
                    {routeDraftErrors?.shortName &&
                    (routeValidationAttempted || routeDraft.shortName.length > 0) ? (
                      <small
                        id="route-short-name-error"
                        className="text-[var(--codey-red,#d70015)]"
                        role="alert"
                      >
                        {routeDraftErrors.shortName}
                      </small>
                    ) : null}
                  </label>
                  <label className="route-field">
                    <span>线路名（可选）</span>
                    <Input
                      id="route-name-input"
                      aria-label="线路名"
                      maxLength={MAX_ROUTE_NAME_CHARACTERS}
                      aria-invalid={Boolean(
                        routeDraftErrors?.name &&
                        (routeValidationAttempted || routeDraft.name.length > 0),
                      )}
                      aria-describedby={
                        routeDraftErrors?.name &&
                        (routeValidationAttempted || routeDraft.name.length > 0)
                          ? "route-name-error"
                          : undefined
                      }
                      value={routeDraft.name}
                      disabled={isBusy}
                      placeholder="留空仅显示短名称"
                      onChange={(event) => updateRouteDraft({ name: event.target.value })}
                    />
                    {routeDraftErrors?.name &&
                    (routeValidationAttempted || routeDraft.name.length > 0) ? (
                      <small id="route-name-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                        {routeDraftErrors.name}
                      </small>
                    ) : null}
                  </label>
                </div>

                <div className="route-field">
                  <span id="route-protocol-label">上游协议 {REQUIRED_FIELD_MARKER}</span>
                  <Select
                    aria-label="上游协议"
                    aria-labelledby="route-protocol-label"
                    aria-required={true}
                    value={routeDraft.upstreamProtocol}
                    disabled={isBusy}
                    onChange={(value) => {
                      if (value == null) return;
                      const upstreamProtocol = value as Profile["upstreamProtocol"];
                      updateRouteDraft({
                        upstreamProtocol,
                        supportsRemoteCompaction:
                          upstreamProtocol === "openaiResponses"
                            ? Boolean(routeDraft.supportsRemoteCompaction)
                            : false,
                        supportsWebsockets:
                          upstreamProtocol === "openaiResponses"
                            ? Boolean(routeDraft.supportsWebsockets)
                            : false,
                        supportsNativeWebSearch:
                          upstreamProtocol === "openaiResponses"
                            ? Boolean(routeDraft.supportsNativeWebSearch)
                            : false,
                      });
                    }}
                    optionList={routeProtocolOptions}
                  />
                </div>


                {routeDraft.upstreamProtocol === "openaiResponses" && (
                  <div className="route-field route-editor-span-all">
                    <div className="route-protocol-section-header">
                      <span className="route-protocol-section-title">
                        <IconAdjustmentsHorizontal size={14} className="text-muted" aria-hidden="true" />
                        协议特性（OpenAI Responses）
                      </span>
                      <span className="route-protocol-section-badge">按需扩展</span>
                    </div>
                    <div className="route-protocol-options">
                      {/* 第一行：原生远程压缩（独立占行，支持展开子面板） */}
                      <div
                        className="route-option-item route-option-item-full"
                        data-active={Boolean(routeDraft.supportsRemoteCompaction)}
                      >
                        <div className="route-option-header">
                          <div className="route-option-title-group">
                            <span className="route-option-icon" aria-hidden="true">
                              <IconArchive size={14} />
                            </span>
                            <strong className="route-option-title">原生远程压缩</strong>
                            <Tooltip content="仅在上游明确支持时开启，并选择服务商支持的压缩接口；未声明原生支持的线路由网关按等价方式压缩。" asChild>
                              <span className="route-option-info-trigger" tabIndex={0} aria-label="原生远程压缩详细说明">
                                <IconInfoCircle size={13} aria-hidden="true" />
                              </span>
                            </Tooltip>
                          </div>
                          <Switch
                            size="sm"
                            checked={Boolean(routeDraft.supportsRemoteCompaction)}
                            disabled={isBusy}
                            onCheckedChange={(checked) =>
                              updateRouteDraft({ supportsRemoteCompaction: checked })}
                            aria-label="原生远程压缩"
                          />
                        </div>
                        <p className="route-field-hint">
                          声明该线路是否原生支持远程压缩；未声明的线路由网关按等价方式压缩
                        </p>
                        {routeDraft.supportsRemoteCompaction && (
                          <div className="route-option-subpanel">
                            <div className="route-option-subpanel-title-row">
                              <span id="route-compaction-protocol-label" className="route-option-subpanel-label">
                                压缩接口
                              </span>
                              <span className="route-option-subpanel-badge">
                                {routeDraft.remoteCompactionProtocol === "compactEndpoint"
                                  ? "兼容接口"
                                  : "原生默认"}
                              </span>
                            </div>
                            <Select
                              aria-labelledby="route-compaction-protocol-label"
                              value={routeDraft.remoteCompactionProtocol ?? "responses"}
                              disabled={isBusy}
                              onChange={(value) => {
                                if (value === "responses" || value === "compactEndpoint") {
                                  updateRouteDraft({ remoteCompactionProtocol: value });
                                }
                              }}
                              optionList={[
                                { label: "原生 Responses（默认）", value: "responses" },
                                { label: "独立压缩接口（兼容）", value: "compactEndpoint" },
                              ]}
                            />
                            <p className="route-option-subpanel-hint">
                              {routeDraft.remoteCompactionProtocol === "compactEndpoint"
                                ? "将新式压缩请求转换到 /responses/compact；上游须返回加密压缩结果。接口选择保存后生效。"
                                : "按 Codex 原始压缩协议发送；若服务商仅支持 /responses/compact，请选择兼容接口。"}
                            </p>
                          </div>
                        )}
                      </div>

                      {/* 第二行：并排两个轻量开关（WebSocket + 原生网页搜索） */}
                      <div className="route-option-grid-row">
                        <div
                          className="route-option-item route-option-col"
                          data-active={Boolean(routeDraft.supportsWebsockets)}
                        >
                          <div className="route-option-header">
                            <div className="route-option-title-group">
                              <span className="route-option-icon" aria-hidden="true">
                                <IconBolt size={14} />
                              </span>
                              <strong className="route-option-title">WebSocket</strong>
                              <Tooltip content="优先尝试复用长连接；使用代理或连接失败时转为流式 HTTP。能力变更需重启 Codex，实际速度取决于上游和网络。" asChild>
                                <span className="route-option-info-trigger" tabIndex={0} aria-label="WebSocket 详细说明">
                                  <IconInfoCircle size={13} aria-hidden="true" />
                                </span>
                              </Tooltip>
                            </div>
                            <Switch
                              size="sm"
                              checked={Boolean(routeDraft.supportsWebsockets)}
                              disabled={isBusy}
                              onCheckedChange={(checked) =>
                                updateRouteDraft({ supportsWebsockets: checked })}
                              aria-label="WebSocket"
                            />
                          </div>
                          <p className="route-field-hint">
                            优先长连接，失败转流式 HTTP
                          </p>
                        </div>

                        <div
                          className="route-option-item route-option-col"
                          data-active={Boolean(routeDraft.supportsNativeWebSearch)}
                        >
                          <div className="route-option-header">
                            <div className="route-option-title-group">
                              <span className="route-option-icon" aria-hidden="true">
                                <IconWorld size={14} />
                              </span>
                              <strong className="route-option-title">原生网页搜索</strong>
                              <Tooltip content="仅在上游和所选模型都明确支持时开启。" asChild>
                                <span className="route-option-info-trigger" tabIndex={0} aria-label="原生网页搜索详细说明">
                                  <IconInfoCircle size={13} aria-hidden="true" />
                                </span>
                              </Tooltip>
                            </div>
                            <Switch
                              size="sm"
                              checked={Boolean(routeDraft.supportsNativeWebSearch)}
                              disabled={isBusy}
                              onCheckedChange={(checked) =>
                                updateRouteDraft({ supportsNativeWebSearch: checked })}
                              aria-label="原生网页搜索"
                            />
                          </div>
                          <p className="route-field-hint">
                            仅在上游与模型支持时开启
                          </p>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <label className="route-field">
                  <span>URL {REQUIRED_FIELD_MARKER}</span>
                  <Input
                    id="route-url-input"
                    aria-label="URL"
                    required
                    aria-required="true"
                    aria-invalid={Boolean(
                      routeDraftErrors?.baseUrl &&
                      (routeValidationAttempted || routeDraft.baseUrl.trim()),
                    )}
                    aria-describedby={
                      routeDraftErrors?.baseUrl &&
                      (routeValidationAttempted || routeDraft.baseUrl.trim())
                        ? "route-url-error"
                        : undefined
                    }
                    value={routeDraft.baseUrl}
                    disabled={isBusy}
                    placeholder={
                      routeDraft.upstreamProtocol === "anthropicMessages"
                        ? "https://api.anthropic.com"
                        : "https://api.example.com/v1"
                    }
                    onChange={(event) => updateRouteDraft({ baseUrl: event.target.value })}
                  />
                  {routeDraftErrors?.baseUrl &&
                  (routeValidationAttempted || routeDraft.baseUrl.trim()) ? (
                    <small id="route-url-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                      {routeDraftErrors.baseUrl}
                    </small>
                  ) : null}
                </label>

                <label className="route-field">
                  <span>Key {REQUIRED_FIELD_MARKER}</span>
                  <PasswordInput
                    id="route-key-input"
                    aria-label="Key"
                    required={!routeDraft.apiKeyConfigured}
                    aria-required={!routeDraft.apiKeyConfigured}
                    aria-invalid={Boolean(
                      routeValidationAttempted && routeDraftErrors?.apiKey,
                    )}
                    aria-describedby={
                      routeValidationAttempted && routeDraftErrors?.apiKey
                        ? "route-key-error"
                        : undefined
                    }
                    autoComplete="new-password"
                    visibility={routeApiKeyVisible}
                    onVisibilityChange={toggleRouteApiKeyVisibility}
                    value={routeDraft.apiKey}
                    disabled={isBusy}
                    placeholder={
                      routeDraft.apiKeyConfigured
                        ? "已保存（输入新 Key 替换）"
                        : routeDraft.upstreamProtocol === "anthropicMessages"
                          ? "sk-ant-..."
                          : "sk-..."
                    }
                    onChange={(event) => {
                      updateRouteDraft({ apiKey: event.target.value });
                    }}
                  />
                  {routeValidationAttempted && routeDraftErrors?.apiKey ? (
                    <small id="route-key-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                      {routeDraftErrors.apiKey}
                    </small>
                  ) : null}
                </label>

                <label className="route-field">
                  <span className="route-option-title-group">
                    <span>上游代理（可选）</span>
                    <Tooltip content={UPSTREAM_PROXY_TOOLTIP_CONTENT} asChild>
                      <span
                        className="route-option-info-trigger"
                        tabIndex={0}
                        aria-label="上游代理格式与提示"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                      >
                        <IconHelpCircle size={13} aria-hidden="true" />
                      </span>
                    </Tooltip>
                  </span>
                  <Input
                    id="route-proxy-input"
                    aria-label="上游代理（可选）"
                    aria-invalid={Boolean(
                      routeDraftErrors?.upstreamProxy &&
                      (routeValidationAttempted || (routeDraft.upstreamProxy || "").trim()),
                    )}
                    aria-describedby={
                      routeDraftErrors?.upstreamProxy &&
                      (routeValidationAttempted || (routeDraft.upstreamProxy || "").trim())
                        ? "route-proxy-error"
                        : undefined
                    }
                    value={routeDraft.upstreamProxy || ""}
                    disabled={isBusy}
                    placeholder="留空使用系统代理"
                    onChange={(event) =>
                      updateRouteDraft({ upstreamProxy: event.target.value })}
                  />
                  {routeDraftErrors?.upstreamProxy &&
                  (routeValidationAttempted || (routeDraft.upstreamProxy || "").trim()) ? (
                    <small id="route-proxy-error" className="text-[var(--codey-red,#d70015)]" role="alert">
                      {routeDraftErrors.upstreamProxy}
                    </small>
                  ) : null}
                </label>
              </div>
            )}

            {headerError && <small className="text-[var(--codey-red,#d70015)]" role="alert">{headerError}；请先在线路的请求头编辑器中修正。</small>}
            <DialogFooter className="route-editor-footer">
              <Button
                variant="outline"
                disabled={isBusy}
                onClick={() => {
                  setRouteDialogOpen(false);
                  setRouteDraft(null);
                  setOfficialRouteDraft(null);
                  setOfficialDialogScope(null);
                  setRouteValidationAttempted(false);
                  setRouteApiKeyVisible(false);
                  resetRouteImport();
                }}
              >
                取消
              </Button>
              <Button
                disabled={isBusy || (
                  routeDraft.authMode === "officialAccount"
                    ? officialDialogScope === "models" && officialModelDraft.length === 0
                    : routeValidationAttempted && routeDraftHasErrors
                )}
                onClick={() => void saveRouteDraft()}
              >
                <Check aria-hidden="true" />
                {routeDraft.authMode === "officialAccount" && officialDialogScope === "models"
                  ? "保存模型"
                  : "保存线路"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      <Dialog open={headerDialogProfile !== null} onOpenChange={(open) => { if (!open && !isBusy) setHeaderDialogProfile(null); }}>
        {headerDialogProfile && (
          <DialogContent className="route-editor-dialog" container={popupContainer ?? undefined}>
            <DialogHeader>
              <DialogTitle>编辑上游请求头</DialogTitle>
              <DialogDescription>{headerDialogProfile.name} 的 Codey → 上游请求头，使用 JSON 对象表示；null 或空字符串删除普通请求头，认证和协议必需请求头受保护。</DialogDescription>
            </DialogHeader>
            <label className="route-field mt-3">
              <span>请求头（JSON）</span>
              <TextArea
                aria-label="请求头（JSON）"
                aria-invalid={Boolean(headerError)}
                aria-describedby={headerError ? "request-headers-error" : undefined}
                error={Boolean(headerError)}
                value={routeHeadersText}
                disabled={isBusy}
                rows={10}
                spellCheck={false}
                className="min-h-48 resize-y font-mono text-xs leading-relaxed"
                onChange={(event) => { setRouteHeadersText(event.target.value); setHeaderError(""); }}
                placeholder={'{"X-Custom-Header": "value"}'}
              />
              {headerError && <small id="request-headers-error" className="text-[var(--codey-red,#d70015)]" role="alert">{headerError}</small>}
            </label>
            <DialogFooter className="route-editor-footer">
              <Button variant="outline" disabled={isBusy} onClick={() => setHeaderDialogProfile(null)}>取消</Button>
              <Button disabled={isBusy} onClick={() => void saveHeaders()}><Check aria-hidden="true" />保存请求头</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}

export const ModelSection = memo(ModelSectionComponent, (prev, next) => {
  if (prev.active === false && next.active === false) return true;
  if (prev.active !== next.active) return false;
  return (
    prev.config === next.config &&
    prev.remoteCompaction === next.remoteCompaction &&
    prev.currentProvider === next.currentProvider &&
    prev.officialAccountAvailable === next.officialAccountAvailable &&
    prev.popupContainer === next.popupContainer &&
    prev.modelState === next.modelState &&
    prev.dirty === next.dirty &&
    prev.canSyncCurrentProvider === next.canSyncCurrentProvider &&
    prev.isBusy === next.isBusy &&
    prev.busy === next.busy &&
    prev.showAccountUsageInHeader === next.showAccountUsageInHeader &&
    prev.subagentModelOptions === next.subagentModelOptions &&
    prev.onToggleLocalRouter === next.onToggleLocalRouter &&
    prev.onToggleRouteRequestLog === next.onToggleRouteRequestLog &&
    prev.onOpenUsageAnalysis === next.onOpenUsageAnalysis &&
    prev.onSaveRoute === next.onSaveRoute &&
    prev.onSetRouteEnabled === next.onSetRouteEnabled &&
    prev.onReorderRoute === next.onReorderRoute &&
    prev.onReorderRouteModels === next.onReorderRouteModels &&
    prev.onDeleteRoute === next.onDeleteRoute &&
    prev.onFetchRouteModels === next.onFetchRouteModels &&
    prev.onOfficialAccountsChanged === next.onOfficialAccountsChanged &&
    prev.onNotice === next.onNotice &&
    prev.onSaveOfficialRouteSettings === next.onSaveOfficialRouteSettings &&
    prev.onSetDefaultModel === next.onSetDefaultModel &&
    prev.onConfigChange === next.onConfigChange &&
    prev.onRequestConfirmation === next.onRequestConfirmation
  );
});
