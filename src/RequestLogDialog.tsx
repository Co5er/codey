import type React from "react";
import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Alert, Card, Chip, CloseButton, Pagination, Spinner, Table, Tabs } from "@heroui/react";
import {
  IconActivity,
  IconArchive,
  IconArrowDown,
  IconArrowUp,
  IconBolt,
  IconBulb,
  IconCheck,
  IconCircleCheck,
  IconCoins,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconCopy,
  IconCornerDownRight,
  IconDatabaseOff,
  IconLoader2,
  IconRefresh,
  IconSearch,
  IconServerBolt,
  IconTrash,
  IconX,
} from "@tabler/icons-react";

import type { Config, OfficialAccount, Profile } from "./App.types";
import { CodeyHttpError, invoke } from "./api";
import { listOfficialAccounts } from "./officialAccountsRequests";
import { FIRST_CONTENT_LIMITS_MS, TOTAL_DURATION_LIMITS_MS, latencyTone } from "./requestLogLatency";
import { loadRequestLogModels, type ModelPage } from "./requestLogModels";
import { errorText } from "./appUtils";
import { formatBytes, formatTimestamp } from "./formatters";
import { formatCompactUsageNumber } from "./usageFormatters";
import { modelIdsEqual } from "./modelIds";
import { displayRequestLogModelName, requestLogModelLabels, requestLogRowModelNames, type RequestLogModelLabels } from "./requestLogModelLabels";
import { formatRouteName } from "./routeShortNames";
import type { LogAnalytics } from "./usageAnalysis";
import { maskEmail } from "./sensitiveText";
import { RequestLogRouteDiagnostics, type RouteDiagnostics } from "./RequestLogRouteDiagnostics";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
  Select,
  Tooltip,
} from "./components/ui";

const fallbackReasonLabels: Record<string, string> = {
  websocket_not_supported: "当前线路不支持上游 WebSocket，使用 HTTP/SSE",
  websocket_history_requires_http: "当前续接历史需通过 HTTP/SSE 恢复",
  websocket_full_input_requested: "上游拒绝旧响应 ID，已通知 Codex 重发完整上下文",
  websocket_history_unavailable: "WebSocket 续接历史不可用，尝试通过 HTTP/SSE 恢复",
  websocket_backoff: "WebSocket 正在探测或等待重试，暂用 HTTP/SSE",
  websocket_endpoint_unsupported: "上游端点不支持 WebSocket，改用 HTTP/SSE",
  websocket_connect_failed: "WebSocket 握手失败，改用 HTTP/SSE",
  websocket_to_http_sse: "上游由 WebSocket 转为 HTTP/SSE，旧记录未区分具体原因",
};

type RouteRequestLogItem = RouteDiagnostics & {
  requestId: string;
  traceId: string;
  timestampUnixMs: number;
  provider?: string | null;
  providerName?: string | null;
  officialAccountId?: string | null;
  requestedModel: string;
  requestedServiceTier?: string | null;
  serviceTier?: string | null;
  model?: string | null;
  /// 上游响应里回报的实际使用模型，上游没有回报时为空。
  upstreamResponseModel?: string | null;
  reasoningEffort?: string | null;
  thinkingBudgetTokens?: number | null;
  ttftMs?: number | null;
  routerPreUpstreamMs?: number | null;
  upstreamFirstByteMs?: number | null;
  downstreamFirstContentMs?: number | null;
  upstreamHeaderMs?: number | null;
  totalDurationMs: number;
  outputTokensPerSecond?: number | null;
  queueDelayMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  reasoningOutputTokens?: number | null;
  totalTokens?: number | null;
  usageReported: boolean;
  usageUnavailableReason?: string | null;
  requestProtocol: string;
  upstreamTransport?: string | null;
  requestKind: string;
  status: string;
  statusCode?: number | null;
  upstreamStatusCode?: number | null;
  errorCode?: string | null;
  upstreamErrorSummary?: string | null;
  completionReason?: string | null;
  fallbackCount: number;
  fallbackReason?: string | null;
  upstreamAuthority?: string | null;
  upstreamRequestHeaders?: string | null;
  upstreamResponseHeaders?: string | null;
  upstreamRequestId?: string | null;
  upstreamProtocol?: string | null;
  protocolBridge?: string | null;
  requestInputState?: string | null;
  requestInputItems?: number | null;
  requestHasPreviousResponseId?: boolean | null;
  requestBytes?: number | null;
  upstreamInputState?: string | null;
  upstreamInputItems?: number | null;
  upstreamHasPreviousResponseId?: boolean | null;
  upstreamBytes?: number | null;
  firstByteSource?: string | null;
  codexSessionId?: string | null;
  codexSessionIsParent?: boolean | null;
  subagent: boolean;
};

type RouteRequestLogQueryPage = {
  status: "ok" | "unavailable";
  backend: "sqlite" | "ndjson";
  queryable: boolean;
  reason?: string;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  items: RouteRequestLogItem[];
  nextCursor: LogCursor | null;
  hasMore: boolean;
};

type LogCursor = { timestampUnixMs: number; requestId: string };

type ClearRouteRequestLogsResult = {
  status: "ok" | "failed";
  message?: string;
  removedFileCount: number;
  removedFiles: string[];
  recordingEnabled: boolean;
  recordingActive: boolean;
  recordingRestarted: boolean;
  error?: string;
  restartError?: string;
};

type ActionNotice = {
  tone: "success" | "error" | "readonly";
  text: string;
};

const READ_ONLY_CLEAR_NOTICE =
  "此页面使用只读访问，不能删除请求日志。请在 Codey 设置控制台的「存储清理」中清理；查询、筛选与详情不受影响。";

// 浏览器日志页拿到的是只读令牌，后端以 403 拒绝删除等写操作。
function isReadOnlyRejection(error: unknown) {
  return error instanceof CodeyHttpError &&
    (error.status === 403 || error.code === "request_log_read_only");
}

export type RequestLogCatalog = {
  officialAccountAvailable: boolean;
  profiles: Array<Pick<Profile, "id" | "name" | "shortName" | "sourceProviderId" | "officialAccount" | "officialAccountId">>;
  selectedModelsByProvider: Config["selectedModelsByProvider"];
  declaredOfficialModelsByProvider: Config["declaredOfficialModelsByProvider"];
  upstreamModelsByProvider: Config["upstreamModelsByProvider"];
  modelAliasHistory?: Config["modelAliasHistory"];
};

type RequestLogDialogProps = {
  catalog: RequestLogCatalog;
  container: HTMLElement | null;
  opened: boolean;
  standalone?: boolean;
};

// 分段筛选的状态选项：色点与列表里判定 pill 的语义一致，「全部」不带色点——它表示没有判定。
const statusSegmentOptions = [
  { label: "全部", value: "all", tone: "" },
  { label: "成功", value: "succeeded", tone: "is-success" },
  { label: "失败", value: "failed", tone: "is-danger" },
  { label: "未完成", value: "incomplete", tone: "is-muted" },
  { label: "中断", value: "cancelled", tone: "is-muted" },
];

const protocolOptions = [
  { label: "全部上游协议", value: "all" },
  { label: "HTTP", value: "http" },
  { label: "SSE", value: "http_sse" },
  { label: "WebSocket", value: "ws" },
];

const pageSizeOptions = [20, 50, 100];
const pageSizeSelectOptions = pageSizeOptions.map((size) => ({ label: `${size} 条 / 页`, value: size }));

const timeRangeOptions = [
  { label: "最近 24 小时", value: "24h" },
  { label: "最近 7 天", value: "7d" },
  { label: "最近 30 天", value: "30d" },
  { label: "自定义时间", value: "custom" },
];

const searchModeOptions = [
  { label: "关键词搜索", value: "contains" },
  { label: "精确请求 ID", value: "requestId" },
  { label: "精确会话 ID", value: "sessionId" },
];

const requestKindOptions = [
  { label: "全部请求类型", value: "all" },
  { label: "模型请求", value: "responses" },
  { label: "上下文压缩", value: "responses_compact" },
  { label: "新版上下文压缩", value: "responses_compact_v2" },
  { label: "图像生成", value: "images_generations" },
  { label: "模型列表", value: "models" },
  { label: "拒绝的请求", value: "http_rejected" },
];

const baseGroupByOptions = [
  { label: "按请求模型统计", value: "model" },
  { label: "按供应商统计", value: "provider" },
  { label: "按状态统计", value: "status" },
  { label: "按协议统计", value: "protocol" },
  { label: "按请求类型统计", value: "request_kind" },
  { label: "按会话统计", value: "session" },
];

const officialGroupByOptions = [
  baseGroupByOptions[0],
  baseGroupByOptions[1],
  { label: "按官方账号统计", value: "official_account" },
  ...baseGroupByOptions.slice(2),
];

type PaginationEntry = number | "ellipsis";
// 首页、末页与当前页前后各一页，其余以省略号折叠。
function paginationItems(current: number, total: number): PaginationEntry[] {
  const pages = new Set<number>([1, total, current - 1, current, current + 1].filter((page) => page >= 1 && page <= total));
  const sorted = Array.from(pages).sort((a, b) => a - b);
  const entries: PaginationEntry[] = [];
  sorted.forEach((page, index) => {
    if (index > 0 && page - sorted[index - 1] > 1) entries.push("ellipsis");
    entries.push(page);
  });
  return entries;
}

type RequestLogPaginationInput = {
  page: number;
  pageSize: number;
  loading: boolean;
  cursors: Record<number, LogCursor>;
  requestScopeKey: string;
  result: Pick<RouteRequestLogQueryPage, "status" | "queryable" | "total" | "items" | "hasMore"> | null;
  resultScopeKey: string | null;
  resultHasExactTotal: boolean;
  stats: Pick<LogAnalytics, "total"> | null;
  statsScopeKey: string | null;
  statsLoading: boolean;
  pageJumpInput: string;
};

function resolveRequestLogPagination({
  page,
  pageSize,
  loading,
  cursors,
  requestScopeKey,
  result,
  resultScopeKey,
  resultHasExactTotal,
  stats,
  statsScopeKey,
  statsLoading,
  pageJumpInput,
}: RequestLogPaginationInput) {
  const statsMatchesCurrentFilters = stats != null && statsScopeKey === requestScopeKey;
  const resultMatchesCurrentFilters = result != null && resultScopeKey === requestScopeKey;
  const exactResultTotal = resultMatchesCurrentFilters && resultHasExactTotal ? result.total : null;
  const knownTotal: number | null = (statsMatchesCurrentFilters ? stats.total : null) ?? exactResultTotal;
  const visibleCount = result?.items.length ?? 0;
  const firstVisible = visibleCount > 0 ? (page - 1) * pageSize + 1 : 0;
  const lastVisible = visibleCount > 0 ? firstVisible + visibleCount - 1 : 0;
  const genuinelyEmpty = !loading
    && resultMatchesCurrentFilters
    && result?.status === "ok"
    && result.queryable
    && visibleCount === 0
    && page === 1;
  const hasCursorNext = Boolean(resultMatchesCurrentFilters && result?.hasMore && cursors[page + 1]);

  if (knownTotal !== null) {
    const totalPages = Math.max(1, Math.ceil(knownTotal / pageSize));
    const jumpPage = Number(pageJumpInput);
    const validJumpPage = /^\d+$/.test(pageJumpInput)
      && Number.isSafeInteger(jumpPage)
      && jumpPage >= 1
      && jumpPage <= totalPages;
    return {
      knownTotal,
      genuinelyEmpty,
      totalPages,
      firstVisible,
      lastVisible,
      summaryText: `共 ${knownTotal.toLocaleString()} 条 · 当前显示 ${firstVisible.toLocaleString()}–${lastVisible.toLocaleString()} 条 · 第 ${page} / ${totalPages} 页`,
      canGoPrevious: !loading && page > 1,
      canGoNext: !loading && page < totalPages && Boolean(resultMatchesCurrentFilters && result?.hasMore),
      pageEntries: paginationItems(page, totalPages),
      canJumpToArbitraryPage: true,
      jumpPage,
      validJumpPage,
      canNavigateToPage: (nextPage: number) =>
        !loading && Number.isSafeInteger(nextPage) && nextPage >= 1 && nextPage <= totalPages,
    };
  }

  // 总数尚未完成统计或统计失败时：保留已知游标页翻页，禁用需要精确总页数与 OFFSET 的任意页跳转。
  const knownCursorPages = Object.keys(cursors)
    .map(Number)
    .filter((candidate) => Number.isSafeInteger(candidate) && candidate > 1 && Boolean(cursors[candidate]));
  const maxCursorPage = hasCursorNext
    ? Math.max(page + 1, ...knownCursorPages)
    : page;
  const reachablePages = paginationItems(page, maxCursorPage).filter(
    (entry): entry is number => typeof entry === "number" && (entry === 1 || entry === page || Boolean(cursors[entry])),
  );
  const pageEntries: PaginationEntry[] = [];
  reachablePages.forEach((entry, index) => {
    if (index > 0 && entry - reachablePages[index - 1] > 1) pageEntries.push("ellipsis");
    pageEntries.push(entry);
  });
  const totalStatusText = statsLoading ? "统计中…" : "总数暂不可用";
  const summaryText = genuinelyEmpty
    ? "共 0 条"
    : visibleCount > 0
      ? `当前显示 ${firstVisible.toLocaleString()}–${lastVisible.toLocaleString()} 条 · 第 ${page} 页 · ${totalStatusText}`
      : loading
        ? `第 ${page} 页 · ${statsLoading ? "统计中…" : "正在加载…"}`
        : `当前页暂无记录 · 第 ${page} 页 · ${totalStatusText}`;

  return {
    knownTotal: null,
    genuinelyEmpty,
    totalPages: null,
    firstVisible,
    lastVisible,
    summaryText,
    canGoPrevious: !loading && page > 1,
    canGoNext: !loading && hasCursorNext,
    pageEntries,
    canJumpToArbitraryPage: false,
    jumpPage: Number.NaN,
    validJumpPage: false,
    canNavigateToPage: (nextPage: number) => {
      if (loading || !Number.isSafeInteger(nextPage) || nextPage < 1) return false;
      if (nextPage === page || nextPage === 1) return true;
      if (nextPage === page - 1 && page > 1) return true;
      if (nextPage === page + 1 && hasCursorNext) return true;
      return nextPage <= maxCursorPage && Boolean(cursors[nextPage]);
    },
  };
}

// 列宽模板写在 .request-log-th-{id} 上（table-layout:fixed 取首行宽度）；
// chevron 是无标题的展开指示列。
const REQUEST_LOG_STREAM_COLUMNS = [
  { id: "time", title: "时间" },
  { id: "status", title: "状态" },
  { id: "provider", title: "供应商 / 上游" },
  { id: "protocol", title: "协议" },
  { id: "model", title: "模型" },
  { id: "effort", title: "思考强度" },
  { id: "latency", title: "耗时" },
  { id: "tokens", title: "Token 用量" },
  { id: "cache", title: "缓存" },
  { id: "chevron", title: "" },
] as const;

