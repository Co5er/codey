import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

// Only these numeric fields may leave the diagnostic log. In particular, lastError,
// readiness, URLs and any unrecognised detail keys never appear in the report.
const events = {
  "launcher.prelaunch_timings": ["prelaunch", ["resolveAppPathMs", "restorePreparationMs", "prepareRoutesMs",
    "modelSyncMs", "defaultRouteImportMs", "modelCatalogSyncMs", "totalMs"]],
  "launcher.startup_timings": ["startup", ["startupPreparationMs", "validateRouterProviderMs",
    "storageCatalogAndRouterMs", "providerStateMs", "startupPatchesMs", "spawnAndInjectMs",
    "storage.appResolvedMs", "storage.stopCodexDoneMs", "storage.sessionMaintenanceDoneMs",
    "storage.modelCatalogDoneMs", "storage.petSlimDoneMs", "storage.guardsDoneMs", "totalMs"]],
  "launcher.spawn_inject_timings": ["spawnInject", ["codexSpawnAndCompatibilityMs", "rendererInjectionMs", "totalMs"]],
  "cdp.injection_retry_summary": ["injection", ["waitTargetMs", "attachMs", "evalMs", "probeMs", "retryOverheadMs", "failureExpenseMs", "totalMs"]],
};
const outcomes = new Set(["injected", "acceptedUnverified", "noRetryBudget", "deadlineExceeded"]);
const milliseconds = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const pct = (n) => sorted[Math.ceil(sorted.length * n / 100) - 1];
  return { count: sorted.length, p50: pct(50), p90: pct(90), p95: pct(95), p99: pct(99), max: sorted.at(-1) };
}

export async function startupReport({ log, limit = 30, outlierMs = 1000 }) {
  const launches = [];
  const active = new Map();
  let status = "missing";
  for (const path of [`${log}.2`, `${log}.1`, log]) {
    let file;
    try { file = await open(path, "r"); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (status === "missing") status = "empty";
    const lines = createInterface({ input: file.createReadStream({ encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { continue; } // e.g. a truncated final write
      if (!Object.hasOwn(events, record?.event) || !record.detail) continue;
      const [stage, keys] = events[record.event];
      const detail = record.detail;
      if (stage === "injection" && detail.source !== undefined && detail.source !== "startup") continue;
      const fields = Object.fromEntries(keys.filter((key) => milliseconds(detail[key])).map((key) => [key, detail[key]]));
      if (!Object.keys(fields).length) continue;
      const pid = Number.isSafeInteger(record.pid) ? record.pid : null;
      let launch = active.get(pid);
      if (!launch || stage === "prelaunch") {
        launch = { pid, timestampMs: milliseconds(record.timestamp_ms) ? record.timestamp_ms : null };
        active.set(pid, launch);
        launches.push(launch);
        // Keep in-flight PID associations even when a newer launch displaces this
        // one from the output window; its late completion is not a new launch.
        if (launches.length > limit) launches.shift();
      }
      if (stage === "injection" && launch.injection) {
        for (const [key, value] of Object.entries(fields)) launch.injection[key] = (launch.injection[key] ?? 0) + value;
      } else {
        launch[stage] = fields;
      }
      if (stage === "injection" && outcomes.has(detail.outcome)) launch.outcome = detail.outcome;
      if (stage === "startup") active.delete(pid);
      status = "ok";
    }
  }
  const samples = new Map();
  const outliers = [];
  for (const [index, launch] of launches.entries()) {
    const triggers = [];
    const add = (key, value) => {
      if (!samples.has(key)) samples.set(key, []);
      samples.get(key).push(value);
    };
    for (const [stage] of Object.values(events)) {
      for (const [key, value] of Object.entries(launch[stage] ?? {})) {
        const name = `${stage}.${key}`;
        add(name, value);
        if (stage === "prelaunch" && value >= outlierMs) triggers.push(name);
      }
    }
    // Sum of the two measured stages, excluding the gap between them.
    const measuredTotalMs = launch.prelaunch?.totalMs != null && launch.startup?.totalMs != null
      ? launch.prelaunch.totalMs + launch.startup.totalMs : null;
    if (measuredTotalMs !== null) add("measuredTotalMs", measuredTotalMs);
    if (triggers.length) outliers.push({
      sample: index + 1, timestampMs: launch.timestampMs, triggers, measuredTotalMs, outcome: launch.outcome ?? null,
      prelaunch: launch.prelaunch, startup: launch.startup ?? null, spawnInject: launch.spawnInject ?? null,
      injection: launch.injection ?? null,
      prelaunchMs: launch.prelaunch?.totalMs ?? null, startupMs: launch.startup?.totalMs ?? null,
      modelSyncMs: launch.prelaunch?.modelSyncMs ?? null,
      defaultRouteImportMs: launch.prelaunch?.defaultRouteImportMs ?? null,
      modelCatalogSyncMs: launch.prelaunch?.modelCatalogSyncMs ?? null,
      prepareRoutesMs: launch.prelaunch?.prepareRoutesMs ?? null,
    });
  }
  return { status, limit, outlierMs, launches: launches.length,
    stages: Object.fromEntries([...samples].map(([key, values]) => [key, distribution(values)])), outliers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      log: { type: "string" }, limit: { type: "string", default: "30" }, "outlier-ms": { type: "string", default: "1000" },
    } });
    const limit = Number(values.limit);
    const outlierMs = Number(values["outlier-ms"]);
    if (!Number.isSafeInteger(limit) || limit < 1 || !values["outlier-ms"].trim() || !milliseconds(outlierMs)) throw new Error();
    const log = values.log ?? join(process.env.CODEY_APP_STATE_DIR || join(homedir(), ".codex-session-delete"), "codey.log");
    console.log(JSON.stringify(await startupReport({ log, limit, outlierMs }), null, 2));
  } catch {
    console.error(JSON.stringify({ error: "invalid_arguments_or_unreadable_log", usage: "startup-report [--log PATH] [--limit N] [--outlier-ms MS]" }));
    process.exitCode = 1;
  }
}
