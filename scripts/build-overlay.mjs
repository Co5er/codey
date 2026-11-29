import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build, transformWithEsbuild } from "vite";
import { loadInjectAppIconDataUrl, writeBuildOutputs } from "./build-output.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configFile = join(root, "vite.overlay.config.ts");

function withSourceUrl(code, name) {
  return `${code.trimEnd()}\n//# sourceURL=codey/${name}\n`;
}

function collectOutputs(outputs, result) {
  for (const chunk of [result].flat()) {
    for (const asset of chunk.output) {
      outputs.set(asset.fileName, asset.type === "chunk"
        ? withSourceUrl(asset.code, asset.fileName)
        : asset.source);
    }
  }
}

// 仅独立日志页使用这些原生控件。设置面板继续使用原来的 HeroUI 组件和弹层。
const requestLogUi = String.raw`
import { Children, cloneElement, createContext, isValidElement, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const classes = (...names) => names.filter(Boolean).join(" ");
function part(Tag, cssClass) {
  return function Part({ className, ...props }) {
    return <Tag {...props} className={classes(cssClass, className)} />;
  };
}

export function Alert({ status, className, ...props }) {
  return <div {...props} role={status === "danger" ? "alert" : "status"} data-tone={status} className={classes("log-alert", className)} />;
}
Alert.Indicator = () => <span className="log-alert-indicator" aria-hidden="true" />;
Alert.Content = part("div", "log-alert-content");
Alert.Title = part("strong");
Alert.Description = part("p");
export const Card = part("section", "log-card");
Card.Header = part("header");
Card.Title = part("h2", "log-heading");
Card.Description = part("p", "log-description");
Card.Content = part("div");
export function Chip({ size, variant, color, className, ...props }) {
  return <span {...props} data-size={size} data-variant={variant} data-tone={color} className={classes("log-chip", className)} />;
}
export function Spinner({ size, ...props }) {
  return <span {...props} className="log-spinner" data-size={size} />;
}
export function CloseButton({ onPress, onClick, className, ...props }) {
  return <button type="button" {...props} className={classes("log-close", className)} onClick={onClick ?? onPress}>×</button>;
}

export function Tooltip({ content, children }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const timer = useRef();
  const close = () => { clearTimeout(timer.current); setOpen(false); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const escape = e => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);
  return <span className="log-tooltip-host" tabIndex={0} aria-describedby={open ? id : undefined}
    onPointerEnter={() => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(true), 350); }}
    onPointerLeave={close} onFocus={() => { clearTimeout(timer.current); setOpen(true); }} onBlur={close}>
    {children}{open && <span id={id} role="tooltip" className="log-tooltip">{content}</span>}
  </span>;
}
export function Button({ variant, color, size, type = "button", loading, disabled, title, richTooltip,
  onPress, onClick, className, children, ...props }) {
  const button = <button {...props} type={type} disabled={disabled || loading} title={richTooltip ? undefined : title}
    aria-busy={loading || props["aria-busy"]} className={classes("log-button", className)}
    data-variant={variant} data-tone={color} data-size={size} onClick={onClick ?? onPress}>
    {loading && <Spinner size="sm" aria-hidden="true" />}{children}
  </button>;
  if (richTooltip) return <Tooltip content={richTooltip}>{button}</Tooltip>;
  return title ? <span className="log-button-host" data-slot="tooltip-trigger" title={title}
    onClick={event => { if (event.target === event.currentTarget) event.stopPropagation(); }}>{button}</span> : button;
}
export function Input({ leftSection, rightSection, error, className, ...props }) {
  return <span className={classes("log-input", className)}>{leftSection}
    <input {...props} aria-invalid={error || props["aria-invalid"]} />{rightSection}
  </span>;
}

function FilterSelect({ value, optionList, onChange, onOpenChange, disabled, placeholder, className, ...labels }) {
  const id = useId();
  const host = useRef(null);
  const [query, setQuery] = useState(null);
  const [index, setIndex] = useState(0);
  const open = query !== null;
  const needle = (query ?? "").trim().toLocaleLowerCase();
  const options = optionList.filter(o => String(o.label).toLocaleLowerCase().includes(needle));
  const selected = optionList.find(o => o.value === value);
  const active = options[index];
  function show() {
    if (open || disabled) return;
    setQuery("");
    setIndex(Math.max(0, optionList.indexOf(selected)));
    onOpenChange?.(true);
  }
  function close() {
    if (!open) return;
    setQuery(null);
    onOpenChange?.(false);
  }
  function choose(option) {
    if (!option || option.disabled) return;
    onChange?.(option.value);
    close();
  }
  useEffect(() => {
    if (!open) return;
    const outside = event => { if (!host.current.contains(event.target)) close(); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, onOpenChange]);
  useLayoutEffect(() => {
    if (open) document.getElementById(id + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [open, index, id]);
  function keyDown(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && open) {
      event.stopPropagation(); event.preventDefault(); close();
    } else if (event.key === "Enter" && open) {
      event.preventDefault(); choose(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) { show(); return; }
      const step = event.key === "ArrowDown" ? 1 : -1;
      for (let n = 1; n <= options.length; n++) {
        const next = (index + n * step + options.length) % options.length;
        if (!options[next].disabled) { setIndex(next); break; }
      }
    }
  }
  return <div ref={host} className={classes("log-combo", className)}>
    <input {...labels} role="combobox" aria-autocomplete="list" aria-controls={id} aria-expanded={open}
      aria-activedescendant={open && active ? id + "-" + index : undefined}
      autoComplete="off" spellCheck={false} disabled={disabled}
      value={open ? query : selected?.label ?? ""} placeholder={selected?.label ?? placeholder}
      onFocus={show} onClick={show} onBlur={close} onKeyDown={keyDown}
      onChange={event => { if (!open) show(); setQuery(event.target.value); setIndex(0); }} />
    {open && <ul role="listbox" id={id} aria-label={labels["aria-label"]} className="log-options"
      onPointerDown={event => event.preventDefault()}>
      {options.map((option, n) => <li key={option.value} role="option" id={id + "-" + n}
        aria-selected={value === option.value} aria-disabled={option.disabled} data-active={n === index}
        onClick={() => choose(option)}>{option.label}</li>)}
      {!options.length && <li role="presentation">没有匹配选项</li>}
    </ul>}
  </div>;
}
export function Select({ filter, optionList = [], value, onChange, onOpenChange, placeholder, className, ...props }) {
  if (filter) return <FilterSelect {...props} {...{ optionList, value, onChange, onOpenChange, placeholder, className }} />;
  return <select {...props} className={classes("log-select", className)} value={value ?? ""}
    onFocus={() => onOpenChange?.(true)} onBlur={() => onOpenChange?.(false)}
    onChange={event => onChange?.(optionList.find(o => String(o.value) === event.target.value)?.value)}>
    {placeholder && <option value="" disabled>{placeholder}</option>}
    {optionList.map(o => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
  </select>;
}

const TabContext = createContext(null);
export function Tabs({ selectedKey, onSelectionChange, children }) {
  return <TabContext.Provider value={{ selectedKey, onSelectionChange }}>{children}</TabContext.Provider>;
}
Tabs.ListContainer = part("div");
Tabs.List = function TabList(props) {
  function navigate(event) {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll('[role="tab"]:not(:disabled)'));
    const i = tabs.indexOf(event.target);
    if (i < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (i + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
    tabs[next].click();
  }
  return <div {...props} role="tablist" className="log-tabs" onKeyDown={navigate} />;
};
Tabs.Tab = function Tab({ id, children }) {
  const { selectedKey, onSelectionChange } = useContext(TabContext);
  const active = selectedKey === id;
  return <button type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1}
    onClick={() => onSelectionChange(id)}>{children}</button>;
};
Tabs.Indicator = () => null;

export function Pagination({ size, ...props }) { return <nav {...props} data-size={size} />; }
Pagination.Content = part("ul", "log-pages");
Pagination.Item = part("li");
function PageButton({ isActive, isDisabled, onPress, ...props }) {
  return <button {...props} type="button" disabled={isDisabled} aria-current={isActive ? "page" : undefined} onClick={onPress} />;
}
Pagination.Link = Pagination.Previous = Pagination.Next = PageButton;
Pagination.PreviousIcon = () => <span aria-hidden="true">‹</span>;
Pagination.NextIcon = () => <span aria-hidden="true">›</span>;
Pagination.Ellipsis = () => <span aria-hidden="true">…</span>;

export function Table({ variant, children }) { return <div data-variant={variant}>{children}</div>; }
Table.ScrollContainer = part("div", "log-table-scroll");
Table.Content = part("table", "log-table");
Table.Header = ({ children }) => <thead><tr>{children}</tr></thead>;
Table.Column = ({ isRowHeader, id, ...props }) => <th scope="col" {...props} />;
Table.Body = ({ items, children, renderEmptyState }) => <tbody>
  {items.length ? items.map(item => {
    const row = children(item);
    return cloneElement(row, { key: row.props.id });
  }) : <tr><td colSpan={100}>{renderEmptyState?.()}</td></tr>}
</tbody>;
Table.Row = ({ id, children }) => <tr>{Children.map(children, (cell, index) =>
  index === 0 && isValidElement(cell) ? <th scope="row" {...cell.props} /> : cell)}</tr>;
Table.Cell = part("td");

const ModalContext = createContext(null);
export function Dialog({ open, onOpenChange, children }) {
  const id = useId();
  return open && <ModalContext.Provider value={{ id, onOpenChange }}>{children}</ModalContext.Provider>;
}
export const Drawer = Dialog;
function ModalSurface({ drawer, container, className, children, onEscapeKeyDown, onPointerDownOutside }) {
  const { id, onOpenChange } = useContext(ModalContext);
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    const previous = dialog.ownerDocument.activeElement;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (previous && typeof previous.focus === "function" && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(<dialog ref={ref} role="dialog" aria-modal="true" aria-labelledby={id + "-title"}
    aria-describedby={id + "-description"} className="log-backdrop" data-drawer={drawer || undefined}
    onCancel={event => {
      onEscapeKeyDown?.(event);
      if (!event.defaultPrevented) onOpenChange(false);
      event.preventDefault();
    }}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      onEscapeKeyDown?.(event);
      if (!event.defaultPrevented) onOpenChange(false);
      event.preventDefault();
    }}
    onPointerDown={event => {
      if (event.target !== event.currentTarget) return;
      onPointerDownOutside?.(event);
      if (!event.defaultPrevented) onOpenChange(false);
    }}>
    <div className={classes("log-modal", className)}>
      <CloseButton aria-label="关闭" className="log-modal-close" onPress={() => onOpenChange(false)} />
      {children}
    </div>
  </dialog>, container ?? document.body);
}
export const DialogContent = ModalSurface;
export const DrawerContent = props => <ModalSurface {...props} drawer />;
export const DrawerHeader = part("header", "log-modal-header"), DialogHeader = DrawerHeader;
export const DrawerFooter = part("footer", "log-modal-footer"), DialogFooter = DrawerFooter;
export const DrawerBody = part("div", "log-drawer-body");
export function DialogTitle(props) { return <h2 {...props} id={useContext(ModalContext).id + "-title"} />; }
export const DrawerTitle = DialogTitle;
export function DialogDescription({ className, ...props }) {
  return <p {...props} id={useContext(ModalContext).id + "-description"} className={classes("log-description", className)} />;
}
export const DrawerDescription = DialogDescription;
`;

