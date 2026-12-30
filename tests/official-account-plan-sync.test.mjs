import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { account, config, officialRoute } from "./helpers/routes-harness.mjs";

const store = await readFile(new URL("../backend/src/official_accounts.rs", import.meta.url), "utf8");
const commands = await readFile(new URL("../backend/src/commands.rs", import.meta.url), "utf8");

// 直接执行线路页使用的套餐格式化函数，避免只验证源码里存在套餐字符串。
const { formatPlan, isProPlan, planTagClass } = await loadTypeScriptModule(
  new URL("../src/features/routes/model/formatters.ts", import.meta.url),
);
const { buildRouteRows } = await loadTypeScriptModule(
  new URL("../src/features/routes/model/routeRows.ts", import.meta.url),
);

test("官方 Pro 套餐与明确数字别名显示对应档位与分档徽标", () => {
  for (const [value, expected] of [
    ["prolite", "Pro 100"], ["pro", "Pro 200"], ["promax", "Pro 500"],
    [" PROLITE ", "Pro 100"], [" Pro ", "Pro 200"], [" PROMAX ", "Pro 500"],
    ["pro100", "Pro 100"], ["pro200", "Pro 200"], ["pro500", "Pro 500"],
    [" Pro $100 ", "Pro 100"], ["pro_200", "Pro 200"], ["PRO-500", "Pro 500"],
  ]) {
    assert.equal(formatPlan(value), expected, value);
    assert.equal(isProPlan(value), true, value);
    assert.equal(planTagClass(value), `rt-plan is-pro is-pro-${expected.slice(4)}`, value);
  }
});

test("其它套餐保持原有名称与徽标，未知值不会被推断成 Pro 档位", () => {
  for (const [value, expected, tone] of [
    ["free", "Free", "default"], [" PLUS ", "Plus", "plus"],
    ["team", "Team", "team"], ["business", "Business", "team"],
    ["enterprise", "Enterprise", "team"], ["edu", "Edu", "default"],
    [undefined, "", "default"], ["", "", "default"], ["  ", "", "default"],
    ["business_prolite", "business_prolite", "default"],
    ["pro500_extra", "pro500_extra", "default"], ["pro50", "pro50", "default"],
    ["pro5x", "pro5x", "default"], ["pro20x", "pro20x", "default"],
    [" FuturePlan ", "FuturePlan", "default"],
    ["constructor", "constructor", "default"], ["__proto__", "__proto__", "default"],
  ]) {
    assert.equal(formatPlan(value), expected, value);
    assert.equal(isProPlan(value), false, value);
    assert.equal(planTagClass(value), `rt-plan is-${tone}`, value);
  }
});

test("账号记录里的套餐随登录信息刷新，而不是只在添加账号时解析一次", () => {
  // 解析逻辑集中在一处，登录、令牌刷新与 Codex 同步都走它。
  assert.match(store, /pub\(crate\) fn plan_type_from_auth\(auth: &Value\)/);
  assert.match(store, /let plan_type = plan_type_from_auth\(&auth\);/);
  const applyTokenResponse = store.match(
    /fn apply_token_response\([\s\S]*?\n\}/,
  )?.[0];
  assert.ok(applyTokenResponse, "应存在令牌响应应用函数");
  assert.match(applyTokenResponse, /record\.set_plan_type\(plan_type\.as_deref\(\)\)/);
  const syncDefault = store.match(/pub fn sync_default_from_codex_home\([\s\S]*?\n    \}/)?.[0];
  assert.ok(syncDefault, "应存在默认账号同步函数");
  assert.match(syncDefault, /let plan_type = plan_type_from_auth\(&auth\);/);
  assert.match(syncDefault, /record\.set_plan_type\(plan_type\.as_deref\(\)\)/);
});

test("额度接口返回的实时套餐回写到账号记录", () => {
  assert.match(store, /pub fn set_plan_type\(&mut self, plan_type: Option<&str>\) -> bool/);
  assert.match(store, /pub fn update_plan_type\(&self, id: &str, plan_type: Option<&str>\)/);
  // 凭据条件更新时套餐一起写入，否则刷新后的新套餐会被磁盘旧值盖回去。
  assert.match(store, /current\.plan_type = updated\.plan_type\.clone\(\);/);
  const query = commands.slice(
    commands.indexOf("async fn query_stored_official_account_usage"),
  );
  assert.match(query, /snapshot\.get\("planType"\)/);
  assert.match(query, /update_plan_type\(&plan_id, Some\(&plan_type\)\)/);
  // 只有自己打开的线路菜单会写回套餐：页头的定时读取不碰账号记录。
  assert.match(query, /if write_back_plan\s*&& snapshot\.get\("status"\)/);
  const entry = commands.slice(
    commands.indexOf("async fn query_official_account_usage"),
    commands.indexOf("async fn header_official_account_id"),
  );
  assert.match(entry, /query_stored_official_account_usage\(state, force_refresh, account_id, true\)/);
  assert.match(entry, /query_stored_official_account_usage\(state, force_refresh, account_id, false\)/);
});

test("线路行优先显示额度接口的当前套餐，读不到时回退到账号记录", () => {
  const profile = officialRoute();
  const rowFor = (usage) => buildRouteRows({
    config: config([profile]),
    profiles: [profile],
    accounts: [account({ planType: "plus" })],
    usages: { "account-a": usage },
    failover: { mode: "off", groups: {}, disabledAccountIds: [] },
    stats: null,
    officialCatalog: [],
    officialDisplayNames: new Map(),
    maskSensitive: false,
  })[0];
  const plan = (usage) => [rowFor(usage).planLabel, rowFor(usage).planClass];
  // 账号记录里的套餐是添加时的快照；升级后的套餐以额度接口为准。
  assert.deepEqual(plan({ status: "ok", planType: "promax" }), ["Pro 500", "rt-plan is-pro is-pro-500"]);
  assert.deepEqual(plan({ status: "ok", planType: "team" }), ["Team", "rt-plan is-team"]);
  // 额度还没读到、读取失败或接口没带套餐时用账号记录。
  for (const usage of [undefined, null, { status: "ok" }, { status: "error", planType: "pro", message: "超时" }]) {
    assert.deepEqual(plan(usage), ["Plus", "rt-plan is-plus"]);
  }
});
