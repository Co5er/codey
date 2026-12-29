// 独立请求日志页专用的原生控件。日志页单独打包，不加载 HeroUI / React Aria：
// 这里只依赖 React 与浏览器内建的 <dialog>、<select> 等元素，样式见 tailwind-request-logs.css 的 .log-* 规则。
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
  type Key,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";

// 没有类名时返回 undefined，元素上不留空的 class 属性。
const classes = (...names: Array<string | undefined>) => names.filter(Boolean).join(" ") || undefined;

type PartTag = "div" | "footer" | "h2" | "header" | "li" | "p" | "section" | "strong" | "table" | "td" | "ul";

/** 只追加固定类名的原生元素。 */
function part<Tag extends PartTag>(tag: Tag, cssClass?: string) {
  // 属性类型由 Part 的签名按标签名约束；这里放宽为 ElementType，避免对标签联合逐一展开校验。
  const Element = tag as ElementType;
  return function Part({ className, ...props }: ComponentPropsWithoutRef<Tag>) {
    return <Element {...props} className={classes(cssClass, className)} />;
  };
}

type Tone = "accent" | "danger" | "default" | "success" | "warning";

/* -------------------------------------------------------------------------------------------------
 * 提示、卡片与标签
 * -----------------------------------------------------------------------------------------------*/
type AlertProps = Omit<ComponentPropsWithoutRef<"div">, "role"> & {
  status: Exclude<Tone, "accent" | "default">;
};
function AlertRoot({ status, className, ...props }: AlertProps) {
  return (
    <div
      {...props}
      role={status === "danger" ? "alert" : "status"}
      data-tone={status}
      className={classes("log-alert", className)}
    />
  );
}
export const Alert = Object.assign(AlertRoot, {
  Indicator: () => <span className="log-alert-indicator" aria-hidden="true" />,
  Content: part("div", "log-alert-content"),
  Title: part("strong"),
  Description: part("p"),
});

export const Card = Object.assign(part("section", "log-card"), {
  Header: part("header"),
  Title: part("h2", "log-heading"),
  Description: part("p", "log-description"),
  Content: part("div"),
});

type ChipProps = Omit<ComponentPropsWithoutRef<"span">, "color"> & {
  color?: Tone;
  size?: "sm";
  variant?: "secondary" | "soft";
};
export function Chip({ size, variant, color, className, ...props }: ChipProps) {
  return (
    <span
      {...props}
      data-size={size}
      data-variant={variant}
      data-tone={color}
      className={classes("log-chip", className)}
    />
  );
}

type SpinnerProps = Omit<ComponentPropsWithoutRef<"span">, "className"> & { size?: "md" | "sm" };
export function Spinner({ size, ...props }: SpinnerProps) {
  return <span {...props} className="log-spinner" data-size={size} />;
}

/* -------------------------------------------------------------------------------------------------
 * 按钮与悬浮提示
 * -----------------------------------------------------------------------------------------------*/
type CloseButtonProps = Omit<ComponentPropsWithoutRef<"button">, "children" | "type">;
export function CloseButton({ className, ...props }: CloseButtonProps) {
  return <button {...props} type="button" className={classes("log-close", className)}>×</button>;
}

const TOOLTIP_HOVER_DELAY_MS = 350;

/** 悬停稍后出现、聚焦立即出现的说明气泡；Esc、移出或失焦时收起。 */
export function Tooltip({ content, children }: { children: ReactNode; content: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const close = () => {
    window.clearTimeout(timer.current);
    setOpen(false);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);
  return (
    <span
      className="log-tooltip-host"
      tabIndex={0}
      aria-describedby={open ? id : undefined}
      onPointerEnter={() => {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setOpen(true), TOOLTIP_HOVER_DELAY_MS);
      }}
      onPointerLeave={close}
      onFocus={() => {
        window.clearTimeout(timer.current);
        setOpen(true);
      }}
      onBlur={close}
    >
      {children}
      {open && <span id={id} role="tooltip" className="log-tooltip">{content}</span>}
    </span>
  );
}

