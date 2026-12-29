import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { requestLogBundleGuard } from "../scripts/build-overlay.mjs";
import { createModuleGraph, elementProps, elementType } from "./helpers/jsx-tree.mjs";
import { readSource } from "./helpers/read-source.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const moduleUrl = new URL("../src/components/request-log-ui/index.tsx", import.meta.url);

test("the request log controls are a typed source module, not a build-time string", async () => {
  const [buildScript, library, viewer, entry, overlayConfig] = await Promise.all([
    readSource("scripts/build-overlay.mjs"),
    readSource("src/components/request-log-ui/index.tsx"),
    readSource("src/RequestLogDialog.tsx"),
    readSource("src/request-logs-entry.tsx"),
    readSource("vite.overlay.config.ts"),
  ]);
  // 构建脚本不再内嵌组件源码，也不再把别的模块重定向成虚拟模块。
  assert.doesNotMatch(buildScript, /String\.raw|resolveId|\\0codey|request-log-ui\.jsx/);
  assert.doesNotMatch(buildScript, /from "react"|<\/[a-zA-Z]/, "no component code lives in the build script");
  assert.match(buildScript, /plugins: \[requestLogBundleGuard\(\)\]/);
  assert.doesNotMatch(overlayConfig, /request-log-ui|alias/);

  // 日志页直接引用这份实现；组件库与控制台业务控件层都不出现在它的依赖里。
  const importsOf = (source) => [...source.matchAll(/^import\s[^;]*?from "([^"]+)";/gms)].map((match) => match[1]);
  assert.ok(importsOf(viewer).includes("./components/request-log-ui"));
  for (const source of [viewer, entry, library]) {
    for (const specifier of importsOf(source)) {
      assert.doesNotMatch(specifier, /^@heroui\/|^react-aria|^react-stately|components\/ui$/, specifier);
    }
  }
  assert.deepEqual(importsOf(library), ["react", "react-dom"]);
  // 类型不能靠逃生口蒙混过去。
  assert.doesNotMatch(library, /@ts-(?:nocheck|ignore|expect-error)|\bany\b/);

  // 样式同理：日志页的两份样式表只为原生控件的 .log-* 钩子服务，不残留组件库的类名选择器。
  const [pageStyles, utilityStyles, consoleTailwind] = await Promise.all([
    readSource("src/styles.request-log.css"),
    readSource("src/tailwind-request-logs.css"),
    readSource("src/tailwind.css"),
  ]);
  const componentLibrarySelector =
    /\.(?:alert|button|card|checkbox|chip|drawer|input-group|modal|pagination|select|spinner|switch|table|tabs|tooltip)(?:--|__)[\w-]+/;
  assert.doesNotMatch(pageStyles, componentLibrarySelector);
  assert.doesNotMatch(utilityStyles, componentLibrarySelector);
  for (const hook of ["log-button", "log-chip", "log-alert", "log-input", "log-select", "log-combo", "log-options", "log-tabs",
    "log-pages", "log-table", "log-backdrop", "log-modal", "log-tooltip", "log-spinner", "log-card"]) {
    assert.ok(utilityStyles.includes(`.${hook}`), `${hook} is styled`);
    assert.ok(library.includes(hook), `${hook} is rendered`);
  }
  // 控制台的 Tailwind 扫描不把日志页专用的控件算进去，两份产物互不牵连。
  assert.match(consoleTailwind, /@source not "\.\/components\/request-log-ui";/);

  const tsconfig = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
  assert.deepEqual(tsconfig.include, ["src"], "the module sits inside the directory tsc checks");
  assert.equal(tsconfig.compilerOptions.strict, true);
  assert.equal(tsconfig.compilerOptions.allowJs, false);
});

