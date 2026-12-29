import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";
import {
  autoStubModule,
  collectElements,
  createComponentModule,
  createModuleGraph,
  elementProps,
  elementType,
  textContent,
} from "./helpers/jsx-tree.mjs";

const appSource = await readSource("src/App.tsx");

// 组件库与图标按名字生成桩：断言的是真实组件渲染出的元素树（含事件接线），
// 而不是源码里的字符串，因此把 onClick/onCheckedChange 改成空操作一定会失败。
const ui = autoStubModule("ui");
const hero = autoStubModule("heroui");
const icons = autoStubModule("icon");
const header = autoStubModule("header");
const appearanceChanges = [];
const accentChanges = [];
const appearance = {
  preferences: { font: "system", fontSize: 14 },
  saved: true,
  accent: "jade",
  setPreferences: value => appearanceChanges.push(value),
  setAccent: value => accentChanges.push(value),
};
// 侧栏页面的隐藏偏好：判定与增删用真实实现，当前值与写入由用例掌握。
const navPreferences = createModuleGraph(new URL("../src/navPreferences.ts", import.meta.url)).exports;
const navigation = { hiddenPages: [], saved: true };
const navigationChanges = [];
const { exports: dialog, reset } = await createComponentModule(
  new URL("../src/SystemSettingsDialog.tsx", import.meta.url),
  {
    stubs: {
      "./components/ui": ui,
      "@heroui/react": hero,
      "@tabler/icons-react": icons,
      "./SettingsPageHeader": header,
      "./AppearanceProvider": { useAppearance: () => appearance },
      "./navPreferences": {
        ...navPreferences,
        useNavPreferences: () => navigation,
        setHiddenNavPages: pages => navigationChanges.push(pages),
      },
    },
  },
);

const clipboardWrites = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    clipboard: {
      writeText(value) {
        clipboardWrites.push(value);
        return Promise.resolve();
      },
    },
  },
});

function renderDialog(overrides = {}) {
  reset();
  const calls = { repair: 0, autoCheck: [], updates: 0 };
  const props = {
    active: true,
    appVersion: "1.1.1",
    codexAppVersion: "0.4.0",
    codexAppPath: "/Applications/ChatGPT.app",
    isBusy: false,
    busy: null,
    onRepairCodexConfig: () => {
      calls.repair += 1;
    },
    configRepairNotice: null,
    codeyUpdatePolicy: "stable",
    onCodeyUpdatePolicyChange: (checked) => {
      calls.autoCheck.push(checked);
    },
    onCheckForUpdates: () => {
      calls.updates += 1;
    },
    ...overrides,
  };
  return { calls, props, tree: dialog.SystemSettingsPage(props) };
}

const byLabel = (tree, label) =>
  collectElements(tree, (element) => elementProps(element)["aria-label"] === label);
const byText = (tree, text) =>
  collectElements(
    tree,
    (element) =>
      typeof elementProps(element).onClick === "function" &&
      textContent(element).replace(/\s+/g, "") === text,
  );
const policies = (tree) => collectElements(tree, element => elementType(element) === hero.Tabs);

test("系统设置只显示设备联网关闭状态，不触发登记请求", async () => {
  const { tree } = renderDialog();
  assert.match(textContent(tree), /设备联网：已关闭/);
  assert.match(textContent(tree), /保留公开版本检查/);
  assert.equal(byLabel(tree, "重新读取设备号").length, 0);
  assert.equal(byLabel(tree, "复制设备号").length, 0);
  assert.doesNotMatch(await readSource("src/SystemSettingsDialog.tsx"), /get_device_machine_no/);
});

test("字体字号选择、强调色和恢复默认接入偏好，保存失败提示不误导", () => {
  appearanceChanges.length = 0;
  accentChanges.length = 0;
  const { tree } = renderDialog();
  elementProps(byLabel(tree, "控制台字体")[0]).onChange("yahei");
  elementProps(byLabel(tree, "控制台字号")[0]).onChange(18);
  elementProps(byLabel(tree, "强调色：海蓝")[0]).onClick();
  elementProps(byText(tree, "恢复默认")[0]).onClick();
  assert.deepEqual(appearanceChanges, [
    { font: "yahei", fontSize: 14 }, { font: "system", fontSize: 18 }, { font: "system", fontSize: 14 },
  ]);
  assert.deepEqual(accentChanges, ["sea", "jade"]);
  appearance.saved = false;
  assert.match(textContent(renderDialog().tree), /当前无法保存偏好/);
  appearance.saved = true;
});

