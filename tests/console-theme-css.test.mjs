import assert from "node:assert/strict";
import test from "node:test";

import { readSource } from "./helpers/read-source.mjs";

const [coreStyles, routeStyles, tailwindEntry] = await Promise.all([
  readSource("src/styles.css"),
  readSource("src/features/routes/routes.css"),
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
  assert.deepEqual(specificity(".rt-row.is-open .rt-chevron"), [0, 3, 0]);
  assert.deepEqual(specificity(".rt-quota-head b"), [0, 1, 1]);
  assert.deepEqual(specificity(".rt-switch[aria-checked=\"true\"]::after"), [0, 2, 1]);
  assert.deepEqual(specificity(".rt-btn:not(:disabled):hover"), [0, 3, 0]);
  assert.equal(outranks(".a.b", ".a div"), true);
  assert.equal(outranks(".a div", ".a.b"), false);
  assert.equal(outranks(".a", ".a"), false);
});

// 「线路与模型」页的样式表。旧样式靠层层加码的选择器互相覆盖，一条重置规则就能把卡片内边距清零；
// 新样式表的约束是：一个部件一个 rt- 类，状态用 is- 修饰，谁也不需要盖过谁。
const routeRules = cssRules(routeStyles).filter((rule) =>
  !rule.selector.startsWith("@") && !rule.parents.some((parent) => parent.startsWith("@keyframes")));
const routeSelectors = routeRules.flatMap(selectorsOf);
const routeValues = (property) => routeRules.flatMap((rule) => {
  const value = declarationsOf(rule).get(property);
  return value === undefined ? [] : [value];
});

