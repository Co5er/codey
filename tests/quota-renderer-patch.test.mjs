import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const patchSource = await readFile(new URL("../backend/src/renderer_asset_patch.js", import.meta.url), "utf8");
const url = "app://-/assets/async/76344.88a5c21495.js";
const marker = "/*codey-local-quota-gate*/";
const shellSource = await readFile(new URL("./fixtures/codex-26.1021-banner-shell.js.txt", import.meta.url), "utf8");
const shellMarker = "/*codey-local-quota-banner-props*/";
const shellUrl = "app://-/assets/composer-content-c7bc546f156e.js";

// 两个输入框都在模型切换状态之后计算发送限制，最后一项是共享的额度原因。
const composerFixture = `function createRender(){
const e7=Array(200).fill(Symbol.for("react.memo_cache_sentinel"));
return function render(model,host,quotaReason,otherDisabled=false){
let nK=host,ty=otherDisabled,nG=false,nH=false,ok=false,nz=false,nN=false,nE=false,n1=false,oc=false,on=false,og=null;
let nQ=quotaReason,pending=false,extension=null;
const{activeMode:n8,modelSettings:n9}={activeMode:{settings:{model}},modelSettings:null};
let{agentMode:ov}={agentMode:"default"};
const submission={activeCollaborationMode:n8,agentMode:ov,resolvedHostId:nK,useAsbDirect:false};
let e2;
let rn=pending||extension?.pending,oF=ty&&"caller-disabled",rb=extension?.disabledReason,oW=nG&&"read-only-ssh-chat",oV=nH&&"provider-blocked",oK=ok&&"model-selection-unavailable",oG=nz&&"environment-busy",oH=nN&&nE&&"draft-tabs-restoring",oz=n1&&"policy-violation",oX=oc&&on&&"collaboration-mode-loading",oQ=og?.isLoading&&"service-tier-loading";e7[169]!==rb||e7[170]!==oF||e7[171]!==oW||e7[172]!==oV||e7[173]!==oK||e7[174]!==oG||e7[175]!==oH||e7[176]!==oz||e7[177]!==oX||e7[178]!==oQ||e7[179]!==nQ?(e2=[oF,rb,oW,oV,oK,oG,oH,oz,oX,oQ,nQ].filter(Boolean),e7[169]=rb,e7[170]=oF,e7[171]=oW,e7[172]=oV,e7[173]=oK,e7[174]=oG,e7[175]=oH,e7[176]=oz,e7[177]=oX,e7[178]=oQ,e7[179]=nQ,e7[180]=e2):e2=e7[180];let oJ=e2.join(",");
const view={submitDisabledReasons:oJ,onSubmitLocal:null};
return view.submitDisabledReasons;
};
}
// CodexComposerAdapter
`;

const legacyComposerFixture = `function render(model,host,quotaBlocked,otherDisabled){
const zt={settings:{model}},bt=host,XP=quotaBlocked,X=value=>value;
const dn={},Ib=()=>({}),G=null,Ht=false,Tv=()=>null;
let{agentMode:fn,permissionProfileId:pn,shouldSendPermissionOverrides:mn}=Ib(dn),hn=X(null),gn=G!=null&&(Ht||(zt.settings.model===\`gpt-reserve\`?hn!==G.model:zt.settings.model!==G.model)),_n=Tv(),vn=X(bt===\`local\`&&XP),yn=null;
const submission={activeCollaborationMode:zt,agentMode:fn,resolvedHostId:bt,useAsbDirect:false};
let Zn=otherDisabled||gn||vn,Qn;
const view={submitDisabled:Zn,onSubmitLocal:null};
return view.submitDisabled;
}
// codexComposerAdapter.CodexComposerAdapter.interruptThreadError
`;

// Codex 26.1029 numeric chunk: the model identity moved behind A.qz,
// the local quota hook uses a double-quoted host check, and submitDisabled ends
// with a semicolon. The remaining disabled conditions stay in their real place.
const legacyNumericFixture = `function render(model,host,quotaBlocked,otherDisabled,hardBlocked=false){
const n1={settings:{model}},nB=host,R={U:quotaBlocked},i={Ul:value=>value,_U:()=>hardBlocked},ei={r9:()=>0},A={qz:"reserve-model"},tq={model};
const nO=(0,i._U)(A.F9,nB),tm=otherDisabled;
let{agentMode:os}={},ou=n1.settings.model!==tq.model&&(n1.settings.model===A.qz?n1.settings.model!==tq.model:n1.settings.model!==tq.model),om=(0,ei.r9)(),op=(0,i.Ul)("local"===nB&&R.U),nN=false,nA=false,nP=false,nK=false,ot=true,n3=false,or=null;
const submission={activeCollaborationMode:n1,agentMode:os,resolvedHostId:nB,useAsbDirect:false};
let oT=void 0!==tm&&tm||ou||nN||nA&&nP||nK||ot&&n3||or?.isLoading===!0||nO||op;
const view={submitDisabled:oT,onSubmitLocal:null};
return view.submitDisabled;
}
// codexComposerAdapter.CodexComposerAdapter.interruptThreadError
`;

function harness(helper) {
  const failures = [];
  const context = vm.createContext({
    URL,
    __codeyQuotaUnlock: helper,
    __codeyPatchLog: (record) => failures.push(JSON.parse(record)),
    console: { error() {} },
  });
  vm.runInContext(patchSource, context);
  return {
    context,
    failures,
    patch: (source, assetUrl = url) => context.__codeyRendererPatchEntry(assetUrl, source) ?? source,
  };
}

