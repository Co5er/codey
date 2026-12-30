import { IconRefresh } from "@tabler/icons-react";

import {
  API_PRICING_CHECKED,
  formatWindowCost,
  formatWindowTokens,
  summarizeWindowUsage,
} from "../../../officialAccountWindowUsage";
import type { NativeOverview, PriceSync, QuotaUsageGroup } from "../../../officialAccountWindowUsage";

export type QuotaSourcesProps = {
  native: NativeOverview | null;
  pricing: PriceSync | null;
  syncing: boolean;
  onSync: () => void;
};

/** 官方用量估算的口径说明：近 7 天原生会话的补充用量，以及费用估算所用的计费表。 */
export function QuotaSources({ native, pricing, syncing, onSync }: QuotaSourcesProps) {
  const table = pricing?.snapshot;
  const updated = table ? new Date(table.syncedAt).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }) : API_PRICING_CHECKED;
  const describe = (groups: QuotaUsageGroup[]) => {
    const summary = summarizeWindowUsage(groups, Date.now(), table);
    return `${formatWindowTokens(summary, false)} Token · ${formatWindowCost(summary, false)}`;
  };
  return (
    <div className="rt-sources">
      <span title="本机最近 7 天 OpenAI 原生会话的补充用量，已排除重复的路由请求。未归属用量不计入任何账号。">
        近 7 天原生会话{" "}
        {!native ? "统计中…" : (
          <>
            <b>{native.groups.length ? describe(native.groups) : native.partial ? "暂不可用" : "暂无已归属记录"}</b>
            {native.unassignedGroups.length > 0 ? <> · 未归属 {describe(native.unassignedGroups)}</> : null}
            {native.partial ? " · 记录不完整" : ""}
          </>
        )}
      </span>
      <span title="打开本页时自动同步 models.dev 标准价，分档价使用内置表。仅下载公开目录，不上传账号和用量。">
        估算价 {pricing?.stale ? "同步失败 · " : ""}{table ? pricing?.stale ? "缓存价" : "models.dev" : "内置价"} {updated}
        {pricing?.unsaved ? " · 未写入缓存" : ""}
        <button type="button" className="rt-link" disabled={syncing} aria-label="同步计费表" onClick={onSync}>
          <IconRefresh size={11} className={syncing ? "rt-spin" : undefined} aria-hidden="true" />
          {syncing ? "同步中…" : "同步价格"}
        </button>
      </span>
    </div>
  );
}