const groupByLabels: Record<string, string> = {
  model: "请求模型",
  provider: "供应商",
  official_account: "官方账号",
  status: "状态",
  protocol: "上游协议",
  request_kind: "请求类型",
  session: "会话",
};

const statusPresentation: Record<
  string,
  { label: string; color: "success" | "danger" | "default" }
> = {
  succeeded: { label: "成功", color: "success" },
  failed: { label: "失败", color: "danger" },
  incomplete: { label: "未完成", color: "default" },
  cancelled: { label: "已中断", color: "default" },
};

const cancellationPresentations: Record<string, { label: string; message: string }> = {
  downstream_stream_header_write_failed: {
    label: "响应头未送达",
    message: "发送流式响应头时连接已断开，HTTP 响应未完整建立。",
  },
  downstream_event_write_failed: {
    label: "连接中断",
    message: "HTTP 响应已建立，但流式内容传输期间连接断开。通常是客户端停止请求、关闭页面或网络中断。",
  },
  downstream_stream_finish_failed: {
    label: "结束时断开",
    message: "流式内容已经发送，但连接在结束响应时断开。",
  },
  downstream_json_write_failed: {
    label: "响应未送达",
    message: "响应已经生成，但写回客户端时连接断开。",
  },
  downstream_proxy_write_failed: {
    label: "连接中断",
    message: "转发上游响应时客户端连接断开。",
  },
  downstream_error_write_failed: {
    label: "错误响应未送达",
    message: "错误响应已经生成，但写回客户端时连接断开。",
  },
};

function cancellationPresentation(item: RouteRequestLogItem) {
  if (item.status !== "cancelled") return null;
  if (item.errorCode && cancellationPresentations[item.errorCode]) {
    return cancellationPresentations[item.errorCode];
  }
  if (item.completionReason === "scope_dropped") {
    return {
      label: "任务提前结束",
      message: "请求处理任务在响应完成前结束，可能是客户端取消、路由重启或程序退出。",
    };
  }
  return {
    label: "请求未完成",
    message: "请求已经开始，但响应没有完整传输到客户端。",
  };
}

function optionalFilter(value: string) {
  return value === "all" ? undefined : value;
}

function formatDuration(value?: number | null) {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000) return `${Math.round(value).toLocaleString()} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(value < 10_000 ? 2 : 1)} s`;
  // 超过一分钟换成 Xm Ys 免脑内换算；超过一小时进位为 Xh Ym。
  const totalSec = Math.round(value / 1_000);
  if (totalSec < 3_600) return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  return `${Math.floor(totalSec / 3_600)}h ${Math.floor((totalSec % 3_600) / 60)}m`;
}

function DurationValue({ milliseconds, limits }: {
  milliseconds: number | null | undefined;
  limits?: typeof FIRST_CONTENT_LIMITS_MS;
}) {
  return <span className={`request-log-latency-${latencyTone(milliseconds, limits)}`}>{formatDuration(milliseconds)}</span>;
}

function formatTokens(value?: number | null) {
  return value == null ? "—" : value.toLocaleString();
}

// 缓存命中率色阶取 0–100 的数值，供 pill 的 OKLCH 混色用；无法计算时为空。
function cacheRateValue(input?: number | null, cached?: number | null) {
  if (input == null || cached == null || !Number.isFinite(input) || !Number.isFinite(cached) || input <= 0 || cached < 0 || cached > input) return null;
  return Math.min(100, Math.max(0, (cached / input) * 100));
}

// 上游回报的输入总量包含缓存读写：把缓存部分拆出去后才是实际付费的新鲜输入。
function freshInputTokens(input?: number | null, cached?: number | null, cacheWrite?: number | null) {
  if (input == null || !Number.isFinite(input)) return null;
  return Math.max(0, input - (cached ?? 0) - (cacheWrite ?? 0));
}

// 单元格悬浮明细：标签-读数两列，总量行与明细之间留一条分隔线。
function LogCellDetail({
  title,
  rows,
  total,
}: {
  title: string;
  rows: Array<[label: string, value: React.ReactNode]>;
  total?: [label: string, value: React.ReactNode];
}) {
  return (
    <span className="request-log-cell-detail">
      <span className="request-log-cell-detail-title">{title}</span>
      {rows.map(([label, value]) => (
        <span key={label} className="request-log-cell-detail-row">
          <span>{label}</span>
          <span className="request-log-cell-detail-value">{value}</span>
        </span>
      ))}
      {total ? (
        <span className="request-log-cell-detail-row request-log-cell-detail-total">
          <span>{total[0]}</span>
          <span className="request-log-cell-detail-value">{total[1]}</span>
        </span>
      ) : null}
    </span>
  );
}

// 上游常回报带日期或快照后缀的同型变体（如 -20250929），与真正换了型号区分开。
function normalizeModelVariant(model: string) {
  return model.trim().toLowerCase()
    .replace(/-latest$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/-\d{8}$/, "");
}

const requestLogDayFormatter = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
const requestLogTimeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

// 列表里的时间：本年的不显示年份，显示月日及时间；跨年的补齐年份，完整时间留在悬浮提示。
function formatRequestLogTime(timestampUnixMs: number) {
  const date = new Date(timestampUnixMs);
  if (!Number.isFinite(date.getTime())) return "—";
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return sameYear
    ? `${requestLogDayFormatter.format(date)} ${requestLogTimeFormatter.format(date)}`
    : formatTimestamp(timestampUnixMs);
}

/** `<time dateTime>` 只接受合法 ISO 时间；时间戳缺失或超出范围时省略该属性，
 * 而不是抛出 RangeError 打断整行渲染。 */
