import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";

const [coreStyles, modelStyles, tailwindEntry] = await Promise.all([
  readSource("src/styles.css"),
  readSource("src/styles.models.css"),
  readSource("src/tailwind.css"),
]);

// 仓库的样式表不含带花括号的字符串，按花括号配对即可切出每条规则及其所在的 @ 块。
function cssRules(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const open = [];
  let prelude = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "{") {
      open.push({ selector: prelude.trim(), start: index + 1, parents: open.map((rule) => rule.selector) });
      prelude = "";
    } else if (character === "}") {
      const rule = open.pop();
      rules.push({ selector: rule.selector, parents: rule.parents, body: text.slice(rule.start, index) });
      prelude = "";
    } else if (character === ";") {
      prelude = "";
    } else {
      prelude += character;
    }
  }
  return rules;
}

const selectorsOf = (rule) => rule.selector.split(",").map((selector) => selector.trim().replace(/\s+/g, " "));
const declarationsOf = (rule) => new Map(rule.body.split(";").map((declaration) => declaration.trim()).filter(Boolean)
  .map((declaration) => {
    const colon = declaration.indexOf(":");
    return [declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()];
  }));

const coreRules = cssRules(coreStyles);
const topLevel = (selector) => coreRules.filter((rule) =>
  rule.parents.length === 0 && selectorsOf(rule).join(", ") === selector);

// HeroUI 读取的语义变量；控制台把它们指向自己的 --codey-* 色板。
const SEMANTIC_VARIABLES = [
  "--accent", "--accent-foreground", "--link", "--danger", "--success", "--warning", "--background",
  "--foreground", "--surface", "--surface-secondary", "--surface-tertiary", "--overlay", "--muted",
  "--border", "--divider", "--field-background", "--field-foreground", "--field-border",
  "--field-border-focus", "--focus",
];

test("light theme containers re-point HeroUI's semantic colors at the console palette", () => {
  const light = topLevel('[data-theme="light"]');
  assert.equal(light.length, 1, "exactly one standalone light-theme block");
  const declared = declarationsOf(light[0]);
  assert.deepEqual([...declared.keys()].sort(), [...SEMANTIC_VARIABLES].sort());

  // Tailwind 主题层在同一个选择器上写死了组件库的默认色，这里的每一项都必须盖过它。
  const themeLayer = cssRules(tailwindEntry).find((rule) =>
    rule.parents.includes("@layer theme") && selectorsOf(rule).includes('[data-theme="light"]'));
  assert.ok(themeLayer, "the Tailwind theme layer declares defaults on [data-theme=\"light\"]");
  const defaults = declarationsOf(themeLayer);
  assert.equal(defaults.get("--accent"), "#0071e3");

  // 浅色映射与 :root / :host 上的一致，嵌入态与独立页面得到同一套颜色。
  const [root] = topLevel(":root, :host");
  const rootDeclarations = declarationsOf(root);
  for (const name of SEMANTIC_VARIABLES) {
    assert.ok(defaults.has(name), `${name} is overridden by the theme layer`);
    assert.match(declared.get(name), /^var\(--codey-[a-z-]+\)$/, name);
    assert.equal(declared.get(name), rootDeclarations.get(name), name);
  }
});

test("accent switching stays on the host: no theme block pins the accent source colors", () => {
  const accentSources = ["--studio-accent", "--studio-bright", "--studio-deep"];
  const declaring = coreRules.filter((rule) => accentSources.some((name) => declarationsOf(rule).has(name)));
  // 默认青玉加海蓝、鸢尾、陶红三个切换块。
  assert.equal(declaring.length, 4);
  for (const rule of declaring) {
    for (const selector of selectorsOf(rule)) {
      assert.match(selector, /^(?::root|:host)(?:\[data-codey-accent="[a-z]+"\]|\(\[data-codey-accent="[a-z]+"\]\))?$/, selector);
    }
  }
  for (const rule of coreRules) {
    if (!rule.selector.includes("data-theme")) continue;
    for (const name of accentSources) {
      assert.equal(declarationsOf(rule).has(name), false, `${rule.selector} must not redeclare ${name}`);
    }
  }
  // 深浅两套主题覆盖同一组语义变量，不会只改一边。
  const dark = declarationsOf(topLevel('[data-theme="dark"]')[0]);
  for (const name of SEMANTIC_VARIABLES) assert.ok(dark.has(name), `dark theme maps ${name}`);
});

// 只需覆盖样式表里出现的选择器形态：类、属性、伪类、:not() 与元素名。
function specificity(selector) {
  let ids = 0, classes = 0, elements = 0;
  let rest = selector.replace(/:not\(([^()]*)\)/g, (_, inner) => {
    const [a, b, c] = specificity(inner);
    ids += a; classes += b; elements += c;
    return " ";
  });
  rest = rest.replace(/#[\w-]+/g, () => { ids += 1; return " "; });
  rest = rest.replace(/\[[^\]]*\]|\.[\w-]+/g, () => { classes += 1; return " "; });
  rest = rest.replace(/::[\w-]+/g, () => { elements += 1; return " "; });
  rest = rest.replace(/:[\w-]+/g, () => { classes += 1; return " "; });
  elements += rest.replace(/[>+~*]/g, " ").split(/\s+/).filter(Boolean).length;
  return [ids, classes, elements];
}
const outranks = (left, right) => {
  const a = specificity(left), b = specificity(right);
  const index = a.findIndex((value, position) => value !== b[position]);
  return index !== -1 && a[index] > b[index];
};

test("the specificity helper matches the CSS rules it is used for", () => {
  assert.deepEqual(specificity(".settings-page .route-catalog-pane > div:not([hidden]):not(:empty)"), [0, 4, 1]);
  assert.deepEqual(specificity(".settings-page .route-tab-pane-accounts"), [0, 2, 0]);
  assert.equal(outranks(".a.b", ".a div"), true);
  assert.equal(outranks(".a div", ".a.b"), false);
  assert.equal(outranks(".a", ".a"), false);
});

test("the official accounts pane keeps its padding over the generic pane reset", () => {
  const rules = cssRules(modelStyles).filter((rule) => rule.parents.length === 0);
  const reset = rules.find((rule) =>
    selectorsOf(rule).includes(".settings-page .route-catalog-pane > div:not([hidden]):not(:empty)") &&
    declarationsOf(rule).get("padding") === "0");
  assert.ok(reset, "the pane reset that zeroes padding");
  const accounts = rules.filter((rule) =>
    rule.selector.includes(".route-tab-pane-accounts") && declarationsOf(rule).has("padding"));
  assert.equal(accounts.length, 1);
  assert.equal(declarationsOf(accounts[0]).get("padding"), "16px 20px 14px");
  const resetSelector = ".settings-page .route-catalog-pane > div:not([hidden]):not(:empty)";
  for (const selector of selectorsOf(accounts[0])) {
    assert.equal(outranks(selector, resetSelector), true, `${selector} must outrank the reset`);
  }
});
