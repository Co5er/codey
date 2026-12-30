import { IconPlugConnected } from "@tabler/icons-react";

import type { RouteCompactionStatus } from "../../../remoteCompactionStatus";
import type { RouteStatsState, RouteTrend } from "../data/useRoute24hStats";
import { displayEmail, displayUrl, routeProtocolLabel } from "../model/formatters";
import { summarizeHeaders } from "../model/routeDraft";
import type { RouteRow } from "../model/routeRows";
import { RouteHealth } from "./CustomDetailCard";

export type PluginDetailCardProps = {
  row: RouteRow;
  statsState: RouteStatsState["status"];
  trend: RouteTrend | undefined;
  compaction: RouteCompactionStatus;
  maskSensitive: boolean;
  locked: boolean;
  onView: () => void;
  onEnableRequestLog: () => void;
};

/** 展开托盘右卡（插件线路）：说明线路由哪个插件声明，结构字段只读。 */
export function PluginDetailCard({
  row,
  statsState,
  trend,
  compaction,
  maskSensitive,
  locked,
  onView,
  onEnableRequestLog,
}: PluginDetailCardProps) {
  const profile = row.profile!;
  const transport = profile.pluginRouteSpec?.transport;
  return (
    <section className="rt-pane rt-pane-side" aria-label={`${row.label} 的插件声明`}>
      <header className="rt-pane-head">
        <h3>插件线路</h3>
        <small className="rt-mono">{row.pluginId}</small>
      </header>
      <div className="rt-side-main">
        <p className="rt-plugin-note">
          <IconPlugConnected size={14} aria-hidden="true" />
          <span>
            {row.pluginTransport
              ? "连接、认证与协议都由插件处理，这里仅供查看；需要调整时请修改该插件的配置。"
              : "短名称、线路名、协议、地址与请求头由插件声明，在此只读；Key、上游代理与协议特性仍可在线路上调整。"}
          </span>
        </p>
        <RouteHealth statsState={statsState} stats={row.stats} trend={trend} locked={locked} onEnableRequestLog={onEnableRequestLog} />
      </div>
      <div className="rt-side-opts">
        <div className="rt-kv"><span>协议</span><b>{routeProtocolLabel(profile.upstreamProtocol)}</b></div>
        <div className="rt-kv">
          <span>接口地址</span>
          <b className="rt-mono" title={displayUrl(profile.baseUrl, maskSensitive)}>{displayUrl(profile.baseUrl, maskSensitive) || "由插件提供"}</b>
        </div>
        {transport ? (
          <div className="rt-kv"><span>传输账号</span><b>{displayEmail({ email: transport.accountEmail }, maskSensitive) || "由插件处理"}</b></div>
        ) : null}
        <div className="rt-kv"><span>上下文压缩</span><b title={compaction.tooltip}>{compaction.badgeText}</b></div>
        <div className="rt-kv"><span>请求头</span><b>{summarizeHeaders(profile.modelRequestHeaders)}</b></div>
        <button type="button" className="rt-btn is-tint rt-side-cta" disabled={locked} onClick={onView}>
          {row.pluginTransport ? "查看连接" : "调整可编辑项"}
        </button>
      </div>
    </section>
  );
}
