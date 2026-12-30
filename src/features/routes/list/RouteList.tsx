import { useState, type ReactNode } from "react";
import { IconRoute } from "@tabler/icons-react";

import type { RouteRow } from "../model/routeRows";
import type { RtMenuItem } from "../ui/RtPopover";
import { RouteRowItem, type CooldownClock, type RowStatsMode } from "./RouteRow";

export type RouteListProps = {
  /** 当前要显示的行（已按搜索与筛选过滤）。 */
  rows: readonly RouteRow[];
  /** 未过滤的全部行，键盘与拖拽排序按它确定相邻线路。 */
  allRows: readonly RouteRow[];
  expandedId: string | null;
  /** 搜索或筛选生效时暂停排序。 */
  filtering: boolean;
  locked: boolean;
  /** 启停正在保存的线路 ID。 */
  togglingId: string | null;
  statsMode: RowStatsMode;
  clock: CooldownClock;
  active: boolean;
  menuItemsFor: (row: RouteRow) => readonly RtMenuItem[];
  renderTray: (row: RouteRow) => ReactNode;
  onToggleExpand: (row: RouteRow) => void;
  onToggleEnabled: (row: RouteRow, enabled: boolean) => void;
  onReorder: (sourceId: string, targetId: string) => void;
  onRelogin: () => void;
  onRemoveAccount: (row: RouteRow) => void;
  onClearFilter: () => void;
  onAddRoute: () => void;
};

/** 排序只在启用状态相同的真实线路之间进行。 */
export function canReorder(source: RouteRow | undefined, target: RouteRow | undefined) {
  return Boolean(source?.profile && target?.profile && source.id !== target.id && source.enabled === target.enabled);
}

/** 键盘移动时的相邻目标：同一启用分组里上一条或下一条真实线路。 */
export function reorderNeighbor(rows: readonly RouteRow[], sourceId: string, direction: -1 | 1) {
  const routes = rows.filter((row) => row.profile);
  const index = routes.findIndex((row) => row.id === sourceId);
  const target = routes[index + direction];
  return index >= 0 && canReorder(routes[index], target) ? target : null;
}

/** 统一线路列表：独立圆角行卡，已停用的线路归到列表末尾的分组里。 */
export function RouteList({
  rows,
  allRows,
  expandedId,
  filtering,
  locked,
  togglingId,
  statsMode,
  clock,
  active,
  menuItemsFor,
  renderTray,
  onToggleExpand,
  onToggleEnabled,
  onReorder,
  onRelogin,
  onRemoveAccount,
  onClearFilter,
  onAddRoute,
}: RouteListProps) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const dragged = draggedId ? allRows.find((row) => row.id === draggedId) : undefined;
  const sortingPaused = locked || filtering;
  const sortHint = filtering
    ? "清除搜索与筛选后可调整顺序"
    : "拖动调整顺序；聚焦线路后按 Alt+↑ / Alt+↓，同一启用状态内移动";
  const disabledCount = rows.filter((row) => !row.enabled).length;
  const firstDisabledId = rows.find((row) => !row.enabled)?.id;

  if (rows.length === 0) {
    return (
      <div className="rt-empty" role="status">
        <IconRoute size={20} aria-hidden="true" />
        <strong>{filtering ? "没有匹配的线路或模型" : "还没有线路"}</strong>
        <span>{filtering ? "换一个关键词，或清除筛选查看全部线路" : "添加第三方线路或官方账号后，模型会出现在 Codex 的模型选择器里"}</span>
        {filtering
          ? <button type="button" className="rt-btn is-tint" onClick={onClearFilter}>清除筛选</button>
          : <button type="button" className="rt-btn is-tint" disabled={locked} onClick={onAddRoute}>添加线路</button>}
      </div>
    );
  }

  return (
    <div className="rt-list" role="region" aria-label="线路列表">
      <div className="rt-grid rt-list-head" aria-hidden="true">
        <span className="rt-head-who">线路</span>
        <span className="rt-c-status">状态</span>
        <span>剩余额度 / 近 24 小时</span>
        <span className="rt-c-models">模型</span>
        <span />
        <span />
      </div>
      {rows.map((row) => {
        const sortable = Boolean(row.profile) && !sortingPaused;
        const acceptsDrop = !sortingPaused && canReorder(dragged, row);
        return (
          <div key={row.id} className="rt-list-item">
            {row.id === firstDisabledId ? <div className="rt-section">已停用 {disabledCount}</div> : null}
            <RouteRowItem
              row={row}
              expanded={expandedId === row.id}
              tray={expandedId === row.id ? renderTray(row) : undefined}
              clock={clock}
              active={active}
              locked={locked}
              toggleBusy={togglingId === row.id}
              statsMode={statsMode}
              sortable={sortable}
              sortHint={sortHint}
              dropTarget={acceptsDrop && dropId === row.id}
              menuItems={menuItemsFor(row)}
              onToggleExpand={() => onToggleExpand(row)}
              onToggleEnabled={(enabled) => onToggleEnabled(row, enabled)}
              onRelogin={onRelogin}
              onRemoveAccount={() => onRemoveAccount(row)}
              onMove={(direction) => {
                const target = reorderNeighbor(allRows, row.id, direction);
                if (target) onReorder(row.id, target.id);
              }}
              onDragStart={(event) => {
                event.dataTransfer.setData("text/plain", row.id);
                event.dataTransfer.effectAllowed = "move";
                setDraggedId(row.id);
              }}
              onDragEnd={() => {
                setDraggedId(null);
                setDropId(null);
              }}
              onDragOver={(event) => {
                if (!acceptsDrop) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropId((current) => (current === row.id ? current : row.id));
              }}
              onDrop={(event) => {
                if (!draggedId) return;
                event.preventDefault();
                if (acceptsDrop) onReorder(draggedId, row.id);
                setDraggedId(null);
                setDropId(null);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
