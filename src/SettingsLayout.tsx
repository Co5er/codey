import { useEffect, useId, useState, type ReactNode, type RefObject } from "react";
import {
  IconBook2,
  IconDatabaseExport,
  IconLayoutDashboard,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconPlugConnected,
  IconRoute,
  IconServer,
  IconSettings,
  IconSparkles,
  IconUsersGroup,
} from "@tabler/icons-react";
import { isHideableNavPage, useNavPreferences } from "./navPreferences";
import { SettingsPageHeaderTarget } from "./SettingsPageHeader";

const SETTINGS_PAGES = [
  { id: "overview", title: "基础功能", icon: IconLayoutDashboard, group: "核心配置" },
  { id: "models", title: "线路与模型", icon: IconRoute, group: "核心配置" },
  { id: "prompt", title: "提示词优化", icon: IconSparkles, group: "核心配置" },
  { id: "subagents", title: "子代理优化", icon: IconUsersGroup, group: "核心配置" },
  { id: "plugins", title: "Codey 插件", icon: IconPlugConnected, group: "扩展生态" },
  { id: "mcp", title: "MCP 管理", icon: IconServer, group: "扩展生态" },
  { id: "skills", title: "Skill 管理", icon: IconBook2, group: "扩展生态" },
  { id: "storageCleanup", title: "存储清理", icon: IconDatabaseExport, group: "系统维护" },
  { id: "system", title: "系统设置", icon: IconSettings, group: "系统维护" },
] as const;

const SETTINGS_GROUPS = ["核心配置", "扩展生态", "系统维护"] as const;
const SETTINGS_GROUP_ENTRIES = SETTINGS_GROUPS.map(
  (group) => [group, SETTINGS_PAGES.filter((page) => page.group === group)] as const,
);
const MENU_NAVIGATION_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "ArrowRight",
  "ArrowLeft",
  "Home",
  "End",
]);

export type SettingsPageId = (typeof SETTINGS_PAGES)[number]["id"];
type SettingsSection = ReactNode | ((active: boolean) => ReactNode);

/** 可按个人偏好从侧栏隐藏的页面及其标题，供系统设置页列出。 */
export const HIDEABLE_SETTINGS_PAGES = SETTINGS_PAGES.flatMap((page) =>
  isHideableNavPage(page.id) ? [{ id: page.id, title: page.title }] : []);

type SettingsLayoutProps = {
  active?: boolean;
  brand?: ReactNode;
  hidden?: boolean;
  sections: Record<SettingsPageId, SettingsSection>;
  sidebarFooter?: ReactNode;
  contentHeader?: ReactNode;
  /** 浮在内容区底部的操作条，例如未保存更改提示。 */
  contentFooter?: ReactNode;
  contentRef?: RefObject<HTMLDivElement | null>;
  navigationRequest?: { page: SettingsPageId; seq: number } | null;
};

function SettingsPageContent({ children, contentRef, labelledBy }: {
  children: ReactNode;
  contentRef?: RefObject<HTMLDivElement | null>;
  labelledBy: string;
}) {
  const [headerTarget, setHeaderTarget] = useState<HTMLDivElement | null>(null);

  return (
    <SettingsPageHeaderTarget.Provider value={headerTarget}>
      <div className="settings-page-header-host" ref={setHeaderTarget} />
      <div
        ref={contentRef}
        className="settings-page-scroll page-scroll"
        aria-labelledby={labelledBy}
        tabIndex={0}
      >
        <div className="page">{children}</div>
      </div>
    </SettingsPageHeaderTarget.Provider>
  );
}

