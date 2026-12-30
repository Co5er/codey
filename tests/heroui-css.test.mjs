import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "vite";

test("custom fonts inherit into controls and preserve monospace content", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /(?:\:root\[data-codey-font="custom"\]|:host\(\[data-codey-font="custom"\]\))\s+\*/);
  assert.match(css, /:root\[data-codey-font="custom"\],\s*:host\(\[data-codey-font="custom"\]\)\s*\{[^}]*font-family: var\(--codey-ui-font\);[^}]*--font-sans: var\(--codey-ui-font\)/);
  for (const scope of [':root[data-codey-font="custom"]', ':host([data-codey-font="custom"])']) {
    assert.ok(css.includes(scope + " :where(button, input, select, textarea, optgroup)"));
  }
  assert.match(css, /optgroup\)\s*\{\s*font-family: inherit;/);
});

test("standalone request log CSS compiles without component-library styles", async () => {
  const entry = fileURLToPath(new URL("../src/tailwind-request-logs.css", import.meta.url));
  const source = readFileSync(entry, "utf8");
  assert.doesNotMatch(source, /@heroui|@source[^;]+node_modules/);
  const result = await build({
    configFile: fileURLToPath(new URL("../vite.overlay.config.ts", import.meta.url)), logLevel: "silent",
    resolve: { alias: { "../../src/tailwind.css": entry } },
    build: { write: false, lib: { entry: fileURLToPath(new URL("./fixtures/heroui-css-entry.js", import.meta.url)) } },
  });
  const asset = [result].flat().flatMap(chunk => chunk.output).find(asset => asset.fileName.endsWith(".css"));
  assert.match(asset.source, /\.log-modal\b/);
  assert.match(asset.source, /\[data-theme=dark\]/);
  assert.match(asset.source, /\.backdrop-blur-2xl\b/);
  assert.match(asset.source, /\.grid-cols-2\b/);
  assert.doesNotMatch(asset.source, /@(?:import|source)\b|\.checkbox__control|\.(?:container|filter)\{/);
});

test("HeroUI CSS builds valid checkbox selectors and preserves reduced motion", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = await build({
    root,
    configFile: fileURLToPath(new URL("../vite.overlay.config.ts", import.meta.url)),
    logLevel: "silent",
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL("./fixtures/heroui-css-entry.js", import.meta.url)) },
    },
  });
  const assets = [result].flat().flatMap(({ output }) => output);
  const css = assets.find((asset) => asset.type === "asset" && asset.fileName.endsWith(".css"))?.source;
  assert.equal(typeof css, "string", "build must emit CSS");
  assert.match(css, /:dir\(rtl\)/, "direction must follow the element in the host page");
  assert.doesNotMatch(css, /:lang\(ar\)|--lightningcss-(?:light|dark)/);
  assert.equal(/:is\(\s*\)/.test(css), false, "CSS must not contain empty :is() selectors");
  assert.ok(
    /\.checkbox__control:is\([^{}]+\):{1,2}before(?:,[^{}]*)?\{transition-property:none\}/.test(css),
    "explicit reduced motion must disable the checkbox pseudo-element transition",
  );
  assert.ok(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\{[^{}]*\.checkbox__control:not\([^{}]+\):{1,2}before(?:,[^{}]*)?\{transition-property:none\}/.test(css),
    "system reduced motion must disable the checkbox pseudo-element transition",
  );
});

test("a settings overlay build fails when a split or page stylesheet is missed", async () => {
  for (const [input, missingSheet] of [
    ["", "styles\\.features"],
    ['import "./styles.operations.css?inline"', "styles\\.features"],
    ['import "./styles.features.css?inline"', "styles\\.operations"],
    // 「线路与模型」页的样式表按需注入 ShadowRoot：入口漏掉它，页面就没有样式。
    ['import "./styles.operations.css?inline"; import "./styles.features.css?inline"', "features[\\\\/]routes[\\\\/]routes"],
  ]) {
    await assert.rejects(build({
      configFile: fileURLToPath(new URL("../vite.overlay.config.ts", import.meta.url)), logLevel: "silent",
      plugins: [{
        name: "incomplete-settings-overlay-fixture", enforce: "pre",
        load(id) { if (id.endsWith("/src/overlay.tsx")) return input; },
      }],
      build: { write: false },
    }), new RegExp(`Overlay CSS split missed:[^\\n]*${missingSheet}\\.css`));
  }
});
