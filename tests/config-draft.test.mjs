import assert from "node:assert/strict";
import test from "node:test";
import { loadTypeScriptModule } from "./helpers/load-typescript-module.mjs";
import { createModuleGraph } from "./helpers/jsx-tree.mjs";

const { configsHaveSameDraftValues, reconcileConfigDraft } = await loadTypeScriptModule(new URL("../src/configDraft.ts", import.meta.url));

const baseline = () => ({
  settingsRevision: 1,
  streamMaxRetries: 2,
  routeRequestLog: { enabled: false, batchSize: 20 },
  activeProfileId: "official",
  profiles: [{ id: "official", officialAccount: true }, { id: "custom", name: "old" }],
});

test("account refresh preserves the current draft and updates its saved baseline revision", () => {
  const base = baseline();
  const draft = structuredClone(base);
  draft.streamMaxRetries = 9;
  draft.routeRequestLog.enabled = true;
  draft.profiles[1].name = "edited";
  const incoming = baseline();
  incoming.settingsRevision = 2;
  incoming.routeRequestLog.batchSize = 40;
  incoming.profiles = incoming.profiles.slice(1);
  incoming.activeProfileId = "custom";
  const result = reconcileConfigDraft(base, draft, incoming);
  assert.equal(result.config.streamMaxRetries, 9);
  assert.deepEqual(result.config.routeRequestLog, { enabled: true, batchSize: 40 });
  assert.deepEqual(result.config.profiles, [{ id: "custom", name: "edited" }]);
  assert.equal(result.config.settingsRevision, 2);
  assert.equal(result.config.activeProfileId, "custom");
  assert.equal(result.dirty, true);
  assert.equal(incoming.profiles[0].name, "old");
});

test("an Olem source draft keeps its verified version and hash together during refresh", () => {
  const local = { path: "/a/olem", version: "0.1.16", sha256: "old" };
  const base = { ...baseline(), olemEnabled: true, olemLocal: local };
  const draft = { ...base, olemLocal: { ...local, path: "/b/olem" } };
  const incoming = { ...base, settingsRevision: 2, olemEnabled: false,
    olemLocal: { ...local, version: "0.1.17", sha256: "updated" } };
  const result = reconcileConfigDraft(base, draft, incoming);
  assert.deepEqual(result.config.olemLocal, draft.olemLocal);
  assert.equal(result.config.olemEnabled, true);
  assert.equal(result.dirty, true);
  assert.deepEqual(reconcileConfigDraft(base, base, incoming).config, incoming);
});

test("unchanged drafts accept refreshes without becoming dirty and stale revisions are ignored", () => {
  const base = baseline();
  const incoming = { ...baseline(), settingsRevision: 2, streamMaxRetries: 4 };
  assert.deepEqual(reconcileConfigDraft(base, structuredClone(base), incoming), { config: incoming, dirty: false });
  assert.equal(reconcileConfigDraft(incoming, incoming, base), null);
});

test("locally added and removed custom routes survive account updates", () => {
  const base = baseline();
  const draft = { ...base, profiles: [base.profiles[0], { id: "new", name: "draft" }] };
  const incoming = { ...baseline(), settingsRevision: 2 };
  const result = reconcileConfigDraft(base, draft, incoming);
  assert.deepEqual(result.config.profiles.map((profile) => profile.id), ["official", "new"]);
  assert.equal(result.dirty, true);
});

test("draft comparison ignores revision and object key order but keeps route values significant", () => {
  const left = baseline();
  const right = structuredClone(left);
  right.settingsRevision = 9;
  right.routeRequestLog = {
    batchSize: right.routeRequestLog.batchSize,
    enabled: right.routeRequestLog.enabled,
  };
  assert.equal(configsHaveSameDraftValues(left, right), true);

  right.profiles = [{ id: "custom", name: "changed" }, right.profiles[0]];
  assert.equal(configsHaveSameDraftValues(left, right), false);
});

test("saved revision changes do not make an acknowledged submitted draft dirty", () => {
  const submitted = baseline();
  const incoming = structuredClone(submitted);
  incoming.settingsRevision = 2;
  const result = reconcileConfigDraft(submitted, submitted, incoming);
  assert.equal(result.dirty, false);
  assert.equal(result.config.settingsRevision, 2);
});

test("router-only draft detection compares all values structurally without serialization", (t) => {
  const graph = createModuleGraph(new URL("../src/useDraftConfig.ts", import.meta.url));
  graph.react.useRef = initial => graph.react.useState(() => ({ current: initial }))[0];
  const render = () => { graph.restart(); return graph.exports.useDraftConfig(); };
  const base = { ...baseline(), localRouterEnabled: true, modelContextByProvider: { local: { b: 2, a: 1 } } };
  const reordered = {
    modelContextByProvider: { local: { a: 1, b: 2 } },
    ...structuredClone(baseline()),
    routeRequestLog: { batchSize: 20, enabled: false },
    localRouterEnabled: false,
    settingsRevision: 7,
  };
  render().setPersistedConfig(base);
  const stringify = t.mock.method(JSON, "stringify");
  for (const [draft, onlyToggle, dirty] of [
    [base, false, false],
    [{ ...reordered, localRouterEnabled: true }, false, false],
    [{ ...base, localRouterEnabled: false }, true, true],
    [reordered, true, true],
    [{ ...reordered, streamMaxRetries: 4 }, false, true],
    [{ ...reordered, modelContextByProvider: { local: { a: 2, b: 1 } } }, false, true],
    [{ ...reordered, profiles: reordered.profiles.toReversed() }, false, true],
    [{ ...reordered, modelAliasHistory: {} }, false, true],
    [Object.fromEntries(Object.entries(reordered).filter(([key]) => key !== "routeRequestLog")), false, true],
  ]) {
    render().editConfig(draft);
    const current = render();
    assert.equal(current.dirty, dirty);
    assert.equal(current.isOnlyNativeRouterToggle(draft), onlyToggle);
    assert.equal(current.pendingNativeRouterToggle, onlyToggle);
    assert.equal(current.canSyncCurrentProvider, !dirty || onlyToggle);
  }
  render().setPersistedConfig(reordered);
  render().editConfig(base);
  assert.equal(render().isOnlyNativeRouterToggle(base), true);
  assert.equal(render().pendingNativeRouterToggle, false);
  assert.equal(stringify.mock.callCount(), 0);
});
