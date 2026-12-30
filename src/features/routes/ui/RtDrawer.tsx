import { useCallback, useId, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { FocusScope } from "react-aria";
import { IconX } from "@tabler/icons-react";

import { cx } from "./RtPopover";

export type RtDrawerProps = {
  open: boolean;
  onClose: () => void;
  /** 抽屉挂载到的控制台外壳；为空时在原位渲染。 */
  container: HTMLElement | null;
  title: ReactNode;
  subtitle?: ReactNode;
  /** 标题左侧的头像或图标。 */
  lead?: ReactNode;
  /** 标题右侧、关闭按钮之前的操作。 */
  actions?: ReactNode;
  footer?: ReactNode;
  /** 保存等操作进行中：遮罩、Esc 与关闭按钮都不关闭抽屉。 */
  dismissLocked?: boolean;
  className?: string;
  bodyRef?: Ref<HTMLDivElement>;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
};

/**
 * 控制台外壳内的右侧抽屉。遮罩盖住整个设置窗口（含侧栏），避免带着未保存的编辑切到别的页面；
 * 焦点圈定在抽屉内，关闭后回到触发它的控件。
 */
export function RtDrawer({
  open,
  onClose,
  container,
  title,
  subtitle,
  lead,
  actions,
  footer,
  dismissLocked = false,
  className,
  bodyRef,
  onKeyDown,
  children,
}: RtDrawerProps) {
  const titleId = useId();
  if (!open) return null;
  const requestClose = () => {
    if (!dismissLocked) onClose();
  };
  const layer = (
    <div
      className="rt-scope rt-layer"
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || event.key !== "Escape") return;
        event.stopPropagation();
        requestClose();
      }}
    >
      <div className="rt-scrim" aria-hidden="true" onClick={requestClose} />
      <FocusScope contain restoreFocus autoFocus>
        <aside className={cx("rt-drawer", className)} role="dialog" aria-modal="true" aria-labelledby={titleId}>
          <header className="rt-drawer-head">
            {lead}
            <div className="rt-drawer-heading">
              <h2 id={titleId} className="rt-drawer-title">{title}</h2>
              {subtitle ? <p className="rt-drawer-sub">{subtitle}</p> : null}
            </div>
            {actions}
            <button type="button" className="rt-icon-btn" aria-label="关闭" disabled={dismissLocked} onClick={requestClose}>
              <IconX size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="rt-drawer-body" ref={bodyRef}>{children}</div>
          {footer ? <footer className="rt-drawer-foot">{footer}</footer> : null}
        </aside>
      </FocusScope>
    </div>
  );
  return container ? createPortal(layer, container) : layer;
}

/**
 * 找到页面所在的控制台外壳，作为抽屉的挂载点。
 * 设置页嵌在 ShadowRoot 里，从页面自身的节点向上找，不经过 document。
 */
export function useDrawerHost() {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    if (node) setHost(node.closest<HTMLElement>(".app-shell"));
  }, []);
  return [host, ref] as const;
}
