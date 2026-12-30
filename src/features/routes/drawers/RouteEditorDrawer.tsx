import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconClipboard, IconPlus, IconTrash } from "@tabler/icons-react";

import type { Config, ModelContextConfig, OfficialAccount, Profile } from "../../../App.types";
import { Button, Input, PasswordInput, Select, TextArea } from "../../../components/ui";
import { modelSetting } from "../../../modelIds";
import { routeProviderId } from "../../../modelRoutes";
import {
  MAX_ROUTE_NAME_CHARACTERS,
  validateOfficialRouteSettings,
  type OfficialRouteSettingsDraft,
} from "../../../officialRouteSettings";
import { headersTextFromMap, parseHeadersText } from "../../../requestHeaders";
import { parseNewApiConnectionInfo, type NewApiConnectionInfo } from "../../../routeConnectionImport";
import { MAX_ROUTE_SHORT_NAME_CHARACTERS } from "../../../routeShortNames";
import { accountLabel, isPluginTransportRoute, routeLabel, routePluginOwner } from "../model/formatters";
import {
  applyConnectionInfo,
  createHeaderRow,
  createRoute,
  headerRowsFromMap,
  officialRouteDraftFrom,
  parseHeaderRows,
  routeDraftFrom,
  validateRouteDraft,
  withUpstreamProtocol,
  type HeaderRow,
} from "../model/routeDraft";
import { RtAvatar, RtSegment, RtSwitch } from "../ui/RtControls";
import { RtDrawer } from "../ui/RtDrawer";

const PROTOCOL_OPTIONS: Array<{ label: string; value: Profile["upstreamProtocol"] }> = [
  { label: "OpenAI Responses", value: "openaiResponses" },
  { label: "OpenAI Chat Completions", value: "openaiChatCompletions" },
  { label: "Anthropic Messages", value: "anthropicMessages" },
];

const REQUIRED = <span className="rt-required" aria-hidden="true">*</span>;

const PROXY_HINT = "支持 http、https、socks5、socks5h，可带用户名与密码；留空使用系统代理，设置后该线路改用流式 HTTP 传输";

export type SaveOfficialRouteSettings = (
  routeId: string,
  models: string[],
  showAccountUsageInHeader: boolean,
  enabled: boolean,
  modelContexts: Record<string, ModelContextConfig> | undefined,
  upstreamProxy?: string,
  routeSettings?: {
    accountId: string;
    routeName: string;
    routeShortName: string;
    baseUrl: string;
    maxConcurrency: number;
  },
) => Promise<boolean>;

function Field({ label, error, errorId, hint, children }: {
  label: ReactNode;
  error?: string;
  errorId?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="rt-field">
      <span className="rt-field-label">{label}</span>
      {children}
      {error
        ? <small id={errorId} className="rt-field-error" role="alert">{error}</small>
        : hint ? <small className="rt-field-hint">{hint}</small> : null}
    </label>
  );
}

export type RouteEditorDrawerProps = {
  /** 要编辑的线路；null 表示新增第三方线路。 */
  profile: Profile | null;
  config: Config;
  /** 官方线路所属的账号记录。 */
  account: OfficialAccount | null;
  accounts: readonly OfficialAccount[] | null;
  officialCatalog: readonly string[];
  container: HTMLElement | null;
  maskSensitive: boolean;
  isBusy: boolean;
  onClose: () => void;
  onSaveRoute: (route: Profile) => Promise<boolean>;
  onSaveOfficialRouteSettings: SaveOfficialRouteSettings;
  /** 官方线路保存成功后重读账号列表，线路名与短名称保存在账号记录里。 */
  onOfficialSaved: () => void;
};

/**
 * 线路编辑抽屉。第三方线路把地址、Key 与协议放在最前；官方线路只调整显示名、并发、网关与代理；
 * 插件托管线路的结构字段只读，传输类插件线路整张表单只供查看。
 */