const hiddenPageBoxes = (tree) => collectElements(tree, element => elementType(element) === ui.Checkbox);

test("侧栏页面隐藏偏好只列出四个边缘页面，核心页面没有隐藏入口", () => {
  navigation.hiddenPages = [];
  const { tree } = renderDialog();
  const boxes = hiddenPageBoxes(tree);
  assert.deepEqual(boxes.map(element => elementProps(element).label), ["提示词优化", "子代理优化", "Codey 插件", "存储清理"]);
  assert.ok(boxes.every(element => elementProps(element).checked === false), "默认全部显示，没有页面被勾选隐藏");
  for (const corePage of ["基础功能", "线路与模型", "MCP 管理", "Skill 管理", "系统设置"]) {
    assert.equal(boxes.some(element => elementProps(element).label === corePage), false, corePage);
  }
  // 这组勾选框有可访问的分组名称，并说明核心页面始终显示。
  const [group] = collectElements(tree, element => elementProps(element).role === "group"
    && elementProps(element)["aria-labelledby"] === "codey-console-hidden-nav");
  assert.ok(group);
  assert.deepEqual(hiddenPageBoxes(group).length, 4);
  assert.equal(collectElements(tree, element => elementProps(element).id === "codey-console-hidden-nav").length, 1);
  assert.match(textContent(tree), /隐藏侧栏页面/);
  assert.match(textContent(tree), /其余页面始终显示/);
});

test("勾选隐藏、取消勾选恢复，恢复默认时一并取消全部隐藏", () => {
  navigationChanges.length = 0;
  navigation.hiddenPages = ["plugins"];
  const { tree } = renderDialog();
  const box = (label) => elementProps(hiddenPageBoxes(tree).find(element => elementProps(element).label === label));
  assert.deepEqual(hiddenPageBoxes(tree).map(element => elementProps(element).checked), [false, false, true, false]);

  box("提示词优化").onCheckedChange(true);
  box("存储清理").onCheckedChange(true);
  box("Codey 插件").onCheckedChange(false);
  // 已处于目标状态的重复操作不产生重复项，半选状态不当作隐藏。
  box("Codey 插件").onCheckedChange(true);
  box("子代理优化").onCheckedChange("indeterminate");
  assert.deepEqual(navigationChanges, [
    ["prompt", "plugins"],
    ["plugins", "storageCleanup"],
    [],
    ["plugins"],
    ["plugins"],
  ]);

  navigationChanges.length = 0;
  appearanceChanges.length = 0;
  accentChanges.length = 0;
  elementProps(byText(tree, "恢复默认")[0]).onClick();
  assert.deepEqual(navigationChanges, [[]]);
  assert.deepEqual(appearanceChanges, [{ font: "system", fontSize: 14 }]);
  assert.deepEqual(accentChanges, ["jade"]);
  navigation.hiddenPages = [];
});

test("隐藏偏好写入失败时同样提示无法保存，不谎称已自动保存", () => {
  navigation.saved = false;
  const failed = textContent(renderDialog().tree);
  assert.match(failed, /当前无法保存偏好，本次调整仍然生效/);
  assert.doesNotMatch(failed, /已自动保存/);
  navigation.saved = true;
  assert.match(textContent(renderDialog().tree), /已自动保存/);
});