function isoTimestampOrUndefined(timestampUnixMs: number) {
  const date = new Date(timestampUnixMs);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

// 记录侧对短回复（<100 Token）和过短生成窗口不落速度值，避免失真；
// 行内仍按「首包后耗时」给出估算读数（≈ 前缀与正式值区分），真正缺数据才显示 —。
function outputSpeedEstimate(item: RouteRequestLogItem) {
  const output = item.outputTokens;
  const pre = item.routerPreUpstreamMs;
  const firstByte = item.upstreamFirstByteMs;
  if (output == null || !Number.isFinite(output) || output <= 0) return null;
  if (pre == null || firstByte == null || !Number.isFinite(pre) || !Number.isFinite(firstByte)) return null;
  const generationMs = item.totalDurationMs - pre - firstByte;
  if (!Number.isFinite(generationMs) || generationMs <= 0) return null;
  return output * 1_000 / generationMs;
}

// 估算也算不出时，「—」读数用悬浮说明缺数缘由。
function outputSpeedUnavailableReason(item: RouteRequestLogItem): string {
  const output = item.outputTokens;
  if (output == null || !Number.isFinite(output)) return "上游未回报输出 Token，无法计算速度";
  const pre = item.routerPreUpstreamMs;
  const firstByte = item.upstreamFirstByteMs;
  if (pre == null || firstByte == null || !Number.isFinite(pre) || !Number.isFinite(firstByte)) {
    return "缺少上游计时，无法圈定生成窗口";
  }
  return "首包后的生成窗口异常，无法计算速度";
}

/** 输出速度的数值部分；未知、非有限或非正样本一律视为没有可比读数。 */
// 概览卡片宽度固定：十万以上改用紧凑写法（如 390.7M），完整数值放在悬停提示里。
function formatStatNumber(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return "—";
  return Math.abs(value) < 100_000 ? value.toLocaleString() : formatCompactUsageNumber(value);
}
// 概览说明行保持单行：读数用短写法，完整数值与口径放在悬停提示里。
function StatDetail({ parts, title }: { parts: React.ReactNode[]; title?: string }) {
  const plainText = parts.every((part) => typeof part === "string") ? parts.join(" · ") : undefined;
  return (
    <span className="request-log-stat-detail" title={title ?? plainText}>
      {parts.map((part, index) => (
        <Fragment key={index}>{index > 0 ? " · " : null}{part}</Fragment>
      ))}
    </span>
  );
}
function formatTokensPerSecondValue(value?: number | null) {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value.toFixed(1);
}

function formatTokensPerSecond(value?: number | null) {
  const text = formatTokensPerSecondValue(value);
  return text ? `${text} tok/s` : "—";
}

// 日志只保留请求体的形态摘要，这里把形态和项数还原成可读文字。
function requestShapeText(state?: string | null, items?: number | null, hasPreviousResponseId?: boolean | null) {
  if (!state) return null;
  if (state === "array" && (items ?? 0) === 0) return "空数组（0 项）";
  const parts: string[] = [];
  switch (state) {
    case "absent":
      parts.push("无 input 字段");
      break;
    case "null":
      parts.push("input 为 null");
      break;
    case "array":
      parts.push(`数组 ${(items ?? 0).toLocaleString()} 项`);
      break;
    case "string":
      parts.push("字符串");
      break;
    case "object":
      parts.push("对象");
      break;
    case "other":
      parts.push("其他类型");
      break;
    default:
      parts.push(state);
      break;
  }
  if (hasPreviousResponseId) parts.push("带 previous_response_id");
  return parts.join(" · ");
}

// input 为空数组时会触发上游的 input items 校验错误，单独标红提示。
function isEmptyInputArray(state?: string | null, items?: number | null) {
  return state === "array" && (items ?? 0) === 0;
}

const usageUnavailablePresentations: Record<string, { label: string; message: string }> = {
  not_reported_by_upstream: {
    label: "未上报",
    message: "上游响应未提供 Token 使用量。",
  },
  response_tap_limit_exceeded: {
    label: "旧记录缺失",
    message: "该历史记录的响应超过旧版观测上限，Token 使用量未能提取。",
  },
  observer_queue_full: {
    label: "观测丢弃",
    message: "日志观测队列繁忙。为避免影响请求转发，本次 Token 数据已放弃。",
  },
  invalid_token_usage: {
    label: "用量无效",
    message: "上游提供的 Token 数量不完整、格式错误或超出可记录范围，本次用量未计入统计。",
  },
  usage_projection_failed: {
    label: "解析失败",
    message: "已收到上游响应，但无法从响应格式中提取 Token 使用量。",
  },
  usage_projection_limit_exceeded: {
    label: "观测超限",
    message: "上游返回的 Token 元数据异常过大，已按安全上限停止提取。",
  },
  request_not_completed: {
    label: "请求未完成",
    message: "请求未正常完成，因此没有可记录的最终 Token 使用量。",
  },
};

function usageUnavailablePresentation(reason?: string | null) {
  const key = reason === "response_observer_queue_full" ? "observer_queue_full" : reason;
  if (key && Object.prototype.hasOwnProperty.call(usageUnavailablePresentations, key)) {
    return usageUnavailablePresentations[key];
  }
  return {
    label: "不可用",
    message: reason
      ? `Token 使用量不可用（${reason}）。`
      : "本次请求没有可用的 Token 使用量。",
  };
}

function reasoningLabel(item: RouteRequestLogItem) {
  if (item.reasoningEffort) return item.reasoningEffort;
  if (item.thinkingBudgetTokens != null) {
    return `${item.thinkingBudgetTokens.toLocaleString()} tokens`;
  }
  return "—";
}

function unavailableMessage(reason?: string) {
  if (reason === "ndjson_not_queryable") {
    return "当前请求日志使用 NDJSON 存储，无法在线分页查询。开启页面上的日志记录开关后会切换为 SQLite。";
  }
  return "当前请求日志存储暂不可查询，请稍后重试。";
}

let copiedIdSnapshot: string | null = null;
let copiedIdResetTimer: number | null = null;
const copiedIdListeners = new Set<() => void>();

function subscribeCopiedId(listener: () => void) {
  copiedIdListeners.add(listener);
  return () => {
    copiedIdListeners.delete(listener);
  };
}

function setCopiedId(id: string | null) {
  if (Object.is(copiedIdSnapshot, id)) return;
  if (copiedIdResetTimer != null) {
    window.clearTimeout(copiedIdResetTimer);
    copiedIdResetTimer = null;
  }
  copiedIdSnapshot = id;
  copiedIdListeners.forEach((listener) => listener());
  // 标记按按钮实例区分，2.2s 后自动复位，与复制提示的停留时间一致。
  if (id != null) {
    copiedIdResetTimer = window.setTimeout(() => setCopiedId(null), 2200);
  }
}

type CopyIdKind = "request" | "session";
type CopyIdOptions = ({ kind: CopyIdKind; label?: string } | { kind?: never; label: string }) & {
  subtext?: string;
  copiedKey?: string;
};

function CopyIdButton({
  id,
  kind,
  label,
  "aria-label": ariaLabel,
  className,
  iconClassName,
  title,
  onCopy,
}: {
  id: string;
  kind: CopyIdKind;
  label: string;
  "aria-label"?: string;
  className: string;
  iconClassName: string;
  title: string;
  onCopy: (id: string, options: CopyIdOptions) => void;
}) {
  // 已复制标记按按钮实例区分：相同 ID 出现在多行时，只有被点击的那个显示「已复制」。
  const copiedKey = useId();
  const isCopied = () => copiedIdSnapshot === copiedKey;
  const copied = useSyncExternalStore(subscribeCopiedId, isCopied, isCopied);
  return (
    <Button
      variant="ghost"
      size="xs"
      aria-label={ariaLabel ?? label}
      className={className}
      title={title}
      onClick={(event) => {
        // 复制是留在列表里的操作：不能让它冒泡成行激活、把详情抽屉盖在上面。
        event.stopPropagation();
        onCopy(id, { kind, copiedKey });
      }}
    >
      <span className="truncate select-all">{copied ? "已复制" : id}</span>
      {copied ? (
        <IconCheck size={11} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      ) : (
        <IconCopy size={11} className={iconClassName} aria-hidden="true" />
      )}
    </Button>
  );
}

type RequestLogProviderIndex = {
  byProvider: Map<string, string>;
  byProviderAndAccount: Map<string, string>;
  byAccount: Map<string, string>;
};

function buildRequestLogProviderIndex(profiles: RequestLogCatalog["profiles"]): RequestLogProviderIndex {
  const byProvider = new Map<string, string>();
  const byProviderAndAccount = new Map<string, string>();
  const byAccount = new Map<string, string>();
  for (const profile of profiles) {
    const label = formatRouteName(profile.name, profile.shortName || "");
    const providerKeys = profile.sourceProviderId && profile.sourceProviderId !== profile.id
      ? [profile.sourceProviderId, profile.id]
      : [profile.sourceProviderId || profile.id];
    for (const key of providerKeys) {
      if (!key) continue;
      if (!byProvider.has(key)) byProvider.set(key, label);
      if (profile.officialAccountId) {
        const pairKey = `${key}\0${profile.officialAccountId}`;
        if (!byProviderAndAccount.has(pairKey)) byProviderAndAccount.set(pairKey, label);
      }
    }
    if (profile.officialAccountId && !byAccount.has(profile.officialAccountId)) {
      byAccount.set(profile.officialAccountId, label);
    }
  }
  return { byProvider, byProviderAndAccount, byAccount };
}

function requestLogProviderLabel(
  item: RouteRequestLogItem,
  profiles: RequestLogCatalog["profiles"],
  index?: RequestLogProviderIndex,
) {
  const lookup = index ?? buildRequestLogProviderIndex(profiles);
  let label: string | undefined;
  if (item.provider && item.officialAccountId) {
    label = lookup.byProviderAndAccount.get(`${item.provider}\0${item.officialAccountId}`);
  } else if (item.provider) {
    label = lookup.byProvider.get(item.provider);
  }
  if (label === undefined && item.officialAccountId) {
    label = lookup.byAccount.get(item.officialAccountId);
  }
  if (label) return label;
  return item.providerName || item.provider || "—";
}

// 非模型调用的旁路请求（压缩、图像、被拒请求等）在模型名旁给一个种类标记。
const requestKindLabels: Record<string, string> = {
  responses_compact: "压缩",
  responses_compact_v2: "压缩 v2",
  images_generations: "图像",
  models: "模型列表",
  http_rejected: "拒绝",
};

function hasUpstreamError(item: RouteRequestLogItem) {
  return [item.statusCode, item.upstreamStatusCode].some((code) => code != null && (code < 200 || code >= 300));
}

type StreamItem = { id: string; index: number; item: RouteRequestLogItem };
type CopyIdHandler = (id: string, options: CopyIdOptions) => void;

const RequestLogRow = memo(function RequestLogRow({
  item,
  rowIndex,
  providerLabel,
  officialAccountLabel,
  modelLabels,
  selected,
  onOpen,
  onCopyId,
}: {
  item: RouteRequestLogItem;
  rowIndex: number;
  providerLabel: string;
  officialAccountLabel: (accountId?: string | null) => string;
  modelLabels: RequestLogModelLabels;
  selected: boolean;
  onOpen: (item: RouteRequestLogItem) => void;
  onCopyId: CopyIdHandler;
}) {
  const presentation = statusPresentation[item.status] ?? { label: item.status || "未知", color: "accent" as const };
  const cacheRate = cacheRateValue(item.inputTokens, item.cachedInputTokens);
  const cancellation = cancellationPresentation(item);
  const reasoning = reasoningLabel(item);
  const displayedTtft = item.downstreamFirstContentMs ?? item.ttftMs;
  const firstContentTone = latencyTone(displayedTtft);
  const totalDurationTone = latencyTone(item.totalDurationMs, TOTAL_DURATION_LIMITS_MS);
  // 模型链分三级：客户端的请求模型是主读数，网关映射后的发送模型与上游
  // 响应回报的模型在与上一级不同时各挂一行路由标记；仅请求选择器恢复上游名称。
  const requestedModelText = item.requestedModel.trim();
  const sentModelRaw = (item.model ?? "").trim();
  const returnedModelRaw = (item.upstreamResponseModel ?? "").trim();
  const { primaryModel, sentDisplay, returnedDisplay } = requestLogRowModelNames(item, modelLabels);
  const mappedModel = sentDisplay && primaryModel && !modelIdsEqual(sentDisplay, primaryModel)
    ? sentDisplay
    : "";
  const returnedShown = returnedDisplay
    && !modelIdsEqual(returnedDisplay, mappedModel || sentDisplay || primaryModel)
    ? returnedDisplay
    : "";
  // 回报模型与发送模型只差快照/日期后缀时按变体弱化显示，警示色留给真正换型的不一致。
  const returnedIsVariant = Boolean(returnedShown)
    && normalizeModelVariant(returnedDisplay) === normalizeModelVariant(mappedModel || sentDisplay || primaryModel);
  const hasStatusDetail = hasUpstreamError(item) || cancellation != null;
  const kindLabel = item.requestKind === "responses" ? null : requestKindLabels[item.requestKind] ?? item.requestKind;
  // 与统计区共用同一份数值格式化，避免两处对未知值给出不同结论。
  const tpsText = formatTokensPerSecondValue(item.outputTokensPerSecond);
  const tpsEstimateText = tpsText ? null : formatTokensPerSecondValue(outputSpeedEstimate(item));
  const speedTitle = tpsText
    ? undefined
    : tpsEstimateText
      ? "按首包后耗时估算：输出 <100 Token 或窗口过短的请求不落统计值"
      : outputSpeedUnavailableReason(item);

  return (
    <tr
      data-row-index={rowIndex}
      aria-rowindex={rowIndex + 2}
      className={`request-log-row scroll-mt-[36px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--codey-blue,#007aff)]${selected ? " is-selected" : ""}`}
      tabIndex={0}
      onClick={(event) => {
        const target = event.target;
        if (target instanceof Element && target.closest('button, a, input, select, textarea, [role="button"], [contenteditable="true"]')) return;
        if (window.getSelection()?.toString()) return;
        onOpen(item);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpen(item);
        }
      }}
    >
      {/* 时间：主行是扫读用的短时间（子代理请求紧跟子标签），请求与会话 ID 收进等宽子行 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-time">
          <span className="request-log-time-row">
            <time
              className="request-log-time"
              dateTime={isoTimestampOrUndefined(item.timestampUnixMs)}
              title={formatTimestamp(item.timestampUnixMs)}
            >
              {formatRequestLogTime(item.timestampUnixMs)}
            </time>
            {item.subagent ? (
              <Chip size="sm" variant="soft" color="accent" title="子代理请求">
                子代理
              </Chip>
            ) : null}
          </span>
          <span className="request-log-id-line">
            <span className="request-log-id-label">请求</span>
            <CopyIdButton
              id={item.requestId}
              kind="request"
              label={`复制请求 ID：${item.requestId}`}
              aria-label={`复制请求 ID：${item.requestId}`}
              className="request-log-id"
              iconClassName="request-log-id-icon"
              title={`请求 ID: ${item.requestId}（点击复制）`}
              onCopy={onCopyId}
            />
          </span>
          <span className="request-log-id-line">
            <span className="request-log-id-label">会话</span>
            {item.codexSessionId ? (
              <CopyIdButton
                id={item.codexSessionId}
                kind="session"
                label={`复制${item.codexSessionIsParent ? "父会话" : "会话"} ID：${item.codexSessionId}`}
                className="request-log-id"
                iconClassName="request-log-id-icon"
                title={`${item.codexSessionIsParent ? "父会话" : "会话"} ID: ${item.codexSessionId}（点击复制）`}
                onCopy={onCopyId}
              />
            ) : (
              <span className="request-log-none">—</span>
            )}
          </span>
        </div>
      </td>

      {/* 状态：带色点的判定 pill，出错或中断时 pill 自身就是详情提示的触发器 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-status">
          <Chip
            size="sm"
            variant={presentation.color === "default" ? "secondary" : "soft"}
            color={presentation.color}
            data-detail-kind={hasStatusDetail ? "status" : undefined}
            data-detail-row={hasStatusDetail ? rowIndex : undefined}
            tabIndex={hasStatusDetail ? 0 : undefined}
          >
            <span className="request-log-chip-label">
              <i className="request-log-result-dot" aria-hidden="true" />
              {presentation.label}
            </span>
          </Chip>
          {item.statusCode != null || item.errorCode || cancellation ? (
            <span className="request-log-status-sub">
              {item.statusCode != null
                ? `HTTP ${item.statusCode}`
                : cancellation?.label || item.errorCode}
              {cancellation && item.statusCode != null
                ? ` · ${cancellation.label}`
                : null}
            </span>
          ) : null}
        </div>
      </td>

      {/* 供应商：官方线路带「官」标，副行是账号或上游域名 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-provider">
          <span className="request-log-provider-main">
            {item.officialAccountId ? (
              <Chip size="sm" variant="soft" color="accent" title="官方账号">官</Chip>
            ) : null}
            <strong className="request-log-provider-name" title={providerLabel}>
              {providerLabel}
            </strong>
          </span>
          {item.officialAccountId ? (
            <span
              className="request-log-provider-sub"
              title={`官方账号：${officialAccountLabel(item.officialAccountId)}`}
            >
              {officialAccountLabel(item.officialAccountId)}
            </span>
          ) : item.upstreamAuthority ? (
            <span
              className="request-log-provider-sub font-mono"
              title={`上游: ${item.upstreamAuthority}`}
            >
              {item.upstreamAuthority}
            </span>
          ) : null}
        </div>
      </td>

      {/* 上游协议 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-protocol">
          <Chip size="sm" variant="soft" color="accent">
            {item.upstreamTransport === "http_sse" ? "SSE" : (item.upstreamTransport || "—").toUpperCase()}
          </Chip>
        </div>
      </td>

      {/* 模型：主行是请求模型与标记，映射/回报不一致时各挂一条路由副行 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-model">
          <span className="request-log-model-main">
            <strong
              className="request-log-model-name"
              title={requestedModelText || sentModelRaw ? `请求模型：${requestedModelText || sentModelRaw}` : undefined}
            >
              {primaryModel || "—"}
            </strong>
          </span>
          {kindLabel ? (
            <span className="request-log-model-tags">
              <Chip size="sm" variant="secondary">{kindLabel}</Chip>
            </span>
          ) : null}
          {mappedModel ? (
            <span
              className="request-log-model-route is-mapped"
              title={`网关映射后发送给上游的模型：${sentModelRaw}`}
            >
              <IconCornerDownRight size={11} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{mappedModel}</span>
            </span>
          ) : null}
          {returnedShown ? (
            <span
              className={`request-log-model-route ${returnedIsVariant ? "is-variant" : "is-returned"}`}
              title={returnedIsVariant
                ? `上游回报的同型快照变体：${returnedModelRaw}`
                : `上游响应回报的模型与发送不一致：${returnedModelRaw}`}
            >
              <IconCornerDownRight size={11} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{returnedShown}</span>
            </span>
          ) : null}
        </div>
      </td>

      {/* 思考强度：独立成列，档位胶囊按强度分色；无记录时留安静的占位 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-effort">
          {reasoning !== "—" ? (
            <Chip
              size="sm"
              variant="soft" color="accent"
              title={`思考强度：${reasoning}`}
            >
              <span className="request-log-chip-label">
                <IconBulb size={12} aria-hidden="true" />
                {reasoning}
              </span>
            </Chip>
          ) : (
            <span className="request-log-none">—</span>
          )}
        </div>
      </td>

      {/* 耗时：左侧竖条上半随首字档、下半随总耗时档，纵向扫读即见健康度；
          读数三行收首字/总耗时/输出速度；悬浮给出各阶段明细 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-latency">
          <span className="request-log-latency-wrap" tabIndex={0} data-detail-row={rowIndex} data-detail-kind="latency">
            <i
              className="request-log-latency-bar"
              style={{
                "--bar-top": `var(--request-log-latency-${firstContentTone === "subtle" ? totalDurationTone : firstContentTone})`,
                "--bar-bottom": `var(--request-log-latency-${totalDurationTone})`,
              } as React.CSSProperties}
              aria-hidden="true"
            />
            <span className="request-log-latency-grid">
              <span className="request-log-latency-label">首字</span>
              <span className="request-log-latency-value">
                <DurationValue milliseconds={displayedTtft} />
              </span>
              <span className="request-log-latency-label">总耗时</span>
              <span className="request-log-latency-value">
                <DurationValue milliseconds={item.totalDurationMs} limits={TOTAL_DURATION_LIMITS_MS} />
              </span>
              <span
                className="request-log-latency-label"
                title="全部输出 Token（含思考）除以上游首包后的响应时间；计时不完整或输出样本不足时未知"
              >
                速度
              </span>
              <span
                className="request-log-latency-value"
                title={speedTitle}
              >
                {tpsText ? `${tpsText} tok/s` : tpsEstimateText ? `≈${tpsEstimateText} tok/s` : "—"}
              </span>
            </span>
          </span>
        </div>
      </td>

      {/* Token：新鲜输入与输出是第一读数，缓存读写与思考量收进副行 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-tokens">
          {item.totalTokens == null ? (
            <span className="request-log-usage-none" tabIndex={0} data-detail-row={rowIndex} data-detail-kind="tokens">
              {usageUnavailablePresentation(item.usageUnavailableReason).label}
            </span>
          ) : (
            <span className="request-log-token-grid" tabIndex={0} data-detail-row={rowIndex} data-detail-kind="tokens">
              <span
                className="request-log-token-in"
                title={`新鲜输入 Token（上报输入减去缓存读写）：${formatTokens(freshInputTokens(item.inputTokens, item.cachedInputTokens, item.cacheCreationInputTokens))}`}
              >
                <IconArrowDown size={10} aria-hidden="true" />
                {formatTokens(freshInputTokens(item.inputTokens, item.cachedInputTokens, item.cacheCreationInputTokens))}
              </span>
              <span className="request-log-token-out" title={`输出 Token：${formatTokens(item.outputTokens)}`}>
                <IconArrowUp size={10} aria-hidden="true" />
                {formatTokens(item.outputTokens)}
              </span>
              {(item.cacheCreationInputTokens != null && item.cacheCreationInputTokens > 0) || (item.reasoningOutputTokens != null && item.reasoningOutputTokens > 0) ? (
                <span className="request-log-token-extra">
                  {item.cacheCreationInputTokens != null && item.cacheCreationInputTokens > 0 ? (
                    <span title={`缓存写入 Token：${formatTokens(item.cacheCreationInputTokens)}`}>
                      +{formatTokens(item.cacheCreationInputTokens)}
                    </span>
                  ) : null}
                  {item.reasoningOutputTokens != null && item.reasoningOutputTokens > 0 ? (
                    <span
                      className="request-log-tokens-reasoning"
                      title={`思考输出 Token：${formatTokens(item.reasoningOutputTokens)}`}
                    >
                      <IconBulb size={10} aria-hidden="true" />
                      {formatTokens(item.reasoningOutputTokens)}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </span>
          )}
        </div>
      </td>

      {/* 缓存：读取缓存与缓存率一列上下展示 */}
      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-cache">
          {item.cachedInputTokens == null ? (
            <span className="request-log-usage-none" title="未记录缓存 Token">—</span>
          ) : (
            <span className="request-log-cache-grid" tabIndex={0} data-detail-row={rowIndex} data-detail-kind="cache">
              <span
                className="request-log-cache-read"
                title={`缓存读取 Token：${formatTokens(item.cachedInputTokens)}`}
              >
                <IconArchive size={11} aria-hidden="true" />
                {formatTokens(item.cachedInputTokens)}
              </span>
              {cacheRate != null ? (
                <Chip size="sm" variant="soft" color="accent">
                  {cacheRate.toFixed(1)}%
                </Chip>
              ) : null}
            </span>
          )}
        </div>
      </td>

      <td className="request-log-td">
        <div className="request-log-cell request-log-cell-chevron">
          <IconChevronRight size={14} className="request-log-chevron" aria-hidden="true" />
        </div>
      </td>
    </tr>
  );
});