type ButtonProps = ComponentPropsWithoutRef<"button"> & {
  loading?: boolean;
  size?: "icon-sm" | "sm" | "xs";
  variant?: "default" | "destructive" | "destructive-light" | "ghost" | "link" | "outline";
};
export function Button({
  variant, size, type = "button", loading, disabled, title, className, children, ...props
}: ButtonProps) {
  const button = (
    <button
      {...props}
      type={type}
      disabled={disabled || loading}
      title={title}
      aria-busy={loading || props["aria-busy"]}
      className={classes("log-button", className)}
      data-variant={variant}
      data-size={size}
    >
      {loading && <Spinner size="sm" aria-hidden="true" />}
      {children}
    </button>
  );
  if (!title) return button;
  // 禁用的按钮不响应悬停，原生提示挂在外层宿主上才能照常显示；点在宿主留白处不算点击按钮所在的行。
  return (
    <span
      className="log-button-host"
      data-slot="tooltip-trigger"
      title={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.stopPropagation();
      }}
    >
      {button}
    </span>
  );
}

/* -------------------------------------------------------------------------------------------------
 * 输入框与下拉选择
 * -----------------------------------------------------------------------------------------------*/
type InputProps = ComponentPropsWithoutRef<"input"> & { leftSection?: ReactNode; rightSection?: ReactNode };
export function Input({ leftSection, rightSection, className, ...props }: InputProps) {
  return (
    <span className={classes("log-input", className)}>
      {leftSection}
      <input {...props} />
      {rightSection}
    </span>
  );
}

export type SelectValue = number | string;
export type SelectOption = { disabled?: boolean; label: string; value: SelectValue };
type SelectProps = {
  "aria-label"?: string;
  className?: string;
  disabled?: boolean;
  /** 为 true 时渲染可输入筛选的组合框，否则渲染原生下拉框。 */
  filter?: boolean;
  onChange?: (value: SelectValue) => void;
  onOpenChange?: (open: boolean) => void;
  optionList: readonly SelectOption[];
  value?: SelectValue;
};

function FilterSelect({
  value, optionList, onChange, onOpenChange, disabled, className, "aria-label": ariaLabel,
}: Omit<SelectProps, "filter">) {
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  // query 为 null 表示列表收起；展开后是输入框里的筛选词。
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const open = query !== null;
  const needle = (query ?? "").trim().toLocaleLowerCase();
  const options = optionList.filter((option) => option.label.toLocaleLowerCase().includes(needle));
  const selected = optionList.find((option) => option.value === value);
  const active = options[index];
  function show() {
    if (open || disabled) return;
    setQuery("");
    setIndex(selected ? optionList.indexOf(selected) : 0);
    onOpenChange?.(true);
  }
  function close() {
    if (!open) return;
    setQuery(null);
    onOpenChange?.(false);
  }
  function choose(option: SelectOption | undefined) {
    if (!option || option.disabled) return;
    onChange?.(option.value);
    close();
  }
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, onOpenChange]);
  useLayoutEffect(() => {
    if (open) document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: "nearest" });
  }, [open, index, id]);
  function keyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && open) {
      event.stopPropagation();
      event.preventDefault();
      close();
    } else if (event.key === "Enter" && open) {
      event.preventDefault();
      choose(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        show();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      for (let offset = 1; offset <= options.length; offset++) {
        const next = (index + offset * step + options.length) % options.length;
        if (!options[next].disabled) {
          setIndex(next);
          break;
        }
      }
    }
  }
  return (
    <div ref={host} className={classes("log-combo", className)}>
      <input
        aria-label={ariaLabel}
        role="combobox"
        aria-autocomplete="list"
        aria-controls={id}
        aria-expanded={open}
        aria-activedescendant={open && active ? `${id}-${index}` : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={query ?? selected?.label ?? ""}
        placeholder={selected?.label}
        onFocus={show}
        onClick={show}
        onBlur={close}
        onKeyDown={keyDown}
        onChange={(event) => {
          if (!open) show();
          setQuery(event.target.value);
          setIndex(0);
        }}
      />
      {open && (
        // 按下列表不应让输入框失焦，否则选项尚未点中列表就已收起。
        <ul
          role="listbox"
          id={id}
          aria-label={ariaLabel}
          className="log-options"
          onPointerDown={(event) => event.preventDefault()}
        >
          {options.map((option, position) => (
            <li
              key={option.value}
              role="option"
              id={`${id}-${position}`}
              aria-selected={value === option.value}
              aria-disabled={option.disabled}
              data-active={position === index}
              onClick={() => choose(option)}
            >
              {option.label}
            </li>
          ))}
          {!options.length && <li role="presentation">没有匹配选项</li>}
        </ul>
      )}
    </div>
  );
}

