import { IconInfoCircle, IconRefresh } from "@tabler/icons-react";

import type { Config, ModelState, OfficialAccount, Profile, ProviderStatus, RuntimeStatus } from "../../App.types";
import { modelKey, uniqueModelIds } from "../../modelIds";
import { routeProviderId } from "../../modelRoutes";
import { getRouteCompactionStatus } from "../../remoteCompactionStatus";
import { routeDisplayPrefix } from "../../routeShortNames";
import { avatarHue, displayEmail, displayUrl, routeLabel, routeProtocolLabel } from "./model/formatters";
import { RtAvatar } from "./ui/RtControls";

/** 本地路由关闭时，Codex 当前 Provider 对应的只读线路；对应线路已停用时返回 null。 */
export function nativeRouteProfile(config: Pick<Config, "profiles">, currentProvider: ProviderStatus["provider"] | null): Profile | null {
  if (!currentProvider) return null;
  const matching = config.profiles.find(
    (profile) => profile.id === currentProvider.id || routeProviderId(profile) === currentProvider.id,
  );
  if (matching?.enabled === false) return null;
  const official = currentProvider.official;
  return {
    id: matching?.id || currentProvider.id,
    name: matching ? matching.name.trim() : currentProvider.name.trim() || currentProvider.id,
    shortName: matching?.shortName || "",
    baseUrl: currentProvider.baseUrl || matching?.baseUrl || "",
    apiKey: "",
    upstreamProtocol: matching?.upstreamProtocol || (official ? "official" : "openaiResponses"),
    authMode: official ? "officialAccount" : "apiKey",
    apiKeyConfigured: matching?.apiKeyConfigured === true,
    sourceProviderId: currentProvider.id,
    officialAccount: official,
    officialAccountId: matching?.officialAccountId,
    supportsRemoteCompaction: matching?.supportsRemoteCompaction,
    supportsWebsockets: matching?.supportsWebsockets,
    supportsNativeWebSearch: matching?.supportsNativeWebSearch,
    supportsAutoReview: matching?.supportsAutoReview,
    modelRequestHeaders: matching?.modelRequestHeaders || {},
    upstreamProxy: matching?.upstreamProxy || "",
  };
}

/** 只读模式下当前线路的模型：官方线路取本次登录可用的模型，其余取已声明的线路模型。 */
export function nativeRouteModels(profile: Profile, modelState: Pick<ModelState, "officialModels" | "officialModelIds" | "thirdPartyModels">) {
  if (profile.authMode !== "officialAccount") return modelState.thirdPartyModels;
  const supported = modelState.officialModels.filter((model) => model.supported).map((model) => model.slug);
  return uniqueModelIds(supported.length ? supported : modelState.officialModelIds);
}

export type NativeRouteViewProps = {
  config: Config;
  currentProvider: ProviderStatus["provider"] | null;
  modelState: ModelState;
  accounts: readonly OfficialAccount[] | null;
  officialAccountAvailable: boolean;
  remoteCompaction?: RuntimeStatus["remoteCompaction"];
  maskSensitive: boolean;
  /** 有未保存的更改时暂不能同步，避免同步结果与草稿冲突。 */
  canSync: boolean;
  isBusy: boolean;
  syncing: boolean;
  onSync: (profile: Profile) => void;
  onOpenSettings: () => void;
};

/** 本地路由关闭时的只读视图：只展示 Codex 当前线路，可同步它的模型，连接配置不可编辑。 */
export function NativeRouteView({
  config,
  currentProvider,
  modelState,
  accounts,
  officialAccountAvailable,
  remoteCompaction,
  maskSensitive,
  canSync,
  isBusy,
  syncing,
  onSync,
  onOpenSettings,
}: NativeRouteViewProps) {
  const profile = nativeRouteProfile(config, currentProvider);
  const note = (
    <div className="rt-native-note" role="note">
      <IconInfoCircle size={14} aria-hidden="true" />
      <span>本地路由已关闭：模型请求由 Codex 当前 Provider 直接处理，这里只展示当前线路，地址、密钥和协议保持只读</span>
      <button type="button" className="rt-btn is-tint" disabled={isBusy} onClick={onOpenSettings}>开启本地路由</button>
    </div>
  );
  if (!profile) {
    return (
      <div className="rt-native">
        {note}
        <div className="rt-empty" role="status">
          <strong>尚未读取到 Codex 当前线路</strong>
          <span>确认 Codex 已配置 Provider，或开启本地路由后在这里管理线路</span>
        </div>
      </div>
    );
  }
  const official = profile.authMode === "officialAccount";
  const account = official
    ? (profile.officialAccountId
      ? accounts?.find((candidate) => candidate.id === profile.officialAccountId)
      : accounts?.find((candidate) => candidate.isDefault)) ?? null
    : null;
  const models = nativeRouteModels(profile, modelState);
  const displayNames = new Map(modelState.officialModels.map((model) => [modelKey(model.slug), model.displayName]));
  const compaction = getRouteCompactionStatus(profile, { remoteCompaction }, officialAccountAvailable);
  const label = routeLabel(profile);
  const subtitle = official
    ? displayEmail(account, maskSensitive) || "官方账号登录"
    : profile.baseUrl ? displayUrl(profile.baseUrl, maskSensitive) : "待填写 URL";
  return (
    <div className="rt-native">
      {note}
      <article className="rt-row is-open is-native" aria-labelledby="rt-native-title">
        <div className="rt-native-head">
          <RtAvatar text={routeDisplayPrefix(profile) || "当前"} hue={avatarHue(official ? "official" : "custom", profile.id)} />
          <div className="rt-name">
            <div className="rt-name-line">
              <strong id="rt-native-title" className="rt-title">{label}</strong>
              <span className="rt-tag">当前线路</span>
            </div>
            <div className="rt-sub"><span className="rt-sub-text">{subtitle}</span></div>
          </div>
          <button
            type="button"
            className="rt-btn is-tint"
            disabled={!canSync || isBusy}
            title={canSync ? `重新读取 ${label} 的模型` : "请先保存或放弃其他页面的更改"}
            aria-label={`同步 ${label} 模型`}
            onClick={() => onSync(profile)}
          >
            <IconRefresh size={13} className={syncing ? "rt-spin" : undefined} aria-hidden="true" />
            <span>同步模型</span>
          </button>
        </div>
        <div className="rt-tray">
          <div className="rt-panes">
            <section className="rt-pane rt-pane-models" aria-label={`${label} 的模型`}>
              <header className="rt-pane-head">
                <h3>模型</h3>
                <small>共 {models.length}</small>
              </header>
              {models.length === 0 ? (
                <p className="rt-pane-empty">尚未配置模型，点击「同步模型」读取当前线路可用的模型</p>
              ) : (
                <ul className="rt-native-models">
                  {models.map((model) => (
                    <li key={model} className="rt-mono" title={model}>
                      {official ? displayNames.get(modelKey(model)) || model : model}
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="rt-pane rt-pane-side" aria-label={`${label} 的连接`}>
              <header className="rt-pane-head"><h3>连接</h3></header>
              <div className="rt-side-opts">
                <div className="rt-kv"><span>协议</span><b>{routeProtocolLabel(profile.upstreamProtocol)}</b></div>
                <div className="rt-kv"><span>{official ? "所属账号" : "接口地址"}</span><b className={official ? undefined : "rt-mono"} title={subtitle}>{subtitle}</b></div>
                <div className="rt-kv"><span>上下文压缩</span><b title={compaction.tooltip}>{compaction.badgeText}</b></div>
              </div>
            </section>
          </div>
        </div>
      </article>
    </div>
  );
}
