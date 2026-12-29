import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build, transformWithEsbuild } from "vite";
import { loadInjectAppIconDataUrl, writeBuildOutputs } from "./build-output.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configFile = join(root, "vite.overlay.config.ts");

function withSourceUrl(code, name) {
  return `${code.trimEnd()}\n//# sourceURL=codey/${name}\n`;
}

function collectOutputs(outputs, result) {
  for (const chunk of [result].flat()) {
    for (const asset of chunk.output) {
      outputs.set(asset.fileName, asset.type === "chunk"
        ? withSourceUrl(asset.code, asset.fileName)
        : asset.source);
    }
  }
}

// 独立日志页只使用 src/components/request-log-ui 的原生控件。HeroUI / React Aria 或控制台样式
// 一旦进入日志页的模块图，构建直接失败，避免体积悄悄回涨。
const REQUEST_LOG_FORBIDDEN_MODULE =
  /\/node_modules\/(?:@heroui|@react-aria|@react-stately|react-aria(?:-components)?|react-stately)\/|\/src\/styles\.css\?inline$/;

export function requestLogBundleGuard() {
  return {
    name: "codey-request-log-bundle-guard",
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        const forbidden = Object.keys(chunk.modules).find((module) => REQUEST_LOG_FORBIDDEN_MODULE.test(module));
        if (forbidden) this.error("Unexpected standalone log dependency: " + forbidden);
      }
    },
  };
}

// esbuild 在解析层就会常量折叠 `"__CODEY_X__" === "true"` 这类比较，任何 minify 开关都关不掉；
// 这些占位符是 cdp.rs 按启动设置做运行时替换的锚点。因此压缩后逐一校验占位符仍在，
// 丢失即整文件回退为源码。
export async function minifyInjectScript(source, name) {
  const markers = [...new Set(source.match(/__CODEY[A-Z_]*__/g) ?? [])];
  const { code } = await transformWithEsbuild(source, name, {
    minify: true,
    target: "es2022",
    sourcemap: false,
  });
  const lostMarkers = markers.filter((marker) => !code.includes(marker));
  return { code: lostMarkers.length > 0 ? source : code, lostMarkers };
}

export function newestOverlayInputTime(directory) {
  function latest(path) {
    const stat = statSync(path);
    if (!stat.isDirectory()) return stat.mtimeMs;
    return readdirSync(path).reduce((time, name) => Math.max(time, latest(join(path, name))), stat.mtimeMs);
  }
  const inputs = ["src", "public", "scripts/build-overlay.mjs", "scripts/build-output.mjs", "vite.overlay.config.ts", "package.json"];
  const optionalInputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", "tsconfig.json", "backend/icons/Codey.ico", "backend/icons/favicon.png"];
  inputs.push(...optionalInputs.filter(name => existsSync(join(directory, name))));
  return Math.max(...inputs.map(name => latest(join(directory, name))));
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync.native(resolve(entry)) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const newestInput = newestOverlayInputTime(root);
  const outputs = new Map();
  const overlayResult = await build({
    root,
    configFile,
    build: { write: false },
  });
  collectOutputs(outputs, overlayResult);

  const requestLogsResult = await build({
    root,
    configFile,
    plugins: [requestLogBundleGuard()],
    build: {
      write: false,
      lib: {
        entry: "src/request-logs-entry.tsx",
        name: "CodeyRequestLogs",
        formats: ["iife"],
        fileName: () => "codey-request-logs.js",
        cssFileName: "codey-request-logs",
      },
    },
  });
  collectOutputs(outputs, requestLogsResult);

  // public/ 下的注入脚本以源码形态维护，但会被逐字节嵌入 Codey 二进制并在
  // Codex 渲染进程内求值。这里统一压缩到 dist-overlay/inject/，cdp.rs 只嵌入
  // 压缩产物。
  const publicDir = join(root, "public");
  // 与控制台共用应用图标的 32x32 帧，缩小内联注入脚本体积且无需从宿主页面请求额外资源。
  const appIconDataUrl = loadInjectAppIconDataUrl(root);
  let rawTotal = 0;
  let minifiedTotal = 0;
  for (const name of readdirSync(publicDir).filter((entry) => entry.endsWith(".js"))) {
    const source = readFileSync(join(publicDir, name), "utf8")
      .replaceAll("__CODEY_APP_ICON_DATA_URL__", appIconDataUrl);
    const { code, lostMarkers } = await minifyInjectScript(source, name);
    const output = withSourceUrl(code, `inject/${name}`);
    if (lostMarkers.length > 0) {
      console.log(
        `[overlay] kept ${name} unminified (folded markers: ${lostMarkers.join(", ")})`,
      );
    }
    outputs.set(`inject/${name}`, output);
    rawTotal += Buffer.byteLength(source);
    minifiedTotal += Buffer.byteLength(output);
  }
  for (const [name, source] of outputs) {
    if (name.endsWith(".js")) outputs.set(name + ".gz", gzipSync(Buffer.from(source, "utf8"), { level: 9 }));
  }
  const dist = join(root, "dist-overlay");
  writeBuildOutputs(dist, outputs);
  // A byte-identical asset is also current for this input snapshot. Keep its mtime on later no-op builds.
  for (const name of outputs.keys()) {
    const path = join(dist, name);
    const { atime, mtimeMs } = statSync(path);
    if (mtimeMs < newestInput) utimesSync(path, atime, new Date(Math.ceil(newestInput)));
  }
  console.log(
    `[overlay] minified inject scripts: ${rawTotal} -> ${minifiedTotal} bytes`,
  );
}