type DetailKind = "status" | "latency" | "tokens" | "cache";

function cellDetailContent(item: RouteRequestLogItem, kind: DetailKind) {
  switch (kind) {
    case "status": {
      if (!hasUpstreamError(item)) return cancellationPresentation(item)?.message;
      const error = item.upstreamErrorSummary || item.errorCode || "上游未提供具体错误信息";
      return error.length > 512 ? `${error.slice(0, 512)}…（完整内容见详情）` : error;
    }
    case "latency": {
      const displayedTtft = item.downstreamFirstContentMs ?? item.ttftMs;
      return (
        <LogCellDetail
          title="延迟明细"
          rows={([
            ["排队等待", item.queueDelayMs],
            ["路由前置", item.routerPreUpstreamMs],
            ["上游首包", item.upstreamFirstByteMs],
            ["上游响应头", item.upstreamHeaderMs],
            [item.downstreamFirstContentMs != null ? "端到端首字" : "首字", displayedTtft],
          ] as Array<[string, number | null | undefined]>)
            .filter(([, ms]) => ms != null && Number.isFinite(ms))
            .map(([label, ms]) => [label, <DurationValue milliseconds={ms} />])}
          total={["总耗时", <DurationValue milliseconds={item.totalDurationMs} limits={TOTAL_DURATION_LIMITS_MS} />]}
        />
      );
    }
    case "tokens":
      if (item.totalTokens == null) return usageUnavailablePresentation(item.usageUnavailableReason).message;
      return (
        <LogCellDetail
          title="Token 明细"
          rows={([
            ["新鲜输入", freshInputTokens(item.inputTokens, item.cachedInputTokens, item.cacheCreationInputTokens)],
            ["缓存读取", item.cachedInputTokens],
            ["缓存写入", item.cacheCreationInputTokens],
            ["输出", item.outputTokens],
            ["其中思考输出", item.reasoningOutputTokens],
          ] as Array<[string, number | null | undefined]>)
            .filter(([, tokens]) => tokens != null && Number.isFinite(tokens))
            .map(([label, tokens]) => [label, formatTokens(tokens)] as [string, string])}
          total={["总 Token", formatTokens(item.totalTokens)]}
        />
      );
    case "cache": {
      const cacheRate = cacheRateValue(item.inputTokens, item.cachedInputTokens);
      return `缓存命中率 ${cacheRate != null ? `${cacheRate.toFixed(1)}%` : "—"} · 缓存 ${formatTokens(item.cachedInputTokens)} / 输入 ${formatTokens(item.inputTokens)} Token`;
    }
  }
}

function CellDetailPopover({ anchor, item, container, id }: {
  anchor: HTMLElement;
  item: RouteRequestLogItem;
  container: HTMLElement | null;
  id: string;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const rect = anchor.getBoundingClientRect();
    const { width, height } = popover.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - width - margin);
    const top = rect.top >= height + margin ? rect.top - height - margin : rect.bottom + margin;
    popover.style.left = `${Math.max(margin, left)}px`;
    popover.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
    anchor.setAttribute("aria-describedby", id);
    return () => anchor.removeAttribute("aria-describedby");
  }, [anchor, id, item]);
  return createPortal(
    <div ref={popoverRef} role="tooltip" id={id}
      className="pointer-events-none fixed z-[1001] max-h-[calc(100dvh-16px)] max-w-[min(420px,calc(100vw-16px))] overflow-hidden rounded-lg bg-[var(--codey-surface,#fff)] px-3 py-2 text-xs wrap-anywhere whitespace-normal text-[var(--codey-text,#1d1d1f)] shadow-lg"
    >
      {cellDetailContent(item, anchor.dataset.detailKind as DetailKind)}
    </div>,
    container ?? anchor.ownerDocument.body,
  );
}

// 留出会话 ID、模型路由副行和种类标签同时出现的空间。
const ROW_HEIGHT = 84;
const STREAM_OVERSCAN = 4;
const INITIAL_STREAM_HEIGHT = 620;
const CELL_HOVER_DELAY_MS = 375;
const CELL_HOVER_WARMUP_MS = 500;
const desktopRowStyle = { "--reqlog-row-height": `${ROW_HEIGHT}px` } as React.CSSProperties;

function streamRowWindow(count: number, scrollTop: number, height: number, narrow: boolean) {
  if (narrow) return { start: 0, end: count, narrow };
  const top = Math.max(0, scrollTop);
  const start = Math.max(0, Math.min(count - 1, Math.floor(top / ROW_HEIGHT)) - STREAM_OVERSCAN);
  const end = Math.min(count, Math.ceil((top + Math.max(0, height)) / ROW_HEIGHT) + STREAM_OVERSCAN);
  return { start, end, narrow };
}

function streamSpacer(start: number, count: number) {
  return (
    <tr key={`spacer-${start}`} aria-hidden="true">
      <td colSpan={REQUEST_LOG_STREAM_COLUMNS.length} style={{ padding: 0, border: 0, height: count * ROW_HEIGHT }} />
    </tr>
  );
}

function detailTrigger(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-detail-kind]") : null;
}

function streamRowIndex(target: EventTarget | null) {
  const row = target instanceof Element ? target.closest<HTMLTableRowElement>("tr[data-row-index]") : null;
  return row ? Number(row.dataset.rowIndex) : null;
}

