import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { readSource } from "./helpers/read-source.mjs";

const root = new URL("../", import.meta.url);
const routeSourceFiles = (await readdir(new URL("src/features/routes/", root), { recursive: true }))
  .filter((name) => /\.tsx?$/.test(name))
  .map((name) => `src/features/routes/${name.replaceAll("\\", "/")}`);
const [sensitiveText, formatters, routesPageSource, ...routeSources] = await Promise.all([
  loadTypeScriptModule(new URL("src/sensitiveText.ts", root)),
  loadTypeScriptModule(new URL("src/features/routes/model/formatters.ts", root)),
  readSource("src/features/routes/RoutesPage.tsx"),
  ...routeSourceFiles.map((name) => readSource(name)),
]);

test("url masking hides the host and keeps the scheme, port and path", () => {
  const { maskUrl } = sensitiveText;
  const domain = maskUrl("https://codex.aicode.foo/v1");
  assert.match(domain, /^https:\/\/cod•+\.foo\/v1$/);
  assert.doesNotMatch(domain, /aicode/);
  assert.equal(
    maskUrl("http://172.31.184.162:38080/v1"),
    "http://172.•••.•••.162:38080/v1",
  );
  assert.equal(maskUrl("https://opencode.ai"), "https://ope•••••.ai");
  assert.equal(maskUrl(""), "");
  assert.doesNotMatch(maskUrl("不是地址"), /不是地址/);
});

test("email masking keeps the domain and hides the local part", () => {
  const { maskEmail } = sensitiveText;
  assert.match(maskEmail("kimzane9991@gmail.com"), /^ki•+@gmail\.com$/);
  assert.doesNotMatch(maskEmail("kimzane9991@gmail.com"), /kimzane9991/);
  assert.doesNotMatch(maskEmail("ab@example.com"), /ab@/);
  assert.match(maskEmail("no-at-sign"), /^no•+$/);
  assert.match(maskEmail("@example.com"), /^@e•+$/);
});

test("the route page masks on demand and never persists the toggle", () => {
  assert.match(routesPageSource, /const \[maskSensitive, setMaskSensitive\] = useState\(false\)/);
  assert.match(routesPageSource, /aria-label=\{maskSensitive \? "显示线路 URL 与邮箱" : "隐藏线路 URL 与邮箱"\}/);
  // 脱敏状态交给行数据、上下文条、展开卡、编辑抽屉与账号操作，各处显示保持一致。
  assert.match(routesPageSource, /buildRouteRows\(\{[\s\S]{0,400}?\bmaskSensitive,\s*\}\)/);
  for (const consumer of ["ContextBar", "CustomDetailCard", "PluginDetailCard", "RouteEditorDrawer", "NativeRouteView"]) {
    assert.match(routesPageSource, new RegExp(`<${consumer}\\b[\\s\\S]*?maskSensitive=\\{maskSensitive\\}`), consumer);
  }
  assert.match(routesPageSource, /useAccountAuth\(\{ telemetry, maskSensitive,/);
  assert.equal(routeSources.length > 20, true);
  for (const source of routeSources) assert.doesNotMatch(source, /localStorage|sessionStorage/);
});

test("route addresses and account emails are masked only for display", () => {
  const { displayUrl, displayEmail, formatRouteAddress, accountLabel } = formatters;
  assert.equal(displayUrl("https://codex.aicode.foo/v1", false), "https://codex.aicode.foo/v1");
  assert.doesNotMatch(displayUrl("https://codex.aicode.foo/v1", true), /aicode/);
  assert.equal(formatRouteAddress("https://codex.aicode.foo/v1", false), "codex.aicode.foo");
  assert.doesNotMatch(formatRouteAddress("https://codex.aicode.foo/v1", true), /aicode/);
  assert.equal(displayEmail({ email: "kimzane9991@gmail.com" }, false), "kimzane9991@gmail.com");
  assert.match(displayEmail({ email: "kimzane9991@gmail.com" }, true), /^ki•+@gmail\.com$/);
  assert.equal(displayEmail(null, true), "");
  // 脱敏的对象是 URL 与邮箱；没有邮箱的账号用账号 ID 标识，ID 不属于脱敏范围。
  assert.equal(accountLabel({ id: "a", accountId: "acct-123456" }, true), "acct-123456");
  assert.equal(accountLabel({ id: "local-id" }, true), "local-id");
  assert.match(accountLabel({ id: "a", email: "kimzane9991@gmail.com" }, true), /^ki•+@gmail\.com$/);
});
