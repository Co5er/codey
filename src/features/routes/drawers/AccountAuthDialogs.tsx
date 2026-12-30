import { useEffect, useMemo, useRef, useState } from "react";
import { IconFolderOpen } from "@tabler/icons-react";

import { invoke } from "../../../api";
import { errorText } from "../../../appUtils";
import type { Confirmation, OfficialAccount, OfficialAccountsResult } from "../../../App.types";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  TextArea,
} from "../../../components/ui";
import { downloadResource } from "../../codex-extensions/download";
import { OfficialLoginCallback } from "../../../OfficialLoginCallback";
import { useOfficialAccountLoginPoll } from "../../../useOfficialAccountLoginPoll";
import type { OfficialTelemetry } from "../data/useOfficialTelemetry";
import { accountLabel } from "../model/formatters";

type Notice = { tone: "success" | "info" | "error"; text: string };
type LoginStart = { loginId: string; authUrl: string; browserOpened?: boolean; callbackWarning?: string | null };
type OfficialAccountCredentialExport = { status?: string; fileName: string; content: string };

const MANUAL_CREDENTIAL_MAX_BYTES = 64 * 1024;

// 关闭时保留最后的内容，让弹窗完成 100ms 退出动画。
function useLazyDialogValue<T>(value: T | null) {
  const [retained, setRetained] = useState(value);
  useEffect(() => {
    if (value === retained) return;
    if (value !== null) {
      setRetained(value);
      return;
    }
    const timer = setTimeout(() => setRetained(null), 150);
    return () => clearTimeout(timer);
  }, [value, retained]);
  return value ?? retained;
}

export type AccountAuthOptions = {
  telemetry: Pick<OfficialTelemetry, "accounts" | "pending" | "setPending" | "disabled" | "applyAccountMutation" | "refreshAccounts">;
  maskSensitive: boolean;
  onNotice: (notice: Notice) => void;
  /** 切换登录身份、停用直连与移除账号都交给控制台统一的确认弹窗。 */
  onRequestConfirmation: (confirmation: Confirmation) => void;
};

/**
 * 官方账号的登录与凭据操作：浏览器 OAuth 登录、官方直连（SIWC）授权、手动粘贴或导入凭据、
 * 导出、切换登录身份与移除。弹窗状态与进行中的操作都收在这里，线路行、展开卡和菜单共用同一套入口。
 */
