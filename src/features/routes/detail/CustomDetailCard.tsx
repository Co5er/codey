import { IconListSearch } from "@tabler/icons-react";

import type { RouteCompactionStatus } from "../../../remoteCompactionStatus";
import type { RouteStatsState, RouteTrend } from "../data/useRoute24hStats";
import {
  displayUrl,
  formatLatency,
  formatRequestCount,
  formatSuccessRate,
  routeProtocolLabel,
} from "../model/formatters";
import { summarizeHeaders } from "../model/routeDraft";
import type { RouteRow } from "../model/routeRows";
import type { RouteStats } from "../model/types";

/** 近 24 小时每小时的请求数，最新一小时在最右。 */
export function TrendBars({ bars }: { bars: readonly number[] }) {
  const peak = Math.max(1, ...bars);
  const total = bars.reduce((sum, value) => sum + value, 0);
  return (
    <div className="rt-spark" role="img" aria-label={`近 24 小时每小时请求数，共 ${formatRequestCount(total)} 次`}>
      {bars.map((value, index) => (
        <span
          key={index}
          className={value === 0 ? "rt-spark-bar is-empty" : "rt-spark-bar"}
          style={{ height: `${value === 0 ? 0 : Math.max(8, Math.round(value / peak * 100))}%` }}
          title={`${bars.length - 1 - index === 0 ? "最近 1 小时" : `${bars.length - 1 - index} 小时前`}：${formatRequestCount(value)} 次`}
        />
      ))}
    </div>
  );
}

export type RouteHealthProps = {
  statsState: RouteStatsState["status"];
  stats: RouteStats | null;
  trend: RouteTrend | undefined;
  /** 本地路由运行时才能打开请求日志页。 */
  locked: boolean;
  onEnableRequestLog: () => void;
};

/** 线路健康摘要：只展示请求日志里真实记录的数字，没有记录时给出原因而不是空图表。 */
export function RouteHealth({ statsState, stats, trend, locked, onEnableRequestLog }: RouteHealthProps) {
  if (statsState === "disabled") {
    return (
      <div className="rt-health-empty">
        <p>开启请求日志后，这里显示该线路近 24 小时的请求数、成功率与首字延迟</p>
        <button type="button" className="rt-btn is-tint" disabled={locked} onClick={onEnableRequestLog}>开启请求日志</button>
      </div>
    );
  }
  if (statsState === "unavailable") {
    return <p className="rt-pane-empty">当前日志格式不支持在线统计</p>;
  }
  if (statsState === "error") {
    return <p className="rt-pane-empty">近 24 小时统计读取失败，稍后会自动重试</p>;
  }
  const summary = trend?.status === "ok" ? trend.stats : stats;
  if (!summary && statsState === "loading") return <p className="rt-pane-empty">统计中…</p>;
  if (!summary || summary.total === 0) {
    return <p className="rt-pane-empty">近 24 小时没有经过该线路的请求</p>;
  }
  return (
    <>
      {trend?.status === "ok" ? <TrendBars bars={trend.bars} /> : <div className="rt-spark is-pending" aria-hidden="true" />}
      <div className="rt-kpis">
        <div className="rt-kpi"><span>请求</span><b>{formatRequestCount(summary.total)}</b></div>
        <div className="rt-kpi"><span>成功率</span><b>{formatSuccessRate(summary.successRate)}</b></div>
        <div className="rt-kpi"><span>首字延迟</span><b>{formatLatency(summary.avgTtftMs)}</b></div>
      </div>
    </>
  );
}

export type CustomDetailCardProps = {
  row: RouteRow;
  statsState: RouteStatsState["status"];
  trend: RouteTrend | undefined;
  compaction: RouteCompactionStatus;
  maskSensitive: boolean;
  locked: boolean;
  /** 请求日志页需要本地路由正在运行。 */
  canOpenLogs: boolean;
  onEdit: () => void;
  onOpenRequestLogs: () => void;
  onEnableRequestLog: () => void;
};

/** 展开托盘右卡（第三方线路）：近 24 小时健康度与连接摘要，编辑入口直达抽屉。 */
export function CustomDetailCard({
  row,
  statsState,
  trend,
  compaction,
  maskSensitive,
  locked,
  canOpenLogs,
  onEdit,
  onOpenRequestLogs,
  onEnableRequestLog,
}: CustomDetailCardProps) {
  const profile = row.profile!;
  return (
    <section className="rt-pane rt-pane-side" aria-label={`${row.label} 的健康度与连接`}>
      <header className="rt-pane-head">
        <h3>近 24 小时</h3>
        <div className="rt-pane-actions">
          {statsState !== "disabled" ? (
            <button
              type="button"
              className="rt-btn"
              disabled={!canOpenLogs}
              title={canOpenLogs ? "在浏览器打开请求日志" : "本地路由运行后可打开请求日志"}
              onClick={onOpenRequestLogs}
            >
              <IconListSearch size={13} aria-hidden="true" />
              <span>请求日志</span>
            </button>
          ) : null}
        </div>
      </header>
      <div className="rt-side-main">
        <RouteHealth statsState={statsState} stats={row.stats} trend={trend} locked={locked} onEnableRequestLog={onEnableRequestLog} />
      </div>
      <div className="rt-side-opts">
        <div className="rt-kv"><span>协议</span><b>{routeProtocolLabel(profile.upstreamProtocol)}</b></div>
        <div className="rt-kv">
          <span>接口地址</span>
          <b className="rt-mono" title={profile.baseUrl ? displayUrl(profile.baseUrl, maskSensitive) : undefined}>
            {profile.baseUrl ? displayUrl(profile.baseUrl, maskSensitive) : "待填写"}
          </b>
        </div>
        <div className="rt-kv"><span>上下文压缩</span><b title={compaction.tooltip}>{compaction.badgeText}</b></div>
        {profile.upstreamProtocol === "openaiResponses" ? (
          <div className="rt-kv"><span>WebSocket</span><b>{profile.supportsWebsockets ? "已开启" : "未开启"}</b></div>
        ) : null}
        {profile.upstreamProxy ? (
          <div className="rt-kv"><span>上游代理</span><b className="rt-mono">{displayUrl(profile.upstreamProxy, maskSensitive)}</b></div>
        ) : null}
        <div className="rt-kv"><span>自定义请求头</span><b>{summarizeHeaders(profile.modelRequestHeaders)}</b></div>
        <button type="button" className="rt-btn is-tint rt-side-cta" disabled={locked} onClick={onEdit}>编辑连接</button>
      </div>
    </section>
  );
}
