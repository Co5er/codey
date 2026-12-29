import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const patchSource = await readFile(
  new URL("../backend/src/renderer_asset_patch.js", import.meta.url),
  "utf8",
);
const assetUrl = "app://-/assets/async/76344.88a5c21495.js";
const quotaFixture = [
  "function render(model,host,quotaReason){",
  "let nK=host,ty=false,nQ=quotaReason,extension=null;",
  "const{activeMode:n8,modelSettings:n9}={activeMode:{settings:{model}},modelSettings:null};",
  "let{agentMode:ov}={agentMode:\"default\"};",
  "const submission={activeCollaborationMode:n8,agentMode:ov,resolvedHostId:nK,useAsbDirect:false};",
  "let rn=ty||extension?.pending,oF=ty&&\"caller-disabled\",rb=extension?.disabledReason,oW=ty&&\"read-only-ssh-chat\";",
  "let e2=[oF,rb,oW,nQ].filter(Boolean);let oJ=e2.join(\",\");",
  "const view={submitDisabledReasons:oJ,onSubmitLocal:null};",
  "return view.submitDisabledReasons;",
  "}",
  "// CodexComposerAdapter",
  "",
].join("\n");

function loadPatch() {
  const maps = [];
  const logs = [];
  class TrackingMap extends Map {
    constructor(...args) {
      super(...args);
      maps.push(this);
    }
  }
  const context = vm.createContext({
    URL,
    Map: TrackingMap,
    __codeyPatchLog: (record) => logs.push(JSON.parse(record)),
    console: { error() {} },
  });
  vm.runInContext(patchSource, context);
  return {
    logs,
    maps,
    patch(source) {
      return context.__codeyRendererPatchEntry(assetUrl, source) ?? source;
    },
  };
}

test("large rewritten assets are not retained in the patch script maps", () => {
  const harness = loadPatch();
  const bodyKiB = 96;
  const filler = "x".repeat(bodyKiB * 1024);
  const results = [];
  for (let version = 0; version < 4; version += 1) {
    const source = `${quotaFixture}const version=${version};const filler=${JSON.stringify(filler)};`;
    const patched = harness.patch(source);
    assert.notEqual(patched, source);
    assert.match(patched, /\/\*codey-local-quota-gate\*\//);
    results.push(patched);
  }

  assert.equal(harness.patch(results[0]), results[0]);
  assert.ok(harness.maps.length > 0);
  for (const map of harness.maps) {
    for (const value of map.values()) {
      assert.ok(
        typeof value !== "string" || value.length < 4096,
        "asset bodies must not be retained in a patch script map",
      );
    }
  }
  assert.deepEqual(harness.logs, []);
});

test("failed gate deduplication is isolated by source and repeated patches stay identical", () => {
  const harness = loadPatch();
  const incompatible = "supportsIndependentSpeedModes ultrafast_mode \"default-service-tier\"";
  assert.equal(harness.patch(incompatible), incompatible);
  assert.equal(harness.patch(incompatible), incompatible);
  assert.deepEqual(
    harness.logs.map(({ operation }) => operation),
    ["renderer_patch:service tier access"],
  );

  const changedSource = `${incompatible}\nconst changed=!0;`;
  assert.equal(harness.patch(changedSource), changedSource);
  assert.deepEqual(
    harness.logs.map(({ operation }) => operation),
    [
      "renderer_patch:service tier access",
      "renderer_patch:service tier access",
    ],
  );

  const first = harness.patch(quotaFixture);
  const second = harness.patch(quotaFixture);
  assert.equal(first, second);
  assert.match(first, /\/\*codey-local-quota-gate\*\//);
  assert.equal(harness.logs.length, 2);
});

test("a missing retry gate rolls back both matching Git live-query handlers", () => {
  const harness = loadPatch();
  const source = [
    'o.request({method:"subscribe-live-query"});',
    'o.subscribe("git-live-query-updated",t=>{let n=c.get(t.subscriptionId);if(null!=n&&n.metadata.query.method===t.method&&!(t.generation<n.generation)){n.phase=t.phase}});',
    'o.subscribe("git-live-query-failed",e=>{let t=c.get(e.subscriptionId);if(null==t||e.generation<t.generation)return;t.generation=e.generation,"complete"!==t.phase&&(t.phase="failed");let{query:n}=t;if(n.invalidate(),!n.isActive()||n.isStatic())return;let r=n.fetch();return r});',
  ].join("");
  assert.equal(harness.patch(source), source);
  assert.equal(harness.patch(source), source);
  assert.deepEqual(harness.logs.map(({ operation }) => operation), [
    "renderer_patch:git live query retry backoff",
  ]);
});

test("CDP distinguishes deduplicated failures from clean patches without hashing clean assets", async () => {
  const service = await readFile(new URL("../backend/src/renderer_asset_patch.rs", import.meta.url), "utf8");
  const [, call] = service.match(/const PATCH_CALL_FUNCTION: &str = r#"([\s\S]*?)"#;/);
  let multiplications = 0;
  const math = Object.create(Math);
  math.imul = (a, b) => { multiplications++; return Math.imul(a, b); };
  const previous = () => assert.fail("CDP should collect patch errors in the response");
  const context = vm.createContext({ URL, Math: math, __codeyPatchLog: previous, console: { error() {} } });
  const evaluate = vm.runInContext(`${patchSource}\n(${call})`, context);
  const clean = evaluate(assetUrl, quotaFixture);
  assert.equal(clean.installed, true);
  assert.equal(clean.cachedFailures, 0);
  assert.equal(clean.logs.length, 0);
  assert.equal(multiplications, 0);
  const broken = quotaFixture + '// supportsIndependentSpeedModes ultrafast_mode "default-service-tier"';
  const first = evaluate(assetUrl, broken);
  assert.equal(first.logs.length, 1);
  assert.equal(first.cachedFailures, 0);
  assert.ok(multiplications > 0);
  const repeated = evaluate(assetUrl, broken);
  assert.equal(first.patched, null);
  assert.equal(repeated.patched, null);
  assert.equal(repeated.patched, first.patched);
  assert.equal(repeated.logs.length, 0);
  assert.equal(repeated.cachedFailures, 1);
  assert.equal(context.__codeyPatchLog, previous);
  const repaired = evaluate(assetUrl, quotaFixture);
  assert.equal(repaired.cachedFailures, 0);
  assert.equal(repaired.patched, clean.patched);
});
