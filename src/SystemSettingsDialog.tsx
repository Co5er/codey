import { memo, useEffect, useRef, useState } from "react";
import { Tabs } from "@heroui/react";
import {
  IconCheck,
  IconCopy,
  IconFolder,
  IconHelpCircle,
  IconLoader2 as LoaderCircle,
  IconSettings,
  IconTool,
} from "@tabler/icons-react";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tooltip,
  Select,
} from "./components/ui";
import type { Config } from "./App.types";
import { useAppearance } from "./AppearanceProvider";
import { CONSOLE_FONTS, DEFAULT_APPEARANCE, MIN_FONT_SIZE, MAX_FONT_SIZE } from "./appearance";

export type SystemSettingsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
  appVersion?: string;
  codexAppVersion?: string;
  codexAppPath?: string;
  isBusy: boolean;
  busy: string | null;
  onRepairCodexConfig: () => void;
  configRepairNotice?: { tone: "info" | "success" | "error"; text: string } | null;
  codeyUpdatePolicy: Config["codeyUpdatePolicy"];
  onCodeyUpdatePolicyChange: (policy: Config["codeyUpdatePolicy"]) => void;
};

function SystemSettingsDialogComponent({
  open,
  onOpenChange,
  container,
  appVersion,
  codexAppVersion,
  codexAppPath,
  isBusy,
  busy,
  onRepairCodexConfig,
  configRepairNotice,
  codeyUpdatePolicy,
  onCodeyUpdatePolicyChange,
}: SystemSettingsDialogProps) {
  const [copied, setCopied] = useState(false);
  const { preferences, setPreferences, saved } = useAppearance();
  const pathCopyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (pathCopyTimer.current !== null) clearTimeout(pathCopyTimer.current);
  }, []);

  const resolvedCodexPath = codexAppPath || "/Applications/ChatGPT.app";
  const formattedCodexVersion = codexAppVersion?.trim()
    ? `v${codexAppVersion.trim().replace(/^v/, "")}`
    : "未运行 / 未检测到";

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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="system-settings-dialog sm:w-[500px]"
        container={container}
      >
        <DialogHeader>
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--codey-blue-soft)] text-[var(--codey-blue)]">
              <IconSettings size={18} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle>系统设置与偏好</DialogTitle>
              <DialogDescription>
                调整界面字体与字号，查看版本和路径，管理维护与更新。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="flex flex-col gap-2.5 py-1 text-sm">
          <section className="flex flex-col gap-2.5 rounded-xl border border-[var(--codey-border-subtle)] bg-[var(--codey-surface-muted)] p-3" aria-label="界面外观">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-semibold">界面外观</span>
              <Button variant="ghost" size="sm" onClick={() => setPreferences(DEFAULT_APPEARANCE)}>恢复默认</Button>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_110px] gap-3">
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-xs text-[var(--codey-muted)]" htmlFor="codey-console-font">字体</label>
                <Select id="codey-console-font" aria-label="控制台字体" value={preferences.font}
                  optionList={[...CONSOLE_FONTS]} onChange={(font) => {
                    if (typeof font === "string") setPreferences({ ...preferences, font });
                  }} />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label className="text-xs text-[var(--codey-muted)]" htmlFor="codey-console-size">基准字号</label>
                <Select id="codey-console-size" aria-label="控制台字号" value={preferences.fontSize}
                  optionList={Array.from({ length: MAX_FONT_SIZE - MIN_FONT_SIZE + 1 }, (_, i) => ({ value: MIN_FONT_SIZE + i, label: String(MIN_FONT_SIZE + i) }))}
                  onChange={(fontSize) => {
                    if (typeof fontSize === "number") setPreferences({ ...preferences, fontSize });
                  }} />
              </div>
            </div>
            <p className="m-0 text-xs leading-relaxed text-[var(--codey-muted)]">Ctrl＋鼠标滚轮调整大小；标题、正文与控件按比例缩放。字体使用本机已安装字体，缺少时使用替代字体。</p>
            <p className="m-0 text-xs text-[var(--codey-muted)]" role="status">{saved ? "已自动保存，仅影响 Codey 控制台及其弹窗。" : "当前无法保存偏好，本次调整仍然生效。"}</p>
          </section>

          {/* 版本与目录信息 */}
          <div className="flex flex-col rounded-xl border border-[var(--codey-border-subtle)] bg-[var(--codey-surface-muted)] p-3">
            {/* 上半部分：Codey 与 Codex 版本并排 */}
            <div className="grid grid-cols-2 divide-x divide-[var(--codey-border-subtle)] pb-2.5 border-b border-[var(--codey-border-subtle)]">
              <div className="flex items-center justify-between pr-3 min-w-0">
                <span className="text-xs font-medium text-[var(--codey-muted)] shrink-0">Codey 版本</span>
                <span className="font-mono text-xs font-semibold tracking-tight text-[var(--codey-text)] truncate">
                  v{appVersion || "0.0.1"}
                </span>
              </div>
              <div className="flex items-center justify-between pl-3 min-w-0">
                <span className="text-xs font-medium text-[var(--codey-muted)] shrink-0">Codex 版本</span>
                <span className="font-mono text-xs font-semibold tracking-tight text-[var(--codey-text)] truncate">
                  {formattedCodexVersion}
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-1 border-b border-[var(--codey-border-subtle)] py-2.5">
              <span className="text-xs font-medium">设备联网：已关闭</span>
              <p className="m-0 text-xs text-[var(--codey-muted)]">不登记设备、不上报状态、不接收定向更新；保留公开版本检查。</p>
            </div>

            {/* Codex 目录支持长路径换行与一键复制 */}
            <div className="pt-2.5 flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--codey-muted)]">
                  <IconFolder size={14} className="shrink-0 text-[var(--codey-muted)]" aria-hidden="true" />
                  <span>Codex 目录</span>
                </div>
                <Tooltip content={copied ? "已复制到剪贴板" : "复制路径"}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-6 min-w-6 shrink-0 text-[var(--codey-muted)] hover:text-[var(--codey-text)]"
                    aria-label="复制 Codex 路径"
                    onClick={handleCopyPath}
                  >
                    {copied ? (
                      <IconCheck size={13} className="text-success" aria-hidden="true" />
                    ) : (
                      <IconCopy size={13} aria-hidden="true" />
                    )}
                  </Button>
                </Tooltip>
              </div>
              <div className="rounded-lg border border-[var(--codey-border-subtle)] bg-[var(--codey-surface,#fff)] px-2.5 py-1.5">
                <code
                  className="block font-mono text-[11px] text-[var(--codey-text)] break-all select-all leading-relaxed max-h-20 overflow-y-auto"
                  title={resolvedCodexPath}
                >
                  {resolvedCodexPath}
                </code>
              </div>
            </div>
          </div>

          {/* Codex 配置维护 */}
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--codey-border-subtle)] bg-[var(--codey-surface-muted)] p-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-semibold text-[var(--codey-text)]">
                修复 Codex 配置
              </span>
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
            {configRepairNotice && (
              <div
                role="status"
                className={`mt-1 rounded-lg px-2.5 py-1.5 text-xs whitespace-pre-line break-words ${
                  configRepairNotice.tone === "error"
                    ? "bg-danger/10 text-danger"
                    : "bg-success/10 text-success"
                }`}
              >
                {configRepairNotice.text}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--codey-border-subtle)] bg-[var(--codey-surface-muted)] p-3">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-xs font-semibold text-[var(--codey-text)]">Codey 更新策略</span>
              <Tooltip content="保存后生效。不检查仅关闭自动检查，仍可手动检查稳定版。" position="top">
                <span
                  className="inline-flex shrink-0 cursor-help items-center text-[var(--codey-muted)] transition-colors hover:text-[var(--codey-text)]"
                  aria-label="Codey 更新策略说明"
                >
                  <IconHelpCircle size={14} aria-hidden="true" />
                </span>
              </Tooltip>
            </div>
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

        <DialogFooter>
          <Button variant="default" onClick={() => onOpenChange(false)}>
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const SystemSettingsDialog = memo(SystemSettingsDialogComponent);
