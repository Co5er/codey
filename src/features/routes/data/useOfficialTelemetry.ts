import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { invoke } from "../../../api";
import { errorText } from "../../../appUtils";
import type { OfficialAccount, OfficialAccountsResult } from "../../../App.types";
import {
  groupCooldownsByAccount,
  isAccountFailoverEnabled,
  normalizeDisabledAccountIds,
  normalizeFailoverMode,
} from "../../../officialAccountCooldown";
import type {
  OfficialAccountCooldownSnapshot,
  OfficialAccountFailoverMode,
} from "../../../officialAccountCooldown";
import {
  emptyWindowUsage,
  quotaWindowRange,
  recordingIncomplete,
  summarizeWindowUsage,
  windowUsageKey,
} from "../../../officialAccountWindowUsage";
import type { NativeOverview, PriceSync, QuotaUsageResult } from "../../../officialAccountWindowUsage";
import { useOfficialAccounts } from "../../../useOfficialAccounts";
import { formatSubscriptionRenewal, normalizePlan, type Subscription } from "../model/formatters";
import type { AccountUsageSnapshot, CooldownState, WindowUsageState } from "../model/types";

type SubscriptionCacheEntry = { key: string; until: number; result: Subscription };
type Notice = { tone: "success" | "info" | "error"; text: string };

// 账号较多时连续额度查询容易触发官方风控，逐条读取之间留出间隔。
const USAGE_QUERY_STAGGER_MS = 200;
const SUBSCRIPTION_CACHE_MS = 15 * 60_000;
const SUBSCRIPTION_RETRY_MS = 60_000;
const WINDOW_USAGE_TTL_MS = 15_000;
const WINDOW_USAGE_CACHE_LIMIT = 128;
const COOLDOWN_POLL_INTERVAL_MS = 30_000;

const INITIAL_COOLDOWN_STATE: CooldownState = {
  mode: "off",
  cooldowns: [],
  recentlyCleared: [],
  disabledAccountIds: [],
  syncedNowSeconds: 0,
  syncedAtMs: 0,
};
const LOADING_WINDOW = { status: "loading" } as const;
const EMPTY_WINDOW = { status: "ok", summary: emptyWindowUsage(), incomplete: false } as const;
const SQLITE_UNAVAILABLE = { status: "unavailable", message: "请求日志未使用 SQLite 记录，无法按窗口统计用量" } as const;

type WindowRange = { fromUnixMs: number; toUnixMs: number };
type WindowQueryPass = { sqlite?: boolean; unavailableUntil?: number; probe?: Promise<WindowUsageState> };
type WindowUpdate = readonly [string, WindowUsageState | undefined];

// 设置弹窗关闭后可以卸载整个页面。短期结果和在途查询按窗口起点跨挂载复用。
const windowCache = new Map<string, { accountId: string; value: WindowUsageState; expires: number }>();
const inFlightWindows = new Map<string, { accountId: string; promise: Promise<WindowUsageState> }>();

function invalidateWindowUsage(accountId?: string) {
  for (const entries of [windowCache, inFlightWindows]) {
    for (const [key, entry] of entries) {
      if (accountId === undefined || entry.accountId === accountId) entries.delete(key);
    }
  }
}

function cachedWindow(key: string, now: number) {
  const hit = windowCache.get(key);
  return hit && hit.expires > now ? hit.value : undefined;
}

