import { IconStarFilled } from "@tabler/icons-react";

import type { CoverageMatrix, CoverageModel } from "../model/coverageMatrix";
import { RtAvatar } from "../ui/RtControls";
import { cx } from "../ui/RtPopover";

export type ModelCoverageViewProps = {
  matrix: CoverageMatrix;
  query: string;
  locked: boolean;
  /** 在某条线路上直接启用目录里已有的模型。 */
  onEnable: (routeId: string, model: string) => void;
  /** 回到线路视图并展开这条线路。 */
  onShowRoute: (routeId: string) => void;
};

function coverageTone(model: CoverageModel) {
  if (!model.failover) return "is-none";
  if (model.failover.covered >= model.failover.total) return "is-full";
  return model.failover.covered === 0 ? "is-empty" : "is-partial";
}

/** 模型目录视图：一眼看出每个模型在哪些线路上可用，以及官方账号之间换号时是否都能接住。 */
export function ModelCoverageView({ matrix, query, locked, onEnable, onShowRoute }: ModelCoverageViewProps) {
  const needle = query.trim().toLowerCase();
  const models = needle
    ? matrix.models.filter((model) => model.id.toLowerCase().includes(needle) || model.displayName.toLowerCase().includes(needle))
    : matrix.models;
  if (matrix.models.length === 0) {
    return (
      <div className="rt-empty" role="status">
        <strong>还没有启用任何模型</strong>
        <span>回到「线路」视图，在线路的模型目录里启用模型</span>
      </div>
    );
  }
  return (
    <div className="rt-matrix-view">
      <p className="rt-matrix-note">
        {matrix.failoverTotal > 0 ? (
          <>
            参与自动换号的官方线路 <b>{matrix.failoverTotal}</b> 条
            {matrix.gapCount > 0 ? <>，<b className="is-warning">{matrix.gapCount}</b> 个模型换号覆盖不全</> : "，换号覆盖完整"}
            {matrix.failoverActive ? "" : "（换号策略未开启，按参与设置估算）"}
          </>
        ) : "没有参与自动换号的官方线路；换号只在官方账号线路之间按同名模型进行"}
      </p>
      <div className="rt-matrix-wrap" role="region" aria-label="模型覆盖矩阵" tabIndex={0}>
        <table className="rt-matrix">
          <thead>
            <tr>
              <th scope="col" className="rt-matrix-model">模型</th>
              <th scope="col" className="rt-matrix-cover" title="参与自动换号的官方线路里，已启用该模型的线路数">换号覆盖</th>
              {matrix.columns.map((column) => (
                <th key={column.routeId} scope="col" className={cx("rt-matrix-route", !column.row.enabled && "is-off")}>
                  <button
                    type="button"
                    className="rt-matrix-route-btn"
                    title={`${column.row.title}${column.row.enabled ? "" : "（已停用）"}，点击查看线路`}
                    aria-label={`查看线路 ${column.row.label}`}
                    onClick={() => onShowRoute(column.routeId)}
                  >
                    <RtAvatar text={column.row.shortName} hue={column.row.hue} muted={!column.row.enabled} className="is-mini" />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {models.length === 0 ? (
              <tr><td className="rt-matrix-empty" colSpan={matrix.columns.length + 2}>没有匹配的模型</td></tr>
            ) : models.map((model) => (
              <tr key={model.key} className={model.isDefault ? "is-default" : undefined}>
                <th scope="row" className="rt-matrix-model">
                  <span className="rt-mono" title={model.id}>{model.displayName}</span>
                </th>
                <td className={cx("rt-matrix-cover", coverageTone(model))}>
                  {model.failover
                    ? <span title={`参与换号的 ${model.failover.total} 条官方线路里有 ${model.failover.covered} 条启用了该模型`}>{model.failover.covered}/{model.failover.total}</span>
                    : <span title="没有官方线路提供该模型，不参与换号" aria-label="不参与换号">—</span>}
                </td>
                {model.cells.map((cell, index) => {
                  const column = matrix.columns[index];
                  return (
                    <td key={cell.routeId} className={cx("rt-matrix-cell", `is-${cell.state}`, !column.row.enabled && "is-off")}>
                      {cell.state === "default" ? (
                        <span className="rt-star" role="img" aria-label={`${column.row.label}：全局默认`} title="全局默认模型">
                          <IconStarFilled size={13} aria-hidden="true" />
                        </span>
                      ) : cell.state === "enabled" ? (
                        <span className="rt-matrix-dot" role="img" aria-label={`${column.row.label}：已启用`} title="已启用" />
                      ) : cell.state === "available" ? (
                        <button
                          type="button"
                          className="rt-matrix-add"
                          disabled={locked}
                          aria-label={`在 ${column.row.label} 启用 ${model.displayName}`}
                          title={`${column.row.title} 的目录里有该模型，点击启用`}
                          onClick={() => onEnable(cell.routeId, cell.model)}
                        />
                      ) : (
                        <span className="rt-matrix-none" role="img" aria-label={`${column.row.label}：不提供`}>—</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="rt-matrix-legend" aria-hidden="true">
        <span><IconStarFilled size={11} className="rt-star" /> 全局默认</span>
        <span><i className="rt-matrix-dot" /> 已启用</span>
        <span><i className="rt-matrix-add is-static" /> 目录可用，点击启用</span>
        <span>— 不提供</span>
      </p>
    </div>
  );
}
