import { useCallback, useEffect, useRef, useState } from "react";

import { invoke } from "../../../api";
import { errorText } from "../../../appUtils";
import { recordingIncomplete } from "../../../officialAccountWindowUsage";
import type { LogAnalytics, LogSummary } from "../../../usageAnalysis";
import type { RouteStats } from "../model/types";

const REFRESH_INTERVAL_MS = 60_000;
// 小时分布的复用时长取刷新间隔的一半：收起再展开时不重复读取，每轮整表刷新后又一定会跟着更新。
const TREND_TTL_MS = REFRESH_INTERVAL_MS / 2;
const TREND_BUCKETS = 24;

export type RouteStatsState =
  /** 请求日志未开启，不发起查询。 */
  | { status: "disabled" }
  | { status: "loading" }
  | { status: "ok"; byProvider: Record<string, RouteStats>; fetchedAt: number; incomplete: boolean }
  /** 日志格式不支持在线统计。 */
  | { status: "unavailable"; message: string }
  | { status: "error"; message: string };

export type RouteTrend =
  | { status: "loading" }
  | { status: "ok"; bars: number[]; stats: RouteStats; fetchedAt: number }
  | { status: "error"; message: string };

function toRouteStats(summary: Pick<LogSummary, "total" | "succeededCount" | "successRate" | "avgTtft">): RouteStats {
  return {
    total: summary.total,
    succeeded: summary.succeededCount,
    successRate: summary.successRate,
    avgTtftMs: summary.avgTtft,
  };
}

/** 把按供应商分组的统计结果整理成按 providerId 索引的近 24 小时摘要。 */
export function routeStatsFromAnalytics(analytics: Pick<LogAnalytics, "groups">): Record<string, RouteStats> {
  const byProvider: Record<string, RouteStats> = Object.create(null);
  for (const group of analytics.groups) {
    if (group.key) byProvider[group.key] = toRouteStats(group);
  }
  return byProvider;
}

/** 把小时分桶对齐成固定 24 根柱子，没有请求的小时补 0，最新的小时在最右。 */
export function trendBars(analytics: Pick<LogAnalytics, "trend" | "bucketMs" | "toUnixMs">, buckets = TREND_BUCKETS) {
  const bucketMs = analytics.bucketMs;
  if (!Number.isFinite(bucketMs) || bucketMs <= 0) return Array.from({ length: buckets }, () => 0);
  const last = Math.floor((analytics.toUnixMs - 1) / bucketMs) * bucketMs;
  const totals = new Map(analytics.trend.map((bucket) => [bucket.timestampUnixMs, bucket.total]));
  return Array.from({ length: buckets }, (_, index) => totals.get(last - (buckets - 1 - index) * bucketMs) ?? 0);
}

/**
 * 线路的近 24 小时请求数、成功率与首字延迟，取自本地请求日志的既有统计接口。
 * 一次查询按供应商分组覆盖全部线路；展开某条线路时再单独读取它的小时分布。
 */
export function useRoute24hStats({ active, enabled }: {
  /** 「线路与模型」页是否正显示。 */
  active: boolean;
  /** 本地路由与请求日志都已开启。 */
  enabled: boolean;
}) {
  const [state, setState] = useState<RouteStatsState>(enabled ? { status: "loading" } : { status: "disabled" });
  const [trends, setTrends] = useState<Record<string, RouteTrend>>({});
  const sequence = useRef(0);
  const trendSequence = useRef(new Map<string, number>());
  const trendsRef = useRef(trends);
  trendsRef.current = trends;
  const liveRef = useRef(false);
  liveRef.current = active && enabled;

  const refresh = useCallback(async () => {
    if (!liveRef.current) return;
    const ticket = ++sequence.current;
    setState((current) => current.status === "ok" ? current : { status: "loading" });
    try {
      // 不带时间范围时后端统计最近 24 小时。分组上限 50 个供应商，超出的线路没有统计，显示为无数据。
      const analytics = await invoke<LogAnalytics>("query_route_request_log_stats", { groupBy: "provider" });
      if (ticket !== sequence.current) return;
      if (!analytics.queryable) {
        setState({
          status: "unavailable",
          message: analytics.reason === "ndjson_not_queryable" ? "当前日志格式不支持在线统计" : "请求日志暂不可统计",
        });
        return;
      }
      setState({
        status: "ok",
        byProvider: routeStatsFromAnalytics(analytics),
        fetchedAt: Date.now(),
        incomplete: recordingIncomplete(analytics.recordingHealth),
      });
    } catch (error) {
      if (ticket === sequence.current) setState({ status: "error", message: errorText(error) });
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      sequence.current += 1;
      setState({ status: "disabled" });
      setTrends((current) => (Object.keys(current).length === 0 ? current : {}));
      return;
    }
    if (!active) return;
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      // 页面隐藏后，仍在途的响应不再写回。
      sequence.current += 1;
    };
  }, [active, enabled, refresh]);

  /** 读取一条线路的小时分布；新鲜结果直接复用，同一线路只保留最后一次请求的结果。 */
  const loadTrend = useCallback(async (providerId: string, force = false) => {
    if (!liveRef.current || !providerId) return;
    const cached = trendsRef.current[providerId];
    if (!force && cached?.status === "ok" && Date.now() - cached.fetchedAt < TREND_TTL_MS) return;
    if (!force && cached?.status === "loading") return;
    const ticket = (trendSequence.current.get(providerId) ?? 0) + 1;
    trendSequence.current.set(providerId, ticket);
    const current = () => trendSequence.current.get(providerId) === ticket;
    if (cached?.status !== "ok") setTrends((all) => ({ ...all, [providerId]: { status: "loading" } }));
    try {
      const analytics = await invoke<LogAnalytics>("query_route_request_log_stats", { provider: providerId });
      if (!current()) return;
      setTrends((all) => ({
        ...all,
        [providerId]: analytics.queryable
          ? { status: "ok", bars: trendBars(analytics), stats: toRouteStats(analytics), fetchedAt: Date.now() }
          : { status: "error", message: "当前日志格式不支持在线统计" },
      }));
    } catch (error) {
      if (current()) setTrends((all) => ({ ...all, [providerId]: { status: "error", message: errorText(error) } }));
    }
  }, []);

  return { state, trends, refresh, loadTrend };
}

export type Route24hStats = ReturnType<typeof useRoute24hStats>;
