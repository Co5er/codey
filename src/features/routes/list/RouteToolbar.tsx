import type { Ref } from "react";
import { IconClipboardText, IconLogin2, IconPlus, IconSearch, IconServer, IconUserPlus, IconX } from "@tabler/icons-react";

import type { RouteFilter } from "../model/routeRows";
import { RtSegment } from "../ui/RtControls";
import { RtMenu, type RtMenuItem } from "../ui/RtPopover";

export type RoutesView = "routes" | "models";

const FILTERS: ReadonlyArray<{ value: RouteFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "official", label: "官方" },
  { value: "custom", label: "第三方" },
  { value: "plugin", label: "插件" },
  { value: "attention", label: "需处理" },
];

export type RouteToolbarProps = {
  view: RoutesView;
  query: string;
  filter: RouteFilter;
  counts: Record<RouteFilter, number>;
  /** 控制台或账号操作进行中。 */
  locked: boolean;
  searchRef: Ref<HTMLInputElement>;
  onViewChange: (view: RoutesView) => void;
  onQueryChange: (query: string) => void;
  onFilterChange: (filter: RouteFilter) => void;
  onAddRoute: () => void;
  onAddAccount: () => void;
  onImportCurrentLogin: () => void;
  onManualAccount: () => void;
};

/** 视图切换、搜索、筛选与添加入口收在同一行。 */
export function RouteToolbar({
  view,
  query,
  filter,
  counts,
  locked,
  searchRef,
  onViewChange,
  onQueryChange,
  onFilterChange,
  onAddRoute,
  onAddAccount,
  onImportCurrentLogin,
  onManualAccount,
}: RouteToolbarProps) {
  const addItems: RtMenuItem[] = [
    {
      key: "route",
      label: "第三方线路",
      description: "填写接口地址与 API Key，可从 New API / CC Switch 导入",
      icon: <IconServer size={15} />,
      disabled: locked,
      onSelect: onAddRoute,
    },
    {
      key: "login",
      label: "官方账号",
      description: "在浏览器登录 ChatGPT，每个账号是一条官方线路",
      icon: <IconUserPlus size={15} />,
      disabled: locked,
      onSelect: onAddAccount,
    },
    {
      key: "import",
      label: "导入当前 Codex 登录",
      description: "把 Codex 里已登录的 ChatGPT 账号加入列表",
      icon: <IconLogin2 size={15} />,
      disabled: locked,
      onSelect: onImportCurrentLogin,
    },
    {
      key: "manual",
      label: "粘贴 Token 或导入文件",
      description: "Refresh Token、OAuth JSON 或 Codey 导出的账号文件",
      icon: <IconClipboardText size={15} />,
      disabled: locked,
      onSelect: onManualAccount,
    },
  ];
  return (
    <div className="rt-bar">
      <RtSegment
        label="视图"
        className="is-view"
        value={view}
        options={[{ value: "routes", label: "线路" }, { value: "models", label: "模型目录" }]}
        onChange={onViewChange}
      />
      <label className="rt-search">
        <IconSearch size={14} aria-hidden="true" />
        <input
          ref={searchRef}
          type="search"
          className="rt-search-input"
          aria-label={view === "routes" ? "搜索线路或模型" : "搜索模型"}
          aria-keyshortcuts="/"
          placeholder={view === "routes" ? "搜索线路或模型" : "搜索模型"}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              onQueryChange("");
            }
          }}
        />
        {query ? (
          <button type="button" className="rt-search-clear" aria-label="清空搜索" onClick={() => onQueryChange("")}>
            <IconX size={12} aria-hidden="true" />
          </button>
        ) : <kbd className="rt-kbd" aria-hidden="true">/</kbd>}
      </label>
      {view === "routes" ? (
        <RtSegment
          label="筛选线路"
          className="is-filter"
          value={filter}
          options={FILTERS
            // 没有插件线路或没有待处理项时，对应的胶囊不占位置。
            .filter((option) => option.value === "all" || counts[option.value] > 0 || filter === option.value)
            .map((option) => ({
              ...option,
              count: counts[option.value],
              tone: option.value === "attention" ? "attention" as const : undefined,
            }))}
          onChange={onFilterChange}
        />
      ) : null}
      <RtMenu
        label="添加线路或账号"
        className="rt-bar-end"
        panelClassName="is-wide"
        items={addItems}
        trigger={(props) => (
          <button type="button" className="rt-btn is-primary" {...props}>
            <IconPlus size={14} stroke={2.4} aria-hidden="true" />
            <span>添加</span>
          </button>
        )}
      />
    </div>
  );
}