test("only confirmed local third-party quota clears usage-limit and reserve-limit reasons", () => {
  const helper = { allowsLocalSend: ({ hostId, model }) => hostId === "local" && model === "third-party" };
  const h = harness(helper);
  const patched = h.patch(composerFixture);
  assert.equal(patched.split(marker).length - 1, 1);
  assert.equal(h.patch(patched), patched);
  assert.deepEqual(h.failures, []);

  vm.runInContext(patched, h.context);
  const render = h.context.createRender();
  assert.equal(h.context.__codeyComposerQuotaReady, undefined);
  assert.equal(render("gpt-official", "local", ""), "");
  assert.equal(h.context.__codeyComposerQuotaReady, true);
  assert.equal(render("third-party", "local", "usage-limit", false), "");
  assert.equal(render("third-party", "local", "reserve-limit", false), "");
  assert.equal(render("third-party", "local", "reserve-limit,usage-limit", false), "");
  assert.equal(render("third-party", "local", "usage-limit", true), "caller-disabled");
  assert.equal(render("gpt-official", "local", "usage-limit", false), "usage-limit");
  assert.equal(render("gpt-official", "local", "reserve-limit", false), "reserve-limit");
  assert.equal(render("gpt-official", "local", "reserve-limit,usage-limit", false), "reserve-limit,usage-limit");
  assert.equal(render("unknown", "local", "usage-limit", false), "usage-limit");
  assert.equal(render("third-party", "remote", "reserve-limit", false), "reserve-limit");
  assert.equal(render("gpt-official", "local", "", false), "");
  // React Compiler 缓存槽随模型切换自然失效，不复用上一次模型的放行判断。
  assert.equal(render("third-party", "local", "usage-limit", false), "");
  assert.equal(render("gpt-official", "local", "usage-limit", false), "usage-limit");
  helper.allowsLocalSend = () => false;
  assert.equal(render("third-party", "local", "usage-limit", false), "usage-limit");
});

test("switching to a routed official account clears only the desktop login quota gate", async () => {
  const h = harness();
  h.context.window = h.context;
  h.context.__codeyModelWhitelistPatch = {
    isThirdPartyModel: () => false,
    isRoutedOfficialAccountModel: ({ model }) => model === "account-b/model",
  };
  vm.runInContext(await readFile(new URL("../public/quota-unlock.js", import.meta.url), "utf8"), h.context);
  vm.runInContext(h.patch(composerFixture), h.context);
  const render = h.context.createRender();
  assert.equal(render("native-account-a", "local", "usage-limit", false), "usage-limit");
  assert.equal(render("account-b/model", "local", "usage-limit", false), "");
  assert.equal(render("account-b/model", "local", "usage-limit", true), "caller-disabled");
  assert.equal(render("account-b/model", "remote", "usage-limit", true), "caller-disabled,usage-limit");
  assert.equal(render("native-account-a", "local", "usage-limit", false), "usage-limit");
  h.context.__codeyQuotaUnlock.disable();
  assert.equal(render("account-b/model", "local", "usage-limit", false), "usage-limit");
});

test("missing, throwing, and non-boolean helpers preserve the official quota reasons", () => {
  for (const helper of [undefined, {}, { allowsLocalSend() { throw Error("unavailable"); } }, { allowsLocalSend: () => "true" }]) {
    const h = harness(helper);
    vm.runInContext(h.patch(composerFixture), h.context);
    const render = h.context.createRender();
    assert.equal(render("third-party", "local", "reserve-limit,usage-limit", false), "reserve-limit,usage-limit");
  }
});

test("renamed minified variables still match the semantic anchors exactly once", () => {
  const renamed = composerFixture
    .replace(/\bn8\b/g, "selectedMode")
    .replace(/\bnK\b/g, "resolvedHost")
    .replace(/\bnQ\b/g, "quotaReasons")
    .replace(/\boJ\b/g, "joinedReasons");
  const h = harness({ allowsLocalSend: ({ hostId, model }) => hostId === "local" && model === "third-party" });
  const patched = h.patch(renamed, "app://-/assets/async/914060.1e5b8f6646.js");
  assert.equal(patched.split(marker).length - 1, 1);
  assert.equal(h.patch(patched, "app://-/assets/async/914060.1e5b8f6646.js"), patched);
  vm.runInContext(patched, h.context);
  const render = h.context.createRender();
  assert.equal(render("third-party", "local", "usage-limit", false), "");
  assert.equal(render("gpt-official", "local", "usage-limit", false), "usage-limit");
  assert.deepEqual(h.failures, []);
});

test("modern and legacy quota controllers in the same asset each receive their own patch", () => {
  for (const source of [usageBannerFixture + bannerFixture, bannerFixture + usageBannerFixture]) {
    const h = harness(independentRouteHelper);
    const asset = "app://-/assets/async/220331.ab050e1e0c.js";
    const patched = h.patch(source, asset);
    assert.equal(patched.split("/*codey-composer-usage-banner-skip*/").length - 1, 1);
    assert.equal(patched.split(bannerMarker).length - 1, 1);
    assert.equal(h.patch(patched, asset), patched);
    assert.deepEqual(h.failures, []);
  }
});