export function Select({ filter, ...props }: SelectProps) {
  if (filter) return <FilterSelect {...props} />;
  const { optionList, value, onChange, onOpenChange, className, ...native } = props;
  return (
    <select
      {...native}
      className={classes("log-select", className)}
      value={value ?? ""}
      onFocus={() => onOpenChange?.(true)}
      onBlur={() => onOpenChange?.(false)}
      onChange={(event) => {
        const option = optionList.find((candidate) => String(candidate.value) === event.target.value);
        if (option) onChange?.(option.value);
      }}
    >
      {optionList.map((option) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
      ))}
    </select>
  );
}

/* -------------------------------------------------------------------------------------------------
 * 分段标签
 * -----------------------------------------------------------------------------------------------*/
type TabsContextValue = { onSelectionChange: (key: string) => void; selectedKey: string };
const TabsContext = createContext<TabsContextValue | null>(null);
const TAB_NAVIGATION_KEYS = ["ArrowLeft", "ArrowRight", "Home", "End"];

function TabsRoot({ selectedKey, onSelectionChange, children }: TabsContextValue & { children: ReactNode }) {
  return <TabsContext.Provider value={{ selectedKey, onSelectionChange }}>{children}</TabsContext.Provider>;
}

function TabList(props: Omit<ComponentPropsWithoutRef<"div">, "className" | "onKeyDown" | "role">) {
  function navigate(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!TAB_NAVIGATION_KEYS.includes(event.key)) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'));
    const current = tabs.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
    tabs[next].click();
  }
  return <div {...props} role="tablist" className="log-tabs" onKeyDown={navigate} />;
}

function Tab({ id, children }: { children: ReactNode; id: string }) {
  const tabs = useContext(TabsContext);
  if (!tabs) throw new Error("Tabs.Tab 必须放在 Tabs 内");
  const active = tabs.selectedKey === id;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      onClick={() => tabs.onSelectionChange(id)}
    >
      {children}
    </button>
  );
}

export const Tabs = Object.assign(TabsRoot, { ListContainer: part("div"), List: TabList, Tab });

/* -------------------------------------------------------------------------------------------------
 * 分页
 * -----------------------------------------------------------------------------------------------*/
function PaginationRoot({ size, ...props }: ComponentPropsWithoutRef<"nav"> & { size?: "sm" }) {
  return <nav {...props} data-size={size} />;
}

function PageButton(props: Omit<ComponentPropsWithoutRef<"button">, "type">) {
  return <button {...props} type="button" />;
}

export const Pagination = Object.assign(PaginationRoot, {
  Content: part("ul", "log-pages"),
  Item: part("li"),
  Link: PageButton,
  Previous: PageButton,
  Next: PageButton,
  PreviousIcon: () => <span aria-hidden="true">‹</span>,
  NextIcon: () => <span aria-hidden="true">›</span>,
  Ellipsis: () => <span aria-hidden="true">…</span>,
});

/* -------------------------------------------------------------------------------------------------
 * 表格
 * -----------------------------------------------------------------------------------------------*/
type TableRowProps = { children: ReactNode; id: Key };

function TableRoot({ variant, children }: { children: ReactNode; variant?: "secondary" }) {
  return <div data-variant={variant}>{children}</div>;
}

function TableHeader({ children }: { children: ReactNode }) {
  return <thead><tr>{children}</tr></thead>;
}

function TableColumn(props: Omit<ComponentPropsWithoutRef<"th">, "scope">) {
  return <th {...props} scope="col" />;
}

/** 按 items 逐项渲染一行，行的 id 同时用作列表 key；没有数据时整行显示空状态。 */
function TableBody<Item>({ items, children, renderEmptyState }: {
  children: (item: Item) => ReactElement<TableRowProps>;
  items: readonly Item[];
  renderEmptyState?: () => ReactNode;
}) {
  return (
    <tbody>
      {items.length ? items.map((item) => {
        const row = children(item);
        return cloneElement(row, { key: row.props.id });
      }) : <tr><td colSpan={100}>{renderEmptyState?.()}</td></tr>}
    </tbody>
  );
}