export function SettingsLayout({ active: layoutActive = true, brand, sections, sidebarFooter, contentHeader, contentFooter, contentRef, hidden = false, navigationRequest }: SettingsLayoutProps) {
  const [activePage, setActivePage] = useState<SettingsPageId>("overview");
  const [visitedPages, setVisitedPages] = useState<ReadonlySet<SettingsPageId>>(
    () => new Set(["overview"]),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const id = useId();
  // 可隐藏的页面都是已登记的设置页；偏好里出现未登记的 id 时，这里的赋值会报类型错误。
  const hiddenPages: readonly SettingsPageId[] = useNavPreferences().hiddenPages;
  const menuGroups = SETTINGS_GROUP_ENTRIES
    .map(([group, pages]) => [group, pages.filter((page) => !hiddenPages.includes(page.id))] as const)
    .filter(([, pages]) => pages.length > 0);
  const menuPages = menuGroups.flatMap(([, pages]) => pages);
  // 当前页被隐藏（例如在另一个窗口里改了偏好）时立即回到基础功能，不留在已无入口的页面上。
  const currentPage: SettingsPageId = hiddenPages.includes(activePage) ? "overview" : activePage;

  function selectPage(page: SettingsPageId) {
    setVisitedPages((visited) => visited.has(page) ? visited : new Set([...visited, page]));
    setActivePage(page);
  }

  useEffect(() => {
    if (!navigationRequest) return;
    selectPage(navigationRequest.page);
  }, [navigationRequest]);

  // 把回退结果写回状态：之后取消隐藏时不会突然跳回原来的页面。
  useEffect(() => {
    if (currentPage !== activePage) setActivePage(currentPage);
  }, [currentPage, activePage]);

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!MENU_NAVIGATION_KEYS.has(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button.settings-nav-item"),
    );
    const currentIndex = items.indexOf(event.target as HTMLButtonElement);
    if (currentIndex === -1 || items.length === 0) return;
    event.preventDefault();
    let nextIndex = currentIndex;
    if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    } else {
      const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
      nextIndex = (currentIndex + step + items.length) % items.length;
    }
    const nextButton = items[nextIndex];
    const nextPage = menuPages[nextIndex];
    if (nextButton && nextPage) {
      selectPage(nextPage.id);
      nextButton.focus();
    }
  }

  return (
    <div className={`settings-layout${sidebarCollapsed ? " is-sidebar-collapsed" : ""}`} hidden={hidden}>
      <nav className="settings-sidebar" aria-label="配置功能菜单">
        {brand && (
          <div className="settings-sidebar-header">
            {brand}
            <button
              type="button"
              className="settings-sidebar-collapse-btn"
              aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
              title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
              aria-pressed={sidebarCollapsed}
              onClick={() => setSidebarCollapsed((value) => !value)}
            >
              {sidebarCollapsed ? (
                <IconLayoutSidebarLeftExpand size={15} stroke={1.8} aria-hidden="true" />
              ) : (
                <IconLayoutSidebarLeftCollapse size={15} stroke={1.8} aria-hidden="true" />
              )}
            </button>
          </div>
        )}
        <div className="settings-sidebar-menu" onKeyDown={handleMenuKeyDown}>
          {menuGroups.map(([group, pages]) => (
            <div key={group} className="settings-nav-group">
              <div className="settings-nav-group-title">{group}</div>
              {pages.map((page) => {
                const Icon = page.icon;
                return (
                  <button
                    key={page.id}
                    id={`${id}-menu-${page.id}`}
                    type="button"
                    className="settings-nav-item"
                    title={sidebarCollapsed ? page.title : undefined}
                    aria-current={currentPage === page.id ? "page" : undefined}
                    aria-controls={`${id}-page-${page.id}`}
                    onClick={() => selectPage(page.id)}
                  >
                    <span className="settings-nav-icon" aria-hidden="true">
                      <Icon size={16} stroke={1.85} />
                    </span>
                    <span className="settings-nav-label">{page.title}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {sidebarFooter && <div className="settings-sidebar-footer">{sidebarFooter}</div>}
      </nav>

      <div className="settings-content" id="codey-settings-content" tabIndex={-1}>
        {contentHeader}
        {/* 首次访问时挂载模块，之后保留草稿、展开状态和异步加载结果。 */}
        {SETTINGS_PAGES.map((page) => {
          const active = layoutActive && !hidden && currentPage === page.id;
          const content = sections[page.id];
          return (
            <section
              key={page.id}
              id={`${id}-page-${page.id}`}
              className="settings-page"
              aria-labelledby={`${id}-menu-${page.id}`}
              hidden={!active}
            >
              {visitedPages.has(page.id) && (
                <SettingsPageContent
                  contentRef={active ? contentRef : undefined}
                  labelledBy={`${id}-menu-${page.id}`}
                >
                  {typeof content === "function" ? content(active) : content}
                </SettingsPageContent>
              )}
            </section>
          );
        })}
        {contentFooter}
      </div>
    </div>
  );
}