test("duplicate or drifted quota gates are left unchanged and reported", () => {
  for (const [source, count] of [
    [composerFixture + composerFixture, 2],
    [composerFixture.replace("caller-disabled", "caller-other"), 0],
    [composerFixture.replace("extension?.disabledReason", "other?.disabledReason"), 0],
    [composerFixture.replace(".filter(Boolean)", ".map(Boolean)"), 0],
  ]) {
    const h = harness({ allowsLocalSend: () => true });
    assert.equal(h.patch(source), source);
    assert.equal(h.failures.length, 1);
    assert.equal(h.failures[0].operation, "renderer_patch:local third-party composer quota");
    assert.equal(h.failures[0].context.matchCount, count);
  }
});

test("unrelated assets and non-Codex code are untouched", () => {
  const h = harness();
  assert.equal(h.patch(composerFixture, "app://-/assets/chatgpt-composer.js"), composerFixture);
  assert.equal(h.patch(composerFixture, "https://example.com/assets/async/76344.88a5c21495.js"), composerFixture);
  const unrelated = composerFixture.replace("CodexComposerAdapter", "unrelated");
  assert.equal(h.patch(unrelated), unrelated);
  assert.equal(h.failures.length, 0);
});

test("numeric renderer URLs require a bounded hashed chunk name", () => {
  const accepted = harness({ allowsLocalSend: () => true });
  assert.notEqual(accepted.patch(composerFixture, "app://-/assets/async/634303.855e57c3e7.js?cache=1"), composerFixture);
  assert.notEqual(accepted.patch(composerFixture, "app://-/assets/async/0513.ABCDEF01.js"), composerFixture);
  assert.notEqual(accepted.patch(composerFixture, "app://-/assets/634303.855e57c3e7.js"), composerFixture);
  assert.notEqual(accepted.patch(composerFixture, `app://-/assets/async/1234567890.${"a".repeat(32)}.js`), composerFixture);

  for (const rejectedUrl of [
    "app://-/assets/app-primary-855e57c3e7.js",
    "app://-/assets/codex-composer-adapter-8f303ad0f240.js",
    "app://-/assets/async/composer.855e57c3e7.js",
    "app://-/assets/async/12345678901.855e57c3e7.js",
    "app://-/assets/async/634303.js",
    "app://-/assets/async/634303.abcdefg1.js",
    `app://-/assets/async/634303.${"a".repeat(33)}.js`,
    "app://-/assets/async/634303.855e57c3e7.cjs",
    "app://-/assets/async/634303.855e57c3e7.mjs",
    "app://-/assets/async/634303.not-a-hash.js",
    "app://-/assets/async/634303.855e57c3e7.js.map",
    "app://-/assets/634303.js",
    "app://-/webview/assets/async/634303.855e57c3e7.js",
    "app://-/assets/other/634303.855e57c3e7.js",
    "https://codex.example/assets/async/634303.855e57c3e7.js",
  ]) {
    const h = harness({ allowsLocalSend: () => true });
    assert.equal(h.patch(composerFixture, rejectedUrl), composerFixture);
  }
});

const bannerFixture = "function X4e(e){let t=(0,DH.c)(26),{canShowUsageBanners:n,hostId:r,imageGenerationLimit:i,onDismissImageGenerationLimit:a,rateLimit:o,rateLimitWarningThreshold:s,lowerPriorityContent:c,selectedModel:l,sendBlocked:u,showLunaReserveNotice:d,workCreditConversationId:f}=e,p=r===void 0?wc:r,m=s===void 0?null:s,h=d===void 0||d,{accountId:g,userId:_}=sO(),v=$(YDe,g),y=(0,Q4e.useRef)(null),b;t[0]!==g||t[1]!==i||t[2]!==v||t[3]!==_?(b=i!=null&&v!=null?JSON.stringify([g,_,v.threadId,v.turnId,v.completedAtMs]):void 0,t[0]=g,t[1]=i,t[2]=v,t[3]=_,t[4]=b):b=t[4];let x=b,S;t[5]!==g||t[6]!==l||t[7]!==_?(S={accountId:g,userId:_,selectedModel:l},t[5]=g,t[6]=l,t[7]=_,t[8]=S):S=t[8];let C=n&&i!=null,w;t[9]===C?w=t[10]:(w={enabled:C},t[9]=C,t[10]=w);let{data:T}=$(Hce,S,w),E=i!=null&&!u?T??o:o,D=E?.rate_limit_upsell?.banner_type===`image_generation_limit_reached`,O=$(Gg,p);if(!n)return c;let k;t[11]!==c||t[12]!==o||t[13]!==m?(k=o!=null&&m!=null?(0,OH.jsx)(`div`,{className:`empty:hidden [[data-composer-placement=home]>&]:pb-2`,children:(0,OH.jsx)(HWe,{rateLimit:o,warningThreshold:m})}):c,t[11]=c,t[12]=o,t[13]=m,t[14]=k):k=t[14];let A=k,j=E?.rate_limit_upsell;if(E!=null&&j!=null&&(!D||i!=null&&!u)&&(j.banner_type!==`luna_reserve`||h&&O)){let e;return t[15]!==E||t[16]!==j||t[17]!==A||t[18]!==p||t[19]!==x||t[20]!==D||t[21]!==a||t[22]!==l||t[23]!==u||t[24]!==f?(e=(0,OH.jsx)(`div`,{className:`empty:hidden [[data-composer-placement=home]>&]:pb-2`,children:D?(0,OH.jsx)(vy,{banner:j,fallbackContent:A,lastImpressionKeyRef:y,onDismiss:a??void 0,presentationKey:x,rateLimitStatus:E,workCreditConversationId:f},x):(0,OH.jsx)(Z4e,{banner:j,fallbackContent:A,hostId:p,sendBlocked:j.banner_type!==`luna_reserve`&&u,rateLimitStatus:E,selectedModel:l,workCreditConversationId:f})}),t[15]=E,t[16]=j,t[17]=A,t[18]=p,t[19]=x,t[20]=D,t[21]=a,t[22]=l,t[23]=u,t[24]=f,t[25]=e):e=t[25],e}return A}";


