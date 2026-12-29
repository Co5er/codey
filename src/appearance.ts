export const APPEARANCE_STORAGE_KEY = "codey-console-appearance-v1";
export const ACCENT_STORAGE_KEY = "codey-console-accent-v1";
export const DEFAULT_FONT_SIZE = 14;
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 20;

export const CONSOLE_ACCENTS = [
  { value: "jade", label: "青玉", swatch: "#087f72" },
  { value: "sea", label: "海蓝", swatch: "#2561c3" },
  { value: "iris", label: "鸢尾", swatch: "#5757c6" },
  { value: "clay", label: "陶红", swatch: "#ae4f32" },
] as const;

export type ConsoleAccent = (typeof CONSOLE_ACCENTS)[number]["value"];
export const DEFAULT_ACCENT: ConsoleAccent = "jade";

export function normalizeAccent(value: unknown): ConsoleAccent {
  return typeof value === "string" && CONSOLE_ACCENTS.some((item) => item.value === value)
    ? value as ConsoleAccent
    : DEFAULT_ACCENT;
}

export function loadAccent(): ConsoleAccent {
  try {
    return normalizeAccent(window.localStorage.getItem(ACCENT_STORAGE_KEY));
  } catch {
    return DEFAULT_ACCENT;
  }
}

export function saveAccent(value: ConsoleAccent): boolean {
  try {
    window.localStorage.setItem(ACCENT_STORAGE_KEY, value);
    return true;
  } catch {
    return false;
  }
}

export function applyAccent(scope: HTMLElement, accent: ConsoleAccent) {
  if (accent === DEFAULT_ACCENT) {
    delete scope.dataset.codeyAccent;
  } else {
    scope.dataset.codeyAccent = accent;
  }
}

export const CONSOLE_FONTS = [
  { value: "system", label: "系统默认", family: "" },
  { value: "yahei", label: "微软雅黑", family: '"Microsoft YaHei", "PingFang SC", sans-serif' },
  { value: "dengxian", label: "等线", family: 'DengXian, "Microsoft YaHei", sans-serif' },
  { value: "segoe", label: "Segoe UI", family: '"Segoe UI", "Microsoft YaHei", sans-serif' },
  { value: "song", label: "宋体", family: 'SimSun, "Songti SC", serif' },
  { value: "kai", label: "楷体", family: 'KaiTi, STKaiti, serif' },
  { value: "mono", label: "等宽字体", family: 'Consolas, "SF Mono", monospace' },
] as const;

export type AppearancePreferences = { font: string; fontSize: number };
export const DEFAULT_APPEARANCE: AppearancePreferences = { font: "system", fontSize: DEFAULT_FONT_SIZE };

export function normalizeAppearance(value: unknown): AppearancePreferences {
  const candidate = value && typeof value === "object" ? value as Partial<AppearancePreferences> : {};
  return {
    font: CONSOLE_FONTS.some((font) => font.value === candidate.font) ? candidate.font! : "system",
    fontSize: typeof candidate.fontSize === "number" && Number.isFinite(candidate.fontSize)
      ? Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(candidate.fontSize)))
      : DEFAULT_FONT_SIZE,
  };
}

export function loadAppearance(): AppearancePreferences {
  try {
    return normalizeAppearance(JSON.parse(window.localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "null"));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(value: AppearancePreferences): boolean {
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// 只改独立页面或 Codey 的 Shadow host；不读取后代布局，也不扫描宿主 DOM。
export function applyAppearance(scope: HTMLElement, value: AppearancePreferences) {
  scope.dataset.codeyAppearance = "true";
  scope.style.setProperty("--codey-ui-scale", String(value.fontSize / DEFAULT_FONT_SIZE));
  const family = CONSOLE_FONTS.find((font) => font.value === value.font)?.family;
  if (family) {
    scope.dataset.codeyFont = "custom";
    scope.style.setProperty("--codey-ui-font", family);
  } else {
    delete scope.dataset.codeyFont;
    scope.style.removeProperty("--codey-ui-font");
  }
}

export function installAppearanceWheel(scope: HTMLElement, changeSize: (direction: number) => void) {
  let lastChange = -Infinity;
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey || event.altKey || event.metaKey || !event.deltaY) return;
    event.preventDefault();
    event.stopPropagation();
    // 触控板会连续发送小幅事件；一次滚动只按受控步长调整，不瞬间跳到上限。
    if (event.timeStamp - lastChange < 80) return;
    lastChange = event.timeStamp;
    changeSize(event.deltaY < 0 ? 1 : -1);
  };
  scope.addEventListener("wheel", wheel, { passive: false, capture: true });
  return () => scope.removeEventListener("wheel", wheel, true);
}