// 把一份只存在于内存里的调用方文件交给 tsc：合法用法必须通过，
// 每个 @ts-expect-error 标注的误用都必须被类型拒绝（否则 tsc 会报「未使用的指令」）。
const TYPE_FIXTURE = `
import {
  Alert, Button, Card, Chip, CloseButton, Dialog, DialogContent, DialogTitle, Drawer, DrawerContent,
  Input, Pagination, Select, Spinner, Table, Tabs, Tooltip,
} from "./components/request-log-ui";

const rows = [{ key: "a", total: 1 }];

export const valid = (
  <>
    <Alert status="warning" className="mt-4"><Alert.Indicator /><Alert.Content><Alert.Title>标题</Alert.Title><Alert.Description>说明</Alert.Description></Alert.Content></Alert>
    <Card aria-busy><Card.Header><Card.Title>标题</Card.Title><Card.Description>说明</Card.Description></Card.Header><Card.Content className="min-h-0" /></Card>
    <Button variant="destructive-light" size="icon-sm" loading title="删除" aria-expanded onClick={(event) => event.currentTarget.blur()}>删除</Button>
    <Button type="submit" variant="link" size="xs" disabled>提交</Button>
    <CloseButton aria-label="关闭" onClick={(event) => event.stopPropagation()} />
    <Chip color="accent" variant="soft" size="sm" role="status" tabIndex={0} data-detail-kind="status" data-detail-row={3}>成功</Chip>
    <Spinner size="md" aria-hidden="true" />
    <Tooltip content={<b>详情</b>}><Chip>悬停</Chip></Tooltip>
    <Input aria-label="搜索" value="" inputMode="numeric" aria-invalid leftSection={<i />} rightSection={undefined} onChange={(event) => event.currentTarget.value.trim()} />
    <Select aria-label="每页条数" className="w-28" disabled value={20} optionList={[{ label: "20 条 / 页", value: 20 }]} onChange={(value: number | string) => value} />
    <Select filter aria-label="供应商" value="all" optionList={[{ label: "全部", value: "all", disabled: false }]} onOpenChange={(open: boolean) => open} />
    <Tabs selectedKey="all" onSelectionChange={(key: string) => key}>
      <Tabs.ListContainer><Tabs.List aria-label="状态"><Tabs.Tab id="all">全部</Tabs.Tab></Tabs.List></Tabs.ListContainer>
    </Tabs>
    <Pagination size="sm" aria-label="分页" className="w-auto">
      <Pagination.Content>
        <Pagination.Item><Pagination.Previous disabled aria-label="上一页" onClick={() => undefined}><Pagination.PreviousIcon /></Pagination.Previous></Pagination.Item>
        <Pagination.Item><Pagination.Ellipsis /></Pagination.Item>
        <Pagination.Item><Pagination.Link aria-current="page" aria-label="第 1 页">1</Pagination.Link></Pagination.Item>
        <Pagination.Item><Pagination.Next aria-label="下一页"><Pagination.NextIcon /></Pagination.Next></Pagination.Item>
      </Pagination.Content>
    </Pagination>
    <Table variant="secondary">
      <Table.ScrollContainer><Table.Content aria-label="统计">
        <Table.Header><Table.Column>分组</Table.Column><Table.Column className="text-right">数量</Table.Column></Table.Header>
        <Table.Body items={rows} renderEmptyState={() => <span>暂无数据</span>}>
          {(row) => <Table.Row id={row.key}><Table.Cell>{row.key}</Table.Cell><Table.Cell className="text-right">{row.total.toFixed(0)}</Table.Cell></Table.Row>}
        </Table.Body>
      </Table.Content></Table.ScrollContainer>
    </Table>
    <Dialog open onOpenChange={(open: boolean) => open}>
      <DialogContent className="w-10" onEscapeKeyDown={(event) => event.preventDefault()} onPointerDownOutside={(event) => event.defaultPrevented}>
        <DialogTitle>标题</DialogTitle>
      </DialogContent>
    </Dialog>
    <Drawer open={false} onOpenChange={() => undefined}><DrawerContent className="w-[640px]">内容</DrawerContent></Drawer>
  </>
);

export const invalid = (
  <>
    {/* @ts-expect-error 未知的按钮变体 */}
    <Button variant="primary" />
    {/* @ts-expect-error 未知的按钮尺寸 */}
    <Button size="lg" />
    {/* @ts-expect-error 富文本提示已随组件库移除 */}
    <Button richTooltip="说明" />
    {/* @ts-expect-error 原生按钮用 onClick，不再有 onPress */}
    <CloseButton onPress={() => undefined} />
    {/* @ts-expect-error 标签只支持既定的语义色 */}
    <Chip color="blue" />
    {/* @ts-expect-error 提示必须指明状态 */}
    <Alert />
    {/* @ts-expect-error 提示状态限定为成功、警告、危险 */}
    <Alert status="accent" />
    {/* @ts-expect-error 选项列表必填 */}
    <Select aria-label="缺少选项" />
    {/* @ts-expect-error 选项标签必须是字符串，筛选与回显都依赖它 */}
    <Select optionList={[{ label: <b>粗体</b>, value: 1 }]} />
    {/* @ts-expect-error 选项值只能是字符串或数字 */}
    <Select optionList={[{ label: "空", value: null }]} />
    {/* @ts-expect-error 页签 id 必须是字符串 */}
    <Tabs selectedKey="all" onSelectionChange={() => undefined}><Tabs.Tab id={1}>一</Tabs.Tab></Tabs>
    {/* @ts-expect-error 不渲染任何内容的指示器已移除 */}
    <Tabs.Indicator />
    {/* @ts-expect-error 表头列不再接受会被忽略的属性 */}
    <Table.Column isRowHeader>分组</Table.Column>
    {/* @ts-expect-error 每一行必须带用作 key 的 id */}
    <Table.Row><Table.Cell>无 id</Table.Cell></Table.Row>
    {/* @ts-expect-error 行内容按数据项类型检查 */}
    <Table.Body items={rows}>{(row) => <Table.Row id={row.key}><Table.Cell>{row.missing}</Table.Cell></Table.Row>}</Table.Body>
    {/* @ts-expect-error 分页按钮用原生 disabled，不再有 isDisabled */}
    <Pagination.Link isDisabled />
    {/* @ts-expect-error 对话框固定挂到页面 body，不再接受挂载容器 */}
    <DialogContent container={null}>内容</DialogContent>
    {/* @ts-expect-error 抽屉形态由 DrawerContent 决定，不能从外部传入 */}
    <DialogContent drawer>内容</DialogContent>
    {/* @ts-expect-error 对话框必须受控 */}
    <Dialog open>内容</Dialog>
  </>
);
`;

