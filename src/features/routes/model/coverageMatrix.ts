import type { Config } from "../../../App.types";
import { modelKey, modelSetting, uniqueModelIds } from "../../../modelIds";
import { isAccountFailoverEnabled } from "../../../officialAccountCooldown";
import type { RouteRow } from "./routeRows";
import type { FailoverBrief } from "./types";

/** default：全局默认；enabled：已启用；available：目录里有但未启用；none：该线路不提供。 */
export type CoverageCellState = "default" | "enabled" | "available" | "none";

export type CoverageColumn = {
  routeId: string;
  row: RouteRow;
  /** 该线路是否计入自动换号的覆盖范围。 */
  participating: boolean;
};

export type CoverageCell = {
  routeId: string;
  state: CoverageCellState;
  /** 该线路目录里的模型拼写，启用时按它提交。 */
  model: string;
};

export type CoverageModel = {
  key: string;
  id: string;
  displayName: string;
  cells: CoverageCell[];
  enabledCount: number;
  /** 参与换号的官方线路里有几条启用了该模型；没有官方线路提供时为 null。 */
  failover: { covered: number; total: number } | null;
  isDefault: boolean;
};

export type CoverageMatrix = {
  columns: CoverageColumn[];
  models: CoverageModel[];
  /** 参与自动换号的官方线路数。 */
  failoverTotal: number;
  /** 自动换号是否已开启；未开启时覆盖率只是按参与设置的估算。 */
  failoverActive: boolean;
  /** 换号覆盖不全的模型数。 */
  gapCount: number;
};

export type CoverageInput = {
  config: Pick<Config, "upstreamModelsByProvider">;
  rows: readonly RouteRow[];
  failover: Pick<FailoverBrief, "mode" | "disabledAccountIds">;
  officialCatalog: readonly string[];
  officialDisplayNames: ReadonlyMap<string, string>;
};

function routeCatalog(config: CoverageInput["config"], row: RouteRow, officialCatalog: readonly string[]) {
  const saved = modelSetting(config.upstreamModelsByProvider, row.providerId);
  const catalog = row.kind === "official" ? (saved?.length ? saved : officialCatalog) : saved ?? [];
  return uniqueModelIds([...catalog, ...row.models.map((model) => model.id)]);
}

/**
 * 跨线路模型覆盖矩阵：行是至少在一条线路上启用的模型，列是线路。
 * 自动换号只在官方账号线路之间按同名模型进行，覆盖率据此统计。
 */
export function buildCoverageMatrix({ config, rows, failover, officialCatalog, officialDisplayNames }: CoverageInput): CoverageMatrix {
  const routes = rows.filter((row) => row.profile !== null);
  const columns: CoverageColumn[] = routes.map((row) => ({
    routeId: row.id,
    row,
    participating: row.kind === "official" && row.enabled && Boolean(row.account) && !row.account!.invalid &&
      isAccountFailoverEnabled(row.account!.id, failover.disabledAccountIds),
  }));
  const failoverTotal = columns.filter((column) => column.participating).length;
  const catalogs = columns.map((column) => {
    const index = new Map<string, string>();
    for (const model of routeCatalog(config, column.row, officialCatalog)) index.set(modelKey(model), model);
    return index;
  });
  const enabledSets = columns.map((column) =>
    new Set(column.row.enabled ? column.row.models.map((model) => modelKey(model.id)) : []));
  const defaultKeys = columns.map((column) => column.row.defaultModel ? modelKey(column.row.defaultModel) : "");

  const order: string[] = [];
  const names = new Map<string, { id: string; displayName: string }>();
  columns.forEach((column, index) => {
    if (!column.row.enabled) return;
    for (const model of column.row.models) {
      const key = modelKey(model.id);
      if (!enabledSets[index].has(key) || names.has(key)) continue;
      names.set(key, { id: model.id, displayName: officialDisplayNames.get(key) || model.displayName });
      order.push(key);
    }
  });

  const models: CoverageModel[] = order.map((key) => {
    const name = names.get(key)!;
    const cells: CoverageCell[] = columns.map((column, index) => {
      const model = catalogs[index].get(key) ?? name.id;
      const state: CoverageCellState = defaultKeys[index] === key
        ? "default"
        : enabledSets[index].has(key)
          ? "enabled"
          : column.row.enabled && catalogs[index].has(key) ? "available" : "none";
      return { routeId: column.routeId, state, model };
    });
    const enabledCount = cells.filter((cell) => cell.state === "default" || cell.state === "enabled").length;
    const officialOffers = columns.some((column, index) => column.row.kind === "official" && catalogs[index].has(key));
    const covered = columns.filter((column, index) => column.participating && enabledSets[index].has(key)).length;
    return {
      key,
      id: name.id,
      displayName: name.displayName,
      cells,
      enabledCount,
      failover: officialOffers && failoverTotal > 0 ? { covered, total: failoverTotal } : null,
      isDefault: cells.some((cell) => cell.state === "default"),
    };
  });
  // 排序稳定：全局默认置顶，其后按启用线路数从多到少，同数保持线路里的原有顺序。
  const position = new Map(order.map((key, index) => [key, index]));
  models.sort((left, right) =>
    Number(right.isDefault) - Number(left.isDefault) ||
    right.enabledCount - left.enabledCount ||
    position.get(left.key)! - position.get(right.key)!);

  return {
    columns,
    models,
    failoverTotal,
    failoverActive: failover.mode === "switch",
    gapCount: models.filter((model) => model.failover && model.failover.covered < model.failover.total).length,
  };
}
