import assert from "node:assert/strict";
import test from "node:test";

import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";

const usage = await loadTypeScriptModule(new URL("../src/officialAccountWindowUsage.ts", import.meta.url));

const NOW = Date.UTC(2026, 10, 23, 8);
const group = (overrides = {}) => ({
  model: "gpt-6.2-astra",
  serviceTier: null,
  requestedServiceTier: null,
  longContext: false,
  publicApi: true,
  calls: 1,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  missingUsage: 0,
  ...overrides,
});
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("按官方标准价计算输入、缓存读取、缓存写入与输出", () => {
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, outputTokens: 1_000_000 }), NOW), 8 + 40);
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, cachedInputTokens: 500_000 }), NOW), 4 + 0.2);
  close(usage.groupCostUsd(group({ inputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000 }), NOW), 10);
  // 缓存读取与写入不能超过输入，畸形记录不会凭空增加费用。
  close(usage.groupCostUsd(group({ inputTokens: 100, cachedInputTokens: 999 }), NOW), 100 * 0.4 / 1_000_000);
  close(usage.groupCostUsd(group({ model: "gpt-6.1-terra", inputTokens: 2_000_000, outputTokens: 1_000_000 }), NOW), 2 + 5);
});

test("超过 272K 的请求整次使用长上下文价格", () => {
  close(usage.groupCostUsd(group({ model: "gpt-6-astra", longContext: true, inputTokens: 1_000_000 }), NOW), 20);
  close(usage.groupCostUsd(group({ model: "gpt-6-astra", longContext: true, outputTokens: 1_000_000 }), NOW), 75);
  // 档位未公布长上下文价时不计价；模型本身不区分上下文时沿用统一价格。
  assert.equal(usage.groupCostUsd(group({
    model: "gpt-5.5", publicApi: false, requestedServiceTier: "priority", longContext: true, inputTokens: 1,
  }), NOW), null);
  close(usage.groupCostUsd(group({ model: "gpt-5.4-mini", longContext: true, inputTokens: 1_000_000 }), NOW), 0.75);
});

test("公开 API 以响应档位为准，ChatGPT 后端以请求档位为准", () => {
  // 官方直连发送前删除了 priority，响应回显的 default 就是实际档位。
  assert.equal(usage.billingTier(group({ publicApi: true, requestedServiceTier: "priority", serviceTier: "default" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "priority" })), "fast");
  // ChatGPT 后端对 Fast 请求仍回显 default。
  assert.equal(usage.billingTier(group({ publicApi: false, requestedServiceTier: "priority", serviceTier: "default" })), "fast");
  assert.equal(usage.billingTier(group({ publicApi: false, serviceTier: "flex" })), "flex");
  assert.equal(usage.billingTier(group({ publicApi: false, requestedServiceTier: " AUTO ", serviceTier: "priority" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: false })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "" })), "standard");
  assert.equal(usage.billingTier(group({ publicApi: true, serviceTier: "mystery" })), null);
  close(usage.groupCostUsd(group({
    publicApi: false, requestedServiceTier: "priority", serviceTier: "default", outputTokens: 1_000_000,
  }), NOW), 80);
  assert.equal(usage.groupCostUsd(group({ publicApi: true, serviceTier: "mystery", inputTokens: 1 }), NOW), null);
});

test("计价模型去掉线路前缀与日期后缀，未知模型不计价，自动审核免费", () => {
  assert.equal(usage.normalizePriceModel(" codey-official-account-a1/GPT-6.2-Astra "), "gpt-6.2-astra");
  assert.equal(usage.normalizePriceModel("gpt-5.4-2026-03-05"), "gpt-5.4");
  close(usage.groupCostUsd(group({ model: "codey-official-account-a1/gpt-6.2-astra", outputTokens: 1_000_000 }), NOW), 40);
  assert.equal(usage.groupCostUsd(group({ model: "gpt-image-2", inputTokens: 1 }), NOW), null);
  assert.equal(usage.groupCostUsd(group({ model: "codex-auto-review", inputTokens: 1_000_000 }), NOW), 0);
});

