import type { OfficialAccount, Profile } from "../../../App.types";
import { MAX_ROUTE_NAME_CHARACTERS, type OfficialRouteSettingsDraft } from "../../../officialRouteSettings";
import { parseHeadersText } from "../../../requestHeaders";
import { suggestRouteNamesFromUrl, type NewApiConnectionInfo } from "../../../routeConnectionImport";
import {
  MAX_ROUTE_SHORT_NAME_CHARACTERS,
  fallbackRouteShortName,
  validateThirdPartyRouteShortName,
} from "../../../routeShortNames";
import { validateOutboundApiUrl, validateOutboundProxyUrl } from "../../../urlValidation";
import { isPluginTransportRoute, routePluginOwner } from "./formatters";

export type RouteDraftErrors = {
  name: string;
  shortName: string;
  baseUrl: string;
  apiKey: string;
  upstreamProxy: string;
};

export function createRoute(): Profile {
  const id = `route-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    enabled: true,
    name: "",
    shortName: "",
    baseUrl: "",
    apiKey: "",
    upstreamProtocol: "openaiResponses",
    authMode: "apiKey",
    apiKeyConfigured: false,
    modelRequestHeaders: {},
    upstreamProxy: "",
    clearApiKey: false,
    officialAccount: false,
    supportsRemoteCompaction: false,
    remoteCompactionProtocol: "responses",
    supportsWebsockets: false,
    supportsNativeWebSearch: false,
  };
}

/** 打开编辑抽屉时的草稿：普通线路补默认短名称，插件线路的短名称属于插件声明，保持原样。 */
export function routeDraftFrom(profile: Profile): Profile {
  return routePluginOwner(profile)
    ? { ...profile }
    : { ...profile, shortName: profile.shortName || fallbackRouteShortName(profile.name) };
}

export function officialRouteDraftFrom(profile: Profile, account: OfficialAccount | null): OfficialRouteSettingsDraft {
  return {
    routeName: account?.routeName ?? profile.name,
    routeShortName: account?.routeShortName || profile.shortName || fallbackRouteShortName(profile.name),
    baseUrl: account?.baseUrl ?? "",
    upstreamProxy: profile.upstreamProxy ?? "",
    maxConcurrency: String(profile.maxConcurrency ?? account?.maxConcurrency ?? 0),
  };
}

export function validateRouteDraft(route: Profile, profiles: readonly Profile[]): RouteDraftErrors {
  const empty: RouteDraftErrors = { name: "", shortName: "", baseUrl: "", apiKey: "", upstreamProxy: "" };
  if (route.authMode === "officialAccount") {
    return { ...empty, upstreamProxy: validateOutboundProxyUrl(route.upstreamProxy || "") };
  }
  if (routePluginOwner(route)) {
    // 名称、短名称、协议与地址由插件声明，在此只读，不能因它们阻止保存；
    // 后端也不要求插件线路填写 Key。只校验仍可编辑的上游代理。
    return {
      ...empty,
      upstreamProxy: isPluginTransportRoute(route) ? "" : validateOutboundProxyUrl(route.upstreamProxy || ""),
    };
  }
  return {
    name: Array.from(route.name.trim()).length > MAX_ROUTE_NAME_CHARACTERS
      ? `线路名最多 ${MAX_ROUTE_NAME_CHARACTERS} 个字符`
      : "",
    shortName: validateThirdPartyRouteShortName(route.shortName, profiles, route.id),
    baseUrl: validateOutboundApiUrl(route.baseUrl),
    apiKey: route.apiKey.trim() === "" && !route.apiKeyConfigured ? "请输入 API Key" : "",
    upstreamProxy: validateOutboundProxyUrl(route.upstreamProxy || ""),
  };
}

/** 连接信息写入草稿；空缺的线路名和短名称按连接地址补建议值。 */
export function applyConnectionInfo(draft: Profile, info: NewApiConnectionInfo, profiles: readonly Profile[]): Profile {
  const suggestions = suggestRouteNamesFromUrl(info.url, MAX_ROUTE_NAME_CHARACTERS, MAX_ROUTE_SHORT_NAME_CHARACTERS);
  const suggestedShortName =
    suggestions.shortName && !validateThirdPartyRouteShortName(suggestions.shortName, profiles, draft.id)
      ? suggestions.shortName
      : "";
  return {
    ...draft,
    baseUrl: info.url,
    apiKey: info.key,
    name: draft.name || suggestions.name,
    shortName: draft.shortName || suggestedShortName,
  };
}

/** 协议切换时，仅 OpenAI Responses 支持的协议特性随之关闭。 */
export function withUpstreamProtocol(draft: Profile, upstreamProtocol: Profile["upstreamProtocol"]): Profile {
  const responses = upstreamProtocol === "openaiResponses";
  return {
    ...draft,
    upstreamProtocol,
    supportsRemoteCompaction: responses ? Boolean(draft.supportsRemoteCompaction) : false,
    supportsWebsockets: responses ? Boolean(draft.supportsWebsockets) : false,
    supportsNativeWebSearch: responses ? Boolean(draft.supportsNativeWebSearch) : false,
  };
}

/* ---------- 请求头键值编辑 ---------- */

/** 配置里空字符串表示移除该请求头；键值编辑里同样以空值表达。 */
export type HeaderRow = { id: number; name: string; value: string };

let headerRowId = 0;

export function createHeaderRow(name = "", value = ""): HeaderRow {
  headerRowId += 1;
  return { id: headerRowId, name, value };
}

export function headerRowsFromMap(headers: Record<string, string> | undefined): HeaderRow[] {
  return Object.entries(headers ?? {}).map(([name, value]) => createHeaderRow(name, value));
}

/**
 * 把键值行换算成请求头。校验规则与 JSON 编辑共用 parseHeadersText，
 * 这里只补上键值形态特有的两类错误：缺名称与重名。
 */
export function parseHeaderRows(rows: readonly Pick<HeaderRow, "name" | "value">[]): Record<string, string> {
  const entries: Array<[string, string | null]> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value.trim()) continue;
    if (!name) throw new Error("请填写请求头名称");
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`请求头 ${key} 重复，名称不区分大小写`);
    seen.add(key);
    entries.push([name, row.value === "" ? null : row.value]);
  }
  return parseHeadersText(JSON.stringify(Object.fromEntries(entries)));
}

/** 请求头摘要：给出条数，区分覆盖与移除。 */
export function summarizeHeaders(headers: Record<string, string> | undefined) {
  const entries = Object.entries(headers ?? {});
  if (entries.length === 0) return "未设置";
  const removed = entries.filter(([, value]) => value === "").length;
  const set = entries.length - removed;
  return [set > 0 ? `${set} 项覆盖` : "", removed > 0 ? `${removed} 项移除` : ""].filter(Boolean).join(" · ");
}