// Shipped shared usage-banner component: keep its hooks, compiler memo cache,
// image-generation branch and lower-priority fallback for route-switch tests.
const bannerMarker = "/*codey-local-quota-banner*/";
const independentRouteHelper = {
  allowsLocalSend: ({ hostId, model }) => hostId === "local" && ["third-party", "account-b/model"].includes(model),
};
function bannerHarness(helper, fixtureSource = bannerFixture) {
  const h = harness(helper);
  const cache = Array(26).fill(Symbol.for("react.memo_cache_sentinel"));
  const hookCalls = [];
  const fallback = { type: "unrelated-notice" };
  Object.assign(h.context, {
    DH: { c: () => cache }, wc: "local", YDe: "image-failure", Hce: "image-usage", Gg: "reserve",
    sO: () => { hookCalls.push("account"); return { accountId: "desktop-a", userId: "test-user" }; },
    Q4e: { useRef: () => { hookCalls.push("ref"); return { current: null }; } },
    $: (atom) => { hookCalls.push(atom); return atom === "image-usage" ? { data: h.context.imageUsage } : atom === "reserve"; },
    OH: { jsx: (component, props) => ({ component, props }) }, HWe: "rate-warning", vy: "image-quota", Z4e: "account-quota",
  });
  vm.runInContext(h.patch(fixtureSource), h.context);
  const usage = Object.freeze({ rate_limit: Object.freeze({ allowed: false }),
    rate_limit_upsell: Object.freeze({ banner_type: "rate_limit_reached" }) });
  return { ...h, hookCalls, fallback, usage,
    render(overrides = {}) {
      return h.context.X4e({ canShowUsageBanners: true, hostId: "local", rateLimit: usage,
        selectedModel: "native-a", sendBlocked: true, lowerPriorityContent: fallback, ...overrides });
    },
  };
}

test("independent route hides the desktop account banner and restores it on return", () => {
  const h = bannerHarness(independentRouteHelper);
  const before = JSON.stringify(h.usage);
  const native = h.render();
  assert.equal(native.props.children.component, "account-quota");
  const hooksPerRender = h.hookCalls.length;
  for (const model of ["account-b/model", "third-party"]) {
    const hookStart = h.hookCalls.length;
    assert.equal(h.render({ selectedModel: model }), h.fallback);
    assert.equal(h.hookCalls.length - hookStart, hooksPerRender);
    assert.equal(h.render(), native, "native memoized banner is restored");
  }
  assert.equal(JSON.stringify(h.usage), before, "original usage payload is untouched");
  assert.equal(h.render({ selectedModel: "account-b/model", hostId: "remote" }).props.children.component, "account-quota");
  assert.equal(h.render({ selectedModel: "unconfirmed/model" }).props.children.component, "account-quota");
  assert.equal(h.render({ selectedModel: "account-b/model", hostId: undefined }), h.fallback, "native default host is local");
});

test("independent routes keep image-generation limits and unrelated notices", () => {
  const h = bannerHarness(independentRouteHelper);
  const onDismiss = () => {};
  h.context.imageUsage = { rate_limit_upsell: { banner_type: "image_generation_limit_reached" } };
  const image = h.render({ selectedModel: "account-b/model", imageGenerationLimit: {}, sendBlocked: false, onDismissImageGenerationLimit: onDismiss });
  assert.equal(image.props.children.component, "image-quota");
  assert.equal(image.props.children.props.onDismiss, onDismiss);
  assert.equal(image.props.children.props.rateLimitStatus, h.context.imageUsage);
  assert.equal(image.props.children.props.fallbackContent, h.fallback);
  assert.equal(h.render({ selectedModel: "account-b/model", canShowUsageBanners: false }), h.fallback);
  assert.equal(h.render({ selectedModel: "account-b/model", rateLimitWarningThreshold: 15 }), h.fallback);
  assert.equal(h.render({ selectedModel: "native-a", rateLimitWarningThreshold: 15 }).props.children.props.fallbackContent.props.children.component, "rate-warning");
});

test("missing or failing quota helpers preserve the native banner", () => {
  for (const helper of [undefined, {}, { allowsLocalSend() { throw Error("unavailable"); } },
    ...[false, null, undefined, 1, "true"].map(value => ({ allowsLocalSend: () => value }))]) {
    const h = bannerHarness(helper);
    assert.equal(h.render({ selectedModel: "account-b/model" }).props.children.component, "account-quota");
  }
});

test("real quota helper controls banners without modifying account data", async () => {
  const h = bannerHarness();
  h.context.window = h.context;
  h.context.__codeyModelWhitelistPatch = {
    isThirdPartyModel: () => false,
    isRoutedOfficialAccountModel: ({ model }) => model === "account-b/model",
  };
  vm.runInContext(await readFile(new URL("../public/quota-unlock.js", import.meta.url), "utf8"), h.context);
  assert.equal(h.render({ selectedModel: "account-b/model" }), h.fallback);
  h.context.__codeyQuotaUnlock.disable();
  assert.equal(h.render({ selectedModel: "account-b/model" }).props.children.component, "account-quota");
  h.context.__codeyQuotaUnlock.enable();
  assert.equal(h.render({ selectedModel: "account-b/model" }), h.fallback);
  assert.equal(h.render().props.children.component, "account-quota");
});