export function RouteEditorDrawer({
  profile,
  config,
  account,
  accounts,
  officialCatalog,
  container,
  maskSensitive,
  isBusy,
  onClose,
  onSaveRoute,
  onSaveOfficialRouteSettings,
  onOfficialSaved,
}: RouteEditorDrawerProps) {
  const [draft, setDraft] = useState<Profile>(() => profile ? routeDraftFrom(profile) : createRoute());
  const official = draft.authMode === "officialAccount";
  const [officialDraft, setOfficialDraft] = useState<OfficialRouteSettingsDraft | null>(
    () => profile && profile.authMode === "officialAccount" ? officialRouteDraftFrom(profile, account) : null,
  );
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [headerMode, setHeaderMode] = useState<"rows" | "json">("rows");
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>(() => headerRowsFromMap(profile?.modelRequestHeaders));
  const [headersText, setHeadersText] = useState(() => headersTextFromMap(profile?.modelRequestHeaders));
  const [headerError, setHeaderError] = useState("");
  // 「快速导入」粘贴面板与一次性状态；只在新增第三方线路时可用。
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");
  const [importApplied, setImportApplied] = useState(false);
  const importGeneration = useRef(0);
  // 抽屉在嵌入态渲染于 ShadowRoot 内，校验后的聚焦要从表单容器里查找输入框。
  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => {
    importGeneration.current += 1;
  }, []);

  const isNew = !official && !config.profiles.some((candidate) => candidate.id === draft.id);
  const pluginId = routePluginOwner(draft);
  const pluginManaged = pluginId !== "";
  const pluginTransport = isPluginTransportRoute(draft);
  const errors = useMemo(() => validateRouteDraft(draft, config.profiles), [config.profiles, draft]);
  const hasErrors = Object.values(errors).some(Boolean);
  const officialAccountId = draft.officialAccountId ?? accounts?.find((candidate) => candidate.isDefault)?.id ?? "";
  const officialErrors = useMemo(
    () => officialDraft ? validateOfficialRouteSettings(officialDraft, config.profiles, accounts, officialAccountId) : null,
    [accounts, config.profiles, officialAccountId, officialDraft],
  );
  const officialHasErrors = Boolean(officialErrors && Object.values(officialErrors).some(Boolean));

  const update = (patch: Partial<Profile>) => setDraft((current) => ({ ...current, ...patch }));
  const updateOfficial = (patch: Partial<OfficialRouteSettingsDraft>) =>
    setOfficialDraft((current) => current ? { ...current, ...patch } : current);
  const shown = (error: string, touched: boolean) => Boolean(error && (validationAttempted || touched));
  // 每个字段当前要显示的错误；同一份结果同时决定提示文字、aria-invalid 与 aria-describedby。
  const urlError = shown(errors.baseUrl, Boolean(draft.baseUrl.trim())) ? errors.baseUrl : "";
  const keyError = validationAttempted ? errors.apiKey : "";
  const shortNameError = shown(errors.shortName, draft.shortName.length > 0) ? errors.shortName : "";
  const nameError = shown(errors.name, draft.name.length > 0) ? errors.name : "";
  const proxyError = shown(errors.upstreamProxy, Boolean((draft.upstreamProxy || "").trim())) ? errors.upstreamProxy : "";
  const officialShortNameError = shown(officialErrors?.shortName ?? "", (officialDraft?.routeShortName.length ?? 0) > 0)
    ? officialErrors?.shortName ?? "" : "";
  const officialNameError = shown(officialErrors?.routeName ?? "", (officialDraft?.routeName.length ?? 0) > 0)
    ? officialErrors?.routeName ?? "" : "";
  const describedBy = (error: string | undefined, id: string) => (error ? id : undefined);

  // 解析成功即写入草稿；空缺的线路名和短名称按连接地址补建议值。
  const applyImport = (info: NewApiConnectionInfo) => {
    setDraft((current) => applyConnectionInfo(current, info, config.profiles));
    setImportOpen(false);
    setImportText("");
    setImportError("");
    setImportApplied(true);
  };
  // 优先读剪贴板，命中连接信息直接填入；读不到或不匹配时展开手动粘贴面板。
  const quickImport = async () => {
    const generation = ++importGeneration.current;
    if (importOpen) {
      setImportOpen(false);
      return;
    }
    setImportApplied(false);
    let clipboardText: string | null = null;
    try {
      clipboardText = await navigator.clipboard.readText();
    } catch {
      clipboardText = null;
    }
    if (generation !== importGeneration.current) return;
    const info = parseNewApiConnectionInfo(clipboardText);
    if (info) {
      applyImport(info);
      return;
    }
    setImportError(clipboardText?.trim() ? "剪贴板内容不是有效的线路连接信息，请手动粘贴" : "");
    setImportOpen(true);
  };
  const changeImportText = (value: string) => {
    importGeneration.current += 1;
    setImportText(value);
    const info = parseNewApiConnectionInfo(value);
    if (info) applyImport(info);
    else setImportError(value.trim() ? "不是有效的线路连接信息" : "");
  };

  const switchHeaderMode = (mode: "rows" | "json") => {
    if (mode === headerMode) return;
    if (mode === "json") {
      // 键值行有误时仍带着原样内容切到 JSON，方便在那里修正。
      let text: string;
      try {
        text = headersTextFromMap(parseHeaderRows(headerRows));
      } catch {
        text = JSON.stringify(
          Object.fromEntries(headerRows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value === "" ? null : row.value])),
          null,
          2,
        );
      }
      setHeadersText(text);
      setHeaderError("");
      setHeaderMode("json");
      return;
    }
    try {
      setHeaderRows(headerRowsFromMap(parseHeadersText(headersText)));
      setHeaderError("");
      setHeaderMode("rows");
    } catch (error) {
      setHeaderError((error as Error).message);
    }
  };

  const focusFirstInvalid = () => {
    setValidationAttempted(true);
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
    });
  };

  const save = async () => {
    // 传输类插件线路没有可在此保存的字段。
    if (isBusy || pluginTransport) return;
    if (official) {
      if (officialHasErrors) {
        focusFirstInvalid();
        return;
      }
      const providerId = routeProviderId(draft);
      const configured = modelSetting(config.selectedModelsByProvider, providerId) ?? [];
      const saved = await onSaveOfficialRouteSettings(
        draft.id,
        configured.length > 0 ? configured : [...officialCatalog],
        config.showAccountUsageInHeader,
        draft.enabled !== false,
        // 这里只保存连接设置；不带上下文更新，已有的模型预算保持不变。
        undefined,
        officialDraft?.upstreamProxy ?? draft.upstreamProxy ?? "",
        officialAccountId && officialDraft
          ? {
              accountId: officialAccountId,
              routeName: officialDraft.routeName.trim(),
              routeShortName: officialDraft.routeShortName.trim(),
              baseUrl: officialDraft.baseUrl.trim(),
              maxConcurrency: Number(officialDraft.maxConcurrency.trim()),
            }
          : undefined,
      );
      if (saved) {
        onOfficialSaved();
        onClose();
      }
      return;
    }
    let modelRequestHeaders: Record<string, string>;
    if (pluginManaged) {
      // 请求头由插件声明，原样带回；重新解析可能改写内容，让线路意外脱离插件。
      modelRequestHeaders = draft.modelRequestHeaders ?? {};
    } else {
      try {
        modelRequestHeaders = headerMode === "json" ? parseHeadersText(headersText) : parseHeaderRows(headerRows);
      } catch (error) {
        setHeaderError((error as Error).message);
        focusFirstInvalid();
        return;
      }
    }
    setHeaderError("");
    if (hasErrors) {
      focusFirstInvalid();
      return;
    }
    if (await onSaveRoute({ ...draft, modelRequestHeaders })) onClose();
  };

  const title = official ? "编辑官方线路" : isNew ? "添加第三方线路" : pluginManaged ? "插件线路" : "编辑线路";
  const subtitle = official
    ? account ? `${accountLabel(account, maskSensitive)} · 模型在线路的模型目录里管理` : "未找到该线路对应的官方账号记录"
    : pluginTransport
      ? `由插件「${pluginId}」托管，连接、认证与协议都由插件处理，这里仅供查看`
      : pluginManaged
        ? `由插件「${pluginId}」托管：短名称、线路名、协议、URL 与请求头只读，可填写 Key、上游代理并调整协议特性`
        : isNew ? "保存后在线路的模型目录里同步或添加模型" : `${routeLabel(draft)} · 第三方`;

  return (
    <RtDrawer
      open
      container={container}
      onClose={onClose}
      dismissLocked={isBusy}
      title={title}
      subtitle={subtitle}
      lead={<RtAvatar text={(official ? officialDraft?.routeShortName : draft.shortName)?.trim() || "新"} hue={official ? 185 : pluginManaged ? 70 : 255} />}
      actions={isNew ? (
        <button
          type="button"
          className="rt-btn is-tint"
          disabled={isBusy}
          aria-expanded={importOpen}
          title="粘贴 New API JSON 或 Sub2API 的 CC Switch 导入链接，自动填入 URL 与 Key"
          onClick={() => void quickImport()}
        >
          <IconClipboard size={13} aria-hidden="true" />
          <span>快速导入</span>
        </button>
      ) : pluginManaged ? <span className="rt-tag" title={`由插件 ${pluginId} 托管`}>插件托管</span> : null}
      onKeyDown={(event) => {
        if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          void save();
        }
      }}
      footer={
        <>
          <Button variant="outline" disabled={isBusy} onClick={onClose}>{pluginTransport ? "关闭" : "取消"}</Button>
          {!pluginTransport && (
            <Button disabled={isBusy || (validationAttempted && (official ? officialHasErrors : hasErrors))} onClick={() => void save()}>
              <IconCheck aria-hidden="true" />
              保存线路
            </Button>
          )}
        </>
      }
    >
      {official ? (
        <div className="rt-form" ref={formRef} data-form="official-route">
          <p className="rt-form-section">显示</p>
          <div className="rt-form-pair">
            <Field
              label={<>短名称 {REQUIRED}</>}
              error={officialShortNameError}
              errorId="official-route-short-name-error"
            >
              <Input
                id="official-route-short-name-input"
                aria-label="短名称"
                autoFocus
                required
                aria-required="true"
                error={Boolean(officialShortNameError)}
                aria-describedby={describedBy(officialShortNameError, "official-route-short-name-error")}
                value={officialDraft?.routeShortName ?? ""}
                disabled={isBusy || !account}
                placeholder="如：官1、主"
                maxLength={MAX_ROUTE_SHORT_NAME_CHARACTERS}
                onChange={(event) => updateOfficial({ routeShortName: event.target.value })}
              />
            </Field>
            <Field
              label="线路名（可选）"
              error={officialNameError}
              errorId="official-route-name-error"
            >
              <Input
                id="official-route-name-input"
                aria-label="线路名"
                maxLength={MAX_ROUTE_NAME_CHARACTERS}
                aria-invalid={Boolean(officialNameError)}
                aria-describedby={describedBy(officialNameError, "official-route-name-error")}
                value={officialDraft?.routeName ?? ""}
                disabled={isBusy || !account}
                placeholder="留空仅显示短名称"
                onChange={(event) => updateOfficial({ routeName: event.target.value })}
              />
            </Field>
          </div>
          <p className="rt-form-section">连接</p>
          <Field
            label="最高并发数"
            error={officialErrors?.maxConcurrency}
            errorId="official-route-max-concurrency-error"
            hint="0 表示不限制；达到上限后等待。降低上限不影响正在执行的请求"
          >
            <Input
              id="official-route-max-concurrency-input"
              aria-label="最高并发数"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={officialDraft?.maxConcurrency ?? "0"}
              disabled={isBusy || !account}
              aria-invalid={Boolean(officialErrors?.maxConcurrency)}
              aria-describedby={describedBy(officialErrors?.maxConcurrency, "official-route-max-concurrency-error")}
              onChange={(event) => updateOfficial({ maxConcurrency: event.target.value })}
            />
          </Field>
          <Field
            label="网关地址（可选）"
            error={officialErrors?.baseUrl}
            errorId="official-route-base-url-error"
            hint="默认 https://chatgpt.com/backend-api/codex"
          >
            <Input
              id="official-route-base-url-input"
              aria-label="网关地址（可选）"
              aria-invalid={Boolean(officialErrors?.baseUrl)}
              aria-describedby={describedBy(officialErrors?.baseUrl, "official-route-base-url-error")}
              value={officialDraft?.baseUrl ?? ""}
              disabled={isBusy || !account}
              placeholder="留空使用官方默认网关"
              onChange={(event) => updateOfficial({ baseUrl: event.target.value })}
            />
          </Field>
          <Field label="上游代理（可选）" error={officialErrors?.upstreamProxy} errorId="official-route-proxy-error" hint={PROXY_HINT}>
            <Input
              id="official-route-proxy-input"
              aria-label="上游代理（可选）"
              aria-invalid={Boolean(officialErrors?.upstreamProxy)}
              aria-describedby={describedBy(officialErrors?.upstreamProxy, "official-route-proxy-error")}
              value={officialDraft?.upstreamProxy ?? draft.upstreamProxy ?? ""}
              disabled={isBusy}
              placeholder="留空使用系统代理"
              onChange={(event) => updateOfficial({ upstreamProxy: event.target.value })}
            />
          </Field>
        </div>
      ) : (
        <div className="rt-form" ref={formRef} data-form="route">
          {isNew && importOpen && (
            <div className="rt-import">
              <Field
                label="快捷导入连接信息"
                error={importError}
                errorId="route-import-error"
                hint="粘贴 New API JSON 或 Sub2API 的 CC Switch 导入链接，自动填入 URL 与 Key"
              >
                <TextArea
                  aria-label="快捷导入连接信息"
                  aria-invalid={Boolean(importError)}
                  aria-describedby={describedBy(importError, "route-import-error")}
                  value={importText}
                  disabled={isBusy}
                  rows={2}
                  autoFocus
                  className="font-mono text-xs"
                  placeholder="New API JSON 或 Sub2API 的 ccswitch://v1/import?... 链接"
                  onChange={(event) => changeImportText(event.target.value)}
                />
              </Field>
            </div>
          )}
          {isNew && importApplied && (
            <p className="rt-import-status" role="status">
              <IconCheck size={13} aria-hidden="true" />
              <span>已从连接信息填入 URL 与 Key，确认短名称后保存</span>
            </p>
          )}

          <p className="rt-form-section">连接</p>
          <Field
            label={<>接口地址 {REQUIRED}</>}
            error={urlError}
            errorId="route-url-error"
          >
            <Input
              id="route-url-input"
              aria-label="URL"
              autoFocus={!pluginManaged}
              required
              aria-required="true"
              aria-invalid={Boolean(urlError)}
              aria-describedby={describedBy(urlError, "route-url-error")}
              value={draft.baseUrl}
              disabled={isBusy || pluginManaged}
              placeholder={draft.upstreamProtocol === "anthropicMessages" ? "https://api.anthropic.com" : "https://api.example.com/v1"}
              onChange={(event) => update({ baseUrl: event.target.value })}
            />
          </Field>
          {/* 后端不要求插件线路填写 Key；传输类线路的认证由插件处理，填写了也会被清空。 */}
          <Field
            label={pluginTransport ? "API Key" : pluginManaged ? "API Key（可选）" : <>API Key {REQUIRED}</>}
            error={keyError}
            errorId="route-key-error"
          >
            <PasswordInput
              id="route-key-input"
              aria-label="Key"
              required={!pluginManaged && !draft.apiKeyConfigured}
              aria-required={!pluginManaged && !draft.apiKeyConfigured}
              aria-invalid={Boolean(keyError)}
              aria-describedby={describedBy(keyError, "route-key-error")}
              autoComplete="new-password"
              value={draft.apiKey}
              disabled={isBusy || pluginTransport}
              placeholder={pluginTransport
                ? "由插件处理认证，无需填写"
                : draft.apiKeyConfigured
                  ? "已保存（输入新 Key 替换）"
                  : draft.upstreamProtocol === "anthropicMessages" ? "sk-ant-..." : "sk-..."}
              onChange={(event) => update({ apiKey: event.target.value })}
            />
          </Field>
          <div className="rt-field">
            <span className="rt-field-label" id="route-protocol-label">上游协议 {REQUIRED}</span>
            <Select
              aria-label="上游协议"
              aria-labelledby="route-protocol-label"
              aria-required={true}
              value={draft.upstreamProtocol}
              disabled={isBusy || pluginManaged}
              optionList={PROTOCOL_OPTIONS}
              onChange={(value) => {
                if (value == null) return;
                setDraft((current) => withUpstreamProtocol(current, value as Profile["upstreamProtocol"]));
              }}
            />
          </div>

          <p className="rt-form-section">显示</p>
          <div className="rt-form-pair">
            <Field
              label={<>短名称 {REQUIRED}</>}
              error={shortNameError}
              errorId="route-short-name-error"
            >
              <Input
                id="route-short-name-input"
                aria-label="短名称"
                required
                aria-required="true"
                error={Boolean(shortNameError)}
                aria-describedby={describedBy(shortNameError, "route-short-name-error")}
                value={draft.shortName}
                disabled={isBusy || pluginManaged}
                placeholder="如：主、备"
                maxLength={MAX_ROUTE_SHORT_NAME_CHARACTERS}
                onChange={(event) => update({ shortName: event.target.value })}
              />
            </Field>
            <Field
              label="线路名（可选）"
              error={nameError}
              errorId="route-name-error"
            >
              <Input
                id="route-name-input"
                aria-label="线路名"
                maxLength={MAX_ROUTE_NAME_CHARACTERS}
                aria-invalid={Boolean(nameError)}
                aria-describedby={describedBy(nameError, "route-name-error")}
                value={draft.name}
                disabled={isBusy || pluginManaged}
                placeholder="留空仅显示短名称"
                onChange={(event) => update({ name: event.target.value })}
              />
            </Field>
          </div>

          {/* 传输类插件线路的协议特性由插件处理，后端也会忽略这里的开关。 */}
          {draft.upstreamProtocol === "openaiResponses" && !pluginTransport && (
            <>
              <p className="rt-form-section">协议特性</p>
              <div className="rt-opt">
                <div className="rt-opt-text">
                  <span>原生远程压缩</span>
                  <small>仅在上游明确支持时开启；未声明的线路由网关按等价方式压缩</small>
                </div>
                <RtSwitch
                  checked={Boolean(draft.supportsRemoteCompaction)}
                  label="原生远程压缩"
                  disabled={isBusy}
                  onChange={(checked) => update({ supportsRemoteCompaction: checked })}
                />
              </div>
              {draft.supportsRemoteCompaction && (
                <div className="rt-field rt-opt-sub">
                  <span className="rt-field-label" id="route-compaction-protocol-label">压缩接口</span>
                  <Select
                    aria-labelledby="route-compaction-protocol-label"
                    value={draft.remoteCompactionProtocol ?? "responses"}
                    disabled={isBusy}
                    optionList={[
                      { label: "原生 Responses（默认）", value: "responses" },
                      { label: "独立压缩接口（兼容）", value: "compactEndpoint" },
                    ]}
                    onChange={(value) => {
                      if (value === "responses" || value === "compactEndpoint") update({ remoteCompactionProtocol: value });
                    }}
                  />
                  <small className="rt-field-hint">
                    {draft.remoteCompactionProtocol === "compactEndpoint"
                      ? "将新式压缩请求转换到 /responses/compact；上游须返回加密压缩结果"
                      : "按 Codex 原始压缩协议发送；若服务商仅支持 /responses/compact，请选择兼容接口"}
                  </small>
                </div>
              )}
              <div className="rt-opt">
                <div className="rt-opt-text">
                  <span>WebSocket</span>
                  <small>优先长连接，使用代理或连接失败时转为流式 HTTP；变更需重启 Codex</small>
                </div>
                <RtSwitch
                  checked={Boolean(draft.supportsWebsockets)}
                  label="WebSocket"
                  disabled={isBusy}
                  onChange={(checked) => update({ supportsWebsockets: checked })}
                />
              </div>
              <div className="rt-opt">
                <div className="rt-opt-text">
                  <span>原生网页搜索</span>
                  <small>仅在上游和所选模型都明确支持时开启</small>
                </div>
                <RtSwitch
                  checked={Boolean(draft.supportsNativeWebSearch)}
                  label="原生网页搜索"
                  disabled={isBusy}
                  onChange={(checked) => update({ supportsNativeWebSearch: checked })}
                />
              </div>
            </>
          )}

          <p className="rt-form-section">高级</p>
          <Field
            label="上游代理（可选）"
            error={proxyError}
            errorId="route-proxy-error"
            hint={pluginTransport ? undefined : PROXY_HINT}
          >
            <Input
              id="route-proxy-input"
              aria-label="上游代理（可选）"
              aria-invalid={Boolean(proxyError)}
              aria-describedby={describedBy(proxyError, "route-proxy-error")}
              value={draft.upstreamProxy || ""}
              disabled={isBusy || pluginTransport}
              placeholder={pluginTransport ? "插件传输不支持线路代理" : "留空使用系统代理"}
              onChange={(event) => update({ upstreamProxy: event.target.value })}
            />
          </Field>

          <div className="rt-field">
            <div className="rt-field-head">
              <span className="rt-field-label">{pluginManaged ? "请求头（由插件管理）" : "自定义请求头"}</span>
              <RtSegment
                label="请求头编辑方式"
                className="is-mini"
                value={headerMode}
                options={[{ value: "rows", label: "键值" }, { value: "json", label: "JSON" }]}
                onChange={switchHeaderMode}
              />
            </div>
            {headerMode === "json" ? (
              <TextArea
                aria-label="请求头（JSON）"
                aria-invalid={Boolean(headerError)}
                aria-describedby={describedBy(headerError, "request-headers-error")}
                error={Boolean(headerError)}
                value={headersText}
                disabled={isBusy}
                readOnly={pluginManaged}
                rows={6}
                spellCheck={false}
                className="font-mono text-xs"
                placeholder={'{"X-Custom-Header": "value"}'}
                onChange={(event) => {
                  setHeadersText(event.target.value);
                  setHeaderError("");
                }}
              />
            ) : (
              <div className="rt-headers" role="group" aria-label="请求头" aria-describedby={describedBy(headerError, "request-headers-error")}>
                {headerRows.length === 0 ? <p className="rt-headers-empty">{pluginManaged ? "插件没有声明请求头" : "未设置自定义请求头"}</p> : null}
                {headerRows.map((row, index) => (
                  <div key={row.id} className="rt-header-row">
                    <input
                      className="rt-input rt-mono"
                      aria-label={`请求头 ${index + 1} 名称`}
                      aria-invalid={Boolean(headerError) || undefined}
                      placeholder="X-Custom-Header"
                      spellCheck={false}
                      value={row.name}
                      disabled={isBusy}
                      readOnly={pluginManaged}
                      onChange={(event) => {
                        const name = event.target.value;
                        setHeaderRows((rows) => rows.map((item) => item.id === row.id ? { ...item, name } : item));
                        setHeaderError("");
                      }}
                    />
                    <input
                      className="rt-input rt-mono"
                      aria-label={`请求头 ${index + 1} 的值`}
                      placeholder="留空表示移除该请求头"
                      spellCheck={false}
                      value={row.value}
                      disabled={isBusy}
                      readOnly={pluginManaged}
                      onChange={(event) => {
                        const value = event.target.value;
                        setHeaderRows((rows) => rows.map((item) => item.id === row.id ? { ...item, value } : item));
                        setHeaderError("");
                      }}
                    />
                    {!pluginManaged && (
                      <button
                        type="button"
                        className="rt-icon-btn is-small"
                        aria-label={`删除请求头 ${row.name || index + 1}`}
                        disabled={isBusy}
                        onClick={() => {
                          setHeaderRows((rows) => rows.filter((item) => item.id !== row.id));
                          setHeaderError("");
                        }}
                      >
                        <IconTrash size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
                {!pluginManaged && (
                  <button
                    type="button"
                    className="rt-btn"
                    disabled={isBusy}
                    onClick={() => setHeaderRows((rows) => [...rows, createHeaderRow()])}
                  >
                    <IconPlus size={13} aria-hidden="true" />
                    <span>添加请求头</span>
                  </button>
                )}
              </div>
            )}
            {headerError
              ? <small id="request-headers-error" className="rt-field-error" role="alert">{headerError}</small>
              : (
                <small className="rt-field-hint">
                  {pluginManaged
                    ? `请求头由插件「${pluginId}」声明，需要调整时请修改该插件的配置`
                    : "Codey 发往上游时附加或覆盖的请求头；值留空（JSON 里写 null）表示移除，认证和协议必需的请求头受保护"}
                </small>
              )}
          </div>
        </div>
      )}
    </RtDrawer>
  );
}