function standaloneRequestLogUi() {
  const id = "\0codey-request-log-ui";
  return {
    name: "codey-standalone-request-log-ui",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer?.endsWith("/src/RequestLogDialog.tsx") &&
          (source === "@heroui/react" || source === "./components/ui")) return id;
    },
    async load(resolved) {
      if (resolved === id) return (await transformWithEsbuild(requestLogUi, "request-log-ui.jsx", {
        loader: "jsx", jsx: "automatic", jsxDev: false,
      })).code;
    },
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const module of Object.keys(chunk.modules)) {
          if (/\/node_modules\/(?:@heroui|@react-aria|@react-stately|react-aria(?:-components)?|react-stately)\//.test(module)
            || module.endsWith("/src/styles.css?inline")) this.error("Unexpected standalone log dependency: " + module);
        }
      }
    },
  };
}

export function newestOverlayInputTime(directory) {
  function latest(path) {
    const stat = statSync(path);
    if (!stat.isDirectory()) return stat.mtimeMs;
    return readdirSync(path).reduce((time, name) => Math.max(time, latest(join(path, name))), stat.mtimeMs);
  }
  const inputs = ["src", "public", "scripts/build-overlay.mjs", "scripts/build-output.mjs", "vite.overlay.config.ts", "package.json"];
  const optionalInputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", "tsconfig.json", "backend/icons/Codey.ico", "backend/icons/favicon.png"];
  inputs.push(...optionalInputs.filter(name => existsSync(join(directory, name))));
  return Math.max(...inputs.map(name => latest(join(directory, name))));
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync.native(resolve(entry)) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const newestInput = newestOverlayInputTime(root);
  const outputs = new Map();
  const overlayResult = await build({
    root,
    configFile,
    build: { write: false },
  });
  collectOutputs(outputs, overlayResult);

  const requestLogsResult = await build({
    root,
    configFile,
    plugins: [standaloneRequestLogUi()],
    build: {
      write: false,
      lib: {
        entry: "src/request-logs-entry.tsx",
        name: "CodeyRequestLogs",
        formats: ["iife"],
        fileName: () => "codey-request-logs.js",
        cssFileName: "codey-request-logs",
      },
    },
  });
  collectOutputs(outputs, requestLogsResult);

  // public/ 下的注入脚本以源码形态维护，但会被逐字节嵌入 Codey 二进制并在
  // Codex 渲染进程内求值。这里统一压缩到 dist-overlay/inject/，cdp.rs 只嵌入
  // 压缩产物。
  const publicDir = join(root, "public");
  // 与控制台共用应用图标的 32x32 帧，缩小内联注入脚本体积且无需从宿主页面请求额外资源。
  const appIconDataUrl = loadInjectAppIconDataUrl(root);
  let rawTotal = 0;
  let minifiedTotal = 0;
  for (const name of readdirSync(publicDir).filter((entry) => entry.endsWith(".js"))) {
    const source = readFileSync(join(publicDir, name), "utf8")
      .replaceAll("__CODEY_APP_ICON_DATA_URL__", appIconDataUrl);
    // esbuild 在解析层就会常量折叠 `"__CODEY_X__" === "true"` 这类比较，任何
    // minify 开关都关不掉；这些占位符是 cdp.rs 按启动设置做运行时替换的锚点。
    // 因此压缩后逐一校验占位符仍在，丢失即整文件回退为源码拷贝。
    const markers = [...new Set(source.match(/__CODEY[A-Z_]*__/g) ?? [])];
    const { code } = await transformWithEsbuild(source, name, {
      minify: true,
      target: "es2022",
      sourcemap: false,
    });
    const lostMarkers = markers.filter((marker) => !code.includes(marker));
    const output = withSourceUrl(lostMarkers.length > 0 ? source : code, `inject/${name}`);
    if (lostMarkers.length > 0) {
      console.log(
        `[overlay] kept ${name} unminified (folded markers: ${lostMarkers.join(", ")})`,
      );
    }
    outputs.set(`inject/${name}`, output);
    rawTotal += Buffer.byteLength(source);
    minifiedTotal += Buffer.byteLength(output);
  }
  for (const [name, source] of outputs) {
    if (name.endsWith(".js")) outputs.set(name + ".gz", gzipSync(Buffer.from(source, "utf8"), { level: 9 }));
  }
  const dist = join(root, "dist-overlay");
  writeBuildOutputs(dist, outputs);
  // A byte-identical asset is also current for this input snapshot. Keep its mtime on later no-op builds.
  for (const name of outputs.keys()) {
    const path = join(dist, name);
    const { atime, mtimeMs } = statSync(path);
    if (mtimeMs < newestInput) utimesSync(path, atime, new Date(Math.ceil(newestInput)));
  }
  console.log(
    `[overlay] minified inject scripts: ${rawTotal} -> ${minifiedTotal} bytes`,
  );
}