/** 每行的首个单元格渲染为行表头。 */
function TableRow({ children }: TableRowProps) {
  return (
    <tr>
      {Children.map(children, (cell, index) =>
        index === 0 && isValidElement<ComponentPropsWithoutRef<"th">>(cell)
          ? <th {...cell.props} scope="row" />
          : cell)}
    </tr>
  );
}

export const Table = Object.assign(TableRoot, {
  ScrollContainer: part("div", "log-table-scroll"),
  Content: part("table", "log-table"),
  Header: TableHeader,
  Column: TableColumn,
  Body: TableBody,
  Row: TableRow,
  Cell: part("td"),
});

/* -------------------------------------------------------------------------------------------------
 * 对话框与抽屉（原生 <dialog>）
 * -----------------------------------------------------------------------------------------------*/
/** Esc 或点击遮罩发出的关闭请求；调用 preventDefault 可阻止这次关闭。 */
type DismissEvent = Pick<SyntheticEvent, "defaultPrevented" | "preventDefault">;
type ModalContextValue = { id: string; onOpenChange: (open: boolean) => void };
const ModalContext = createContext<ModalContextValue | null>(null);

function useModal() {
  const modal = useContext(ModalContext);
  if (!modal) throw new Error("对话框内容必须放在 Dialog 或 Drawer 内");
  return modal;
}

type ModalProps = { children: ReactNode; onOpenChange: (open: boolean) => void; open: boolean };
export function Dialog({ open, onOpenChange, children }: ModalProps) {
  const id = useId();
  return open ? <ModalContext.Provider value={{ id, onOpenChange }}>{children}</ModalContext.Provider> : null;
}
export const Drawer = Dialog;

type ModalContentProps = {
  children: ReactNode;
  className?: string;
  onEscapeKeyDown?: (event: DismissEvent) => void;
  onPointerDownOutside?: (event: DismissEvent) => void;
};

function ModalSurface({
  drawer, className, children, onEscapeKeyDown, onPointerDownOutside,
}: ModalContentProps & { drawer?: boolean }) {
  const { id, onOpenChange } = useModal();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = dialog.ownerDocument.activeElement;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      // 关闭后把焦点还给打开前的元素，键盘用户才能接着原位置继续操作。
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      className="log-backdrop"
      data-drawer={drawer || undefined}
      onCancel={(event) => {
        onEscapeKeyDown?.(event);
        if (!event.defaultPrevented) onOpenChange(false);
        // 开关状态由调用方控制，不让浏览器自行关闭 <dialog>。
        event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        onEscapeKeyDown?.(event);
        if (!event.defaultPrevented) onOpenChange(false);
        event.preventDefault();
      }}
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return;
        onPointerDownOutside?.(event);
        if (!event.defaultPrevented) onOpenChange(false);
      }}
    >
      <div className={classes("log-modal", className)}>
        <CloseButton aria-label="关闭" className="log-modal-close" onClick={() => onOpenChange(false)} />
        {children}
      </div>
    </dialog>,
    document.body,
  );
}

export const DialogContent: (props: ModalContentProps) => ReactNode = ModalSurface;
export function DrawerContent(props: ModalContentProps) {
  return <ModalSurface {...props} drawer />;
}

export const DialogHeader = part("header", "log-modal-header");
export const DialogFooter = part("footer", "log-modal-footer");
export const DrawerHeader = DialogHeader;
export const DrawerFooter = DialogFooter;
export const DrawerBody = part("div", "log-drawer-body");

export function DialogTitle(props: Omit<ComponentPropsWithoutRef<"h2">, "id">) {
  const { id } = useModal();
  return <h2 {...props} id={`${id}-title`} />;
}
export const DrawerTitle = DialogTitle;

export function DialogDescription({ className, ...props }: Omit<ComponentPropsWithoutRef<"p">, "id">) {
  const { id } = useModal();
  return <p {...props} id={`${id}-description`} className={classes("log-description", className)} />;
}
export const DrawerDescription = DialogDescription;
