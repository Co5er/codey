import { useEffect, useRef, useState } from "react";

import { invoke } from "./api";
import { errorText } from "./appUtils";
import { Button, TextArea } from "./components/ui";

type Props = {
  loginId: string;
  command: "submit_official_account_login_callback" | "submit_official_account_siwc_callback";
  disabled?: boolean;
  warning?: string | null;
};

// The parent keys this form by loginId, so closing/restarting clears the receipt.
export function OfficialLoginCallback({ loginId, command, disabled = false, warning }: Props) {
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  async function submit() {
    if (disabled || busy.current || accepted) return;
    const credential = input.trim();
    if (!credential) {
      setError("请粘贴浏览器地址栏中的完整回执链接");
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    try {
      // The existing credential field is redacted by the command logger.
      await invoke(command, { loginId, credential });
      if (!alive.current) return;
      setInput("");
      setAccepted(true);
    } catch (failure) {
      if (!alive.current) return;
      busy.current = false;
      setError(errorText(failure));
    } finally {
      if (alive.current) setPending(false);
    }
  }

  return (
    <div className="official-login-body border-t border-border pt-3">
      <strong className="text-sm">手动提交回执</strong>
      <small className="official-login-waiting">
        在浏览器完成授权后，如果返回页面无法访问，请复制地址栏中的完整回执链接粘贴到这里。
      </small>
      {warning ? <small role="status">{warning}</small> : null}
      <TextArea
        aria-label="授权回执链接"
        autoComplete="off"
        className="min-h-[84px] resize-y font-mono text-xs"
        disabled={disabled || pending || accepted}
        maxLength={16 * 1024}
        placeholder="粘贴本次授权返回的完整链接"
        spellCheck={false}
        value={input}
        onChange={(event) => {
          setInput(event.target.value);
          setError("");
        }}
      />
      {error ? <small className="official-accounts-error" role="alert">{error}</small> : null}
      {accepted ? <small role="status">回执已接收，正在验证授权…</small> : null}
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || pending || accepted || input.trim() === ""}
        loading={pending}
        onClick={() => void submit()}
      >
        提交回执
      </Button>
    </div>
  );
}
