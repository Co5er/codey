// Chromium 不在 ShadowRoot 内注册 @property；复用 Tailwind 已生成的初始值，
// 并让 HeroUI 的基础变量与派生变量在同一个 :host 上解析。
function propertyDefaults(sheet: CSSStyleSheet): string {
  return Array.from(sheet.cssRules)
    .filter((rule): rule is CSSLayerBlockRule => rule instanceof CSSLayerBlockRule && rule.name === "properties")
    .flatMap((layer) => Array.from(layer.cssRules))
    .filter((rule): rule is CSSSupportsRule => rule instanceof CSSSupportsRule)
    .flatMap((rule) => Array.from(rule.cssRules, (child) => child.cssText))
    .join("\n");
}

function parseSheet(css: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  return sheet;
}

export function shadowStyleSheet(utilityCss: string, ...sheets: string[]): CSSStyleSheet {
  const utility = utilityCss.replace(/:root\b/g, ":host");
  const sheet = parseSheet(utility);
  const defaults = propertyDefaults(sheet);
  const rule = defaults && `@layer properties {${defaults}}`;
  if (sheets.length) sheet.replaceSync([utility, ...sheets, rule].join("\n"));
  else if (rule) sheet.insertRule(rule, sheet.cssRules.length);
  return sheet;
}

/** 按页面按需注入的样式分区；routes 是「线路与模型」页连同它的抽屉、菜单与弹窗内容。 */
export type StyleSection = "routes" | "features" | "usageAnalysis";

export function createShadowStyleRegistry(shadow: ShadowRoot, options: {
  utilityCss: string;
  baseSheets: string[];
  sectionSheets: Record<StyleSection, string>;
  responsiveCss: string;
}) {
  const base = [shadowStyleSheet(options.utilityCss), parseSheet(options.baseSheets.join("\n"))];
  const responsive = parseSheet(options.responsiveCss);
  const order = Object.keys(options.sectionSheets) as StyleSection[];
  const installed = new Map<StyleSection, CSSStyleSheet>();
  shadow.adoptedStyleSheets = [...base, responsive];
  return {
    ensureSection(name: StyleSection) {
      if (installed.has(name)) return;
      installed.set(name, parseSheet(options.sectionSheets[name]));
      // 保持原有层叠顺序，窄屏覆盖始终排在所有已访问页面之后。
      shadow.adoptedStyleSheets = [...base, ...order.flatMap(key => installed.get(key) ?? []), responsive];
    },
  };
}
