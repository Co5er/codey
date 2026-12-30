import { defineConfig, type Plugin } from "vite";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const KEEP_REACT_ARIA_LOCALES = new Set(["zh-CN", "en-US"]);
const operationsFile = fileURLToPath(new URL("./src/styles.operations.css", import.meta.url));
const featuresFile = fileURLToPath(new URL("./src/styles.features.css", import.meta.url));
// 「线路与模型」页的独立样式表，按需注入 ShadowRoot；控制台入口缺了它页面就没有样式。
const routesFile = fileURLToPath(new URL("./src/features/routes/routes.css", import.meta.url));
const overlayEntry = fileURLToPath(new URL("./src/overlay.tsx", import.meta.url));
const processedSheets = new Set<string>();
// Prompt and subagent pages share the module shell. The overview uses subagent-role-help too.
const subpageClass = /\.(?:extension-|plugin-|prompt-|subagent-(?!role-help\b)|module-(?:card-body\b|disabled-)|reset-instruction-btn\b|field-(?:error|hint)\b)/;
const REACT_ARIA_INTL_LOCALE_RE =
  /[\\/](?:react-aria|react-aria-components|react-stately|@react-aria[\\/][^\\/]+|@react-stately[\\/][^\\/]+)[\\/].*[\\/]intl[\\/](?:.*[\\/])?([a-z]{2,3}-[A-Z]{2})\.(?:m?js|cjs)$/;

function modulePath(id: string): string {
  const path = resolve(id.split("?", 1)[0]);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

// Codey 固定使用 zh-CN（并以 en-US 作为回退），裁掉其余 32 份 react-aria/react-stately 语言包。
function stripUnusedReactAriaLocales(): Plugin {
  return {
    name: "codey-strip-unused-react-aria-locales",
    enforce: "pre",
    load(id) {
      const cleanId = id.split("?", 1)[0];
      const match = REACT_ARIA_INTL_LOCALE_RE.exec(cleanId);
      if (match && !KEEP_REACT_ARIA_LOCALES.has(match[1])) {
        return "export default {};";
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [
    stripUnusedReactAriaLocales(), react(), tailwindcss(),
    {
      name: "codey-check-overlay-feature-sheets",
      buildStart() { processedSheets.clear(); },
      generateBundle(_, bundle) {
        const isOverlay = Object.values(bundle).some(chunk => chunk.type === "chunk" && chunk.isEntry &&
          chunk.facadeModuleId && modulePath(chunk.facadeModuleId) === modulePath(overlayEntry));
        if (!isOverlay) return;
        const missing = [operationsFile, featuresFile, routesFile].filter(file => !processedSheets.has(modulePath(file)));
        if (missing.length) this.error("Overlay CSS split missed: " + missing.join(", "));
      },
    },
  ],
  css: {
    postcss: {
      plugins: [{
        postcssPlugin: "codey-overlay-feature-sheets",
        async Once(root, { result, postcss }) {
          const file = modulePath(root.source?.input.file ?? "");
          if (file === modulePath(routesFile)) {
            processedSheets.add(file);
            return;
          }
          const overview = file === modulePath(operationsFile);
          if (!overview && file !== modulePath(featuresFile)) return;
          const features = overview ? postcss.parse(await readFile(featuresFile, "utf8"), { from: featuresFile }) : root;
          features.walkRules(rule => {
            const selectors = rule.selectors.filter(selector => subpageClass.test(selector) !== overview);
            if (!selectors.length) rule.remove();
            else if (selectors.length !== rule.selectors.length) rule.selectors = selectors;
          });
          features.walkAtRules(rule => { if (rule.nodes?.length === 0) rule.remove(); });
          if (overview) {
            root.append(features.nodes);
            result.messages.push({ type: "dependency", plugin: "codey-overlay-feature-sheets", file: featuresFile });
          }
          processedSheets.add(file);
        },
      }],
    },
  },
  publicDir: false,
  // The overlay is evaluated directly inside Codex's renderer instead of
  // being loaded by a normal Vite HTML entry. Replace React's CommonJS
  // environment check explicitly so the IIFE never expects Node's `process`
  // global to exist in that renderer.
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    target: "es2022",
    outDir: "dist-overlay",
    emptyOutDir: true,
    minify: "esbuild",
    lib: {
      entry: "src/overlay.tsx",
      name: "CodeySettingsOverlay",
      formats: ["iife"],
      fileName: () => "codey-overlay.js",
      cssFileName: "codey",
    },
    rollupOptions: {
      output: {
        // CDP Runtime.evaluate 执行单个 IIFE，宿主页面无法解析相对路径的模块分片。
        inlineDynamicImports: true,
      },
    },
  },
});
