import { memo, useEffect, useRef, useState } from "react";
import { Tabs } from "@heroui/react";
import {
  IconCheck,
  IconCircleArrowUp,
  IconCopy,
  IconDeviceDesktop,
  IconHelpCircle,
  IconLoader2 as LoaderCircle,
  IconPalette,
  IconRefresh,
  IconSettings,
  IconTool,
} from "@tabler/icons-react";

import {
  Badge,
  Button,
  Checkbox,
  Select,
  Tooltip,
} from "./components/ui";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { HIDEABLE_SETTINGS_PAGES } from "./SettingsLayout";
import type { Config } from "./App.types";
import { useAppearance } from "./AppearanceProvider";
import { setHiddenNavPages, useNavPreferences, withNavPageHidden } from "./navPreferences";
import {
  CONSOLE_ACCENTS,
  CONSOLE_FONTS,
  DEFAULT_ACCENT,
  DEFAULT_APPEARANCE,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
} from "./appearance";

export type SystemSettingsPageProps = {
  active?: boolean;
  appVersion?: string;
  codexAppVersion?: string;
  codexAppPath?: string;
  isBusy: boolean;
  busy: string | null;
  onRepairCodexConfig: () => void;
  configRepairNotice?: { tone: "info" | "success" | "error"; text: string } | null;
  codeyUpdatePolicy: Config["codeyUpdatePolicy"];
  onCodeyUpdatePolicyChange: (policy: Config["codeyUpdatePolicy"]) => void;
  hasUpdate?: boolean;
  downloadedUpdate?: boolean;
  latestVersion?: string;
  updateStatusText?: string;
  isCheckingUpdate?: boolean;
  isDownloadingUpdate?: boolean;
  isInstallingUpdate?: boolean;
  onCheckForUpdates?: () => void;
  highlightUpdatesSeq?: number;
};

export type SystemSettingsDialogProps = SystemSettingsPageProps;

