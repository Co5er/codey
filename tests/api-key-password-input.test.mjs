import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";
import {
  autoStubModule,
  collectElements,
  createModuleGraph,
  elementProps,
  elementType,
  textContent,
} from "./helpers/jsx-tree.mjs";
import { mountRoutesPage } from "./helpers/routes-page.mjs";
import { click, officialRoute, route } from "./helpers/routes-harness.mjs";

const [promptSource, apiSource, routeEditorSource, routeDraftSource] = await Promise.all([
  readSource("src/PromptOptimizationCard.tsx"),
  readSource("src/api.ts"),
  readSource("src/features/routes/drawers/RouteEditorDrawer.tsx"),
  readSource("src/features/routes/model/routeDraft.ts"),
]);

// 组件库/图标/HeroUI 按名字生成桩，真实执行组件函数后断言元素树：
// API Key 输入必须以 PasswordInput 渲染，且带上 autoComplete="new-password"。
const ui = autoStubModule("ui");
const icons = autoStubModule("icon");
const heroui = autoStubModule("heroui");

const promptCard = await createModuleGraph(
  new URL("../src/PromptOptimizationCard.tsx", import.meta.url),
  {
    stubs: {
      "@heroui/react": heroui,
      "@tabler/icons-react": icons,
      "./api": { invoke: async () => ({}) },
      "./appUtils": { errorText: String, withTimeout: (promise) => promise },
      "./components/ManualModelCombobox": autoStubModule("manual-combobox"),
      "./components/ModelCombobox": autoStubModule("combobox"),
      "./components/ui": ui,
      "./SettingsPageHeader": autoStubModule("settings-header"),
      "./urlValidation": { validateOutboundApiUrl: () => "" },
    },
  },
);

const passwordInputs = (tree) =>
  collectElements(tree, (element) => elementType(element) === ui.PasswordInput);

function renderPromptCard(optimizationOverrides = {}) {
  promptCard.reset();
  return promptCard.exports.PromptOptimizationCard({
    config: {
      localRouterEnabled: true,
      settingsRevision: 1,
      promptOptimization: {
        enabled: true,
        mode: "manual",
        model: "gpt-5",
        instruction: "",
        upstreamProtocol: "openaiResponses",
        baseUrl: "https://api.example.com/v1",
        apiKey: "",
        apiKeyConfigured: false,
        clearApiKey: false,
        ...optimizationOverrides,
      },
    },
    isBusy: false,
    subagentModelOptions: [],
    onConfigChange: () => {},
    onNotice: () => {},
  });
}

test("提示词优化的 API Key 渲染为带 autoComplete=new-password 的 PasswordInput", () => {
  const tree = renderPromptCard();
  const inputs = passwordInputs(tree);
  assert.equal(inputs.length, 1, "API Key 必须使用 PasswordInput");
  const [input] = inputs;
  assert.equal(elementProps(input).autoComplete, "new-password");
  assert.equal(elementProps(input).type, undefined, "可见性不由组件硬编码");
  assert.equal(typeof elementProps(input).onVisibilityChange, "function");
  assert.match(elementProps(input).id, /-api-key$/);
  assert.equal(
    collectElements(tree, (element) => elementProps(element).type === "password")
      .length,
    0,
    "不得退回普通 Input 的 password 类型",
  );
});

test("已保存的 Key 用占位符提示可替换，不提供查看明文入口", () => {
  const tree = renderPromptCard({ apiKeyConfigured: true });
  assert.equal(
    elementProps(passwordInputs(tree)[0]).placeholder,
    "已保存（输入新 Key 可替换）",
  );
  assert.doesNotMatch(promptSource, /Key 已保存；点击眼睛可查看/);
});

test("配置接口不提供明文回读 Key 的命令，表单也不会请求清除已保存的 Key", () => {
  assert.doesNotMatch(apiSource, /reveal_(?:route|prompt_optimization)_api_key/);
  // 后端只回传「已配置」标志；留空表示保留原值，页面不应替用户发出清除请求。
  for (const source of [promptSource, routeEditorSource, routeDraftSource]) {
    assert.doesNotMatch(source, /clearApiKey: true/);
  }
});

test("后端脱敏后提示词优化的 Key 为空也视为已配置，输入新值时不带清除标志", () => {
  const changes = [];
  promptCard.reset();
  const config = {
    localRouterEnabled: true,
    settingsRevision: 1,
    promptOptimization: {
      enabled: true, mode: "manual", model: "gpt-5", instruction: "", upstreamProtocol: "openaiResponses",
      baseUrl: "https://api.example.com/v1", apiKey: "", apiKeyConfigured: true, clearApiKey: false,
    },
  };
  const tree = promptCard.exports.PromptOptimizationCard({
    config, isBusy: false, subagentModelOptions: [], onNotice: () => {},
    onConfigChange: (next) => changes.push(next),
  });
  const [input] = passwordInputs(tree);
  assert.equal(elementProps(input).value, "");
  assert.equal(elementProps(input)["aria-invalid"], false, "已保存的 Key 不应被判为缺失");
  assert.equal(elementProps(input).placeholder, "已保存（输入新 Key 可替换）");
  elementProps(input).onChange({ target: { value: "sk-new" } });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].promptOptimization.apiKey, "sk-new");
  assert.equal(changes[0].promptOptimization.clearApiKey, false);
  assert.equal(changes[0].promptOptimization.apiKeyConfigured, true);

  // 既没有已保存的 Key，也没有输入时才提示必填。
  promptCard.reset();
  const missing = promptCard.exports.PromptOptimizationCard({
    config: { ...config, promptOptimization: { ...config.promptOptimization, apiKeyConfigured: false } },
    isBusy: false, subagentModelOptions: [], onNotice: () => {}, onConfigChange: () => {},
  });
  assert.equal(elementProps(passwordInputs(missing)[0])["aria-invalid"], true);
});

