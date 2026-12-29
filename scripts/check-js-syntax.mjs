// `pnpm check` 的语法门禁：这些脚本以源码形态嵌入 Codey，并在 Codex 渲染进程内求值，
// 不经过 tsc。逐个交给 `node --check` 解析，语法错误在提交前就能暴露。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 渲染进程资源补丁，以及 public/ 下现存的全部注入脚本（相对仓库根目录）。 */
export function collectSyntaxCheckTargets(directory = root) {
  const injectScripts = readdirSync(join(directory, "public"))
    .filter((name) => name.endsWith(".js"))
    .sort()
    .map((name) => `public/${name}`);
  // public/ 清空说明目录读错或脚本被误删：门禁不能在什么都没检查的情况下通过。
  if (injectScripts.length === 0) throw new Error("public/ 下没有可检查的注入脚本");
  return ["backend/src/renderer_asset_patch.js", ...injectScripts];
}

/** 逐个检查并返回未通过的文件；每个文件的语法错误由 node 直接输出到标准错误。 */
export function checkJavaScriptSyntax(files, directory = root) {
  return files.filter((file) => {
    const result = spawnSync(process.execPath, ["--check", file], { cwd: directory, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    return result.status !== 0;
  });
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync.native(resolve(entry)) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const files = collectSyntaxCheckTargets();
  const failed = checkJavaScriptSyntax(files);
  if (failed.length > 0) {
    console.error(`[check] ${failed.length} / ${files.length} 个脚本存在语法错误：${failed.join("、")}`);
    process.exit(1);
  }
  console.log(`[check] ${files.length} 个脚本语法检查通过`);
}