const VirtualizedRequestLogBody = memo(function VirtualizedRequestLogBody({
  className, items, scrollContainerRef, container, onOpen, children,
}: {
  className: string;
  items: StreamItem[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  container: HTMLElement | null;
  onOpen: (item: RouteRequestLogItem) => void;
  children: (entry: StreamItem, openRow: (item: RouteRequestLogItem) => void) => React.ReactElement;
}) {
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const [focusedRowIndex, setFocusedRowIndex] = useState<number | null>(null);
  const [range, setRange] = useState(() => streamRowWindow(items.length, 0, INITIAL_STREAM_HEIGHT, false));
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const hovered = useRef<HTMLElement | null>(null);
  const focused = useRef<HTMLElement | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const warmUntil = useRef(0);
  const detailId = useId();
  const cancelHover = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }, []);
  const dismiss = useCallback(() => {
    cancelHover();
    warmUntil.current = 0;
    hovered.current = focused.current = null;
    setAnchor(null);
  }, [cancelHover]);
  const openRow = useCallback((item: RouteRequestLogItem) => {
    dismiss();
    onOpen(item);
  }, [dismiss, onOpen]);
  const hover = (target: HTMLElement | null) => {
    if (target === hovered.current) return;
    cancelHover();
    hovered.current = target;
    if (anchor) warmUntil.current = Date.now() + CELL_HOVER_WARMUP_MS;
    if (!target || anchor || Date.now() < warmUntil.current) {
      setAnchor(target ?? focused.current);
    } else {
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = undefined;
        if (bodyRef.current?.contains(target)) setAnchor(target);
      }, CELL_HOVER_DELAY_MS);
    }
  };
  const measure = useCallback((scroller: HTMLDivElement) => {
    const width = scroller.parentElement!.getBoundingClientRect().width;
    const headerHeight = bodyRef.current?.previousElementSibling?.getBoundingClientRect().height ?? 0;
    const height = (scroller.clientHeight || INITIAL_STREAM_HEIGHT) - headerHeight;
    const next = streamRowWindow(items.length, scroller.scrollTop, height, width > 0 && width <= 780);
    setRange(prev => prev.start === next.start && prev.end === next.end && prev.narrow === next.narrow ? prev : next);
  }, [items.length]);

  useLayoutEffect(() => {
    // 初次提交时，tbody 的布局 effect 可能早于父滚动容器的 ref 赋值。
    const scroller = scrollContainerRef.current ?? bodyRef.current?.closest<HTMLDivElement>(".request-log-stream-scroll");
    if (!scroller) return;
    const doc = scroller.ownerDocument;
    scroller.scrollTop = 0;
    pendingFocus.current = null;
    setFocusedRowIndex(bodyRef.current?.contains(doc.activeElement) ? streamRowIndex(doc.activeElement) : null);
    dismiss();
    measure(scroller);
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure(scroller);
      });
    };
    const onScroll = (event: Event) => {
      dismiss();
      if (event.target === scroller) schedule();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
    doc.addEventListener("keydown", onKey);
    window.addEventListener("resize", dismiss);
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    observer.observe(scroller.parentElement!);
    return () => {
      cancelHover();
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", dismiss);
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [items, scrollContainerRef, measure, dismiss, cancelHover]);

  const focusRow = (index: number) => {
    const row = bodyRef.current?.querySelector<HTMLTableRowElement>(`tr[data-row-index="${index}"]`);
    if (row) {
      row.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
    return row;
  };
  useLayoutEffect(() => {
    if (pendingFocus.current !== null) focusRow(pendingFocus.current);
  }, [range]);

  const navigate = (event: React.KeyboardEvent<HTMLTableSectionElement>) => {
    const row = event.target;
    const scroller = scrollContainerRef.current;
    if (!(row instanceof HTMLTableRowElement) || !scroller) return;
    const index = Number(row.dataset.rowIndex);
    const headerHeight = bodyRef.current?.previousElementSibling?.getBoundingClientRect().height ?? 0;
    const viewportHeight = scroller.clientHeight || INITIAL_STREAM_HEIGHT;
    const rowHeight = range.narrow ? row.getBoundingClientRect().height || ROW_HEIGHT : ROW_HEIGHT;
    const pageRows = Math.max(1, Math.floor((viewportHeight - headerHeight) / rowHeight));
    let target: number;
    switch (event.key) {
      case "ArrowDown": target = Math.min(index + 1, items.length - 1); break;
      case "ArrowUp": target = Math.max(0, index - 1); break;
      case "PageDown": target = Math.min(index + pageRows, items.length - 1); break;
      case "PageUp": target = Math.max(0, index - pageRows); break;
      case "Home": target = 0; break;
      case "End": target = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    if (range.narrow) {
      focusRow(target)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    const rowTop = headerHeight + target * ROW_HEIGHT;
    if (rowTop < scroller.scrollTop + headerHeight) scroller.scrollTop = rowTop - headerHeight;
    else if (rowTop + ROW_HEIGHT > scroller.scrollTop + viewportHeight) scroller.scrollTop = rowTop + ROW_HEIGHT - viewportHeight;
    pendingFocus.current = target;
    measure(scroller);
    focusRow(target);
  };
  const pinnedIndex = focusedRowIndex !== null && (focusedRowIndex < range.start || focusedRowIndex >= range.end)
    ? focusedRowIndex : null;
  const rows = useMemo(() => {
    const visible = items.slice(range.start, range.end);
    if (pinnedIndex !== null && items[pinnedIndex]) {
      if (pinnedIndex < range.start) visible.unshift(items[pinnedIndex]);
      else visible.push(items[pinnedIndex]);
    }
    const rows: React.ReactElement[] = [];
    const addGap = (start: number, end: number) => {
      if (end <= start) return;
      // 占位行与跳过的记录数保持相同奇偶性，焦点行两侧的斑马纹才连续。
      if ((end - start) % 2 === 0) {
        rows.push(streamSpacer(start, 1));
        start += 1;
      }
      rows.push(streamSpacer(start, end - start));
    };
    let next = 0;
    for (const entry of visible) {
      addGap(next, entry.index);
      rows.push(children(entry, openRow));
      next = entry.index + 1;
    }
    addGap(next, items.length);
    return rows;
  }, [items, range, pinnedIndex, children, openRow]);
  const detailItem = anchor && items[Number(anchor.dataset.detailRow)]?.item;
  return (
    <tbody
      ref={bodyRef} className={className} style={range.narrow ? undefined : desktopRowStyle}
      onKeyDown={navigate} onClickCapture={dismiss}
      onPointerOver={(event) => {
        if (event.pointerType === "touch") return;
        hover(detailTrigger(event.target));
      }}
      onPointerOut={(event) => {
        if (event.pointerType === "touch") return;
        const next = detailTrigger(event.relatedTarget);
        hover(next && event.currentTarget.contains(next) ? next : null);
      }}
      onFocus={(event) => {
        setFocusedRowIndex(streamRowIndex(event.target));
        focused.current = detailTrigger(event.target);
        if (focused.current) {
          cancelHover();
          setAnchor(focused.current);
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedRowIndex(null);
        if (focused.current) {
          focused.current = null;
          warmUntil.current = Date.now() + CELL_HOVER_WARMUP_MS;
          setAnchor(hovered.current);
        }
      }}
    >
      {rows}
      {anchor && detailItem && (
        <CellDetailPopover anchor={anchor} item={detailItem} container={container} id={detailId} />
      )}
    </tbody>
  );
});

type LogOptions = Array<{ label: string; value: string }>;
type LogFilterControl = { value: string; onChange: (value: string | number | null) => void };

function useLogFilter(initial: string, resetPagination: () => void): readonly [string, LogFilterControl] {
  const [value, setValue] = useState(initial);
  const control = useMemo(() => ({
    value,
    onChange(next: string | number | null) {
      setValue(String(next ?? initial));
      resetPagination();
    },
  }), [value, initial, resetPagination]);
  return [value, control];
}

type CopyToast = { text: string; subtext?: string };

function createCopyToastStore() {
  let snapshot: CopyToast | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(value: CopyToast | null) {
      snapshot = value;
      listeners.forEach(listener => listener());
    },
  };
}

const streamHeader = (
  <thead className="request-log-stream-header">
    <tr>
      {REQUEST_LOG_STREAM_COLUMNS.map(({ id, title }) => (
        <th key={id} scope="col" className={`request-log-th request-log-th-${id}`} aria-label={title || "详情"}>
          {title}
        </th>
      ))}
    </tr>
  </thead>
);

export function RequestLogDialog({
  catalog,
  container,
  opened,
  standalone = false,
}: RequestLogDialogProps) {
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [cursors, setCursors] = useState<Record<number, LogCursor>>({});
  // 筛选变化时同步重置页码和游标，避免新查询使用旧筛选下的游标。
  const resetPagination = useCallback(() => {
    setPage(1);
    setCursors({});
  }, []);
  const [provider, providerFilter] = useLogFilter("all", resetPagination);
  const [officialAccount, officialAccountFilter] = useLogFilter("all", resetPagination);
  const [model, modelFilter] = useLogFilter("all", resetPagination);
  const [status, statusFilter] = useLogFilter("all", resetPagination);
  const [protocol, protocolFilter] = useLogFilter("all", resetPagination);
  const [timeRange, timeRangeFilter] = useLogFilter("24h", resetPagination);
  const [customFrom, customFromFilter] = useLogFilter("", resetPagination);
  const [customTo, customToFilter] = useLogFilter("", resetPagination);
  const [searchMode, searchModeFilter] = useLogFilter("contains", resetPagination);
  const [requestKind, requestKindFilter] = useLogFilter("all", resetPagination);
  const [officialAccounts, setOfficialAccounts] = useState<OfficialAccount[]>([]);
  const [groupBy, setGroupBy] = useState("model");
  const [stats, setStats] = useState<LogAnalytics | null>(null);
  const [statsScopeKey, setStatsScopeKey] = useState<string | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState("");
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [result, setResult] = useState<RouteRequestLogQueryPage | null>(null);
  const [resultMeta, setResultMeta] = useState<{ scopeKey: string | null; exactTotal: boolean }>({
    scopeKey: null,
    exactTotal: false,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [clearConfirmationOpened, setClearConfirmationOpened] = useState(false);
  const [clearing, setClearing] = useState(false);
  // 删除被只读令牌拒绝后停用入口，避免再次走完确认流程才得知不可用。
  const [clearReadOnly, setClearReadOnly] = useState(false);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [copyToastStore] = useState(createCopyToastStore);
  const [selectedItem, setSelectedItem] = useState<RouteRequestLogItem | null>(null);
  const [usedModels, setUsedModels] = useState<string[]>([]);
  const [modelsCatalogNeeded, setModelsCatalogNeeded] = useState(false);
  const copyToastTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyToastTimer.current) window.clearTimeout(copyToastTimer.current);
      setCopiedId(null);
    },
    [],
  );
  const requestRevision = useRef(0);
  const listTask = useRef(Promise.resolve());
  const statsTask = useRef(Promise.resolve());
  const modelsTask = useRef(Promise.resolve());
  const clearInFlight = useRef(false);

  const handleCopyId = useCallback((requestId: string, options: CopyIdOptions) => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(requestId).then(
      () => {
        setCopiedId(options?.copiedKey ?? requestId);
        if (copyToastTimer.current) {
          window.clearTimeout(copyToastTimer.current);
        }
        const defaultLabel = options.kind === "session" ? "会话 ID" : "请求 ID";
        const label = options?.label || defaultLabel;
        copyToastStore.set({
          text: `已复制${label}`,
          subtext: options?.subtext ?? requestId,
        });
        copyToastTimer.current = window.setTimeout(() => {
          copyToastStore.set(null);
        }, 2200);
      },
      () => undefined,
    );
  }, [copyToastStore]);

  const rangeEnd = useMemo(() => Date.now(), [opened, refreshRevision, timeRange, customTo]);
  const toUnixMs = timeRange === "custom" ? new Date(customTo).getTime() : rangeEnd;
  const fromUnixMs = timeRange === "custom" ? new Date(customFrom).getTime()
    : toUnixMs - ({ "24h": 1, "7d": 7, "30d": 30 }[timeRange] ?? 1) * 86_400_000;
  const validRange = Number.isFinite(fromUnixMs) && Number.isFinite(toUnixMs)
    && fromUnixMs >= 0 && fromUnixMs < toUnixMs && toUnixMs - fromUnixMs <= 366 * 86_400_000;
  const filters = useMemo(() => ({
    cursorMode: true, fromUnixMs, toUnixMs,
    ...(search ? { [searchMode === "requestId" ? "requestId" : searchMode === "sessionId" ? "sessionId" : "search"]: search } : {}),
    ...(optionalFilter(provider) ? { provider } : {}),
    ...(optionalFilter(officialAccount) ? { officialAccountId: officialAccount } : {}),
    ...(optionalFilter(model) ? { model } : {}),
    ...(optionalFilter(status) ? { status } : {}),
    ...(optionalFilter(protocol) ? { protocol } : {}),
    ...(optionalFilter(requestKind) ? { requestKind } : {}),
  }), [fromUnixMs, toUnixMs, search, searchMode, provider, officialAccount, model, status, protocol, requestKind]);
  const requestScopeKey = useMemo(() => `${JSON.stringify(filters)}:${refreshRevision}`, [filters, refreshRevision]);
  const cursor = page === 1 ? null : cursors[page] ?? null;

  const providerOptions = useMemo(() => {
    const providers = new Map<string, string>();
    for (const profile of catalog.profiles) {
      const value = profile.sourceProviderId || profile.id;
      if (value) providers.set(value, formatRouteName(profile.name, profile.shortName || "") || value);
    }
    return [
      { label: "全部供应商", value: "all" },
      ...[...providers].map(([value, label]) => ({ label, value })),
    ];
  }, [catalog.profiles]);

  const modelLabels = useMemo(() => requestLogModelLabels(catalog), [catalog]);

  // 独立托管的日志页只拿到配置本身，启动期能力标志可能缺失；存储账号的官方
  // 线路自带凭据，只要配置里存在官方线路就读取账号列表，与线路列表口径一致。
  const officialRoutesPresent = useMemo(
    () => catalog.officialAccountAvailable === true
      || catalog.profiles.some((profile) => profile.officialAccount || Boolean(profile.officialAccountId)),
    [catalog.officialAccountAvailable, catalog.profiles],
  );

  // 官方账号只用于区分同一供应商下的多条官方线路，标签优先取邮箱。
  useEffect(() => {
    if (!opened || !officialRoutesPresent) return;
    let active = true;
    void listOfficialAccounts().then(
      (result) => { if (active) setOfficialAccounts(result.accounts ?? []); },
      () => { if (active) setOfficialAccounts([]); },
    );
    return () => { active = false; };
  }, [opened, officialRoutesPresent]);

  // 请求日志页可能被截图或分享，账号标签只显示脱敏后的邮箱。
  const officialAccountLabels = useMemo(() => new Map(officialAccounts.map((account) => {
    const email = account.email?.trim();
    return [account.id, email ? maskEmail(email) : account.routeName?.trim() || account.id];
  })), [officialAccounts]);

  const officialAccountOptions = useMemo(() => [
    { label: "全部官方账号", value: "all" },
    ...officialAccounts.map((account) => ({
      label: `${officialAccountLabels.get(account.id) ?? account.id}${account.isDefault ? "（默认）" : ""}`,
      value: account.id,
    })),
  ], [officialAccounts, officialAccountLabels]);

  const officialAccountLabel = useCallback((accountId?: string | null) => {
    if (!accountId) return "—";
    return officialAccountLabels.get(accountId) ?? accountId;
  }, [officialAccountLabels]);

  const modelOptions = useMemo(() => {
    const models = new Set<string>(usedModels);
    result?.items?.forEach((item) => {
      const name = item.model?.trim() || item.requestedModel?.trim();
      if (name) models.add(name);
    });
    const current = model === "all" ? "" : model.trim();
    if (current) models.add(current);
    return [
      { label: "全部模型", value: "all" },
      ...[...models]
        .sort((left, right) => left.localeCompare(right))
        .map((value) => ({ label: displayRequestLogModelName(value, modelLabels), value })),
    ];
  }, [usedModels, result?.items, model, modelLabels]);

  const shouldLoadModels = modelsCatalogNeeded || model !== "all";

  useEffect(() => {
    if (!opened || !validRange || !shouldLoadModels) return;
    let active = true;
    setUsedModels([]);
    modelsTask.current = modelsTask.current.then(async () => {
      if (!active) return;
      try {
        const models = await loadRequestLogModels((afterModel) => invoke<ModelPage>("query_route_request_log_models", {
          fromUnixMs,
          toUnixMs,
          afterModel,
          ...(optionalFilter(provider) ? { provider } : {}),
          ...(optionalFilter(officialAccount) ? { officialAccountId: officialAccount } : {}),
        }), () => active);
        if (active && models) setUsedModels(models);
      } catch (nextError) {
        if (active) setError(errorText(nextError));
      }
    });
    return () => {
      active = false;
    };
  }, [opened, fromUnixMs, toUnixMs, provider, officialAccount, validRange, refreshRevision, shouldLoadModels]);

  // 搜索内容未变时保留分页，避免挂载时清空首页查询刚写入的下一页游标。
  useEffect(() => {
    const nextSearch = searchInput.trim();
    if (nextSearch === search) return;
    const timer = window.setTimeout(() => {
      setSearch(nextSearch);
      resetPagination();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput, search, resetPagination]);

  useEffect(() => {
    if (!opened) return;
    const revision = ++requestRevision.current;
    let active = true;
    if (!validRange) {
      setError("请选择有效的开始与结束时间，范围不能超过 366 天。");
      setResult(null);
      setResultMeta({ scopeKey: null, exactTotal: false });
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    // Keep one list query in flight; superseded queued queries never reach SQLite.
    listTask.current = listTask.current.then(async () => {
      if (!active || revision !== requestRevision.current) return;
      try {
        const useCursorMode = page === 1 || cursor !== null;
        const nextResult = await invoke<RouteRequestLogQueryPage>("query_route_request_logs", {
          ...filters, page, pageSize, cursor,
          // 已知游标时继续使用游标分页，其余页直接按页码查询。
          cursorMode: useCursorMode,
        });
        if (active && revision === requestRevision.current) {
          setResult(nextResult);
          setResultMeta({ scopeKey: requestScopeKey, exactTotal: !useCursorMode });
          setCursors((prev) => {
            const next = { ...prev };
            if (nextResult.nextCursor) {
              next[page + 1] = nextResult.nextCursor;
            } else {
              for (const key of Object.keys(next)) {
                if (Number(key) > page) delete next[Number(key)];
              }
            }
            return next;
          });
        }
      } catch (nextError) {
        if (active) setError(errorText(nextError));
      } finally {
        if (active) setLoading(false);
      }
    });
    return () => { active = false; };
  }, [opened, filters, requestScopeKey, page, pageSize, cursor, validRange, refreshRevision]);

  useEffect(() => {
    if (!opened) return;
    let active = true;
    // 刷新期间保留上一次统计：统计卡片若先卸载再出现，表格上方高度来回变化会让页面滚动位置跳动。
    setStatsError("");
    setStatsLoading(validRange);
    if (!validRange) {
      setStats(null);
      setStatsScopeKey(null);
      return;
    }
    statsTask.current = statsTask.current.then(async () => {
      if (!active) return;
      try {
        const nextStats = await invoke<LogAnalytics>("query_route_request_log_stats", { ...filters, groupBy });
        if (active) {
          if (nextStats.queryable) {
            setStats(nextStats);
            setStatsScopeKey(requestScopeKey);
          } else {
            setStats(null);
            setStatsScopeKey(null);
          }
        }
      } catch (nextError) {
        if (active) {
          setStats(null);
          setStatsScopeKey(null);
          setStatsError(errorText(nextError));
        }
      } finally {
        if (active) setStatsLoading(false);
      }
    });
    return () => { active = false; };
  }, [opened, filters, requestScopeKey, groupBy, validRange, refreshRevision]);

  const clearRequestLogs = useCallback(async () => {
    if (clearInFlight.current) return;
    clearInFlight.current = true;
    setClearing(true);
    setActionNotice(null);
    try {
      const clearResult = await invoke<ClearRouteRequestLogsResult>(
        "clear_route_request_logs",
        {},
      );
      if (clearResult.status !== "ok") {
        throw new Error(clearResult.message || "删除请求日志失败");
      }
      requestRevision.current += 1;
      setLoading(false);
      resetPagination();
      setStats(null);
      setStatsScopeKey(null);
      setRefreshRevision((value) => value + 1);
      setResultMeta({ scopeKey: null, exactTotal: false });
      setResult((current) => current
        ? {
            ...current,
            page: 1,
            total: 0,
            totalPages: 0,
            items: [],
            nextCursor: null,
            hasMore: false,
          }
        : current);
      setClearConfirmationOpened(false);
      setActionNotice({
        tone: "success",
        text: clearResult.removedFileCount > 0
          ? "请求日志已全部删除。"
          : "当前没有需要删除的历史请求日志。",
      });
    } catch (nextError) {
      if (isReadOnlyRejection(nextError)) {
        setClearReadOnly(true);
        setActionNotice({ tone: "readonly", text: READ_ONLY_CLEAR_NOTICE });
      } else {
        setActionNotice({
          tone: "error",
          text: errorText(nextError),
        });
      }
      setClearConfirmationOpened(false);
    } finally {
      clearInFlight.current = false;
      setClearing(false);
    }
  }, [resetPagination]);

  const hasFilters = Boolean(
    search ||
      provider !== "all" ||
      officialAccount !== "all" ||
      model !== "all" ||
      status !== "all" ||
      protocol !== "all" ||
      requestKind !== "all" ||
      timeRange !== "24h",
  );

  const providerIndex = useMemo(
    () => buildRequestLogProviderIndex(catalog.profiles),
    [catalog.profiles],
  );
  const groupByOptions = officialAccounts.length > 0 ? officialGroupByOptions : baseGroupByOptions;
  const streamItems = useMemo(
    () => (result?.items ?? []).map((item, index) => ({ id: `${item.timestampUnixMs}:${item.requestId}`, index, item })),
    [result?.items],
  );
  const paginationScope = {
    page, pageSize, loading, cursors, requestScopeKey, result,
    resultScopeKey: resultMeta.scopeKey, resultHasExactTotal: resultMeta.exactTotal,
    stats, statsScopeKey, statsLoading,
  };
  const pagination = resolveRequestLogPagination({ ...paginationScope, pageJumpInput: "" });
  const statsStale = Boolean(stats && (statsLoading || statsScopeKey !== requestScopeKey));
  const streamScrollRef = useRef<HTMLDivElement>(null);
  const renderStreamRow = useCallback(({ id, index, item }: StreamItem, onOpen: (item: RouteRequestLogItem) => void) => (
    <RequestLogRow
      key={id} rowIndex={index} item={item}
      providerLabel={requestLogProviderLabel(item, catalog.profiles, providerIndex)}
      officialAccountLabel={officialAccountLabel}
      modelLabels={modelLabels}
      selected={selectedItem?.requestId === item.requestId && selectedItem?.timestampUnixMs === item.timestampUnixMs}
      onOpen={onOpen}
      onCopyId={handleCopyId}
    />
  ), [catalog.profiles, providerIndex, officialAccountLabel, modelLabels, selectedItem, handleCopyId]);
  const onRefresh = useCallback(() => {
    setActionNotice(null);
    resetPagination();
    setRefreshRevision(value => value + 1);
  }, [resetPagination]);
  const onOpenClear = useCallback(() => {
    setActionNotice(null);
    setClearConfirmationOpened(true);
  }, []);
  const onDismissNotice = useCallback(() => setActionNotice(null), []);
  const pageSizeControl = useMemo(() => (
    <Select
      aria-label="每页条数"
      className="w-28 shrink-0"
      disabled={loading}
      value={pageSize}
      optionList={pageSizeSelectOptions}
      onChange={(value) => {
        const newPageSize = Number(value);
        if (!Number.isFinite(newPageSize) || newPageSize === pageSize) return;
        setPageSize(newPageSize);
        resetPagination();
      }}
    />
  ), [loading, pageSize, resetPagination]);
  const searchModeControl = useMemo(() => (
    <Select aria-label="搜索方式" className="w-36 shrink-0" {...searchModeFilter} optionList={searchModeOptions} />
  ), [searchModeFilter]);
  const results = useMemo(() => (
    <div className="request-log-results">
      {loading && result ? <div className="request-log-progress" role="progressbar" aria-label="正在刷新请求日志" /> : null}
      {error ? (
        <div className="request-log-state">
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>请求日志加载失败</Alert.Title>
              <Alert.Description>{error}</Alert.Description>
            </Alert.Content>
            <Button size="sm" variant="outline" onClick={() => setRefreshRevision((value) => value + 1)}>
              重试
            </Button>
          </Alert>
        </div>
      ) : result?.status === "unavailable" || result?.queryable === false ? (
        <div className="request-log-state">
          <span className="request-log-state-icon"><IconDatabaseOff aria-hidden="true" /></span>
          <strong>日志暂不可在线查看</strong>
          <p>{unavailableMessage(result?.reason)}</p>
        </div>
      ) : !result && loading ? (
        <div className="request-log-state" role="status">
          <Spinner size="md" />
          <p>正在加载请求日志…</p>
        </div>
      ) : result?.items.length === 0 ? (
        <div className="request-log-state">
          <span className="request-log-state-icon"><IconSearch aria-hidden="true" /></span>
          <strong>{hasFilters ? "没有匹配的请求日志" : "暂无请求日志"}</strong>
          <p>{hasFilters ? "调整搜索或筛选条件后重试。" : "新请求完成后会在这里显示。"}</p>
        </div>
      ) : (
        <div
          className="request-log-stream grid [&_.request-log-td]:py-0!"
          aria-busy={loading}
        >
          <div ref={streamScrollRef} className="request-log-stream-scroll">
            <table
              className="request-log-table border-separate border-spacing-0 w-full text-left [&_.request-log-row]:h-(--reqlog-row-height)! [&_.request-log-cell]:max-h-[calc(var(--reqlog-row-height)-1px)] [&_.request-log-cell]:overflow-y-clip"
              aria-label="请求日志记录，点击行查看详情" aria-rowcount={streamItems.length + 1}
            >
              {streamHeader}
              <VirtualizedRequestLogBody
                className="request-log-stream-body" items={streamItems} scrollContainerRef={streamScrollRef} container={container}
                onOpen={setSelectedItem}
              >
                {renderStreamRow}
              </VirtualizedRequestLogBody>
            </table>
          </div>
        </div>
      )}
    </div>
  ), [result, loading, error, hasFilters, streamItems, container, renderStreamRow]);

  if (!opened) return null;

  return (
    <div className="request-log-workspace flex h-full min-h-0 flex-1 flex-col">
      <div className="request-log-page">
        <RequestLogHeader
          health={stats?.recordingHealth} range={timeRangeFilter} from={customFromFilter} to={customToFilter}
          loading={loading} clearing={clearing} clearReadOnly={clearReadOnly}
          actionNotice={actionNotice} statsError={statsError}
          onRefresh={onRefresh} onOpenClear={onOpenClear} onDismissNotice={onDismissNotice}
        />
        <RequestLogSummary stats={stats} statsLoading={statsStale || statsLoading} />
        <RequestLogStatsCard
          stats={stats} statsLoading={statsStale || statsLoading} groupBy={groupBy} setGroupBy={setGroupBy}
          groupByOptions={groupByOptions} providerOptions={providerOptions} officialAccountLabels={officialAccountLabels}
        />

        <Card className="request-log-records">
          <div className="request-log-card-head">
            <Card.Header>
              <Card.Title>请求明细</Card.Title>
              <Card.Description>点击任意一行查看耗时分解、Token 用量、请求头与路由诊断。</Card.Description>
            </Card.Header>
            {pagination.knownTotal !== null ? (
              <span className="request-log-total" title="当前筛选范围内的请求记录数">
                共 <strong>{pagination.knownTotal.toLocaleString()}</strong> 条
              </span>
            ) : pagination.genuinelyEmpty ? (
              <span className="request-log-total" title="当前筛选范围内的请求记录数">
                共 <strong>0</strong> 条
              </span>
            ) : statsLoading || result ? (
              <span className="request-log-total" title="当前筛选范围内的请求记录数">
                {statsLoading ? "统计中…" : "总数暂不可用"}
              </span>
            ) : null}
          </div>

          <Card.Content className="min-h-0">
            <div className="request-log-records-body">
              <div className="request-log-toolbar">
                <div className="request-log-search">
                  {searchModeControl}
                  <Input
                    className="min-w-0 flex-1"
                    aria-label="搜索请求 ID、会话 ID、供应商、模型或上游"
                    placeholder={
                      searchMode === "requestId"
                        ? "输入精确请求 ID 搜索…"
                        : searchMode === "sessionId"
                          ? "输入精确会话 ID 搜索…"
                          : "搜索请求 ID、会话 ID、供应商、模型或上游"
                    }
                    value={searchInput}
                    leftSection={<IconSearch size={15} className="text-muted" aria-hidden="true" />}
                    rightSection={
                      searchInput ? (
                        <CloseButton aria-label="清空搜索" onPress={() => setSearchInput("")} />
                      ) : undefined
                    }
                    onChange={(event) => setSearchInput(event.currentTarget.value)}
                  />
                </div>
                <RequestLogStatusTabs filter={statusFilter} />
              </div>
              <RequestLogFacets
                provider={providerFilter} officialAccount={officialAccountFilter} model={modelFilter}
                requestKind={requestKindFilter} protocol={protocolFilter} providerOptions={providerOptions}
                officialAccountOptions={officialAccountOptions} modelOptions={modelOptions} setModelsCatalogNeeded={setModelsCatalogNeeded}
              />
              {results}
              {result?.queryable && result.status === "ok" ? (
                <RequestLogPagination
                  {...paginationScope} filters={filters} setPage={setPage}
                >
                  {pageSizeControl}
                </RequestLogPagination>
              ) : null}
            </div>
          </Card.Content>
        </Card>
      </div>
      <RequestLogClearDialog
        clearConfirmationOpened={clearConfirmationOpened} clearing={clearing} setClearConfirmationOpened={setClearConfirmationOpened}
        clearRequestLogs={clearRequestLogs} container={container} standalone={standalone}
      />
      <RequestLogDetailDrawer
        selectedItem={selectedItem} setSelectedItem={setSelectedItem} profiles={catalog.profiles}
        providerIndex={providerIndex} officialAccountLabel={officialAccountLabel}
        handleCopyId={handleCopyId} container={container} standalone={standalone}
      />
      <RequestLogCopyToast store={copyToastStore} />
    </div>
  );
}

const RequestLogHeader = memo(function RequestLogHeader({
  health, range, from, to, loading, clearing, clearReadOnly, actionNotice, statsError, onRefresh, onOpenClear, onDismissNotice,
}: {
  health: LogAnalytics["recordingHealth"];
  range: LogFilterControl;
  from: LogFilterControl;
  to: LogFilterControl;
  loading: boolean;
  clearing: boolean;
  clearReadOnly: boolean;
  actionNotice: ActionNotice | null;
  statsError: string;
  onRefresh: () => void;
  onOpenClear: () => void;
  onDismissNotice: () => void;
}) {
  const dropped = health ? health.droppedFull + health.droppedClosed + health.writeDropped : 0;
  const healthWarning = health && (dropped > 0 || !health.active || health.sampleRatePerMillion < 1_000_000
    || health.writeFailures > 0 || health.observerPanics > 0 || health.writerPanics > 0 || health.shutdownTimeouts > 0);
  const healthTitle = health
    ? `当前记录周期已处理 ${health.entriesWritten.toLocaleString()} 条 · 待写入 ${health.pendingEntries.toLocaleString()} 条 · 异步记录；异常退出可能丢失尚未落盘的日志。${
      healthWarning
        ? ` · 丢弃 ${dropped} 条 · 写入失败 ${health.writeFailures} 次 · 采样省略 ${health.sampledOut} 条 · 记录器异常 ${health.observerPanics + health.writerPanics + health.shutdownTimeouts} 次`
        : ""
    }${health.sampleRatePerMillion < 1_000_000 ? " · 已配置采样，统计不代表全部请求" : ""}`
    : "";
  return (
    <>
      <header className="request-log-header">
        <div className="request-log-heading">
          <div className="request-log-title-row">
            <h1 className="request-log-title">请求日志</h1>
            {health ? (
              <Tooltip content={healthTitle}>
                <Chip
                  size="sm"
                  variant="soft"
                  color={healthWarning ? "warning" : "success"}
                  role={healthWarning ? "alert" : "status"}
                >
                  <i className={`request-log-health-dot${healthWarning ? " is-warning" : ""}`} aria-hidden="true" />
                  {health.active
                    ? "日志记录中"
                    : health.enabled
                      ? "日志记录已停止，请重新开启记录并检查存储"
                      : "日志记录未开启"}
                  <span className="request-log-health-count">· 已处理 {health.entriesWritten.toLocaleString()} 条</span>
                </Chip>
              </Tooltip>
            ) : null}
          </div>
          <p className="request-log-description">查看经 Codey 本地路由转发的每次请求，以及耗时、Token 用量与路由诊断。</p>
        </div>
        <div className="request-log-header-actions">
          {range.value === "custom" ? (
            <>
              <Input
                type="datetime-local"
                aria-label="开始时间"
                title="开始时间"
                className="w-48"
                value={from.value}
                onChange={(event) => from.onChange(event.currentTarget.value)}
              />
              <span className="request-log-range-separator" aria-hidden="true">至</span>
              <Input
                type="datetime-local"
                aria-label="结束时间"
                title="结束时间"
                className="w-48"
                value={to.value}
                onChange={(event) => to.onChange(event.currentTarget.value)}
              />
            </>
          ) : null}
          <Select
            aria-label="请求日志时间范围"
            className="w-36 shrink-0"
            {...range}
            optionList={timeRangeOptions}
          />
          <Button
            variant="outline"
            loading={loading}
            disabled={clearing}
            onClick={onRefresh}
          >
            {loading ? null : <IconRefresh aria-hidden="true" />}
            刷新
          </Button>
          <Button
            variant="destructive-light"
            disabled={loading || clearing || clearReadOnly}
            title={clearReadOnly ? READ_ONLY_CLEAR_NOTICE : undefined}
            onClick={onOpenClear}
          >
            <IconTrash aria-hidden="true" />
            删除请求日志
          </Button>
        </div>
      </header>

      {actionNotice ? (
        <Alert status={actionNotice.tone === "success" ? "success" : actionNotice.tone === "readonly" ? "warning" : "danger"}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              {actionNotice.tone === "success" ? "删除成功" : actionNotice.tone === "readonly" ? "只读访问" : "删除失败"}
            </Alert.Title>
            <Alert.Description>{actionNotice.text}</Alert.Description>
          </Alert.Content>
          <CloseButton aria-label="关闭提示" onPress={onDismissNotice} />
        </Alert>
      ) : null}
      {statsError ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>统计加载失败</Alert.Title>
            <Alert.Description>{statsError}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </>
  );
});

function successRateTone(rate: number | null | undefined) {
  return rate == null ? "" : rate >= 95 ? "is-good" : rate >= 80 ? "is-warn" : "is-bad";
}

const RequestLogSummary = memo(function RequestLogSummary({ stats, statsLoading }: {
  stats: LogAnalytics | null;
  statsLoading: boolean;
}) {
  const statPending = statsLoading ? "正在统计所选范围…" : "暂无统计";
  return (
    <section className={`request-log-summary${statsLoading && stats ? " is-stale" : ""}`} aria-label="范围概览" aria-busy={statsLoading}>
      <Card>
        <div className="request-log-stat">
          <span className="request-log-stat-icon"><IconActivity aria-hidden="true" /></span>
          <div className="request-log-stat-body">
            <span className="request-log-stat-label">总请求数</span>
            <strong className="request-log-stat-value" title={stats ? `${stats.total.toLocaleString()} 条` : undefined}>
              {stats ? formatStatNumber(stats.total) : "—"}
              {stats ? <small>条</small> : null}
            </strong>
            <StatDetail parts={[stats ? "所选时间范围与筛选条件内" : statPending]} />
          </div>
        </div>
      </Card>
      <Card>
        <div className="request-log-stat">
          <span className="request-log-stat-icon"><IconCircleCheck aria-hidden="true" /></span>
          <div className="request-log-stat-body">
            <span className="request-log-stat-label">请求成功率</span>
            <strong className={`request-log-stat-value ${stats ? successRateTone(stats.successRate) : ""}`}>
              {stats?.successRate != null ? `${stats.successRate.toFixed(1)}%` : "—"}
            </strong>
            <StatDetail
              title={stats ? `成功 ${stats.succeededCount.toLocaleString()} · 失败 ${stats.failedCount.toLocaleString()} · 其他 ${(stats.incompleteCount + stats.cancelledCount).toLocaleString()}` : undefined}
              parts={stats
                ? [
                  `成功 ${formatStatNumber(stats.succeededCount)}`,
                  `失败 ${formatStatNumber(stats.failedCount)}`,
                  `其他 ${formatStatNumber(stats.incompleteCount + stats.cancelledCount)}`,
                ]
                : [statPending]}
            />
          </div>
        </div>
      </Card>
      <Card>
        <div className="request-log-stat">
          <span className="request-log-stat-icon"><IconBolt aria-hidden="true" /></span>
          <div className="request-log-stat-body">
            <span className="request-log-stat-label">平均首字耗时 (TTFT)</span>
            <strong className="request-log-stat-value"><DurationValue milliseconds={stats?.avgTtft} /></strong>
            <StatDetail
              title={stats
                ? `平均总耗时 ${formatDuration(stats.avgDuration)} · 平均输出 ${formatTokensPerSecond(stats.avgOutputTokensPerSecond)}（合格请求的全部输出 Token（含思考）除以上游首包后的总响应时间）`
                : undefined}
              parts={stats
                ? [<>总耗时 <DurationValue milliseconds={stats.avgDuration} limits={TOTAL_DURATION_LIMITS_MS} /></>, `输出 ${formatTokensPerSecond(stats.avgOutputTokensPerSecond)}`]
                : [statPending]}
            />
          </div>
        </div>
      </Card>
      <Card>
        <div className="request-log-stat">
          <span className="request-log-stat-icon"><IconCoins aria-hidden="true" /></span>
          <div className="request-log-stat-body">
            <span className="request-log-stat-label">Token 消耗</span>
            <strong className="request-log-stat-value" title={stats ? `${formatTokens(stats.totalTokensSum)} tokens` : undefined}>
              {stats ? formatStatNumber(stats.totalTokensSum) : "—"}
              {stats ? <small>tokens</small> : null}
            </strong>
            <StatDetail
              title={stats ? `输入 ${formatTokens(stats.inputTokensSum)} · 输出 ${formatTokens(stats.outputTokensSum)} · 总量已知 ${stats.totalTokensKnownCount.toLocaleString()} / ${stats.total.toLocaleString()} 条` : undefined}
              parts={stats
                ? [
                  `输入 ${formatStatNumber(stats.inputTokensSum)}`,
                  `输出 ${formatStatNumber(stats.outputTokensSum)}`,
                ]
                : [statPending]}
            />
          </div>
        </div>
      </Card>
      <Card>
        <div className="request-log-stat">
          <span className="request-log-stat-icon"><IconServerBolt aria-hidden="true" /></span>
          <div className="request-log-stat-body">
            <span className="request-log-stat-label">上游首字节</span>
            <strong className="request-log-stat-value"><DurationValue milliseconds={stats?.avgUpstreamFirstByte} /></strong>
            <StatDetail
              parts={stats
                ? [<>路由准备 <DurationValue milliseconds={stats.avgRouterPreUpstream} /></>, <>响应头 <DurationValue milliseconds={stats.avgUpstreamHeader} /></>]
                : [statPending]}
            />
          </div>
        </div>
      </Card>
    </section>
  );
});

const RequestLogStatsCard = memo(function RequestLogStatsCard({
  stats, statsLoading, groupBy, setGroupBy, groupByOptions, providerOptions, officialAccountLabels,
}: {
  stats: LogAnalytics | null;
  statsLoading: boolean;
  groupBy: string;
  setGroupBy: (value: string) => void;
  groupByOptions: LogOptions;
  providerOptions: LogOptions;
  officialAccountLabels: Map<string, string>;
}) {
  const [overviewCollapsed, setOverviewCollapsed] = useState(() => {
    try {
      const stored = window.sessionStorage.getItem("codey_request_logs_overview_collapsed");
      return stored === null ? true : stored === "1";
    } catch {
      return true;
    }
  });

  const toggleOverviewCollapsed = () => {
    setOverviewCollapsed((prev) => {
      const next = !prev;
      try {
        window.sessionStorage.setItem("codey_request_logs_overview_collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };
  if (!stats) return null;
  return (
    <Card className={statsLoading ? "request-log-stale" : undefined} aria-busy={statsLoading}>
      <div className="request-log-card-head">
        <Card.Header>
          <Card.Title>趋势与分组统计</Card.Title>
          <Card.Description>
            成功率包含失败、未完成和中断请求 · {new Date(stats.fromUnixMs).toLocaleString()} 至 {new Date(stats.toUnixMs).toLocaleString()}（不含结束时间）
            {stats.databaseBytes != null ? ` · 存储约 ${((stats.databaseBytes + (stats.walBytes ?? 0)) / 1_048_576).toFixed(1)} MiB` : ""}
          </Card.Description>
        </Card.Header>
        <div className="request-log-card-actions">
          {!overviewCollapsed ? (
            <Select
              aria-label="统计分组"
              className="w-44"
              optionList={groupByOptions}
              value={groupBy}
              onChange={(value) => setGroupBy(String(value))}
            />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleOverviewCollapsed}
            aria-expanded={!overviewCollapsed}
          >
            {overviewCollapsed ? <IconChevronDown aria-hidden="true" /> : <IconChevronUp aria-hidden="true" />}
            {overviewCollapsed ? "展开统计" : "收起统计"}
          </Button>
        </div>
      </div>

      {!overviewCollapsed ? (
        <Card.Content>
          <div className="request-log-insights">
            <section className="request-log-insight">
              <div className="request-log-insight-head">
                <h3>{stats.bucketMs === 3_600_000 ? "每小时" : "每天"}趋势</h3>
                <span>UTC 划分，本地时间显示</span>
              </div>
              <div className="request-log-insight-scroll">
                <Table variant="secondary">
                  <Table.ScrollContainer>
                    <Table.Content aria-label={stats.bucketMs === 3_600_000 ? "每小时趋势" : "每天趋势"}>
                      <Table.Header>
                        <Table.Column id="time" isRowHeader>时间</Table.Column>
                        <Table.Column id="requests" className="text-right">请求数</Table.Column>
                        <Table.Column id="tokens" className="text-right">Token</Table.Column>
                        <Table.Column id="duration" className="text-right">平均耗时</Table.Column>
                        <Table.Column id="firstContent" className="text-right">首段内容</Table.Column>
                      </Table.Header>
                      <Table.Body
                        items={stats.trend}
                        renderEmptyState={() => (
                          <span className="request-log-insight-empty">所选时间范围暂无趋势数据</span>
                        )}
                      >
                        {(bucket) => (
                          <Table.Row id={bucket.timestampUnixMs}>
                            <Table.Cell className="whitespace-nowrap tabular-nums">
                              {new Date(bucket.timestampUnixMs).toLocaleString(undefined, {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </Table.Cell>
                            <Table.Cell className="text-right font-semibold tabular-nums">
                              {bucket.total.toLocaleString()}
                            </Table.Cell>
                            <Table.Cell className="text-right tabular-nums">
                              {formatTokens(bucket.totalTokensSum)}
                            </Table.Cell>
                            <Table.Cell className="text-right tabular-nums">
                              <DurationValue milliseconds={bucket.avgDuration} limits={TOTAL_DURATION_LIMITS_MS} />
                            </Table.Cell>
                            <Table.Cell className="text-right tabular-nums">
                              <DurationValue milliseconds={bucket.avgDownstreamFirstContent} />
                            </Table.Cell>
                          </Table.Row>
                        )}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table>
              </div>
            </section>

            <section className="request-log-insight">
              <div className="request-log-insight-head">
                <h3>{groupByLabels[groupBy] || "所选维度"}统计</h3>
                <span>{stats.groupsTruncated ? "最多展示 50 组" : `共 ${stats.groups.length} 组`}</span>
              </div>
              <div className="request-log-insight-scroll">
                <Table variant="secondary">
                  <Table.ScrollContainer>
                    <Table.Content aria-label={`${groupByLabels[groupBy] || "所选维度"}统计`}>
                      <Table.Header>
                        <Table.Column id="group" isRowHeader>分组</Table.Column>
                        <Table.Column id="requests" className="text-right">请求数</Table.Column>
                        <Table.Column id="tokens" className="text-right">Token</Table.Column>
                        <Table.Column id="successRate" className="text-right">成功率</Table.Column>
                      </Table.Header>
                      <Table.Body
                        items={stats.groups}
                        renderEmptyState={() => (
                          <span className="request-log-insight-empty">所选分组暂无数据</span>
                        )}
                      >
                        {(group) => {
                          const rate = group.successRate;
                          const label = (groupBy === "provider"
                            ? providerOptions.find((option) => option.value === group.key)?.label
                            : groupBy === "official_account"
                              ? officialAccountLabels.get(group.key)
                              : undefined) || group.key || "未知";
                          return (
                            <Table.Row id={group.key}>
                              <Table.Cell>
                                <span className="request-log-insight-label" title={label}>{label}</span>
                              </Table.Cell>
                              <Table.Cell className="text-right font-semibold tabular-nums">
                                {group.total.toLocaleString()}
                              </Table.Cell>
                              <Table.Cell className="text-right tabular-nums">
                                {formatTokens(group.totalTokensSum)}
                              </Table.Cell>
                              <Table.Cell className="text-right tabular-nums">
                                <span className={`request-log-rate ${successRateTone(rate)}`}>
                                  {rate != null ? `${rate.toFixed(1)}%` : "—"}
                                </span>
                              </Table.Cell>
                            </Table.Row>
                          );
                        }}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table>
              </div>
            </section>
          </div>
        </Card.Content>
      ) : null}
    </Card>
  );
});

const RequestLogStatusTabs = memo(function RequestLogStatusTabs({ filter }: {
  filter: LogFilterControl;
}) {
  return (
    <div className="request-log-status">
      <Tabs
        selectedKey={filter.value}
        onSelectionChange={filter.onChange}
      >
        <Tabs.ListContainer>
          <Tabs.List aria-label="按状态筛选请求日志">
            {statusSegmentOptions.map((option) => (
              <Tabs.Tab key={option.value} id={option.value}>
                <span className="request-log-tab-label">
                  {option.tone ? <i className={`request-log-result-dot ${option.tone}`} aria-hidden="true" /> : null}
                  {option.label}
                </span>
                <Tabs.Indicator />
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
    </div>
  );
});

const RequestLogFacets = memo(function RequestLogFacets({
  provider, model, officialAccount, protocol, requestKind, providerOptions, officialAccountOptions, modelOptions, setModelsCatalogNeeded,
}: {
  provider: LogFilterControl;
  model: LogFilterControl;
  officialAccount: LogFilterControl;
  protocol: LogFilterControl;
  requestKind: LogFilterControl;
  providerOptions: LogOptions;
  officialAccountOptions: LogOptions;
  modelOptions: LogOptions;
  setModelsCatalogNeeded: (needed: boolean) => void;
}) {
  return (
    <div className="request-log-facets">
      <Select
        aria-label="按供应商筛选请求日志"
        className="w-40 shrink-0"
        filter
        optionList={providerOptions}
        {...provider}
      />

      {officialAccountOptions.length > 1 ? <Select
        aria-label="按官方账号筛选请求日志"
        className="w-44 shrink-0"
        filter
        optionList={officialAccountOptions}
        {...officialAccount}
      /> : null}

      <Select
        aria-label="按请求模型筛选请求日志"
        className="w-44 shrink-0"
        filter
        optionList={modelOptions}
        {...model}
        onOpenChange={(open) => {
          if (open) setModelsCatalogNeeded(true);
        }}
      />

      <Select
        aria-label="按上游协议筛选请求日志"
        className="w-36 shrink-0"
        optionList={protocolOptions}
        {...protocol}
      />

      <Select
        aria-label="按请求类型筛选请求日志"
        className="w-36 shrink-0"
        optionList={requestKindOptions}
        {...requestKind}
      />
    </div>
  );
});

const RequestLogPagination = memo(function RequestLogPagination({
  filters, setPage, children, ...scope
}: Omit<RequestLogPaginationInput, "pageJumpInput"> & {
  filters: object;
  setPage: (page: number) => void;
  children: React.ReactNode;
}) {
  const { page, pageSize, loading, statsLoading } = scope;
  const [pageJumpInput, setPageJumpInput] = useState(String(page));
  useEffect(() => setPageJumpInput(String(page)), [page, pageSize, filters]);
  const pagination = resolveRequestLogPagination({ ...scope, pageJumpInput });
  const goToPage = (nextPage: number) => {
    if (!pagination.canNavigateToPage(nextPage)) return;
    setPageJumpInput(String(nextPage));
    setPage(nextPage);
  };
  return (
    <div className="request-log-pagination">
      <span className="request-log-pagination-summary">
        {pagination.summaryText}
      </span>
      <div className="request-log-pagination-controls">
        {children}
        <Pagination size="sm" aria-label="请求日志分页" className="w-auto">
            <Pagination.Content>
              <Pagination.Item>
                <Pagination.Previous
                  isDisabled={!pagination.canGoPrevious}
                  aria-label="上一页"
                  onPress={() => goToPage(page - 1)}
                >
                  <Pagination.PreviousIcon />
                </Pagination.Previous>
              </Pagination.Item>
              {pagination.pageEntries.map((entry, index) =>
                entry === "ellipsis" ? (
                  <Pagination.Item key={`ellipsis-${index}`}>
                    <Pagination.Ellipsis />
                  </Pagination.Item>
                ) : (
                  <Pagination.Item key={entry}>
                    <Pagination.Link
                      isActive={entry === page}
                      isDisabled={loading}
                      aria-label={`第 ${entry} 页`}
                      onPress={() => goToPage(entry)}
                    >
                      {entry}
                    </Pagination.Link>
                  </Pagination.Item>
                ),
              )}
              <Pagination.Item>
                <Pagination.Next
                  isDisabled={!pagination.canGoNext}
                  aria-label="下一页"
                  onPress={() => goToPage(page + 1)}
                >
                  <Pagination.NextIcon />
                </Pagination.Next>
              </Pagination.Item>
            </Pagination.Content>
          </Pagination>
          <form
            className="request-log-page-jump"
            aria-label="跳转页码"
            onSubmit={(event) => {
              event.preventDefault();
              if (pagination.validJumpPage) goToPage(pagination.jumpPage);
            }}
          >
            <span>前往</span>
            <Input
              aria-label="跳转到指定页"
              className="w-16"
              type="text"
              inputMode="numeric"
              pattern="[0-9]+"
              title={
                pagination.totalPages !== null
                  ? `请输入 1 到 ${pagination.totalPages} 之间的整数页码`
                  : statsLoading
                    ? "正在统计总页数，暂不可跳转指定页"
                    : "总数暂不可用，请使用上一页或下一页翻页"
              }
              value={pageJumpInput}
              disabled={loading || !pagination.canJumpToArbitraryPage}
              aria-invalid={pagination.canJumpToArbitraryPage && pageJumpInput !== "" && !pagination.validJumpPage}
              onChange={(event) => setPageJumpInput(event.target.value)}
            />
            <span>页</span>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={loading || !pagination.canJumpToArbitraryPage || !pagination.validJumpPage}
            >
              跳转
            </Button>
          </form>
      </div>
    </div>
  );
});

const RequestLogClearDialog = memo(function RequestLogClearDialog({ clearConfirmationOpened, clearing, setClearConfirmationOpened, clearRequestLogs, container, standalone }: {
  clearConfirmationOpened: boolean;
  clearing: boolean;
  setClearConfirmationOpened: (open: boolean) => void;
  clearRequestLogs: () => Promise<void>;
  container: HTMLElement | null;
  standalone: boolean;
}) {
  return (
    <Dialog
      open={clearConfirmationOpened}
      onOpenChange={(nextOpened) => {
        if (!nextOpened && !clearing) setClearConfirmationOpened(false);
      }}
    >
      {clearConfirmationOpened ? (
        <DialogContent
          className="w-[min(460px,calc(100vw-32px))]"
          container={standalone ? document.body : container}
          onEscapeKeyDown={(event) => {
            if (clearing) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (clearing) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>删除全部请求日志？</DialogTitle>
            <DialogDescription>
              这会删除全部历史请求日志，且不可恢复。正在进行的请求完成后仍可能产生新的日志。
            </DialogDescription>
          </DialogHeader>
          <Alert status="danger" className="mt-4">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>此操作只删除请求日志，不会关闭日志记录；后续请求仍会继续记录。</Alert.Description>
            </Alert.Content>
          </Alert>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={clearing}
              onClick={() => setClearConfirmationOpened(false)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={clearing}
              aria-busy={clearing}
              onClick={() => void clearRequestLogs()}
            >
              {clearing ? (
                <IconLoader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <IconTrash aria-hidden="true" />
              )}
              {clearing ? "正在删除…" : "确认删除全部日志"}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
});

const RequestLogDetailDrawer = memo(function RequestLogDetailDrawer({
  selectedItem, setSelectedItem, container, standalone, profiles, providerIndex, officialAccountLabel, handleCopyId,
}: {
  selectedItem: RouteRequestLogItem | null;
  setSelectedItem: (item: RouteRequestLogItem | null) => void;
  container: HTMLElement | null;
  standalone: boolean;
  profiles: RequestLogCatalog["profiles"];
  providerIndex: RequestLogProviderIndex;
  officialAccountLabel: (id?: string | null) => string;
  handleCopyId: CopyIdHandler;
}) {
  return (
    <Drawer open={selectedItem != null} onOpenChange={(open) => { if (!open) setSelectedItem(null); }}>
      {selectedItem ? (
        <DrawerContent className="request-log-drawer w-[640px]" container={standalone ? null : container}>
          <DrawerHeader>
            <div className="request-log-detail-title">
              <DrawerTitle>请求详情</DrawerTitle>
              {(() => {
                const pres = statusPresentation[selectedItem.status] ?? {
                  label: selectedItem.status || "未知",
                  color: "default" as const,
                };
                return (
                  <Chip size="sm" variant={pres.color === "default" ? "secondary" : "soft"} color={pres.color}>
                    {pres.label}
                  </Chip>
                );
              })()}
              {selectedItem.statusCode != null ? (
                <Chip size="sm" variant="secondary">HTTP {selectedItem.statusCode}</Chip>
              ) : null}
            </div>
            <DrawerDescription className="request-log-detail-subtitle">
              {formatTimestamp(selectedItem.timestampUnixMs)} · {selectedItem.requestId}
            </DrawerDescription>
          </DrawerHeader>

          <DrawerBody>
            <div className="request-log-detail">
              <section className="request-log-panel" aria-label="耗时">
                <div className="request-log-panel-head">
                  <h4 className="request-log-panel-title">端到端耗时分解</h4>
                  <strong className="request-log-panel-figure"><DurationValue milliseconds={selectedItem.totalDurationMs} limits={TOTAL_DURATION_LIMITS_MS} /></strong>
                </div>
                <div className="request-log-rows">
                  <div className="request-log-kv">
                    <span>端到端首内容 (TTFT)</span>
                    <strong className="is-accent"><DurationValue milliseconds={selectedItem.downstreamFirstContentMs ?? selectedItem.ttftMs} /></strong>
                  </div>
                  {selectedItem.routerPreUpstreamMs != null ? (
                    <div className="request-log-kv">
                      <span>路由前置耗时</span>
                      <strong><DurationValue milliseconds={selectedItem.routerPreUpstreamMs} /></strong>
                    </div>
                  ) : null}
                  {selectedItem.upstreamFirstByteMs != null ? (
                    <div className="request-log-kv">
                      <span>上游首包耗时</span>
                      <strong><DurationValue milliseconds={selectedItem.upstreamFirstByteMs} /></strong>
                    </div>
                  ) : null}
                  {selectedItem.upstreamHeaderMs != null ? (
                    <div className="request-log-kv">
                      <span>上游响应头耗时</span>
                      <strong><DurationValue milliseconds={selectedItem.upstreamHeaderMs} /></strong>
                    </div>
                  ) : null}
                  {selectedItem.queueDelayMs > 0 ? (
                    <div className="request-log-kv">
                      <span>排队延迟</span>
                      <strong className="is-warning"><DurationValue milliseconds={selectedItem.queueDelayMs} /></strong>
                    </div>
                  ) : null}
                  <div className="request-log-kv" title="全部输出 Token（含思考）除以上游首包后的响应时间；计时不完整或输出样本不足时未知">
                    <span>输出速度</span>
                    <strong>{formatTokensPerSecond(selectedItem.outputTokensPerSecond)}</strong>
                  </div>
                </div>
              </section>

              <section className="request-log-panel" aria-label="Token 使用量">
                <h4 className="request-log-panel-title">Token 使用量</h4>
                {selectedItem.totalTokens == null ? (
                  <p className="request-log-panel-note">
                    {usageUnavailablePresentation(selectedItem.usageUnavailableReason).label}：
                    {usageUnavailablePresentation(selectedItem.usageUnavailableReason).message}
                  </p>
                ) : (
                  <dl className="request-log-fields">
                    <div>
                      <dt>总 Token</dt>
                      <dd className="is-large">{formatTokens(selectedItem.totalTokens)}</dd>
                    </div>
                    <div>
                      <dt>缓存输入 Token</dt>
                      <dd className="is-large">{formatTokens(selectedItem.cachedInputTokens)}</dd>
                    </div>
                    <div>
                      <dt>输入 Token</dt>
                      <dd className="is-mono">{formatTokens(selectedItem.inputTokens)}</dd>
                    </div>
                    <div>
                      <dt>输出 Token</dt>
                      <dd className="is-mono">{formatTokens(selectedItem.outputTokens)}</dd>
                    </div>
                    {selectedItem.reasoningOutputTokens != null ? (
                      <div>
                        <dt>思考输出 Token</dt>
                        <dd className="is-mono">{formatTokens(selectedItem.reasoningOutputTokens)}</dd>
                      </div>
                    ) : null}
                    {selectedItem.cacheCreationInputTokens != null ? (
                      <div>
                        <dt>缓存创建 Token</dt>
                        <dd className="is-mono">{formatTokens(selectedItem.cacheCreationInputTokens)}</dd>
                      </div>
                    ) : null}
                  </dl>
                )}
              </section>

              <section className="request-log-panel" aria-label="模型与路由">
                <h4 className="request-log-panel-title">模型与路由</h4>
                <dl className="request-log-fields">
                  <div>
                    <dt>供应商</dt>
                    <dd>{requestLogProviderLabel(selectedItem, profiles, providerIndex)}</dd>
                  </div>
                  {selectedItem.officialAccountId ? (
                    <div>
                      <dt>官方账号</dt>
                      <dd title={officialAccountLabel(selectedItem.officialAccountId)}>
                        {officialAccountLabel(selectedItem.officialAccountId)}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>请求模型</dt>
                    <dd>{selectedItem.model || selectedItem.requestedModel || "—"}</dd>
                  </div>
                  <div>
                    <dt>实际使用模型</dt>
                    <dd>{selectedItem.upstreamResponseModel?.trim() || "上游未回报"}</dd>
                  </div>
                  {selectedItem.requestedModel.trim()
                  && !modelIdsEqual(selectedItem.requestedModel, selectedItem.model || selectedItem.requestedModel) ? (
                    <div>
                      <dt>Codex 选择器</dt>
                      <dd className="is-mono" title="Codex 请求 Codey 时选择的模型 ID，带线路前缀">
                        {selectedItem.requestedModel}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>计费档位（请求 / 实际）</dt>
                    <dd>{selectedItem.requestedServiceTier || "未记录"} / {selectedItem.serviceTier || "未确认"}</dd>
                  </div>
                  <div>
                    <dt>思考强度 / 预算</dt>
                    <dd>{reasoningLabel(selectedItem)}</dd>
                  </div>
                  <div>
                    <dt>上游传输方式</dt>
                    <dd>
                      <Chip
                        size="sm"
                        variant="soft" color="accent"
                      >
                        {selectedItem.upstreamTransport === "http_sse" ? "SSE" : (selectedItem.upstreamTransport || "—").toUpperCase()}
                      </Chip>
                    </dd>
                  </div>
                  <div>
                    <dt>上游域名</dt>
                    <dd className="is-mono" title={selectedItem.upstreamAuthority || undefined}>
                      {selectedItem.upstreamAuthority || "—"}
                    </dd>
                  </div>
                  {selectedItem.subagent ? (
                    <div>
                      <dt>子代理请求</dt>
                      <dd>是</dd>
                    </div>
                  ) : null}
                  {selectedItem.protocolBridge ? (
                    <div>
                      <dt>协议桥接</dt>
                      <dd className="is-mono">{selectedItem.protocolBridge}</dd>
                    </div>
                  ) : null}
                  {selectedItem.upstreamRequestId ? (
                    <div className="is-wide">
                      <dt>上游请求 ID</dt>
                      <dd className="is-mono">{selectedItem.upstreamRequestId}</dd>
                    </div>
                  ) : null}
                  {selectedItem.codexSessionId ? (
                    <div className="is-wide">
                      <dt>Codex 会话 ID</dt>
                      <dd className="request-log-field-inline is-mono">
                        {selectedItem.codexSessionIsParent ? (
                          <Chip size="sm" variant="secondary">父会话</Chip>
                        ) : null}
                        <span className="truncate">{selectedItem.codexSessionId}</span>
                        <Button
                          size="xs"
                          variant="link"
                          onClick={() => handleCopyId(selectedItem.codexSessionId!, { kind: "session", label: selectedItem.codexSessionIsParent ? "父会话 ID" : "会话 ID" })}
                        >
                          复制
                        </Button>
                      </dd>
                    </div>
                  ) : null}
                  {selectedItem.requestInputState || selectedItem.upstreamInputState ? (
                    <div className="is-wide">
                      <dt>请求体 input 形态（客户端 / 发往上游）</dt>
                      <dd className="request-log-field-stack">
                        <span className={isEmptyInputArray(selectedItem.requestInputState, selectedItem.requestInputItems) ? "is-danger" : undefined}>
                          客户端：
                          {requestShapeText(
                            selectedItem.requestInputState,
                            selectedItem.requestInputItems,
                            selectedItem.requestHasPreviousResponseId,
                          ) ?? "未记录"}
                          {selectedItem.requestBytes != null ? ` · ${formatBytes(selectedItem.requestBytes)}` : ""}
                        </span>
                        <span className={isEmptyInputArray(selectedItem.upstreamInputState, selectedItem.upstreamInputItems) ? "is-danger" : undefined}>
                          上游：
                          {requestShapeText(
                            selectedItem.upstreamInputState,
                            selectedItem.upstreamInputItems,
                            selectedItem.upstreamHasPreviousResponseId,
                          ) ?? "未记录"}
                          {selectedItem.upstreamBytes != null ? ` · ${formatBytes(selectedItem.upstreamBytes)}` : ""}
                        </span>
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </section>

              <RequestLogRouteDiagnostics item={selectedItem} />

              <section className="request-log-panel" aria-label="请求头与响应头">
                <h4 className="request-log-panel-title">请求头与响应头</h4>
                {([
                  ["请求头（Codey 发往上游，敏感值已脱敏）", selectedItem.upstreamRequestHeaders, "上游请求头", "请求头内容"],
                  ["响应头（上游返回，敏感值已脱敏）", selectedItem.upstreamResponseHeaders, "上游响应头", "响应头内容"],
                ] as const).map(([title, headers, copyLabel, copySubtext]) => (
                  <div key={copyLabel} className="request-log-code">
                    <div className="request-log-code-head">
                      <span>{title}</span>
                      {headers ? (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`复制${copyLabel}`}
                          title={`复制${copyLabel}`}
                          onClick={() => handleCopyId(headers, { label: copyLabel, subtext: copySubtext })}
                        >
                          <IconCopy aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                    {headers ? <pre>{headers}</pre> : <p className="request-log-panel-note">未记录</p>}
                  </div>
                ))}
              </section>

              {(selectedItem.status !== "succeeded" || selectedItem.fallbackCount > 0 || selectedItem.upstreamErrorSummary || selectedItem.errorCode) ? (
                <section className="request-log-panel is-danger" aria-label="异常与诊断">
                  <h4 className="request-log-panel-title">异常与诊断</h4>
                  <div className="request-log-rows">
                    {selectedItem.errorCode ? (
                      <div className="request-log-kv">
                        <span>错误码</span>
                        <code>{selectedItem.errorCode}</code>
                      </div>
                    ) : null}
                    {selectedItem.upstreamErrorSummary ? (
                      <div className="request-log-code">
                        <div className="request-log-code-head"><span>上游错误内容（已脱敏）</span></div>
                        <pre>{selectedItem.upstreamErrorSummary}</pre>
                      </div>
                    ) : null}
                    {(() => {
                      const canc = cancellationPresentation(selectedItem);
                      return canc ? (
                        <p className="request-log-panel-note">
                          <strong>中断原因 · {canc.label}：</strong>{canc.message}
                        </p>
                      ) : null;
                    })()}
                    {selectedItem.fallbackCount > 0 ? (
                      <div className="request-log-kv">
                        <span>回退与重试</span>
                        <strong>
                          {selectedItem.fallbackCount} 次
                          {selectedItem.fallbackReason ? ` · ${fallbackReasonLabels[selectedItem.fallbackReason] ?? selectedItem.fallbackReason}` : ""}
                        </strong>
                      </div>
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          </DrawerBody>

          <DrawerFooter>
            <Button variant="outline" onClick={() => setSelectedItem(null)}>
              关闭
            </Button>
            <Button
              variant="default"
              onClick={() => handleCopyId(JSON.stringify(selectedItem, null, 2), { label: "完整日志 JSON" })}
            >
              <IconCopy aria-hidden="true" />
              复制完整 JSON
            </Button>
          </DrawerFooter>
        </DrawerContent>
      ) : null}
    </Drawer>
  );
});

const RequestLogCopyToast = memo(function RequestLogCopyToast({ store }: {
  store: ReturnType<typeof createCopyToastStore>;
}) {
  const copyToast = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (!copyToast) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-auto fixed bottom-6 right-6 z-[1000] flex max-w-[min(420px,calc(100vw-32px))] items-center gap-2.5 rounded-xl border border-[rgb(var(--codey-ink-rgb,0,0,0))]/10 bg-[var(--codey-surface,#fff)]/95 px-4 py-3 text-xs text-[var(--codey-text,#1d1d1f)] shadow-[0_12px_32px_rgba(0,0,0,0.14)] backdrop-blur-2xl transition-all duration-200"
    >
      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-50 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400">
        <IconCheck size={15} stroke={2.5} aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="m-0 font-medium text-[var(--codey-text,#1d1d1f)]">{copyToast.text}</p>
        {copyToast.subtext ? (
          <p className="m-0 mt-0.5 truncate font-mono text-[11px] text-[var(--codey-subtle,#8e8e93)]">
            {copyToast.subtext}
          </p>
        ) : null}
      </div>
      <button
        type="button"
        className="ml-1 -mr-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-[var(--codey-subtle,#8e8e93)] hover:bg-[rgb(var(--codey-ink-rgb,0,0,0))]/5 hover:text-[var(--codey-text,#1d1d1f)]"
        onClick={() => store.set(null)}
        aria-label="关闭提示"
      >
        <IconX size={14} aria-hidden="true" />
      </button>
    </div>
  );
});