function fetchWindow(accountId: string, key: string, range: WindowRange) {
  const pending = inFlightWindows.get(key);
  if (pending) return pending.promise;
  const promise: Promise<WindowUsageState> = invoke<QuotaUsageResult>("query_route_request_log_quota_usage", {
    officialAccountId: accountId, ...range,
  }).then((result): WindowUsageState => result.queryable ? {
    status: "ok",
    summary: summarizeWindowUsage(result.groups, range.toUnixMs),
    groups: result.groups, at: range.toUnixMs, nativeCalls: result.nativeCalls,
    incomplete: recordingIncomplete(result.recordingHealth) || !!result.nativePartial || !!result.reason,
  } : SQLITE_UNAVAILABLE).catch((error): WindowUsageState => ({
    status: "unavailable", message: errorText(error),
  })).then((value) => {
    // 手动刷新或账号变更可以替换尚未完成的请求，旧结果不能写回缓存。
    if (inFlightWindows.get(key)?.promise === promise) {
      inFlightWindows.delete(key);
      if (value.status === "ok") {
        windowCache.delete(key);
        windowCache.set(key, { accountId, value, expires: Date.now() + WINDOW_USAGE_TTL_MS });
        if (windowCache.size > WINDOW_USAGE_CACHE_LIMIT) windowCache.delete(windowCache.keys().next().value!);
      }
    }
    return value;
  });
  inFlightWindows.set(key, { accountId, promise });
  return promise;
}

async function queryWindow(pass: WindowQueryPass, accountId: string, key: string, range: WindowRange, isCancelled: () => boolean) {
  // 首个实际查询同时探测 SQLite。其余窗口只在探测期间等待，确认可用后可并行。
  while (pass.probe) await pass.probe;
  if (isCancelled()) return;
  const now = Date.now();
  if ((pass.unavailableUntil ?? 0) > now) return SQLITE_UNAVAILABLE;
  const cached = cachedWindow(key, now);
  if (cached) return cached;
  const request = fetchWindow(accountId, key, range);
  if (!pass.sqlite) pass.probe = request;
  const result = await request;
  if (pass.probe === request) pass.probe = undefined;
  if (!isCancelled()) {
    if (result === SQLITE_UNAVAILABLE) {
      pass.sqlite = false;
      pass.unavailableUntil = Date.now() + WINDOW_USAGE_TTL_MS;
    } else if (result.status === "ok" && (pass.unavailableUntil ?? 0) <= Date.now()) {
      pass.sqlite = true;
    }
  }
  return result;
}

function sameWindowUsage(left: WindowUsageState | undefined, right: WindowUsageState | undefined) {
  if (left === right) return true;
  if (left?.status === "unavailable" && right?.status === "unavailable") return left.message === right.message;
  return left?.status === "ok" && right?.status === "ok" && left.incomplete === right.incomplete
    && left.nativeCalls === right.nativeCalls && JSON.stringify(left.groups) === JSON.stringify(right.groups)
    && left.summary.calls === right.summary.calls && left.summary.tokens === right.summary.tokens
    && left.summary.costUsd === right.summary.costUsd && left.summary.unpricedCalls === right.summary.unpricedCalls
    && left.summary.missingUsageCalls === right.summary.missingUsageCalls;
}

function applyWindowUpdates(current: Record<string, WindowUsageState>, updates: Iterable<WindowUpdate>) {
  let next = current;
  for (const [key, value] of updates) {
    const previous = next[key];
    // 后台重读时保留上次成功值。
    if ((value === LOADING_WINDOW && previous?.status === "ok") || sameWindowUsage(previous, value)) continue;
    if (next === current) next = { ...current };
    if (value) next[key] = value;
    else delete next[key];
  }
  return next;
}

// 失效账号不再查询额度：直接显示本地失效原因，重新添加账号后才恢复查询。
function invalidUsageSnapshot(account: OfficialAccount): AccountUsageSnapshot {
  return {
    status: "error",
    reason: "official_account_invalid",
    message: account.invalidReason || "账号已失效，不再查询额度；重新添加该账号即可恢复",
  };
}

function usageListKey(accounts: OfficialAccount[] | null) {
  return accounts?.map((account) => `${account.id}:${account.invalid ? 1 : 0}`).join("\n") ?? "";
}

export type OfficialTelemetryOptions = {
  /** 「线路与模型」页是否正显示：关闭时不再读取官方额度、套餐与冷却。 */
  active: boolean;
  /** 控制台有其他操作进行中。 */
  isBusy: boolean;
  onAccountsChanged: (result: OfficialAccountsResult) => void;
  onNotice: (notice: Notice) => void;
};