test("复制路径、修复配置与更新策略都接到真实回调", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  clipboardWrites.length = 0;
  const { calls, tree } = renderDialog();
  const text = textContent(tree);
  assert.match(text, /v1\.1\.1/);
  assert.match(text, /v0\.4\.0/);
  assert.match(text, /\/Applications\/ChatGPT\.app/);

  const [copyButton] = byLabel(tree, "复制 Codex 路径");
  assert.ok(copyButton, "复制按钮必须带 aria-label");
  await elementProps(copyButton).onClick();
  assert.deepEqual(clipboardWrites, ["/Applications/ChatGPT.app"]);

  // 未配置 Codex 路径时复制默认路径，按钮依旧可用。
  clipboardWrites.length = 0;
  const fallback = renderDialog({ codexAppPath: "" });
  await elementProps(byLabel(fallback.tree, "复制 Codex 路径")[0]).onClick();
  assert.deepEqual(clipboardWrites, ["/Applications/ChatGPT.app"]);

  const [repairButton] = byText(tree, "修复");
  assert.ok(repairButton, "修复按钮必须存在");
  assert.equal(elementProps(repairButton).disabled, false);
  elementProps(repairButton).onClick();
  assert.equal(calls.repair, 1, "点击修复必须触发修复回调");

  const [updateButton] = byText(tree, "检查更新");
  assert.ok(updateButton, "检查更新按钮必须存在");
  elementProps(updateButton).onClick();
  assert.equal(calls.updates, 1, "点击检查更新必须触发检查回调");

  const [slider] = policies(tree);
  assert.ok(slider);
  assert.equal(elementProps(slider).selectedKey, "stable");
  assert.equal(elementType(byLabel(tree, "Codey 更新策略")[0]), hero.Tabs.List);
  const tabs = collectElements(slider, element => elementType(element) === hero.Tabs.Tab);
  assert.deepEqual(tabs.map(element => [elementProps(element).id, textContent(element)]), [
    ["off", "不检查"], ["stable", "稳定版"], ["experimental", "实验版"],
  ]);
  assert.ok(tabs.every(element => elementProps(element).isDisabled === false));
  assert.equal(collectElements(slider, element => elementType(element) === hero.Tabs.Indicator).length, 3);
  for (const value of ["off", "stable", "experimental"]) elementProps(slider).onSelectionChange(value);
  assert.deepEqual(calls.autoCheck, ["off", "stable", "experimental"]);
  assert.equal(elementProps(slider).selectedKey, "stable");
  assert.ok(
    collectElements(tree, (e) => /仍可手动检查稳定版/.test(elementProps(e).content ?? "")).length > 0 ||
    /仍可手动检查稳定版/.test(textContent(tree)),
  );
});

test("更新策略跟随配置、修复中显示进行态", () => {
  const off = renderDialog({ codeyUpdatePolicy: "off" });
  assert.equal(elementProps(policies(off.tree)[0]).selectedKey, "off");

  const busy = renderDialog({ busy: "repair-codex-config", isBusy: true });
  const [busyButton] = byText(busy.tree, "修复中…");
  assert.ok(busyButton, "修复进行中必须显示进行态");
  assert.equal(elementProps(busyButton).disabled, true);
  assert.ok(collectElements(policies(busy.tree)[0], element => elementType(element) === hero.Tabs.Tab).every(element => elementProps(element).isDisabled));
  assert.equal(busy.calls.repair, 0);
});

test("系统设置不出现冗余状态文案", () => {
  const { tree } = renderDialog();
  const text = textContent(tree);
  assert.doesNotMatch(text, /当前应用/);
  assert.doesNotMatch(text, /运行中/);
  assert.doesNotMatch(text, /检查配置文件并修复异常/);
  assert.doesNotMatch(text, /后台每隔 30 分钟自动检查新版本/);
});

test("实验版必须先确认，取消不改设置，切回稳定版无需确认", async () => {
  const { default: ts } = await import("typescript");
  const handler = appSource.slice(appSource.indexOf("  function changeUpdatePolicy("), appSource.indexOf("  async function persist("));
  let config = { codeyUpdatePolicy: "stable" };
  let confirmation = null;
  const factory = new Function("config", "isBusy", "editConfig", "setConfirmation", "updateDraft", ts.transpile(handler) + "\nreturn changeUpdatePolicy;");
  const change = factory(config, false, value => { config = value; }, value => { confirmation = value; }, update => { config = update(config); });
  change("experimental");
  assert.equal(config.codeyUpdatePolicy, "stable");
  assert.match(confirmation.description, /尚未经过充分验证/);
  assert.match(confirmation.description, /备份/);
  confirmation = null;
  assert.equal(config.codeyUpdatePolicy, "stable");
  change("experimental");
  confirmation.run();
  assert.equal(config.codeyUpdatePolicy, "experimental");
  confirmation = null;
  change("stable");
  assert.equal(config.codeyUpdatePolicy, "stable");
  assert.equal(confirmation, null);
});