function SystemSettingsPageComponent({
  active = true,
  appVersion,
  codexAppVersion,
  codexAppPath,
  isBusy,
  busy,
  onRepairCodexConfig,
  configRepairNotice,
  codeyUpdatePolicy,
  onCodeyUpdatePolicyChange,
  hasUpdate = false,
  downloadedUpdate = false,
  latestVersion,
  updateStatusText,
  isCheckingUpdate = false,
  isDownloadingUpdate = false,
  isInstallingUpdate = false,
  onCheckForUpdates,
  highlightUpdatesSeq = 0,
}: SystemSettingsPageProps) {
  const [copied, setCopied] = useState(false);
  const [highlightUpdates, setHighlightUpdates] = useState(false);
  const { preferences, setPreferences, saved, accent = DEFAULT_ACCENT, setAccent } = useAppearance();
  const { hiddenPages, saved: navigationSaved } = useNavPreferences();
  const pathCopyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updatesSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => () => {
    if (pathCopyTimer.current !== null) clearTimeout(pathCopyTimer.current);
    if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
  }, []);

  useEffect(() => {
    if (!active || highlightUpdatesSeq <= 0) return;
    setHighlightUpdates(true);
    updatesSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => {
      highlightTimer.current = null;
      setHighlightUpdates(false);
    }, 1800);
  }, [active, highlightUpdatesSeq]);

  const resolvedCodexPath = codexAppPath || "/Applications/ChatGPT.app";
  const formattedCodexVersion = codexAppVersion?.trim()
    ? `v${codexAppVersion.trim().replace(/^v/, "")}`
    : "未检测到";
  const updateBusy = isCheckingUpdate || isDownloadingUpdate || isInstallingUpdate;

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(resolvedCodexPath);
      setCopied(true);
      if (pathCopyTimer.current !== null) clearTimeout(pathCopyTimer.current);
      pathCopyTimer.current = setTimeout(() => {
        pathCopyTimer.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      // 忽略写入剪贴板异常
    }
  };

  const handleResetAppearance = () => {
    setPreferences(DEFAULT_APPEARANCE);
    setAccent?.(DEFAULT_ACCENT);
    setHiddenNavPages([]);
  };

  const updateActionLabel = isInstallingUpdate
    ? "安装中…"
    : isDownloadingUpdate
      ? "下载中…"
      : isCheckingUpdate
        ? "检查中…"
        : downloadedUpdate
          ? "检查并安装"
          : hasUpdate
            ? "检查并更新"
            : "检查更新";

  const updateSummary = updateStatusText
    || (downloadedUpdate && latestVersion
      ? `新版本 v${latestVersion} 已下载，可随时安装。`
      : hasUpdate && latestVersion
        ? `发现新版本 v${latestVersion}，可立即检查并更新。`
        : codeyUpdatePolicy === "off"
          ? "自动检查已关闭，仍可手动检查稳定版。"
          : "按所选更新策略自动检查公开版本。");

  return (
    <div className="system-settings-page" aria-labelledby="system-title">
      <SettingsPageHeader
        id="system-title"
        title="系统设置"
        icon={<IconSettings size={15} />}
        description="调整界面字体、主题色与侧栏页面，查看版本和路径，管理配置维护与更新策略。"
      />

      <div className="system-settings-grid">
        <section className="system-settings-card" aria-label="界面外观">
          <div className="system-settings-card-head">
            <div className="system-settings-card-title">
              <IconPalette size={16} className="system-settings-card-icon" aria-hidden="true" />
              <h3>界面外观</h3>
            </div>
            <Button variant="ghost" size="sm" onClick={handleResetAppearance}>
              恢复默认
            </Button>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <label className="system-settings-option-label" htmlFor="codey-console-font">字体</label>
              <p className="system-settings-option-desc">字体使用本机已安装字体，缺少时使用替代字体。</p>
            </div>
            <div className="system-settings-option-control system-settings-select-font">
              <Select
                id="codey-console-font"
                aria-label="控制台字体"
                value={preferences.font}
                optionList={[...CONSOLE_FONTS]}
                onChange={(font) => {
                  if (typeof font === "string") setPreferences({ ...preferences, font });
                }}
              />
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <label className="system-settings-option-label" htmlFor="codey-console-size">基准字号</label>
              <p className="system-settings-option-desc">Ctrl＋鼠标滚轮调整大小；标题、正文与控件按比例缩放。</p>
            </div>
            <div className="system-settings-option-control system-settings-select-size">
              <Select
                id="codey-console-size"
                aria-label="控制台字号"
                value={preferences.fontSize}
                optionList={Array.from(
                  { length: MAX_FONT_SIZE - MIN_FONT_SIZE + 1 },
                  (_, i) => ({ value: MIN_FONT_SIZE + i, label: `${MIN_FONT_SIZE + i} px` }),
                )}
                onChange={(fontSize) => {
                  if (typeof fontSize === "number") setPreferences({ ...preferences, fontSize });
                }}
              />
            </div>
          </div>

          {setAccent && (
            <div className="system-settings-option">
              <div className="system-settings-option-text">
                <span className="system-settings-option-label">主题强调色</span>
                <p className="system-settings-option-desc">浅色与深色模式跟随 Codex 宿主自动切换。</p>
              </div>
              <div className="system-settings-accent-group" role="group" aria-label="主题强调色">
                {CONSOLE_ACCENTS.map((item) => {
                  const selected = accent === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      className={`system-settings-accent-btn${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      aria-label={`强调色：${item.label}`}
                      onClick={() => setAccent(item.value)}
                    >
                      <span
                        className="system-settings-accent-swatch"
                        style={{ backgroundColor: item.swatch }}
                        aria-hidden="true"
                      />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <span className="system-settings-option-label" id="codey-console-hidden-nav">隐藏侧栏页面</span>
              <p className="system-settings-option-desc">勾选后从侧栏隐藏不常用的页面，取消勾选即恢复；其余页面始终显示。</p>
            </div>
            <div className="system-settings-nav-group" role="group" aria-labelledby="codey-console-hidden-nav">
              {HIDEABLE_SETTINGS_PAGES.map((page) => (
                <Checkbox
                  key={page.id}
                  checked={hiddenPages.includes(page.id)}
                  label={page.title}
                  onCheckedChange={(checked) =>
                    setHiddenNavPages(withNavPageHidden(hiddenPages, page.id, checked === true))}
                />
              ))}
            </div>
          </div>

          <p className="system-settings-footnote" role="status">
            {saved && navigationSaved ? "已自动保存，仅影响 Codey 控制台及其弹窗。" : "当前无法保存偏好，本次调整仍然生效。"}
          </p>
        </section>

        <section
          ref={updatesSectionRef}
          id="codey-system-updates"
          className={`system-settings-card${highlightUpdates ? " is-highlighted" : ""}`}
          aria-label="版本与更新"
        >
          <div className="system-settings-card-head">
            <div className="system-settings-card-title">
              <IconCircleArrowUp size={16} className="system-settings-card-icon" aria-hidden="true" />
              <h3>版本与更新</h3>
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <div className="system-settings-option-title-row">
                <span className="system-settings-option-label">Codey 版本</span>
                <code className="system-settings-version-code">v{appVersion || "0.0.1"}</code>
                {downloadedUpdate ? (
                  <Badge variant="success">待安装</Badge>
                ) : hasUpdate ? (
                  <Badge variant="brand">有更新</Badge>
                ) : null}
              </div>
              <p className="system-settings-option-desc">{updateSummary}</p>
            </div>
            {onCheckForUpdates && (
              <div className="system-settings-option-control">
                <Button
                  variant={hasUpdate || downloadedUpdate ? "default" : "outline"}
                  size="sm"
                  disabled={isBusy && !isCheckingUpdate}
                  onClick={onCheckForUpdates}
                >
                  {updateBusy ? (
                    <LoaderCircle className="animate-spin" size={14} aria-hidden="true" />
                  ) : (
                    <IconRefresh size={14} aria-hidden="true" />
                  )}
                  <span>{updateActionLabel}</span>
                </Button>
              </div>
            )}
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <div className="system-settings-option-title-row">
                <span className="system-settings-option-label">Codey 更新策略</span>
                <Tooltip content="保存后生效。不检查仅关闭自动检查，仍可手动检查稳定版。" position="top">
                  <span
                    className="inline-flex shrink-0 cursor-help items-center text-[var(--codey-muted)] transition-colors hover:text-[var(--codey-text)]"
                    aria-label="Codey 更新策略说明"
                  >
                    <IconHelpCircle size={14} aria-hidden="true" />
                  </span>
                </Tooltip>
              </div>
              <p className="system-settings-option-desc">
                {codeyUpdatePolicy === "experimental"
                  ? "实验版可能存在兼容问题，保存后生效。"
                  : "保存后生效。不检查仅关闭自动检查，仍可手动检查稳定版。"}
              </p>
            </div>
            <div className="system-settings-option-control">
              <Tabs
                selectedKey={codeyUpdatePolicy}
                onSelectionChange={(key) => onCodeyUpdatePolicyChange(String(key) as Config["codeyUpdatePolicy"])}
                className="shrink-0"
              >
                <Tabs.ListContainer>
                  <Tabs.List aria-label="Codey 更新策略">
                    <Tabs.Tab id="off" isDisabled={isBusy} className="text-xs">不检查<Tabs.Indicator /></Tabs.Tab>
                    <Tabs.Tab id="stable" isDisabled={isBusy} className="text-xs">稳定版<Tabs.Indicator /></Tabs.Tab>
                    <Tabs.Tab id="experimental" isDisabled={isBusy} className="text-xs">实验版<Tabs.Indicator /></Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>
              </Tabs>
            </div>
          </div>
        </section>

        <section className="system-settings-card" aria-label="运行环境">
          <div className="system-settings-card-head">
            <div className="system-settings-card-title">
              <IconDeviceDesktop size={16} className="system-settings-card-icon" aria-hidden="true" />
              <h3>运行环境</h3>
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <span className="system-settings-option-label">Codex 版本</span>
            </div>
            <div className="system-settings-option-control">
              <code className="system-settings-version-code">{formattedCodexVersion}</code>
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <span className="system-settings-option-label">Codex 目录</span>
              <code className="system-settings-path-code" title={resolvedCodexPath}>
                {resolvedCodexPath}
              </code>
            </div>
            <div className="system-settings-option-control">
              <Tooltip content={copied ? "已复制到剪贴板" : "复制路径"}>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label="复制 Codex 路径"
                  onClick={() => void handleCopyPath()}
                >
                  {copied ? (
                    <IconCheck size={14} className="text-success" aria-hidden="true" />
                  ) : (
                    <IconCopy size={14} aria-hidden="true" />
                  )}
                  <span>{copied ? "已复制" : "复制目录"}</span>
                </Button>
              </Tooltip>
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <span className="system-settings-option-label">设备联网：已关闭</span>
              <p className="system-settings-option-desc">
                不登记设备、不上报状态、不接收定向更新；保留公开版本检查。
              </p>
            </div>
            <div className="system-settings-option-control">
              <Badge variant="secondary">已关闭</Badge>
            </div>
          </div>
        </section>

        <section className="system-settings-card" aria-label="配置维护">
          <div className="system-settings-card-head">
            <div className="system-settings-card-title">
              <IconTool size={16} className="system-settings-card-icon" aria-hidden="true" />
              <h3>配置维护</h3>
            </div>
          </div>

          <div className="system-settings-option">
            <div className="system-settings-option-text">
              <span className="system-settings-option-label">修复 Codex 配置</span>
              <p className="system-settings-option-desc">检查配置格式并修复可恢复的问题。</p>
            </div>
            <div className="system-settings-option-control">
              <Button
                variant="outline"
                size="sm"
                disabled={isBusy}
                onClick={onRepairCodexConfig}
                className="shrink-0 whitespace-nowrap"
              >
                {busy === "repair-codex-config" ? (
                  <LoaderCircle className="animate-spin" size={14} aria-hidden="true" />
                ) : (
                  <IconTool size={14} aria-hidden="true" />
                )}
                <span>{busy === "repair-codex-config" ? "修复中…" : "修复"}</span>
              </Button>
            </div>
          </div>

          {configRepairNotice && (
            <div
              role="status"
              className={`system-settings-repair-notice ${
                configRepairNotice.tone === "error" ? "is-error" : "is-success"
              }`}
            >
              {configRepairNotice.text}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export const SystemSettingsPage = memo(SystemSettingsPageComponent);
export const SystemSettingsDialog = SystemSettingsPage;