/**
 * 页面级的官方账号遥测：账号列表、额度、窗口用量、冷却与计费表在这里统一读取，
 * 线路行、展开卡与覆盖矩阵共用同一份状态。请求按序号与账号去重，过期响应不会写回。
 */
export function useOfficialTelemetry({ active, isBusy, onAccountsChanged, onNotice }: OfficialTelemetryOptions) {
  const { accounts, loadError, applyResult, refresh, refreshRoutes } = useOfficialAccounts({ onAccountsChanged });
  /** 进行中的账号操作（登录、导入、切换默认、移除等），同一时间只允许一项。 */
  const [pending, setPending] = useState<string | null>(null);
  const [usages, setUsages] = useState<Record<string, AccountUsageSnapshot | null>>({});
  const [usagePending, setUsagePending] = useState<Record<string, symbol>>({});
  const [windowUsages, setWindowUsages] = useState<Record<string, WindowUsageState>>({});
  const [pricing, setPricing] = useState<PriceSync | null>(null);
  const [syncingPrices, setSyncingPrices] = useState(false);
  const [native, setNative] = useState<NativeOverview | null>(null);
  const priceRequest = useRef(0);
  const nativeRequest = useRef(0);
  const syncPrices = useCallback(async (force: boolean) => {
    const ticket = ++priceRequest.current;
    setSyncingPrices(true);
    try {
      const next = await invoke<PriceSync>("query_quota_pricing", { force });
      if (ticket === priceRequest.current) setPricing(next);
    } catch {
      if (ticket === priceRequest.current) setPricing((last) => ({ snapshot: last?.snapshot ?? null, stale: true }));
    } finally {
      if (ticket === priceRequest.current) setSyncingPrices(false);
    }
  }, []);
  const loadNative = useCallback(async () => {
    const ticket = ++nativeRequest.current;
    try {
      const result = await invoke<NativeOverview>("query_native_quota_usage");
      if (ticket === nativeRequest.current) setNative(result);
    } catch {
      if (ticket === nativeRequest.current) setNative({ groups: [], unassignedGroups: [], partial: true });
    }
  }, []);
  const pricedWindows = useMemo(() => {
    const table = pricing?.snapshot;
    if (!table) return windowUsages;
    const next = { ...windowUsages };
    for (const [key, entry] of Object.entries(next)) {
      if (entry.status === "ok" && entry.groups && entry.at) {
        next[key] = { ...entry, syncedAt: table.syncedAt, summary: summarizeWindowUsage(entry.groups, entry.at, table) };
      }
    }
    return next;
  }, [windowUsages, pricing]);
  const [cooldownState, setCooldownState] = useState<CooldownState>(INITIAL_COOLDOWN_STATE);
  const [cooldownModePending, setCooldownModePending] = useState(false);
  const [togglingFailoverId, setTogglingFailoverId] = useState<string | null>(null);
  const [clearingCooldownId, setClearingCooldownId] = useState<string | null>(null);

  const accountsRef = useRef<OfficialAccount[]>([]);
  accountsRef.current = accounts ?? [];
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const cooldownStateRef = useRef(cooldownState);
  cooldownStateRef.current = cooldownState;
  const cooldownQuerySeqRef = useRef(0);
  const cooldownMutationSeqRef = useRef(0);
  const cooldownMutationInFlightRef = useRef(0);
  const expiryRefetchQueuedRef = useRef(false);
  const windowPass = useRef<WindowQueryPass | null>(null);
  const subscriptions = useRef(new Map<string, SubscriptionCacheEntry>());
  const subscriptionQueue = useRef(Promise.resolve());
  const usageRequestsRef = useRef<Map<string, symbol> | null>(null);
  const usageRequests = usageRequestsRef.current ??= new Map<string, symbol>();

  const applyCooldownSnapshot = useCallback((snapshot: OfficialAccountCooldownSnapshot) => {
    const mode = normalizeFailoverMode(snapshot?.mode);
    const observing = mode !== "off";
    const syncedAtMs = Date.now();
    const syncedNowSeconds = typeof snapshot?.now === "number" && Number.isFinite(snapshot.now)
      ? Math.floor(snapshot.now)
      : Math.floor(syncedAtMs / 1000);
    const cooldowns = observing && Array.isArray(snapshot?.cooldowns) ? snapshot.cooldowns : [];
    const recentlyCleared = observing && Array.isArray(snapshot?.recentlyCleared) ? snapshot.recentlyCleared : [];
    const incomingDisabledIds = snapshot?.disabledAccountIds === undefined
      ? undefined
      : normalizeDisabledAccountIds(snapshot.disabledAccountIds);
    setCooldownState((current) => {
      const disabledAccountIds = incomingDisabledIds ?? current.disabledAccountIds;
      const sameDisabledIds =
        current.disabledAccountIds.length === disabledAccountIds.length
        && current.disabledAccountIds.every((id, index) => id === disabledAccountIds[index]);
      if (
        mode === "off"
        && current.mode === "off"
        && current.cooldowns.length === 0
        && current.recentlyCleared.length === 0
        && sameDisabledIds
      ) {
        return current;
      }
      return { mode, cooldowns, recentlyCleared, disabledAccountIds, syncedNowSeconds, syncedAtMs };
    });
  }, []);

  const fetchCooldowns = useCallback(async () => {
    if (!activeRef.current || cooldownMutationInFlightRef.current > 0) return;
    const querySeq = ++cooldownQuerySeqRef.current;
    const mutationSeq = cooldownMutationSeqRef.current;
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>("query_official_account_cooldowns");
      if (
        !mountedRef.current
        || !activeRef.current
        || querySeq !== cooldownQuerySeqRef.current
        || mutationSeq !== cooldownMutationSeqRef.current
      ) {
        return;
      }
      applyCooldownSnapshot(snapshot);
    } catch {
      // 冷却查询失败不影响账号与额度展示，等待下一轮刷新。
    }
  }, [applyCooldownSnapshot]);

  const handleCooldownExpired = useCallback(() => {
    if (expiryRefetchQueuedRef.current) return;
    expiryRefetchQueuedRef.current = true;
    void Promise.resolve().then(() => {
      expiryRefetchQueuedRef.current = false;
      void fetchCooldowns();
    });
  }, [fetchCooldowns]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (cancelled) return;
        void run();
      }, COOLDOWN_POLL_INTERVAL_MS);
    };
    const run = async () => {
      await fetchCooldowns();
      schedule();
    };
    void run();
    return () => {
      cancelled = true;
      cooldownQuerySeqRef.current += 1;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, fetchCooldowns]);

  // 额度窗口确定后，只读本地请求日志统计该账号窗口内的用量，不访问官方接口。
  const loadWindowUsage = useCallback(async (
    accountId: string,
    snapshot: AccountUsageSnapshot,
    pass: WindowQueryPass,
    isCancelled: () => boolean,
  ) => {
    const now = Date.now();
    const initial = new Map<string, WindowUsageState | undefined>();
    const queries: { key: string; cacheKey: string; range: WindowRange }[] = [];
    for (const window of [snapshot.primary, snapshot.secondary]) {
      if (!window) continue;
      const key = windowUsageKey(accountId, window.windowMinutes);
      const range = quotaWindowRange(window, now);
      if (!range || range === "empty") {
        initial.set(key, range === "empty" ? EMPTY_WINDOW : undefined);
      } else if ((pass.unavailableUntil ?? 0) > now) {
        initial.set(key, SQLITE_UNAVAILABLE);
      } else {
        const cacheKey = `${key}|${range.fromUnixMs}`;
        const cached = cachedWindow(cacheKey, now);
        initial.set(key, cached ?? LOADING_WINDOW);
        if (!cached) queries.push({ key, cacheKey, range });
      }
    }
    if (initial.size) setWindowUsages((current) => applyWindowUpdates(current, initial));
    if (!queries.length) return;
    const results = await Promise.all(queries.map(async ({ key, cacheKey, range }): Promise<WindowUpdate> =>
      [key, await queryWindow(pass, accountId, cacheKey, range, isCancelled)]));
    if (!isCancelled()) setWindowUsages((current) => applyWindowUpdates(current, results));
  }, []);

  const refreshUsage = useCallback(async (accountId: string, force: boolean, isCancelled: () => boolean = () => false) => {
    if (isCancelled()) return;
    if (force) {
      invalidateWindowUsage(accountId);
      windowPass.current = null;
      void loadNative();
    }
    const pass = windowPass.current ??= {};
    const request = Symbol();
    usageRequests.set(accountId, request);
    const superseded = () => isCancelled() || usageRequests.get(accountId) !== request;
    let windows: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    const setLoading = (loading: boolean) => {
      if (superseded()) return;
      setUsagePending((current) => {
        if (loading) return { ...current, [accountId]: request };
        if (current[accountId] !== request) return current;
        const next = { ...current };
        delete next[accountId];
        return next;
      });
    };
    setLoading(true);
    setUsages((current) => Object.prototype.hasOwnProperty.call(current, accountId) ? current : { ...current, [accountId]: null });
    try {
      const usage = await invoke<AccountUsageSnapshot>("query_official_account_usage", {
        accountId,
        forceRefresh: force,
      });
      if (superseded()) return;
      const known = accountsRef.current.find((account) => account.id === accountId);
      const plan = normalizePlan(usage.planType || known?.planType);
      const canQuery = active && known && !known.invalid && !usage.reason && plan && plan !== "free"
        && !formatSubscriptionRenewal(usage.subscriptionActiveUntil);
      const key = `${known?.addedAt}:${usage.authGeneration}:${plan}`;
      const cached = subscriptions.current.get(accountId);
      const snapshot = { ...usage };
      // 手动刷新可跳过成功缓存，失败后仍需等待短暂的重试间隔。
      if (canQuery && cached?.key === key && cached.until > Date.now() && (!force || cached.result.error)) {
        snapshot.subscription = cached.result;
      } else {
        subscriptions.current.delete(accountId);
        if (canQuery && (force || (usage.status === "ok" && !usage.stale))) {
          snapshot.subscription = "loading";
        }
      }
      setUsages((current) => ({ ...current, [accountId]: snapshot }));
      // 后端确认账号失效后重算线路：该行随即标红，失效账号的线路同时从配置里移除。
      // 只在状态发生变化时重算一次，已标记失效的账号再次返回失效原因不会重复触发。
      const becameInvalid =
        snapshot.reason === "official_account_invalid" && !known?.invalid;
      const recovered = Boolean(known?.invalid) && snapshot.status === "ok";
      if (becameInvalid || recovered) {
        invalidateWindowUsage(accountId);
        void refreshRoutes();
      }
      if (snapshot.status === "ok") {
        windows = loadWindowUsage(accountId, snapshot, pass, superseded);
        if (force && cooldownStateRef.current.mode !== "off") {
          void fetchCooldowns();
        }
      }
      if (snapshot.subscription !== "loading") return;

      // 等待其他账号的订阅时仍可手动刷新，只在当前账号实际查询时禁用按钮。
      const querySubscription = async () => {
        if (superseded()) return;
        if (!force) setLoading(true);
        let result: Subscription;
        try {
          result = await invoke<Subscription>("query_official_account_subscription", { accountId });
        } catch (error) {
          result = { subscriptionExpiresAt: null, error: errorText(error) };
        }
        if (superseded()) return;
        if (!force) setLoading(false);
        const expiresAt = result.subscriptionExpiresAt;
        const until = Date.now() + (result.error ? SUBSCRIPTION_RETRY_MS : SUBSCRIPTION_CACHE_MS);
        subscriptions.current.set(accountId, {
          key, result, until: expiresAt === null ? until : Math.min(until, expiresAt * 1000),
        });
        setUsages((current) => ({ ...current, [accountId]: { ...snapshot, subscription: result } }));
      };
      if (force) await querySubscription();
      else queued = subscriptionQueue.current = subscriptionQueue.current.then(querySubscription);
    } catch (error) {
      if (superseded()) return;
      setUsages((current) => ({ ...current, [accountId]: { status: "error", message: errorText(error) } }));
    } finally {
      const release = () => {
        if (usageRequests.get(accountId) === request) usageRequests.delete(accountId);
      };
      setLoading(false);
      if (windows || queued) void Promise.allSettled([windows, queued]).then(release);
      else release();
    }
  }, [active, fetchCooldowns, refreshRoutes, loadWindowUsage, loadNative, usageRequests]);

  /** 账号变更成功后接纳结果：作废受影响账号的窗口缓存，并补回被变更打断的额度读取。 */
  function applyAccountMutation(result: OfficialAccountsResult, accountId = result.accountId) {
    invalidateWindowUsage(accountId);
    const affected = new Set(accountId === undefined ? usageRequests.keys() : [accountId]);
    const previous = accountsRef.current;
    const next = result.accounts ?? previous;
    const oldDefault = previous.find((account) => account.isDefault);
    if (accountId && oldDefault && oldDefault.id !== accountId && next.some((account) => account.isDefault && account.id !== oldDefault.id)) {
      invalidateWindowUsage(oldDefault.id);
      affected.add(oldDefault.id);
    }
    applyResult(result);
    // 列表变化会由 effect 重启整轮；其余情况下只补回被变更打断的读取。
    const samePass = active && usageListKey(previous) === usageListKey(next);
    for (const id of affected) {
      if (usageRequests.delete(id) && samePass && next.some((account) => account.id === id && !account.invalid)) {
        if (windowPass.current?.probe) windowPass.current = null;
        void refreshUsage(id, false);
      }
    }
  }

  // 官方额度和套餐只在「线路与模型」页打开期间获取：每次打开都按当前账号列表重取一遍
  // （后端 60 秒缓存之外的请求会真的打到官方），页面关闭后不再后台轮询。查询跟随账号 id
  // 与失效状态，检测到失效后重读列表不会重启整轮查询。
  const accountListKey = useMemo(() => usageListKey(accounts), [accounts]);
  useEffect(() => {
    if (!active) return;
    void syncPrices(false);
    return () => { priceRequest.current++; };
  }, [active, syncPrices]);
  useEffect(() => {
    if (!active || accounts === null) return;
    void loadNative();
    return () => { nativeRequest.current++; };
  }, [active, accountListKey, accounts === null, loadNative]);
  useEffect(() => {
    if (!active) return;
    windowPass.current = null;
    const list = accountsRef.current;
    if (list.length === 0) return;
    let cancelled = false;
    void (async () => {
      // 逐个账号顺序读取额度，并在两次请求之间留出间隔，避免同时向官方接口发起多个请求。
      let queried = 0;
      for (const account of list) {
        if (cancelled) return;
        if (account.invalid) {
          // 失效账号不再查询额度，直接显示本地失效原因。
          setUsages((current) => ({ ...current, [account.id]: invalidUsageSnapshot(account) }));
          continue;
        }
        if (queried > 0) {
          await new Promise((resolve) => setTimeout(resolve, USAGE_QUERY_STAGGER_MS));
          if (cancelled) return;
        }
        queried += 1;
        await refreshUsage(account.id, false, () => cancelled);
      }
      if (!cancelled && queried > 0 && cooldownStateRef.current.mode !== "off") {
        void fetchCooldowns();
      }
    })();
    return () => {
      cancelled = true;
      usageRequests.clear();
      subscriptionQueue.current = Promise.resolve();
      setUsagePending((current) => (Object.keys(current).length === 0 ? current : {}));
    };
  }, [active, accountListKey, fetchCooldowns, refreshUsage, usageRequests]);

  const disabled = isBusy || pending !== null;
  const cooldownMutationBusy = cooldownModePending || togglingFailoverId !== null || clearingCooldownId !== null;

  async function setFailoverMode(nextMode: OfficialAccountFailoverMode) {
    if (disabled || cooldownMutationBusy || nextMode === cooldownStateRef.current.mode) return;
    const previousState = cooldownStateRef.current;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setCooldownModePending(true);
    setCooldownState((current) => ({
      ...current,
      mode: nextMode,
      ...(nextMode === "off" ? { cooldowns: [], recentlyCleared: [] } : {}),
    }));
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "set_official_account_failover_mode",
        { mode: nextMode },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        setCooldownState(previousState);
      }
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) setCooldownModePending(false);
    }
  }

  const setAccountFailoverEnabled = useCallback(async (accountId: string, enabled: boolean) => {
    if (disabled || cooldownMutationBusy) return;
    if (isAccountFailoverEnabled(accountId, cooldownStateRef.current.disabledAccountIds) === enabled) return;
    const previousState = cooldownStateRef.current;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setTogglingFailoverId(accountId);
    setCooldownState((current) => {
      const nextIds = new Set(current.disabledAccountIds);
      if (enabled) nextIds.delete(accountId);
      else nextIds.add(accountId);
      return { ...current, disabledAccountIds: [...nextIds].sort() };
    });
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "set_official_account_failover_enabled",
        { accountId, enabled },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        setCooldownState(previousState);
      }
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) {
        setTogglingFailoverId((current) => (current === accountId ? null : current));
      }
    }
  }, [applyCooldownSnapshot, cooldownMutationBusy, disabled, onNotice]);

  const clearCooldown = useCallback(async (accountId: string) => {
    if (disabled || cooldownMutationBusy) return;
    const mutationSeq = ++cooldownMutationSeqRef.current;
    cooldownQuerySeqRef.current += 1;
    cooldownMutationInFlightRef.current += 1;
    setClearingCooldownId(accountId);
    try {
      const snapshot = await invoke<OfficialAccountCooldownSnapshot>(
        "clear_official_account_cooldown",
        { accountId },
      );
      if (mountedRef.current && mutationSeq === cooldownMutationSeqRef.current) {
        applyCooldownSnapshot(snapshot);
      }
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      cooldownMutationInFlightRef.current = Math.max(0, cooldownMutationInFlightRef.current - 1);
      if (mountedRef.current) {
        setClearingCooldownId((current) => (current === accountId ? null : current));
      }
    }
  }, [applyCooldownSnapshot, cooldownMutationBusy, disabled, onNotice]);

  const cooldownGroups = useMemo(
    () => cooldownState.mode !== "off" ? groupCooldownsByAccount(cooldownState.cooldowns) : {},
    [cooldownState.cooldowns, cooldownState.mode],
  );
  const cooldownReferenceNow = cooldownState.syncedNowSeconds > 0
    ? cooldownState.syncedNowSeconds + Math.max(0, Math.floor((Date.now() - cooldownState.syncedAtMs) / 1000))
    : Math.floor(Date.now() / 1000);

  return {
    accounts,
    loadError,
    refreshAccounts: refresh,
    refreshRoutes,
    applyAccountMutation,
    pending,
    setPending,
    disabled,
    usages,
    usagePending,
    windowUsages: pricedWindows,
    refreshUsage,
    pricing,
    syncingPrices,
    syncPrices,
    native,
    cooldown: cooldownState,
    cooldownGroups,
    cooldownReferenceNow,
    cooldownMutationBusy,
    cooldownModePending,
    togglingFailoverId,
    clearingCooldownId,
    setFailoverMode,
    setAccountFailoverEnabled,
    clearCooldown,
    handleCooldownExpired,
  };
}

export type OfficialTelemetry = ReturnType<typeof useOfficialTelemetry>;
