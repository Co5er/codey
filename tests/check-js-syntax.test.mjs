import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkJavaScriptSyntax, collectSyntaxCheckTargets } from "../scripts/check-js-syntax.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function workspace(t, files) {
  const directory = mkdtempSync(join(tmpdir(), "codey-check-js-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), source);
  }
  return directory;
}

test("the check gate covers the renderer asset patch and every inject script that exists", () => {
  const targets = collectSyntaxCheckTargets();
  const injectScripts = readdirSync(join(root, "public")).filter((name) => name.endsWith(".js")).sort();
  assert.ok(injectScripts.length > 0);
  assert.deepEqual(targets, ["backend/src/renderer_asset_patch.js", ...injectScripts.map((name) => `public/${name}`)]);
  // 清单随目录内容变化，不是写死的文件名：新增脚本自动纳入，删掉的脚本不会让门禁报「找不到文件」。
  const script = readFileSync(join(root, "scripts/check-js-syntax.mjs"), "utf8");
  for (const name of injectScripts) assert.equal(script.includes(name), false, `${name} must not be hard-coded`);
});

test("pnpm check runs the syntax gate before the type check", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(scripts.check, "node scripts/check-js-syntax.mjs && tsc --noEmit");
});

test("targets follow the directory: new scripts are picked up, other files are ignored", (t) => {
  const directory = workspace(t, {
    "backend/src/renderer_asset_patch.js": "void 0;\n",
    "public/b-inject.js": "(() => {})();\n",
    "public/a-inject.js": "(() => {})();\n",
    "public/notes.md": "not a script\n",
    "public/data.json": "{}\n",
    "public/nested/ignored.js": "this is not javascript (\n",
  });
  assert.deepEqual(collectSyntaxCheckTargets(directory), [
    "backend/src/renderer_asset_patch.js", "public/a-inject.js", "public/b-inject.js",
  ]);
  assert.deepEqual(checkJavaScriptSyntax(collectSyntaxCheckTargets(directory), directory), []);
});

test("a syntax error in any script fails the gate and names the file", (t) => {
  const directory = workspace(t, {
    "backend/src/renderer_asset_patch.js": "void 0;\n",
    "public/good.js": "(() => { window.__codeyGood = true; })();\n",
    "public/broken.js": "(() => { window.__codeyBroken = ; })();\n",
    "public/unclosed.js": "(() => {\n",
  });
  // 每个出错的文件都报告，不在第一个错误处停下。
  const failed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { checkJavaScriptSyntax, collectSyntaxCheckTargets } from ${JSON.stringify(new URL("../scripts/check-js-syntax.mjs", import.meta.url).href)};
    const directory = ${JSON.stringify(directory)};
    process.stdout.write(JSON.stringify(checkJavaScriptSyntax(collectSyntaxCheckTargets(directory), directory)));
  `], { encoding: "utf8" });
  assert.equal(failed.status, 0, failed.stderr);
  assert.deepEqual(JSON.parse(failed.stdout), ["public/broken.js", "public/unclosed.js"]);
  assert.match(failed.stderr, /SyntaxError/);
  assert.match(failed.stderr, /broken\.js/);
});

test("a missing renderer patch or an empty public directory is an error, not a silent pass", (t) => {
  const withoutPatch = workspace(t, { "public/inject.js": "(() => {})();\n" });
  const quiet = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { checkJavaScriptSyntax, collectSyntaxCheckTargets } from ${JSON.stringify(new URL("../scripts/check-js-syntax.mjs", import.meta.url).href)};
    const directory = ${JSON.stringify(withoutPatch)};
    process.stdout.write(JSON.stringify(checkJavaScriptSyntax(collectSyntaxCheckTargets(directory), directory)));
  `], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(quiet.stdout), ["backend/src/renderer_asset_patch.js"]);

  const emptyPublic = workspace(t, { "backend/src/renderer_asset_patch.js": "void 0;\n", "public/readme.md": "" });
  assert.throws(() => collectSyntaxCheckTargets(emptyPublic), /public\/ 下没有可检查的注入脚本/);
});

test("the gate passes on the repository and exits non-zero only when a script is broken", () => {
  const passed = spawnSync(process.execPath, ["scripts/check-js-syntax.mjs"], { cwd: root, encoding: "utf8" });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /\[check\] \d+ 个脚本语法检查通过/);
  assert.equal(passed.stderr, "");
});