export function useAccountAuth({ telemetry, maskSensitive, onNotice, onRequestConfirmation }: AccountAuthOptions) {
  const { accounts, pending, setPending, disabled, applyAccountMutation, refreshAccounts } = telemetry;
  const [login, setLogin] = useState<LoginStart | null>(null);
  const [loginError, setLoginError] = useState("");
  const [copied, setCopied] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState("");
  const [manualFileReading, setManualFileReading] = useState(false);
  const [manualFileName, setManualFileName] = useState("");
  // SIWC 二次授权与添加账号的登录共用轮询形态，但作用于既有账号。
  const [siwcLogin, setSiwcLogin] = useState<(LoginStart & { accountId: string }) | null>(null);
  const [siwcError, setSiwcError] = useState("");
  const [siwcCopied, setSiwcCopied] = useState(false);
  const loginRef = useRef<LoginStart | null>(null);
  loginRef.current = login;
  const siwcLoginRef = useRef<(LoginStart & { accountId: string }) | null>(null);
  siwcLoginRef.current = siwcLogin;
  const manualFileInputRef = useRef<HTMLInputElement | null>(null);
  const manualFileReadSequenceRef = useRef(0);
  const accountsRef = useRef<readonly OfficialAccount[]>([]);
  accountsRef.current = accounts ?? [];
  const label = (account: OfficialAccount) => accountLabel(account, maskSensitive);

  useOfficialAccountLoginPoll({
    loginId: login?.loginId,
    command: "poll_official_account_login",
    onSuccess: (result) => {
      applyAccountMutation(result);
      setLogin(null);
      onNotice({ tone: "success", text: result.warning ? `账号已添加；${result.warning}` : "官方账号已添加" });
    },
    onError: setLoginError,
    expiredMessage: "登录已过期，请重新开始",
    failedMessage: "登录失败",
  });
  useOfficialAccountLoginPoll({
    loginId: siwcLogin?.loginId,
    command: "poll_official_account_siwc",
    onSuccess: (result) => {
      applyAccountMutation(result, siwcLogin?.accountId);
      setSiwcLogin(null);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `已启用官方直连；${result.warning}` : "已启用官方直连，对话将通过 OpenAI 官方通道调用订阅",
      });
    },
    onError: setSiwcError,
    expiredMessage: "授权已过期，请重新开始",
    failedMessage: "授权失败",
  });

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!siwcCopied) return;
    const timer = setTimeout(() => setSiwcCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [siwcCopied]);

  async function startLogin() {
    setPending("login");
    try {
      const result = await invoke<LoginStart>("start_official_account_login");
      setLoginError("");
      setCopied(false);
      setLogin(result);
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  async function closeLogin() {
    const current = loginRef.current;
    if (!current) return;
    loginRef.current = null;
    setLogin(null);
    try {
      await invoke("cancel_official_account_login", { loginId: current.loginId });
    } catch {
      // 登录会话会自行过期，无需提示。
    }
  }

  async function copyAuthUrl() {
    if (!login) return;
    try {
      await navigator.clipboard.writeText(login.authUrl);
      setCopied(true);
    } catch {
      setCopied(false);
      onNotice({ tone: "info", text: "无法访问剪贴板，请手动复制登录链接" });
    }
  }

  async function startSiwc(account: OfficialAccount) {
    setPending(`siwc:${account.id}`);
    try {
      const result = await invoke<LoginStart>("start_official_account_siwc", { accountId: account.id });
      setSiwcError("");
      setSiwcCopied(false);
      setSiwcLogin({ ...result, accountId: account.id });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  async function closeSiwc() {
    const current = siwcLoginRef.current;
    if (!current) return;
    siwcLoginRef.current = null;
    setSiwcLogin(null);
    try {
      await invoke("cancel_official_account_siwc", { loginId: current.loginId });
    } catch {
      // 授权会话会自行过期，无需提示。
    }
  }

  async function copySiwcUrl() {
    if (!siwcLogin) return;
    try {
      await navigator.clipboard.writeText(siwcLogin.authUrl);
      setSiwcCopied(true);
    } catch {
      setSiwcCopied(false);
      onNotice({ tone: "info", text: "无法访问剪贴板，请手动复制授权链接" });
    }
  }

  function restartSiwc() {
    if (!siwcLogin) return;
    const account = accountsRef.current.find((item) => item.id === siwcLogin.accountId);
    setSiwcLogin(null);
    if (account) void startSiwc(account);
  }

  async function executeRemoveSiwc(account: OfficialAccount) {
    setPending(`siwc-remove:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("remove_official_account_siwc", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `已停用官方直连；${result.warning}` : "已停用官方直连，对话恢复默认通道",
      });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  /** 已启用时询问后停用并撤销授权；未启用或已失效时发起授权。 */
  function toggleSiwc(account: OfficialAccount) {
    if (disabled) return;
    if ((account.siwcStatus ?? "none") !== "active") {
      void startSiwc(account);
      return;
    }
    onRequestConfirmation({
      action: "disable-official-account-siwc",
      title: `停用「${label(account)}」的官方直连？`,
      description: "将撤销授权并恢复默认通道；账号的额度查询与登录不受影响。",
      confirmLabel: "停用直连",
      run: () => void executeRemoveSiwc(account),
    });
  }

  function cancelManualFileRead() {
    manualFileReadSequenceRef.current += 1;
    setManualFileReading(false);
    setManualFileName("");
  }

  function openManual() {
    cancelManualFileRead();
    setManualError("");
    setManualInput("");
    if (manualFileInputRef.current) manualFileInputRef.current.value = "";
    setManualOpen(true);
  }

  function closeManual() {
    if (!manualOpen || pending === "manual") return;
    cancelManualFileRead();
    setManualOpen(false);
    setManualInput("");
    setManualError("");
    if (manualFileInputRef.current) manualFileInputRef.current.value = "";
  }

  async function readManualFile(file: File) {
    const request = ++manualFileReadSequenceRef.current;
    setManualError("");
    setManualFileName("");
    setManualInput("");
    setManualFileReading(true);
    try {
      if (!file.name.toLowerCase().endsWith(".json")) {
        throw new Error("请选择 .json 格式的账号文件");
      }
      if (file.size > MANUAL_CREDENTIAL_MAX_BYTES) {
        throw new Error("账号文件不能超过 64 KiB");
      }
      const content = await file.text();
      if (request !== manualFileReadSequenceRef.current) return;
      setManualInput(content);
      setManualFileName(file.name);
    } catch (error) {
      if (request === manualFileReadSequenceRef.current) {
        setManualError(error instanceof Error ? error.message : `无法读取账号文件：${errorText(error)}`);
      }
    } finally {
      if (request === manualFileReadSequenceRef.current) setManualFileReading(false);
    }
  }

  function changeManualInput(value: string) {
    if (!manualOpen) return;
    if (manualFileReading) cancelManualFileRead();
    setManualFileName("");
    setManualInput(value);
    if (manualError) setManualError("");
  }

  async function submitManual() {
    if (!manualOpen || manualFileReading || pending === "manual") return;
    const credential = manualInput.trim();
    if (!credential) {
      setManualError("请粘贴 Refresh Token 或 OAuth JSON");
      return;
    }
    setPending("manual");
    setManualError("");
    try {
      const result = await invoke<OfficialAccountsResult>("import_official_account_credential", { credential });
      applyAccountMutation(result);
      cancelManualFileRead();
      setManualOpen(false);
      setManualInput("");
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning ? `账号已添加；${result.warning}` : "官方账号已添加",
      });
    } catch (error) {
      setManualError(errorText(error));
    } finally {
      setPending(null);
    }
  }

  async function exportAccount(account: OfficialAccount) {
    const pendingKey = `export:${account.id}`;
    setPending(pendingKey);
    try {
      const result = await invoke<OfficialAccountCredentialExport>(
        "export_official_account_credential",
        { accountId: account.id },
      );
      if (
        typeof result.fileName !== "string"
        || result.fileName.trim() === ""
        || typeof result.content !== "string"
        || result.content.trim() === ""
      ) {
        throw new Error("账号文件内容无效，请重试");
      }
      downloadResource(result.fileName, result.content, "application/json;charset=utf-8");
      onNotice({ tone: "success", text: "账号文件已导出，请妥善保管，不要分享给他人" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending((current) => current === pendingKey ? null : current);
    }
  }

  async function importCurrent() {
    setPending("import");
    try {
      const result = await invoke<OfficialAccountsResult>("import_current_codex_login");
      applyAccountMutation(result);
      onNotice({ tone: "success", text: "已导入当前 Codex 登录的官方账号" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  async function setDefault(account: OfficialAccount) {
    setPending(`default:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("set_default_official_account", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({
        tone: result.warning ? "info" : "success",
        text: result.warning
          ? `已切换默认官方账号；${result.warning}`
          : result.restartRequired
            ? "已切换默认官方账号，Codex 重启后以该账号登录"
            : "已切换默认官方账号；本地路由已即时切换，Codex 其余登录态在重启后完全生效",
      });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
      // 失败原因可能是账号已失效，重读列表即可显示失效标识。
      void refreshAccounts(true);
    } finally {
      setPending(null);
    }
  }

  // 切换会改动 Codex 登录身份，先弹确认窗。
  function askSetDefault(account: OfficialAccount) {
    if (disabled) return;
    onRequestConfirmation({
      action: "set-default-official-account",
      title: `切换默认官方账号为「${label(account)}」？`,
      description: "默认账号决定 Codex 的登录身份；本地路由会即时切换，其余登录态在重启后完全生效。",
      confirmLabel: "设为默认",
      run: () => void setDefault(account),
    });
  }

  async function executeRemove(account: OfficialAccount) {
    setPending(`remove:${account.id}`);
    try {
      const result = await invoke<OfficialAccountsResult>("remove_official_account", { accountId: account.id });
      applyAccountMutation(result, account.id);
      onNotice({ tone: result.warning ? "info" : "success", text: result.warning ? `账号已移除；${result.warning}` : "官方账号已移除" });
    } catch (error) {
      onNotice({ tone: "error", text: errorText(error) });
    } finally {
      setPending(null);
    }
  }

  function askRemove(account: OfficialAccount) {
    if (disabled) return;
    onRequestConfirmation({
      action: "delete-official-account",
      title: `移除官方账号「${label(account)}」？`,
      description: account.isDefault
        ? "它是当前默认账号，移除后 Codex 将退出该账号登录。"
        : "确定要移除该官方账号吗？移除后将无法继续使用该账号。",
      confirmLabel: "移除账号",
      run: () => void executeRemove(account),
    });
  }

  return {
    pending,
    disabled,
    startLogin,
    importCurrent,
    openManual,
    toggleSiwc,
    exportAccount,
    askSetDefault,
    askRemove,
    dialogs: {
      login,
      loginError,
      copied,
      closeLogin,
      copyAuthUrl,
      siwcLogin,
      siwcError,
      siwcCopied,
      closeSiwc,
      copySiwcUrl,
      restartSiwc,
      manualOpen,
      manualInput,
      manualError,
      manualFileReading,
      manualFileName,
      manualFileInputRef,
      closeManual,
      readManualFile,
      changeManualInput,
      submitManual,
    },
  };
}

export type AccountAuth = ReturnType<typeof useAccountAuth>;

/** 承载官方账号登录、官方直连授权与手动导入凭据的三个弹窗。 */
export function AccountAuthDialogs({ auth, popupContainer }: { auth: AccountAuth; popupContainer: HTMLElement | null }) {
  const { pending, disabled, dialogs } = auth;
  const { login, loginError, siwcLogin, siwcError, manualOpen, manualInput, manualError, manualFileName, manualFileReading } = dialogs;
  const loginDialog = useLazyDialogValue(login);
  const siwcDialog = useLazyDialogValue(siwcLogin);
  const manualDialog = useLazyDialogValue(useMemo(() => manualOpen ? {
    input: manualInput, error: manualError, fileName: manualFileName, reading: manualFileReading,
  } : null, [manualOpen, manualInput, manualError, manualFileName, manualFileReading]));

  return (
    <>
      {loginDialog !== null ? (
        <Dialog open={login !== null} onOpenChange={(open) => { if (!open && login) void dialogs.closeLogin(); }}>
          <DialogContent className="rt-auth-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>添加官方账号</DialogTitle>
              <DialogDescription>
                {loginDialog.browserOpened === false
                  ? "未能自动打开浏览器，请复制下方链接手动打开并完成 ChatGPT 登录。"
                  : "已在系统浏览器打开 ChatGPT 登录页，完成登录后会自动回到这里。"}
              </DialogDescription>
            </DialogHeader>
            <div className="rt-scope rt-auth-body">
              <code className="rt-auth-url" title={loginDialog.authUrl}>{loginDialog.authUrl}</code>
              {loginError
                ? <small className="rt-field-error" role="alert">{loginError}</small>
                : <small className="rt-auth-waiting">等待浏览器完成登录…（10 分钟内有效）</small>}
            </div>
            <OfficialLoginCallback
              key={loginDialog.loginId}
              loginId={loginDialog.loginId}
              command="submit_official_account_login_callback"
              disabled={!login || Boolean(loginError)}
              warning={loginDialog.callbackWarning}
            />
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!login} onClick={() => void dialogs.copyAuthUrl()}>
                {dialogs.copied ? "已复制" : "复制登录链接"}
              </Button>
              {loginError ? (
                <Button size="sm" disabled={!login || pending === "login"} onClick={() => { if (login) void auth.startLogin(); }}>重新开始</Button>
              ) : (
                <Button variant="secondary" size="sm" disabled={!login} onClick={() => void dialogs.closeLogin()}>取消</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {siwcDialog !== null ? (
        <Dialog open={siwcLogin !== null} onOpenChange={(open) => { if (!open && siwcLogin) void dialogs.closeSiwc(); }}>
          <DialogContent className="rt-auth-dialog" container={popupContainer}>
            <DialogHeader>
              <DialogTitle>启用官方直连</DialogTitle>
              <DialogDescription>
                {siwcDialog.browserOpened === false
                  ? "未能自动打开浏览器，请复制下方链接手动打开并完成授权。"
                  : "已在系统浏览器打开授权页。授权后将通过 OpenAI 官方通道调用你的 ChatGPT 订阅，完成后会自动回到这里。"}
              </DialogDescription>
            </DialogHeader>
            <div className="rt-scope rt-auth-body">
              <code className="rt-auth-url" title={siwcDialog.authUrl}>{siwcDialog.authUrl}</code>
              {siwcError
                ? <small className="rt-field-error" role="alert">{siwcError}</small>
                : <small className="rt-auth-waiting">等待浏览器完成授权…（10 分钟内有效）</small>}
            </div>
            <OfficialLoginCallback
              key={siwcDialog.loginId}
              loginId={siwcDialog.loginId}
              command="submit_official_account_siwc_callback"
              disabled={!siwcLogin || Boolean(siwcError)}
              warning={siwcDialog.callbackWarning}
            />
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!siwcLogin} onClick={() => void dialogs.copySiwcUrl()}>
                {dialogs.siwcCopied ? "已复制" : "复制授权链接"}
              </Button>
              {siwcError ? (
                <Button size="sm" disabled={!siwcLogin} onClick={dialogs.restartSiwc}>重新开始</Button>
              ) : (
                <Button variant="secondary" size="sm" disabled={!siwcLogin} onClick={() => void dialogs.closeSiwc()}>取消</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {manualDialog !== null ? (
        <Dialog open={manualOpen} onOpenChange={(open) => { if (!open) dialogs.closeManual(); }}>
          <DialogContent
            className="sm:w-[520px]"
            container={popupContainer}
            onEscapeKeyDown={(event) => { if (pending === "manual") event.preventDefault(); }}
            onPointerDownOutside={(event) => { if (pending === "manual") event.preventDefault(); }}
          >
            <DialogHeader>
              <DialogTitle>手动添加官方账号</DialogTitle>
              <DialogDescription>
                粘贴 Refresh Token 或 OAuth JSON，也可以选择其他 Codey 导出的账号文件。只含 Refresh Token 时会向官方换取登录；已含 access token 的 JSON 直接保存，不会轮换来源令牌。
              </DialogDescription>
            </DialogHeader>
            <div className="rt-scope rt-auth-body">
              <div className="rt-auth-file">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!manualOpen || pending === "manual" || manualFileReading}
                  loading={manualDialog.reading}
                  onClick={() => dialogs.manualFileInputRef.current?.click()}
                >
                  <IconFolderOpen size={14} aria-hidden="true" />
                  {manualDialog.reading ? "正在读取" : "选择账号文件"}
                </Button>
                <span className="rt-auth-file-help">仅支持 .json，最多 64 KiB</span>
                <input
                  ref={dialogs.manualFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  aria-label="选择 Codey 导出的账号文件"
                  disabled={!manualOpen || pending === "manual" || manualFileReading}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (manualOpen && file) void dialogs.readManualFile(file);
                  }}
                />
              </div>
              <TextArea
                aria-label="Refresh Token 或 OAuth JSON"
                aria-invalid={Boolean(manualDialog.error)}
                error={Boolean(manualDialog.error)}
                autoFocus
                autoComplete="off"
                className="min-h-[148px] resize-y font-mono text-xs leading-relaxed"
                disabled={!manualOpen || pending === "manual"}
                placeholder="Refresh Token 或 OAuth JSON"
                spellCheck={false}
                value={manualDialog.input}
                onChange={(event) => dialogs.changeManualInput(event.target.value)}
              />
              {manualDialog.fileName ? (
                <small className="rt-auth-waiting">已载入 {manualDialog.fileName}，请检查内容后添加</small>
              ) : null}
              {manualDialog.error ? <small className="rt-field-error" role="alert">{manualDialog.error}</small> : null}
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={!manualOpen || pending === "manual"} onClick={dialogs.closeManual}>取消</Button>
              <Button
                size="sm"
                disabled={!manualOpen || disabled || manualFileReading || manualInput.trim() === ""}
                loading={pending === "manual"}
                onClick={() => void dialogs.submitManual()}
              >
                添加
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