test("the controls reject misuse at compile time and accept the log page's real usage", () => {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  });
  const fixture = resolve(root, "src/request-log-ui.typecheck-fixture.tsx");
  const same = (name) => resolve(name).toLowerCase() === fixture.toLowerCase();
  const host = ts.createCompilerHost(parsed.options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => same(name) || fileExists.call(host, name);
  host.readFile = (name) => (same(name) ? TYPE_FIXTURE : readFile.call(host, name));
  host.getSourceFile = (name, languageVersion, ...rest) => same(name)
    ? ts.createSourceFile(name, TYPE_FIXTURE, languageVersion, true, ts.ScriptKind.TSX)
    : getSourceFile.call(host, name, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [fixture], options: parsed.options, host });

  const library = fileURLToPath(moduleUrl).toLowerCase();
  const checked = program.getSourceFiles().map((file) => resolve(file.fileName).toLowerCase());
  assert.ok(checked.includes(library), "the fixture really imports the typed module");

  const report = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const where = diagnostic.file
      ? `${diagnostic.file.fileName}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}`
      : "(global)";
    return `${where} TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
  });
  assert.deepEqual(report, []);
  // 误用清单没有被悄悄删空。
  assert.equal(TYPE_FIXTURE.match(/@ts-expect-error/g).length, 19);
});

// 用真实的 React 渲染成静态标记：样式表与页面上的无障碍约定都落在这些属性和类名上。
const ui = createModuleGraph(moduleUrl, {
  stubs: { react: React, "react/jsx-runtime": jsxRuntime, "react-dom": { createPortal: () => assert.fail("no dialog is opened here") } },
}).exports;
const el = React.createElement;
const html = (element) => renderToStaticMarkup(element);

test("buttons, chips, alerts and inputs render the hooks the log stylesheet targets", () => {
  assert.equal(
    html(el(ui.Button, { variant: "outline", size: "sm", "aria-label": "刷新" }, "刷新")),
    '<button aria-label="刷新" type="button" class="log-button" data-variant="outline" data-size="sm">刷新</button>',
  );
  // 加载中：按钮不可点、标记为忙碌，并带上加载指示。
  const loading = html(el(ui.Button, { loading: true, variant: "default" }, "保存"));
  assert.match(loading, /^<button type="button" disabled="" aria-busy="true" class="log-button" data-variant="default">/);
  assert.match(loading, /<span aria-hidden="true" class="log-spinner" data-size="sm"><\/span>保存<\/button>$/);
  assert.match(html(el(ui.Button, { type: "submit", disabled: true })), /^<button type="submit" disabled=""/);
  // 带提示的按钮包一层宿主，禁用时提示仍能显示。
  assert.equal(
    html(el(ui.Button, { title: "复制", className: "request-log-id" }, "id")),
    '<span class="log-button-host" data-slot="tooltip-trigger" title="复制">'
      + '<button type="button" title="复制" class="log-button request-log-id">id</button></span>',
  );
  assert.equal(
    html(el(ui.CloseButton, { "aria-label": "清空搜索", className: "extra" })),
    '<button aria-label="清空搜索" type="button" class="log-close extra">×</button>',
  );
  assert.equal(
    html(el(ui.Chip, { size: "sm", variant: "soft", color: "danger", "data-detail-kind": "status", tabIndex: 0 }, "失败")),
    '<span data-detail-kind="status" tabindex="0" data-size="sm" data-variant="soft" data-tone="danger" class="log-chip">失败</span>',
  );
  assert.equal(html(el(ui.Spinner, { size: "md" })), '<span class="log-spinner" data-size="md"></span>');

  const alert = (status) => html(el(ui.Alert, { status },
    el(ui.Alert.Indicator), el(ui.Alert.Content, null, el(ui.Alert.Title, null, "标题"), el(ui.Alert.Description, null, "说明"))));
  assert.equal(
    alert("danger"),
    '<div role="alert" data-tone="danger" class="log-alert"><span class="log-alert-indicator" aria-hidden="true"></span>'
      + '<div class="log-alert-content"><strong>标题</strong><p>说明</p></div></div>',
  );
  // 只有危险提示打断读屏；成功与警告是礼貌播报。
  assert.match(alert("success"), /^<div role="status" data-tone="success"/);
  assert.match(alert("warning"), /^<div role="status" data-tone="warning"/);

  assert.equal(
    html(el(ui.Card, { className: "request-log-records" },
      el(ui.Card.Header, null, el(ui.Card.Title, null, "明细"), el(ui.Card.Description, null, "说明")), el(ui.Card.Content, { className: "min-h-0" }))),
    '<section class="log-card request-log-records"><header><h2 class="log-heading">明细</h2>'
      + '<p class="log-description">说明</p></header><div class="min-h-0"></div></section>',
  );
  assert.equal(
    html(el(ui.Input, { "aria-label": "搜索", className: "flex-1", value: "abc", readOnly: true, "aria-invalid": true,
      leftSection: el("i"), rightSection: el("b") })),
    '<span class="log-input flex-1"><i></i><input aria-label="搜索" readOnly="" aria-invalid="true" value="abc"/><b></b></span>',
  );
});

test("the tooltip host is keyboard reachable and stays closed until hovered or focused", () => {
  assert.equal(
    html(el(ui.Tooltip, { content: "说明" }, el("span", null, "健康"))),
    '<span class="log-tooltip-host" tabindex="0"><span>健康</span></span>',
  );
});

const options = [{ label: "20 条 / 页", value: 20 }, { label: "50 条 / 页", value: 50 }, { label: "停用", value: "off", disabled: true }];

test("the native select keeps option value types and ignores values outside the list", () => {
  assert.equal(
    html(el(ui.Select, { "aria-label": "每页条数", className: "w-28", value: 50, optionList: options, onChange() {} })),
    '<select aria-label="每页条数" class="log-select w-28">'
      + '<option value="20">20 条 / 页</option><option value="50" selected="">50 条 / 页</option>'
      + '<option value="off" disabled="">停用</option></select>',
  );
  // 事件接线用元素树直接驱动：DOM 给的是字符串，回调拿到的是选项原本的值。
  const tree = createModuleGraph(moduleUrl, { stubs: { "react-dom": {} } }).exports;
  const changes = [], opens = [];
  const select = tree.Select({ optionList: options, value: 20, onChange: (value) => changes.push(value), onOpenChange: (open) => opens.push(open) });
  assert.equal(elementType(select), "select");
  const props = elementProps(select);
  props.onChange({ target: { value: "50" } });
  props.onChange({ target: { value: "off" } });
  props.onChange({ target: { value: "no-such-option" } });
  props.onChange({ target: { value: "" } });
  assert.deepEqual(changes, [50, "off"]);
  props.onFocus();
  props.onBlur();
  assert.deepEqual(opens, [true, false]);
  assert.equal(elementProps(tree.Select({ optionList: options })).value, "", "an unset value selects nothing instead of going uncontrolled");
});

test("the filterable select is a closed combobox showing the selected label", () => {
  const markup = html(el(ui.Select, { filter: true, "aria-label": "供应商", className: "w-40", value: "b",
    optionList: [{ label: "全部供应商", value: "all" }, { label: "线路 B", value: "b" }] }));
  assert.match(markup, /^<div class="log-combo w-40"><input /);
  for (const attribute of ['aria-label="供应商"', 'role="combobox"', 'aria-autocomplete="list"', 'aria-expanded="false"',
    'autoComplete="off"', 'spellCheck="false"', 'value="线路 B"', 'placeholder="线路 B"']) {
    assert.ok(markup.includes(attribute), attribute);
  }
  assert.doesNotMatch(markup, /role="listbox"|aria-activedescendant/, "the list is not rendered until the field opens");
  const controls = /aria-controls="([^"]+)"/.exec(markup)?.[1];
  assert.ok(controls, "the field names the list it will open");
});

test("tabs mark the selected tab and keep the others out of the tab order", () => {
  const selections = [];
  const markup = html(el(ui.Tabs, { selectedKey: "failed", onSelectionChange: (key) => selections.push(key) },
    el(ui.Tabs.ListContainer, null, el(ui.Tabs.List, { "aria-label": "按状态筛选请求日志" },
      el(ui.Tabs.Tab, { id: "all" }, "全部"), el(ui.Tabs.Tab, { id: "failed" }, "失败")))));
  assert.equal(
    markup,
    '<div><div aria-label="按状态筛选请求日志" role="tablist" class="log-tabs">'
      + '<button type="button" role="tab" aria-selected="false" tabindex="-1">全部</button>'
      + '<button type="button" role="tab" aria-selected="true" tabindex="0">失败</button></div></div>',
  );
  assert.throws(() => html(el(ui.Tabs.Tab, { id: "orphan" }, "孤立")), /Tabs\.Tab 必须放在 Tabs 内/);
});

test("pagination buttons are plain buttons and the current page is announced", () => {
  const markup = html(el(ui.Pagination, { size: "sm", "aria-label": "请求日志分页", className: "w-auto" },
    el(ui.Pagination.Content, null,
      el(ui.Pagination.Item, null, el(ui.Pagination.Previous, { disabled: true, "aria-label": "上一页" }, el(ui.Pagination.PreviousIcon))),
      el(ui.Pagination.Item, null, el(ui.Pagination.Link, { "aria-current": "page", "aria-label": "第 1 页" }, 1)),
      el(ui.Pagination.Item, null, el(ui.Pagination.Ellipsis)),
      el(ui.Pagination.Item, null, el(ui.Pagination.Next, { "aria-label": "下一页" }, el(ui.Pagination.NextIcon))))));
  assert.equal(
    markup,
    '<nav aria-label="请求日志分页" class="w-auto" data-size="sm"><ul class="log-pages">'
      + '<li><button disabled="" aria-label="上一页" type="button"><span aria-hidden="true">‹</span></button></li>'
      + '<li><button aria-current="page" aria-label="第 1 页" type="button">1</button></li>'
      + '<li><span aria-hidden="true">…</span></li>'
      + '<li><button aria-label="下一页" type="button"><span aria-hidden="true">›</span></button></li></ul></nav>',
  );
});

test("tables render column and row headers, key rows by id and show the empty state", () => {
  const table = (items) => html(el(ui.Table, { variant: "secondary" },
    el(ui.Table.ScrollContainer, null, el(ui.Table.Content, { "aria-label": "分组统计" },
      el(ui.Table.Header, null, el(ui.Table.Column, null, "分组"), el(ui.Table.Column, { className: "text-right" }, "请求数")),
      el(ui.Table.Body, { items, renderEmptyState: () => el("span", { className: "request-log-insight-empty" }, "暂无数据") },
        (item) => el(ui.Table.Row, { id: item.key },
          el(ui.Table.Cell, null, item.key), el(ui.Table.Cell, { className: "text-right" }, item.total)))))));
  assert.equal(
    table([{ key: "model-a", total: 3 }, { key: "model-b", total: 1 }]),
    '<div data-variant="secondary"><div class="log-table-scroll"><table aria-label="分组统计" class="log-table">'
      + '<thead><tr><th scope="col">分组</th><th class="text-right" scope="col">请求数</th></tr></thead><tbody>'
      + '<tr><th scope="row">model-a</th><td class="text-right">3</td></tr>'
      + '<tr><th scope="row">model-b</th><td class="text-right">1</td></tr>'
      + "</tbody></table></div></div>",
  );
  assert.match(table([]), /<tbody><tr><td colSpan="100"><span class="request-log-insight-empty">暂无数据<\/span><\/td><\/tr><\/tbody>/);

  // 行的 id 同时用作列表 key，数据重排时 React 才能对上各自的行。
  const body = ui.Table.Body({
    items: [{ key: "model-b" }, { key: 7 }],
    children: (item) => el(ui.Table.Row, { id: item.key }, el(ui.Table.Cell, null, item.key)),
  });
  assert.deepEqual(React.Children.toArray(body.props.children).map((row) => [row.type, row.props.id, row.key]), [
    [ui.Table.Row, "model-b", ".$model-b"],
    [ui.Table.Row, 7, ".$7"],
  ]);
});

test("a closed dialog renders nothing, and dialog parts require a dialog around them", () => {
  assert.equal(html(el(ui.Dialog, { open: false, onOpenChange() {} }, el("p", null, "隐藏"))), "");
  assert.equal(html(el(ui.Drawer, { open: false, onOpenChange() {} }, el("p", null, "隐藏"))), "");
  assert.equal(ui.Drawer, ui.Dialog);
  for (const orphan of [ui.DialogTitle, ui.DialogDescription, ui.DialogContent, ui.DrawerContent]) {
    assert.throws(() => html(el(orphan, null, "孤立")), /必须放在 Dialog 或 Drawer 内/);
  }
  // 标题与说明的 id 由所在对话框派生，aria-labelledby / aria-describedby 才对得上。
  const labelled = html(el(ui.Dialog, { open: true, onOpenChange() {} },
    el(ui.DialogHeader, null, el(ui.DialogTitle, null, "删除全部请求日志？"), el(ui.DialogDescription, { className: "extra" }, "不可恢复")),
    el(ui.DialogFooter, null, "操作")));
  const match = /^<header class="log-modal-header"><h2 id="([^"]+)-title">删除全部请求日志？<\/h2><p id="([^"]+)-description" class="log-description extra">不可恢复<\/p><\/header><footer class="log-modal-footer">操作<\/footer>$/.exec(labelled);
  assert.ok(match, labelled);
  assert.equal(match[1], match[2]);
});

test("the bundle guard fails the build when a component library reaches the log page", () => {
  const guard = requestLogBundleGuard();
  const check = (modules) => guard.generateBundle.call(
    { error(message) { throw new Error(message); } },
    {},
    {
      "codey-request-logs.js": { type: "chunk", modules: Object.fromEntries(modules.map((id) => [id, {}])) },
      "codey-request-logs.css": { type: "asset", source: ".checkbox__control{}" },
    },
  );
  assert.doesNotThrow(() => check([
    "H:/repo/node_modules/.pnpm/react@19.0.0/node_modules/react/index.js",
    "H:/repo/node_modules/.pnpm/react-dom@19.0.0_react@19.0.0/node_modules/react-dom/client.js",
    "H:/repo/node_modules/.pnpm/@tabler+icons-react@3.45.0/node_modules/@tabler/icons-react/dist/esm/icons/IconX.mjs",
    "H:/repo/src/components/request-log-ui/index.tsx",
    "H:/repo/src/RequestLogDialog.tsx",
    "H:/repo/src/styles.request-log.css?inline",
    "H:/repo/src/tailwind-request-logs.css?inline",
  ]));
  for (const forbidden of [
    "H:/repo/node_modules/.pnpm/@heroui+react@3.2.6/node_modules/@heroui/react/dist/index.js",
    "H:/repo/node_modules/.pnpm/@react-aria+utils@3.30.0/node_modules/@react-aria/utils/dist/import.mjs",
    "H:/repo/node_modules/.pnpm/@react-stately+list@3.13.0/node_modules/@react-stately/list/dist/import.mjs",
    "H:/repo/node_modules/.pnpm/react-aria-components@1.22.0/node_modules/react-aria-components/dist/Button.mjs",
    "H:/repo/node_modules/.pnpm/react-aria@3.53.0/node_modules/react-aria/dist/import.mjs",
    "H:/repo/node_modules/.pnpm/react-stately@3.51.0/node_modules/react-stately/dist/import.mjs",
    "H:/repo/src/styles.css?inline",
  ]) {
    assert.throws(() => check(["H:/repo/src/RequestLogDialog.tsx", forbidden]), (error) => {
      assert.equal(error.message, "Unexpected standalone log dependency: " + forbidden);
      return true;
    });
  }
});