// 线路编辑抽屉在真实的「线路与模型」页里打开：从线路的更多操作进入，断言渲染出的输入框。
async function routeEditor(t, profile, accounts = []) {
  const h = await mountRoutesPage(t, { accounts, profiles: [profile, route({ id: "route-b", name: "线路 B", shortName: "备" })], props: { active: false } });
  const label = profile.name.trim() || profile.shortName;
  return Object.assign(h, {
    open: () => h.selectMenu(`线路 ${label} 的更多操作`, "编辑线路"),
    keyInputs: () => h.host((props) => props.id === "route-key-input"),
  });
}

test("后端脱敏后编辑线路不要求重填 Key，保存时原样带回空 Key 以保留原值", async (t) => {
  const h = await routeEditor(t, route({ apiKey: "", apiKeyConfigured: true }));
  h.open();
  const [input] = h.keyInputs();
  assert.equal(elementProps(input).value, "");
  assert.equal(elementProps(input).required, false);
  assert.equal(elementProps(input).placeholder, "已保存（输入新 Key 替换）");
  click(h.button("保存线路"));
  await h.settle();
  const saved = h.emitted("saveRoute").map(([profile]) => profile);
  assert.equal(saved.length, 1, "已保存的 Key 不应让校验失败");
  assert.equal(saved[0].apiKey, "");
  assert.equal(saved[0].apiKeyConfigured, true);
  assert.notEqual(saved[0].clearApiKey, true);
});

test("线路 Key 输入在打开编辑抽屉后渲染为带 autoComplete=new-password 的 PasswordInput", async (t) => {
  // 线路编辑器只在抽屉打开后渲染，这里用真实交互打开它，而不是匹配源码。
  const h = await routeEditor(t, route({ apiKey: "", apiKeyConfigured: false, shortName: "" }));
  assert.equal(h.keyInputs().length, 0, "抽屉未打开时不应渲染线路 Key 输入");
  h.open();
  const [input] = h.keyInputs();
  assert.ok(input, "编辑线路后必须渲染 Key 输入");
  assert.equal(elementType(input), h.ui.PasswordInput, "线路 Key 必须使用 PasswordInput");
  assert.equal(elementProps(input).autoComplete, "new-password");
  assert.equal(elementProps(input).type, undefined, "可见性不由组件硬编码");
  // 可见性由 PasswordInput 自己管理：每次打开抽屉都是新的实例，默认隐藏。
  assert.equal("visibility" in elementProps(input), false);
  assert.equal(elementProps(input).value, "");
  assert.equal(elementProps(input).required, true);
  assert.equal(elementProps(input)["aria-required"], true);
  for (const id of ["route-short-name-input", "route-url-input"]) {
    const requiredInput = h.byId(id);
    assert.equal(elementProps(requiredInput).required, true);
    assert.equal(elementProps(requiredInput)["aria-required"], "true");
  }
  const nameFields = h.host((props) => ["route-short-name-input", "route-name-input"].includes(props.id));
  assert.deepEqual(nameFields.map((field) => elementProps(field).id), ["route-short-name-input", "route-name-input"]);
  assert.equal(elementProps(nameFields[1]).required, undefined);
  assert.equal(elementProps(nameFields[0]).value, "线路");
  assert.equal(h.host((props) => props.type === "password").length, 0, "不得退回普通 Input 的 password 类型");
  // 输入的新 Key 进入草稿，保存时随线路一起提交。
  h.type(h.keyInputs()[0], "sk-new");
  click(h.button("保存线路"));
  await h.settle();
  assert.equal(h.emitted("saveRoute")[0][0].apiKey, "sk-new");
});

test("官方编辑页短名必填并排在线路名之前", async (t) => {
  const h = await routeEditor(
    t,
    officialRoute({ id: "official-one", officialAccountId: "one", shortName: "主", name: "" }),
    [{ id: "one", isDefault: true }],
  );
  // 线路名留空时，控件标签改用短名称，不再出现空白的线路名。
  h.open();
  const fields = h.host((props) => ["official-route-short-name-input", "official-route-name-input"].includes(props.id));
  assert.deepEqual(fields.map((field) => elementProps(field).id), ["official-route-short-name-input", "official-route-name-input"]);
  assert.equal(elementProps(fields[0]).required, true);
  assert.equal(elementProps(fields[0])["aria-required"], "true");
  assert.equal(elementProps(fields[1]).required, undefined);
  assert.equal(elementProps(fields[1]).value, "");
  // 官方线路使用账号凭据，没有 Key 输入。
  assert.equal(h.keyInputs().length, 0);
});