test("routes.css stays small and scopes every selector to rt- components with is- states", () => {
  assert.ok(routeStyles.split("\n").length <= 300, "the stylesheet budget is 300 lines");
  assert.ok(routeSelectors.length > 200);
  for (const selector of routeSelectors) {
    const classes = selector.match(/\.[A-Za-z_][\w-]*/g) ?? [];
    assert.ok(classes.length >= 1, `${selector} is anchored on a class`);
    for (const name of classes) assert.match(name, /^\.(?:rt|is)-/, `${selector}: ${name}`);
    // 状态修饰必须挂在部件上，不能单独成为全局选择器。
    assert.match(selector, /\.rt-/, selector);
    assert.doesNotMatch(selector, /#[A-Za-z]/, `${selector} must not use an id`);
    assert.doesNotMatch(selector, /:has\(/, selector);
    assert.doesNotMatch(selector, /:nth-(?:child|of-type)/, `${selector}: no zebra striping`);
    assert.ok((selector.match(/\.rt-[\w-]+/g) ?? []).length <= 2, `${selector} chains too many components`);
    const [ids, classLevel] = specificity(selector);
    assert.equal(ids, 0);
    assert.ok(classLevel <= 4, `${selector} is too specific`);
  }
  // 绝大多数规则是单个类，层叠顺序只由书写顺序决定。
  const single = routeSelectors.filter((selector) => specificity(selector).join() === "0,1,0").length;
  assert.ok(single / routeSelectors.length > 0.5, `${single}/${routeSelectors.length} single-class selectors`);
});

test("routes.css never zeroes a component's padding through a wildcard or child reset", () => {
  for (const rule of routeRules) {
    const reducedMotion = rule.parents.includes("@media (prefers-reduced-motion:reduce)");
    for (const selector of selectorsOf(rule)) {
      // 旧样式的故障来源：`.pane > div:not([hidden])` 之类的通配重置把子卡片的内边距清零。
      assert.doesNotMatch(selector, />\s*(?:div|section|article)\b/, selector);
      if (!selector.includes("*")) continue;
      // 唯一的通配规则在「减少动效」里，只用来关掉动画与过渡。
      assert.equal(reducedMotion, true, selector);
      assert.deepEqual([...declarationsOf(rule).keys()].sort(), ["animation", "transition"]);
    }
  }
  // 卡片与面板各自声明内边距，且不为 0。
  for (const name of [".rt-pane", ".rt-drawer-body", ".rt-drawer-head", ".rt-drawer-foot", ".rt-pop-panel", ".rt-tray"]) {
    const owners = routeRules.filter((rule) => rule.parents.length === 0 && selectorsOf(rule).includes(name) && declarationsOf(rule).has("padding"));
    assert.equal(owners.length, 1, `${name} declares its padding exactly once`);
    assert.doesNotMatch(declarationsOf(owners[0]).get("padding"), /^0(?:px)?$/, name);
  }
});

test("routes.css adapts with container queries only and draws type, weight, radius and motion from its tokens", () => {
  const atRules = cssRules(routeStyles).map((rule) => rule.selector).filter((selector) => selector.startsWith("@") && !selector.startsWith("@keyframes"));
  assert.deepEqual([...new Set(atRules)].sort(), [
    "@container settings-content (max-width:780px)",
    "@container settings-content (max-width:940px)",
    "@media (prefers-reduced-motion:reduce)",
  ]);

  const [scope] = routeRules.filter((rule) => rule.parents.length === 0 && rule.selector === ".rt-scope");
  const tokens = declarationsOf(scope);
  // 五档字号、三档字重、四档圆角、两档动效。
  assert.deepEqual(["t1", "t2", "t3", "t4", "t5"].map((name) => tokens.get(`--rt-${name}`)), ["11px", "12px", "13px", "14px", "16px"]);
  assert.deepEqual(["w1", "w2", "w3"].map((name) => tokens.get(`--rt-${name}`)), ["400", "500", "600"]);
  assert.deepEqual(["r1", "r2", "r3", "r4"].map((name) => tokens.get(`--rt-${name}`)), ["6px", "8px", "10px", "12px"]);
  assert.deepEqual(["fast", "slow"].map((name) => tokens.get(`--rt-${name}`)), ["140ms", "220ms"]);

  for (const value of routeValues("font-size")) assert.match(value, /^(?:var\(--rt-t[1-5]\)|inherit)$/, `font-size: ${value}`);
  for (const value of routeValues("font-weight")) assert.match(value, /^var\(--rt-w[1-3]\)$/, `font-weight: ${value}`);
  assert.equal(routeValues("font").length, 0, "no font shorthand that bypasses the scale");
  // 圆角只取四档令牌；整圆与胶囊形用 --rt-pill，细条顶部按最小档等比缩小。
  for (const value of routeValues("border-radius")) {
    assert.match(value, /^(?:(?:var\(--rt-(?:r[1-4]|pill)\)|calc\(var\(--rt-r1\)\/3\)|0)\s*)+$/, `border-radius: ${value}`);
  }
  for (const value of [...routeValues("transition"), ...routeValues("animation")]) {
    // 加载转圈是持续动画，不属于两档过渡。
    if (value.startsWith("rt-spin ")) continue;
    assert.match(value, /var\(--rt-(?:fast|slow)\)|^none/, `motion: ${value}`);
  }
  // 没有厚边框：分隔只用 1px 的弱边线。
  for (const rule of routeRules) {
    // 伪元素里用边框画出来的对勾是图形，不是分隔线。
    if (selectorsOf(rule).every((selector) => /::(?:after|before)$/.test(selector))) continue;
    for (const property of ["border", "border-top", "border-bottom", "border-left", "border-right"]) {
      const value = declarationsOf(rule).get(property);
      if (value !== undefined) assert.match(value, /^(?:1px solid var\(--codey-border-subtle\)|0|none)$/, `${rule.selector} ${property}: ${value}`);
    }
  }
});

test("routes.css takes its colors from the console palette, so both themes and all accents follow along", () => {
  const text = routeStyles.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(text, /--mac-/, "the legacy token namespace is gone");
  const external = [...new Set([...text.matchAll(/var\((--(?!rt-)[\w-]+)/g)].map((match) => match[1]))];
  for (const name of external) {
    assert.match(name, /^--(?:codey-[a-z-]+|accent|accent-foreground|page-pad-inline)$/, name);
  }
  // 强调色只经由语义变量取得，样式表里不写死任何带色相的颜色。
  for (const color of text.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []) assert.equal(color.toLowerCase(), "#fff", color);
  for (const color of text.match(/rgba?\((?:[^()]|\([^()]*\))*\)/g) ?? []) {
    assert.match(color, /^rgba\((?:var\(--codey-ink-rgb\)|0,0,0|12,20,26),/, `${color} is a neutral overlay`);
  }
  // 深色主题只调整少数派生量，其余颜色随 --codey-* 自动切换。
  const dark = routeRules.filter((rule) => selectorsOf(rule).some((selector) => selector.startsWith('[data-theme="dark"]')));
  assert.ok(dark.length >= 1);
  for (const rule of dark) {
    for (const selector of selectorsOf(rule)) assert.match(selector, /^\[data-theme="dark"\] \.rt-[\w-]+/, selector);
  }
  assert.doesNotMatch(text, /data-codey-accent/, "accent switching needs no rules here");
});