test("GPT-6.2 的 Ultrafast 在 2027-03-01 太平洋时间起改为 6 倍", () => {
  const ultrafast = group({ publicApi: false, requestedServiceTier: "ultrafast", outputTokens: 1_000_000 });
  close(usage.groupCostUsd(ultrafast, Date.UTC(2027, 2, 1, 7, 59)), 120);
  close(usage.groupCostUsd(ultrafast, Date.UTC(2027, 2, 1, 8)), 240);
  close(usage.groupCostUsd({ ...ultrafast, model: "gpt-6-astra" }, Date.UTC(2027, 5, 1)), 300);
  assert.equal(usage.groupCostUsd({ ...ultrafast, model: "gpt-6.1-terra" }, NOW), null);
});

test("窗口汇总累计 token 与费用，只把有用量的未知价格记为未计价", () => {
  const summary = usage.summarizeWindowUsage([
    group({ calls: 3, inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000, cachedInputTokens: 900_000 }),
    group({ model: "unknown-model", calls: 2, inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
    group({ model: "unknown-model", calls: 4, missingUsage: 4 }),
  ], NOW);
  assert.equal(summary.calls, 9);
  assert.equal(summary.tokens, 1_100_012);
  close(summary.costUsd, (100_000 * 8 + 900_000 * 0.4 + 100_000 * 40) / 1_000_000);
  assert.equal(summary.unpricedCalls, 2);
  assert.equal(summary.missingUsageCalls, 4);
  assert.deepEqual(usage.summarizeWindowUsage([], NOW), usage.emptyWindowUsage());
});

test("查询范围从重置时间往前推一个窗口长度，过期或缺少重置时间时不查询", () => {
  const resetsAt = Math.floor(NOW / 1000) + 2 * 3600;
  assert.deepEqual(usage.quotaWindowRange({ usedPercent: 28, windowMinutes: 300, resetsAt }, NOW), {
    fromUnixMs: resetsAt * 1000 - 300 * 60_000,
    toUnixMs: NOW,
  });
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 300 }, NOW), null);
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 300, resetsAt: Math.floor(NOW / 1000) }, NOW), null);
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 0, resetsAt }, NOW), null);
  // 重置时间超过一个窗口长度时窗口尚未开始，没有可统计的请求。
  assert.equal(usage.quotaWindowRange({ usedPercent: 0, windowMinutes: 60, resetsAt: Math.floor(NOW / 1000) + 7200 }, NOW), "empty");
  assert.equal(usage.windowUsageKey("account-a", 10080), "account-a|10080");
});

test("请求日志关闭、采样或丢弃时提示统计可能偏低", () => {
  assert.equal(usage.recordingIncomplete(undefined), false);
  assert.equal(usage.recordingIncomplete({ enabled: true, active: true, sampleRatePerMillion: 1_000_000, droppedFull: 0 }), false);
  assert.equal(usage.recordingIncomplete({ enabled: true, active: false }), true);
  assert.equal(usage.recordingIncomplete({ active: true, sampleRatePerMillion: 500_000 }), true);
  assert.equal(usage.recordingIncomplete({ active: true, writeFailures: 1 }), true);
});

test("金额与 token 的展示格式", () => {
  assert.equal(usage.formatUsd(0), "$0.00");
  assert.equal(usage.formatUsd(0.004), "<$0.01");
  assert.equal(usage.formatUsd(21.137), "$21.14");
  const summary = { calls: 5, tokens: 18_410_000, costUsd: 1.57, unpricedCalls: 0, missingUsageCalls: 0 };
  assert.equal(usage.formatWindowTokens(summary, false), "18.4M");
  assert.equal(usage.formatWindowCost(summary, false), "$1.57");
  assert.equal(usage.formatWindowCost({ ...summary, unpricedCalls: 1 }, false), "≥$1.57");
  assert.equal(usage.formatWindowTokens(summary, true), "≥18.4M");
  const title = usage.windowUsageTitle({ ...summary, unpricedCalls: 1, missingUsageCalls: 2 }, true);
  assert.match(title, /5 次请求，共 18,410,000 token/);
  assert.match(title, /仅供参考，不等于订阅额度的实际消耗/);
  assert.match(title, /1 次请求的模型或档位没有已核对价格/);
  assert.match(title, /2 次请求未记录用量/);
  assert.match(title, /数字可能偏低/);
});
