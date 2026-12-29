import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

import { minifyInjectScript } from "../scripts/build-overlay.mjs";

const publicDir = new URL("../public/", import.meta.url);
const markersOf = (source) => [...new Set(source.match(/__CODEY[A-Z_]*__/g) ?? [])];

test("every inject script minifies without losing a replacement marker", async () => {
  const names = (await readdir(publicDir)).filter((name) => name.endsWith(".js"));
  assert.ok(names.length > 0, "public/ holds the inject scripts");
  for (const name of names) {
    const source = await readFile(new URL(name, publicDir), "utf8");
    const { code, lostMarkers } = await minifyInjectScript(source, name);
    assert.deepEqual(lostMarkers, [], `${name} lost its replacement markers`);
    for (const marker of markersOf(source)) assert.ok(code.includes(marker), `${name} keeps ${marker}`);
    assert.ok(
      Buffer.byteLength(code) < Buffer.byteLength(source),
      `${name} unexpectedly fell back to source-sized output`,
    );
  }
});

test("a marker folded away by esbuild keeps the whole script unminified", async () => {
  // esbuild 在解析层就折叠字符串常量之间的比较：占位符整个消失，启动时便没有可替换的锚点。
  const folded = [
    "(() => {",
    '  const enabled = "__CODEY_FEATURE_FLAG__" === "true";',
    '  if (enabled) window.__codeyFeature = "on";',
    "})();",
    "",
  ].join("\n");
  const fallback = await minifyInjectScript(folded, "folded.js");
  assert.deepEqual(fallback.lostMarkers, ["__CODEY_FEATURE_FLAG__"]);
  assert.equal(fallback.code, folded, "the source is kept verbatim so the marker can still be replaced at launch");

  // 同一份脚本只要有一个占位符丢失就整体回退，其余占位符不会留在半压缩的产物里。
  const mixed = `${folded}window.__codeyIcon = "__CODEY_APP_ICON__";\n`;
  const mixedFallback = await minifyInjectScript(mixed, "mixed.js");
  assert.deepEqual(mixedFallback.lostMarkers, ["__CODEY_FEATURE_FLAG__"]);
  assert.equal(mixedFallback.code, mixed);

  // 不参与常量折叠的写法正常压缩，占位符原样保留。
  const kept = [
    "(() => {",
    '  const enabled = ["true"].includes("__CODEY_FEATURE_FLAG__");',
    '  if (enabled) window.__codeyFeature = "on";',
    "})();",
    "",
  ].join("\n");
  const minified = await minifyInjectScript(kept, "kept.js");
  assert.deepEqual(minified.lostMarkers, []);
  assert.ok(minified.code.includes("__CODEY_FEATURE_FLAG__"));
  assert.ok(minified.code.length < kept.length);
  assert.deepEqual((await minifyInjectScript("window.__codeyPlain = 1;\n", "plain.js")).lostMarkers, []);
});
