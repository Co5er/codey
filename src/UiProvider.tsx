import { useCallback, useEffect, useState, type ReactNode } from "react";
import { I18nProvider, ToastProvider, toast } from "@heroui/react";
import { UNSAFE_PortalProvider } from "react-aria";
import { ToastContainerContext } from "./components/ui";
import { AppearanceProvider } from "./AppearanceProvider";

// 内嵌到 Codex 页面时，所有弹层（对话框、下拉、提示、Toast）都要挂到 overlay 的
// ShadowRoot 容器内，才能享受同一份样式并覆盖在设置外壳之上；独立页面则直接挂到 body。
// Toast 支持通过 ToastContainerContext 动态挂载至当前打开的弹框内部顶部。
export function UiProvider({ children, container, appearanceRoot, active = true }: {
  children: ReactNode;
  container?: HTMLElement;
  appearanceRoot?: HTMLElement;
  active?: boolean;
}) {
  const [containerStack, setContainerStack] = useState<HTMLElement[]>([]);
  useEffect(() => {
    if (active) return;
    const queue = toast.getQueue?.();
    const drain = () => {
      if (!queue || queue.visibleToasts.length > 0) toast.clear();
    };
    drain();
    return queue?.subscribe?.(drain);
  }, [active]);
  const registerContainer = useCallback((element: HTMLElement | null) => {
    if (!element) return () => {};
    // 新弹窗接管挂载点前清空旧提示，避免外层提示随之移动。
    toast.clear();
    setContainerStack((prev) => [...prev, element]);
    return () => {
      // 先清空提示，再切换挂载点，避免关闭弹窗时旧提示被移到外层。
      toast.clear();
      setContainerStack((prev) => prev.filter((el) => el !== element));
    };
  }, []);

  const activeContainer = containerStack[containerStack.length - 1] ?? container ?? null;
  const getContainer = useCallback(() => container ?? null, [container]);
  const getToastContainer = useCallback(() => activeContainer, [activeContainer]);

  const content = (
    <ToastContainerContext.Provider value={registerContainer}>
      {children}
      {active && (
        <UNSAFE_PortalProvider getContainer={getToastContainer}>
          <ToastProvider placement="top" width={420} maxVisibleToasts={3} />
        </UNSAFE_PortalProvider>
      )}
    </ToastContainerContext.Provider>
  );
  return (
    <AppearanceProvider scope={appearanceRoot}>
      <I18nProvider locale="zh-CN">
        {container ? <UNSAFE_PortalProvider getContainer={getContainer}>{content}</UNSAFE_PortalProvider> : content}
      </I18nProvider>
    </AppearanceProvider>
  );
}