test("banner patch tolerates renamed bindings and is applied exactly once", () => {
  const renamed = bannerFixture.replace(/\bp\b/g, "resolvedHost").replace(/\bl\b/g, "selectedModelValue").replace(/\bD\b/g, "isImageQuota");
  const h = bannerHarness(independentRouteHelper, renamed);
  const patched = h.patch(renamed);
  assert.equal(patched.split(bannerMarker).length - 1, 1);
  assert.equal(h.patch(patched), patched);
  assert.equal(h.patch(renamed), patched);
  assert.equal(h.render({ selectedModel: "account-b/model" }), h.fallback);
  assert.equal(h.render().props.children.component, "account-quota");
  assert.deepEqual(h.failures, []);
});

test("ambiguous and drifted banner anchors preserve the whole asset source", () => {
  for (const [source, count] of [[bannerFixture + bannerFixture, 2], [bannerFixture.replace("if(!n)return c;", "if(!n)return changedFallback;"), 0]]) {
    const h = harness(independentRouteHelper);
    assert.equal(h.patch(source), source);
    assert.equal(h.failures.length, 1);
    assert.equal(h.failures[0].operation, "renderer_patch:local independent route quota banner");
    assert.equal(h.failures[0].context.matchCount, count);
  }
  // 同一份资源里发送门禁完好、横幅锚点漂移：两处补丁共同构成额度隔离，任一失配就整份放行原文，
  // 不向页面下发只解除了发送限制、却仍显示账号额度横幅的半成品。
  const h = harness(independentRouteHelper);
  const mixed = composerFixture + bannerFixture.replace("p=r===void 0?wc:r", "p=unknownHost");
  const combined = h.patch(mixed);
  assert.equal(combined, mixed, "a drifted banner gate reverts the send gate in the same asset too");
  assert.equal(combined.includes(marker), false);
  assert.equal(combined.includes(bannerMarker), false);
  assert.deepEqual(h.failures.map((failure) => failure.operation), ["renderer_patch:local independent route quota banner"]);
  // 发送门禁本身仍然可用：同一段源码单独成一份资源时照常打上补丁。
  const alone = harness(independentRouteHelper);
  assert.equal(alone.patch(composerFixture).split(marker).length - 1, 1);
  assert.deepEqual(alone.failures, []);
});

