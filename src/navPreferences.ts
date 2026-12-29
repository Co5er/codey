import { useSyncExternalStore } from "react";

export const NAV_PREFERENCES_STORAGE_KEY = "codey-console-hidden-nav-v1";

/**
 * 可按个人偏好从侧栏隐藏的边缘页面。基础功能、线路与模型、MCP 管理、Skill 管理与系统设置
 * 是核心页面，不在此列，始终显示。
 */
export const HIDEABLE_NAV_PAGES = ["prompt", "subagents", "plugins", "storageCleanup"] as const;
export type HideableNavPage = (typeof HIDEABLE_NAV_PAGES)[number];

export function isHideableNavPage(value: unknown): value is HideableNavPage {
  return (HIDEABLE_NAV_PAGES as readonly unknown[]).includes(value);
}

/** 只保留可隐藏的页面，去重并按固定顺序排列；核心页面与未知值一律丢弃。 */
export function normalizeHiddenNavPages(value: unknown): HideableNavPage[] {
  if (!Array.isArray(value)) return [];
  return HIDEABLE_NAV_PAGES.filter((page) => value.includes(page));
}

export function withNavPageHidden(
  pages: readonly HideableNavPage[],
  page: HideableNavPage,
  hidden: boolean,
): HideableNavPage[] {
  return normalizeHiddenNavPages(hidden ? [...pages, page] : pages.filter((candidate) => candidate !== page));
}

export function loadHiddenNavPages(): HideableNavPage[] {
  try {
    return normalizeHiddenNavPages(JSON.parse(window.localStorage.getItem(NAV_PREFERENCES_STORAGE_KEY) ?? "null"));
  } catch {
    return [];
  }
}

export function saveHiddenNavPages(pages: readonly HideableNavPage[]): boolean {
  try {
    window.localStorage.setItem(NAV_PREFERENCES_STORAGE_KEY, JSON.stringify(pages));
    return true;
  } catch {
    return false;
  }
}

export type NavPreferences = {
  hiddenPages: readonly HideableNavPage[];
  /** 最近一次调整是否已写入本机存储；写入失败时本次调整仍然生效。 */
  saved: boolean;
};

// 侧栏与系统设置页在同一控制台内共享这份偏好；首次读取时才访问本机存储。
let preferences: NavPreferences | null = null;
const listeners = new Set<() => void>();

function currentPreferences(): NavPreferences {
  return (preferences ??= { hiddenPages: loadHiddenNavPages(), saved: true });
}

function sameHiddenPages(left: readonly HideableNavPage[], right: readonly HideableNavPage[]) {
  return left.length === right.length && left.every((page, index) => page === right[index]);
}

function publish(next: NavPreferences) {
  preferences = next;
  listeners.forEach((listener) => listener());
}

// 其他窗口改了偏好：读回本机存储，内容确有变化才通知。
function syncFromStorage() {
  const hiddenPages = loadHiddenNavPages();
  if (!sameHiddenPages(hiddenPages, currentPreferences().hiddenPages)) publish({ hiddenPages, saved: true });
}

function handleStorage(event: StorageEvent) {
  if (event.key === NAV_PREFERENCES_STORAGE_KEY || event.key === null) syncFromStorage();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener("storage", handleStorage);
    // 无人订阅期间收不到 storage 事件，重新订阅时补读一次。
    syncFromStorage();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", handleStorage);
  };
}

export function setHiddenNavPages(pages: readonly HideableNavPage[]) {
  const hiddenPages = normalizeHiddenNavPages(pages);
  publish({ hiddenPages, saved: saveHiddenNavPages(hiddenPages) });
}

export function useNavPreferences(): NavPreferences {
  return useSyncExternalStore(subscribe, currentPreferences, currentPreferences);
}
