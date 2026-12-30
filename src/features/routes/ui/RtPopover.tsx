import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

export const cx = (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(" ");

export type RtPopoverTriggerProps = {
  ref: Ref<HTMLButtonElement>;
  "aria-haspopup": "menu" | "dialog";
  "aria-expanded": boolean;
  "aria-controls": string | undefined;
  onClick: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
};

export type RtPopoverProps = {
  /** 浮层的无障碍名称。 */
  label: string;
  role?: "menu" | "dialog";
  /** 浮层与触发器对齐的一侧。 */
  align?: "start" | "end";
  className?: string;
  panelClassName?: string;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger: (props: RtPopoverTriggerProps, state: { open: boolean }) => ReactNode;
  children: (close: () => void) => ReactNode;
};

const MENU_ITEM_SELECTOR = "[role='menuitem']:not(:disabled), [role='menuitemradio']:not(:disabled)";

/**
 * 贴着触发器展开的轻量浮层，菜单与行内编辑器共用。
 * 浮层与触发器同在一个定位容器里，不经过传送门，也不换算坐标，因此不受控制台缩放影响；
 * 关闭时机（点击外部、Esc、焦点移出）都按触发器所在的根节点判断，嵌入 ShadowRoot 时同样有效。
 */
export function RtPopover({
  label,
  role = "dialog",
  align = "end",
  className,
  panelClassName,
  disabled = false,
  onOpenChange,
  trigger,
  children,
}: RtPopoverProps) {
  const [open, setOpenState] = useState(false);
  // 浮层默认向下、按 align 对齐；放不下时改为向上，或换到另一侧对齐。
  const [flip, setFlip] = useState({ up: false, side: false });
  const anchorRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const setOpen = (next: boolean) => {
    if (next && disabled) return;
    setOpenState(next);
    if (!next) setFlip({ up: false, side: false });
    onOpenChange?.(next);
  };
  const close = (restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    const root = anchor?.getRootNode();
    if (!anchor || !root) return;
    const onPointerDown = (event: Event) => {
      if (!anchor.contains(event.target as Node | null)) setOpen(false);
    };
    root.addEventListener("pointerdown", onPointerDown, true);
    return () => root.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  // 下方放不下而上方放得下时向上展开；水平方向越出边界时换到另一侧对齐，避免撑出横向滚动条。
  // 只比较同一坐标系里的矩形，不依赖视口尺寸，因此不受控制台缩放影响。
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    const boundary = (anchor.closest(".page-scroll, .rt-drawer-body") ?? anchor.ownerDocument.documentElement)
      .getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const up = panelRect.bottom > boundary.bottom - 4 && anchorRect.top - boundary.top > panelRect.height + 8;
    const side = align === "start"
      ? panelRect.right > boundary.right - 4 && anchorRect.right - panelRect.width >= boundary.left
      : panelRect.left < boundary.left + 4 && anchorRect.left + panelRect.width <= boundary.right;
    if (up || side) setFlip({ up, side });
  }, [align, open]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const target = panel?.querySelector<HTMLElement>("[data-autofocus]")
      ?? (role === "menu" ? panel?.querySelector<HTMLElement>(MENU_ITEM_SELECTOR) : null);
    target?.focus({ preventScroll: true });
  }, [open, role]);

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (role !== "menu") return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0 && event.key !== "Home" && event.key !== "End") return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(event.target as HTMLElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
        : (current + step + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  };

  return (
    <span
      ref={anchorRef}
      className={cx("rt-pop", className)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        // 焦点移到浮层之外的其他控件时收起；窗口失焦（没有下一个焦点）时保持原样。
        if (open && next && !event.currentTarget.contains(next)) setOpen(false);
      }}
    >
      {trigger({
        ref: triggerRef,
        "aria-haspopup": role,
        "aria-expanded": open,
        "aria-controls": open ? panelId : undefined,
        onClick: () => setOpen(!open),
        onKeyDown: (event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        },
      }, { open })}
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role={role}
          aria-label={label}
          className={cx("rt-pop-panel", (align === "start") !== flip.side ? "is-start" : "is-end", flip.up && "is-up", panelClassName)}
          onKeyDown={onPanelKeyDown}
          onClick={(event) => event.stopPropagation()}
        >
          {children(close)}
        </div>
      )}
    </span>
  );
}

export type RtMenuItem =
  | {
      kind?: "item";
      key: string;
      label: ReactNode;
      icon?: ReactNode;
      /** 标签下方的一行说明。 */
      description?: ReactNode;
      /** 右侧的补充信息。 */
      hint?: ReactNode;
      title?: string;
      tone?: "danger";
      disabled?: boolean;
      /** 给出时该项呈现为单选项。 */
      checked?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator"; key: string }
  | { kind: "heading"; key: string; label: ReactNode };

export type RtMenuProps = Omit<RtPopoverProps, "children" | "role"> & { items: readonly RtMenuItem[] };

/** 数据驱动的下拉菜单：方向键移动，Enter / 空格执行，执行后收起并把焦点交还触发器。 */
export function RtMenu({ items, panelClassName, ...popover }: RtMenuProps) {
  return (
    <RtPopover {...popover} role="menu" panelClassName={cx("rt-menu", panelClassName)}>
      {(close) => items.map((item) => {
        if (item.kind === "separator") return <div key={item.key} className="rt-menu-sep" role="separator" />;
        if (item.kind === "heading") return <div key={item.key} className="rt-menu-head">{item.label}</div>;
        const radio = item.checked !== undefined;
        return (
          <button
            key={item.key}
            type="button"
            role={radio ? "menuitemradio" : "menuitem"}
            aria-checked={radio ? item.checked : undefined}
            className={cx("rt-menu-item", item.tone === "danger" && "is-danger", item.checked && "is-checked")}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              close();
              item.onSelect();
            }}
          >
            {item.icon ? <span className="rt-menu-icon" aria-hidden="true">{item.icon}</span> : null}
            <span className="rt-menu-text">
              <span className="rt-menu-label">{item.label}</span>
              {item.description ? <span className="rt-menu-desc">{item.description}</span> : null}
            </span>
            {item.hint ? <span className="rt-menu-hint">{item.hint}</span> : null}
          </button>
        );
      })}
    </RtPopover>
  );
}