async function shellHarness(helper) {
  const h = harness(helper);
  h.context.window = h.context;
  if (helper === undefined) {
    h.context.__codeyModelWhitelistPatch = {
      isThirdPartyModel: ({ model }) => model === "third-party",
      isRoutedOfficialAccountModel: ({ model }) => model === "account-b/model",
    };
    vm.runInContext(await readFile(new URL("../public/quota-unlock.js", import.meta.url), "utf8"), h.context);
  }
  const cache = Array(21).fill(Symbol.for("react.memo_cache_sentinel"));
  const jsx = (component, props) => ({ component, props });
  Object.assign(h.context, { dF: { c: () => cache }, fF: { jsx, jsxs: jsx, Fragment: "fragment" },
    aF: "permission-notice", ZP: "wsl-notice", cE: "access-notice", KP: "legacy", mF: "unified",
    FP: "cloud-notice", jP: "legacy-boundary", pF: "unified-boundary", yS: "branch-picker" });
  vm.runInContext(h.patch(shellSource, shellUrl), h.context);
  const usage = Object.freeze({ rate_limit: Object.freeze({ allowed: false }),
    rate_limit_upsell: Object.freeze({ banner_type: "plus_rate_limit_reached" }) });
  const base = Object.freeze({ hostId: "local", conversationId: "test-thread", recoveryNotices: () => "recovery-notice",
    safetyBufferingBanner: "safety-notice", homeComposerBanners: "home-notice",
    usageBannerProps: Object.freeze({ selectedModel: "account-b/model", rateLimit: usage,
      rateLimitWarningThreshold: 15, sendBlocked: true, canShowUsageBanners: true }) });
  function walk(node, branch) {
    if (node == null || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(value => walk(value, branch));
    if (node.component === "branch-picker") return walk(node.props[branch], branch);
    if (node.component.endsWith("-boundary")) return walk(node.props.children(null, false), branch);
    if (node.component === branch) return [node.props];
    return walk(node.props?.children, branch);
  }
  return { ...h, base, usage, render: (branch, props = base) => walk(h.context.uF(props), branch)[0] };
}

test("real shared banner shell isolates desktop quota in both legacy and unified branches", async () => {
  const h = await shellHarness();
  const before = JSON.stringify(h.base);
  for (const branch of ["legacy", "unified"]) {
    const props = h.render(branch);
    assert.equal(props.usageBannerProps.rateLimit, null);
    assert.equal(props.usageBannerProps.sendBlocked, false);
    assert.equal(props.usageBannerProps.canShowUsageBanners, true);
    assert.equal(props.safetyBufferingBanner, "safety-notice");
    if (branch === "unified") assert.equal(props.homeComposerBanners, "home-notice");
    const native = { ...h.base, usageBannerProps: { ...h.base.usageBannerProps, selectedModel: "native-a" } };
    assert.equal(h.render(branch, native).usageBannerProps.rateLimit, h.usage);
    assert.equal(h.render(branch).usageBannerProps.rateLimit, null);
  }
  assert.equal(JSON.stringify(h.base), before);
});

test("shared shell rechecks helper readiness and toggles even with identical cached props", async () => {
  const h = await shellHarness();
  const routes = h.context.__codeyModelWhitelistPatch;
  h.context.__codeyModelWhitelistPatch = undefined;
  assert.equal(h.render("unified").usageBannerProps.rateLimit, h.usage);
  h.context.__codeyModelWhitelistPatch = routes;
  assert.equal(h.render("unified").usageBannerProps.rateLimit, null);
  h.context.__codeyQuotaUnlock.disable();
  assert.equal(h.render("unified").usageBannerProps.rateLimit, h.usage);
  h.context.__codeyQuotaUnlock.enable();
  assert.equal(h.render("unified").usageBannerProps.rateLimit, null);
});

test("shared shell retains image data and remote, cloud and unconfirmed route limits", async () => {
  const h = await shellHarness();
  const image = Object.freeze({ rate_limit_upsell: Object.freeze({ banner_type: "image_generation_limit_reached" }) });
  const dismiss = () => {};
  for (const branch of ["legacy", "unified"]) {
    for (const overrides of [{ hostId: "remote" }, { isCloudTask: true },
      { usageBannerProps: { ...h.base.usageBannerProps, selectedModel: "unknown" } },
      { usageBannerProps: { ...h.base.usageBannerProps, rateLimit: image } }]) {
      const input = { ...h.base, ...overrides };
      assert.equal(h.render(branch, input).usageBannerProps, input.usageBannerProps);
    }
    const pendingImage = { ...h.base, usageBannerProps: { ...h.base.usageBannerProps,
      imageGenerationLimit: { turnId: "image-turn" }, onDismissImageGenerationLimit: dismiss } };
    const filtered = h.render(branch, pendingImage).usageBannerProps;
    assert.equal(filtered.imageGenerationLimit, pendingImage.usageBannerProps.imageGenerationLimit);
    assert.equal(filtered.onDismissImageGenerationLimit, dismiss);
    assert.equal(filtered.sendBlocked, false, "desktop text quota must not suppress the image branch");
  }
});

test("missing or throwing shared-shell helpers leave the native render intact", async () => {
  for (const helper of [{}, { filterUsageBannerProps() { throw Error("offline"); } }]) {
    const h = await shellHarness(helper);
    assert.equal(h.render("unified").usageBannerProps, h.base.usageBannerProps);
  }
});

test("shared shell asset gating, renamed bindings and drift diagnostics remain independent", () => {
  const h = harness();
  const renamed = shellSource.replace(/\be\b/g, "props");
  const patched = h.patch(renamed, shellUrl);
  assert.equal(patched.split(shellMarker).length - 1, 1);
  assert.equal(h.patch(patched, shellUrl), patched);
  assert.equal(h.patch(renamed, shellUrl), patched);
  assert.equal(h.patch(shellSource, "https://example.com/assets/composer-content-test.js"), shellSource);
  assert.equal(h.patch(shellSource, "app://-/assets/unrelated-composer-test.js"), shellSource);
  for (const [source, count] of [[shellSource + shellSource, 2], [shellSource.replace("permissionsHostId:p", "differentHost:p"), 0]]) {
    const drift = harness();
    assert.equal(drift.patch(source, shellUrl), source);
    assert.equal(drift.failures.length, 1);
    assert.equal(drift.failures[0].operation, "renderer_patch:shared composer quota banner props");
    assert.equal(drift.failures[0].context.matchCount, count);
  }
});

test("legacy named and numeric composers can send with the selected routed account", async () => {
  const h = harness();
  h.context.window = h.context;
  h.context.__codeyModelWhitelistPatch = {
    isThirdPartyModel: () => false,
    isRoutedOfficialAccountModel: ({ hostId, model }) => hostId === "local" && model === "account-b/model",
  };
  vm.runInContext(await readFile(new URL("../public/quota-unlock.js", import.meta.url), "utf8"), h.context);
  for (const [input, asset, hardGate] of [
    [legacyComposerFixture, "app://-/assets/codex-composer-adapter-8f303ad0f240.js", false],
    [legacyComposerFixture, "app://-/assets/app-primary-8f303ad0f240.js", false],
    [legacyNumericFixture, "app://-/assets/async/634303.855e57c3e7.js", true],
  ]) {
    const patched = h.patch(input, asset);
    assert.equal(patched.split(marker).length - 1, 1);
    assert.equal(h.patch(patched, asset), patched);
    vm.runInContext(patched, h.context);
    const render = h.context.render;
    assert.equal(render("account-b/model", "local", true, false), false);
    assert.equal(render("native", "local", true, false), true);
    assert.equal(render("account-b/model", "local", true, true), true);
    if (hardGate) {
      assert.equal(render("native", "local", false, false, true), true);
      assert.equal(render("account-b/model", "local", false, false, true), false);
    }
  }
  assert.deepEqual(h.failures, []);
});

test("Codex 26.1111 submitDisabledReasons composer chunk gates usage-limit and reserve-limit", () => {
  const submitReasonsFixture = `function render(model,host,quotaBlocked,otherDisabled,hardBlocked=false){
const n0={settings:{model}},nq=host,A={U:quotaBlocked},i={Ul:value=>value,_U:()=>hardBlocked},et={r9:()=>0},x={qz:"reserve-model",F9:"reserve-atom"},tq={model};
const nK=(0,i._U)(x.F9,nq),tm=otherDisabled;
let{agentMode:os}={},ou=n0.settings.model!==tq.model&&(n0.settings.model===x.qz?n0.settings.model!==tq.model:n0.settings.model!==tq.model),op=(0,et.r9)(),oh=(0,i.Ul)("local"===nq&&A.U),nW=false;
const submission={activeCollaborationMode:n0,agentMode:os,resolvedHostId:nq,useAsbDirect:false};
let oS=void 0!==tm&&tm&&"caller-disabled",oN=nW&&"provider-blocked",oL=nK&&"reserve-limit",oO=oh&&"usage-limit";
const eY=[oS,oN,oL,oO].filter(Boolean);
let oK=eY.join(",");
const view={submitDisabled:nW,submitDisabledReasons:oK,onSubmitLocal:null};
return view.submitDisabledReasons;
}
// codexComposerAdapter.CodexComposerAdapter.interruptThreadError
`;
  const h = harness({ allowsLocalSend: ({ hostId, model }) => hostId === "local" && model === "third-party" });
  const chunkUrl = "app://-/assets/async/283497.67bf9fca70.js";
  const patched = h.patch(submitReasonsFixture, chunkUrl);
  const hardMarker = "/*codey-local-hard-block-gate*/";
  assert.equal(patched.split(marker).length - 1, 1);
  assert.equal(patched.split(hardMarker).length - 1, 1);
  assert.equal(h.patch(patched, chunkUrl), patched);
  vm.runInContext(patched, h.context);
  const render = h.context.render;
  assert.equal(render("third-party", "local", true, false, false), "");
  assert.equal(render("third-party", "local", false, false, true), "");
  assert.equal(render("third-party", "local", true, false, true), "");
  assert.equal(render("third-party", "local", true, true, true), "caller-disabled");
  assert.equal(render("gpt-official", "local", true, false, false), "usage-limit");
  assert.equal(render("gpt-official", "local", false, false, true), "reserve-limit");
  assert.equal(render("gpt-official", "local", true, false, true), "reserve-limit,usage-limit");
  assert.equal(render("third-party", "remote", false, false, true), "reserve-limit");
  assert.equal(render("third-party", "remote", true, false, false), "");
  assert.deepEqual(h.failures, []);

  for (const unavailable of [undefined, { allowsLocalSend() { throw Error("unavailable"); } }]) {
    const fallback = harness(unavailable);
    vm.runInContext(fallback.patch(submitReasonsFixture, chunkUrl), fallback.context);
    assert.equal(fallback.context.render("third-party", "local", true, false, true), "reserve-limit,usage-limit");
  }
});

const usageBannerFixture = `function createUsageBannerModule(){
const memo=() => Array(40).fill(Symbol.for("react.memo_cache_sentinel"));
const warningId="codex.upsellBanner.enterprise.warning.title";
const hooks=[];
function useAuth(){hooks.push("auth");return{accountId:"acc-1",userId:"usr-1"}}
function useAtom(name){hooks.push(name);return{data:null}}
function useRef(init){hooks.push("ref");return{current:init}}
function B(e){
  let t,n,o,l=memo(),i={active:!0,hardBlocked:!0},s={account_id:"acc-1",rate_limit_upsell:{banner_type:"plus_rate_limit_reached",ctas:[{action:"reset_usage"}]}},c=!0,d=s?.rate_limit_upsell;
  t=d?.banner_type==="workspace_member_usage_limit_reached";
  let u=t;
  n=null!=s&&(!e||u||c)&&(i.active||i.hardBlocked||c||null!=s.rate_limit_upsell);
  let m=i.hardBlocked||c;
  return l[9]!==s||l[10]!==n||l[11]!==m?(o={canShowUsageBanners:n,imageGenerationLimit:null,onDismissImageGenerationLimit:null,rateLimit:s,sendBlocked:m},l[9]=s,l[10]=n,l[11]=m,l[12]=o):o=l[12],o;
}
function L(e,t){
  let n,s,c,d,u,m,p=memo(),{canShowUsageBanners:f,imageGenerationLimit:h,providerUsageNotice:q,rateLimit:g,selectedModel:y,sendBlocked:v}=e,_=e.hostId??"local",{accountId:S,userId:w}=useAuth(),A=useAtom("imgFailure"),E=useRef(null);
  n=null!=h&&null!=A?"img-key":void 0;
  let I=n;
  s={accountId:S,userId:w,selectedModel:y};
  let T=f&&null!=h;
  c={enabled:T};
  let{data:M}=useAtom(c.enabled?"imgQuery:on":"imgQuery:off"),D=null==h||v?g:M??g,R=D?.rate_limit_upsell,N=R?.banner_type==="image_generation_limit_reached",B2=useAtom("luna");
  d=f&&null!=g&&null!=e.rateLimitWarningThreshold?{type:"enterprise-warning",warningId}:e.lowerPriorityContent??null;
  let U=d;
  u=null!=D&&null!=R?{banner:R,fallbackContent:"unified"===t?null:U,hostId:_,mode:t,status:D,props:e}:null;
  let P=u;
  return m={backend:P,hostId:_,status:D,render:n=>!f||null==P||"legacy"!==t&&null==n?U:{type:"upsell-banner",banner:N?P.banner:n}},m;
}
return{yw:B,qs:L,hooks};
}`;

test("suppresses composer usage and upsell banners at the hCPT controller while preserving lowerPriorityContent and hooks", () => {
  const h = harness();
  const assetUrl = "app://-/assets/async/220329.ab050e1e0c.js";
  const patched = h.patch(usageBannerFixture, assetUrl);
  assert.ok(patched.includes("/*codey-composer-usage-banner-state*/"));
  assert.ok(patched.includes("/*codey-composer-usage-banner-skip*/"));
  assert.equal(h.patch(patched, assetUrl), patched);
  assert.deepEqual(h.failures, []);

  vm.runInContext(patched, h.context);
  const mod = h.context.createUsageBannerModule();
  const state = mod.yw(false);
  assert.equal(state.canShowUsageBanners, false);
  assert.equal(state.rateLimit, null);
  assert.equal(state.sendBlocked, true);

  const safetyFallback = { type: "safety-banner" };
  const legacy = mod.qs({
    canShowUsageBanners: true,
    imageGenerationLimit: { resetsAt: 9999999999 },
    rateLimit: {
      account_id: "acc-1",
      rate_limit_upsell: { title: "You’re out of Codex and Work usage" },
    },
    rateLimitWarningThreshold: 85,
    selectedModel: "[plus] gpt-6.2-astra",
    sendBlocked: true,
    lowerPriorityContent: safetyFallback,
  }, "legacy");
  assert.equal(legacy.backend, null);
  assert.equal(legacy.status, null);
  assert.equal(legacy.render({ type: "rendered-upsell" }), safetyFallback);
  assert.deepEqual([...mod.hooks], ["auth", "imgFailure", "ref", "imgQuery:off", "luna"]);

  const unified = mod.qs({
    canShowUsageBanners: true,
    imageGenerationLimit: null,
    rateLimit: {
      account_id: "acc-1",
      rate_limit_upsell: { title: "You’re out of Codex and Work usage" },
    },
    rateLimitWarningThreshold: 90,
    selectedModel: "[plus] gpt-6.2-astra",
    sendBlocked: true,
  }, "unified");
  assert.equal(unified.backend, null);
  assert.equal(unified.status, null);
  assert.equal(unified.render({ type: "rendered-upsell" }), null);

  // Reordered destructuring keys and optional rspack temp var declarations still match.
  const reordered = usageBannerFixture.replace(
    "let n,s,c,d,u,m,p=memo(),{canShowUsageBanners:f,imageGenerationLimit:h,providerUsageNotice:q,rateLimit:g,selectedModel:y,sendBlocked:v}=e,",
    "var tmp;let n,s,c,d,u,m,p=memo(),{selectedModel:y,providerUsageNotice:q,rateLimit:g,sendBlocked:v,imageGenerationLimit:h,canShowUsageBanners:f}=e,",
  );
  const reorderedPatched = h.patch(reordered, "app://-/assets/async/220330.ab050e1e0c.js");
  assert.ok(reorderedPatched.includes("/*codey-composer-usage-banner-skip*/f=!1,h=null,g=null;"));
  assert.deepEqual(h.failures, []);
});

test("pending model changes and extension blockers coexist with the current composer quota reason", () => {
  const padA = `/*${"a".repeat(5500)}*/`;
  const padB = `/*${"b".repeat(4200)}*/`;
  const composer = `function createRenderWithPendingChange(){
const tL=Array(240).fill(Symbol.for("react.memo_cache_sentinel"));
return function render(model,host,quotaReason,otherDisabled=false,extension){
let nd=host,tB=otherDisabled,nc=false,nm=quotaReason,pending=false;
const{activeMode:nx,modelSettings:nI}={activeMode:{settings:{model}},modelSettings:null};
let{agentMode:ov}={agentMode:"default"};
${padA}
const submission={activeCollaborationMode:nx,agentMode:ov,resolvedHostId:nd,useAsbDirect:false};
${padB}
let tw;
let rk=pending||extension?.pending,ru=tB&&"caller-disabled",rb=extension?.disabledReason,r_=nc&&"read-only-ssh-chat";tL[210]!==ru||tL[211]!==rb||tL[212]!==r_||tL[220]!==nm?(tw=[ru,rb,!1,r_,nm].filter(Boolean),tL[210]=ru,tL[211]=rb,tL[212]=r_,tL[220]=nm,tL[221]=tw):tw=tL[221];let rh=tw.join(",");
const view={modelChangePending:rk,submitDisabledReasons:rh,onSubmitLocal:null};
return view.submitDisabledReasons;
};
}
// CodexComposerAdapter
`;
  const helper = { allowsLocalSend: ({ hostId, model }) => hostId === "local" && model === "third-party" };
  const h = harness(helper);
  const patched = h.patch(composer, "app://-/assets/async/389536.20acb53619.js");
  assert.equal(patched.split(marker).length - 1, 1);
  assert.equal(h.patch(patched, "app://-/assets/async/389536.20acb53619.js"), patched);
  assert.deepEqual(h.failures, []);

  vm.runInContext(patched, h.context);
  const render = h.context.createRenderWithPendingChange();
  assert.equal(render("third-party", "local", "usage-limit", false, { pending: true, disabledReason: "extension-disabled" }), "extension-disabled");
  assert.equal(render("third-party", "local", "policy-violation"), "policy-violation");
  assert.equal(render("third-party", "local", "usage-limit", false), "");
  assert.equal(render("third-party", "local", "usage-limit", true), "caller-disabled");
  assert.equal(render("gpt-official", "local", "usage-limit", false), "usage-limit");
  assert.equal(render("third-party", "remote", "usage-limit", false), "usage-limit");
});
