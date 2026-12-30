import type { OfficialAccount } from "../../../App.types";
import { formatCooldownKind, type AccountCooldownGroup } from "../../../officialAccountCooldown";
import { formatResetTime, remainingPercent, windowCode } from "./formatters";
import type { AccountUsageSnapshot, QuotaWindowSnapshot } from "./types";

export type RouteStatusKind = "invalid" | "disabled" | "cooling" | "exhausted" | "siwcInvalid" | "ok";
export type RouteStatusTone = "danger" | "muted" | "warning" | "success";

export type RouteIssue = {
  kind: Exclude<RouteStatusKind, "ok">;
  label: string;
  detail: string;
};

export type RouteStatus = {
  kind: RouteStatusKind;
  tone: RouteStatusTone;
  label: string;
  detail: string;
  /** 全部命中的状态，按优先级从高到低；第一项即显示的状态。 */
  issues: RouteIssue[];
  /** 被显示状态盖住的其余问题数。 */
  extraCount: number;
  /** 冷却中时最早的恢复时间（Unix 秒），列表行据此自行倒计时。 */
  coolingUntil?: number;
  /** 最早一条冷却到期后是重新判断而不是直接恢复。 */
  coolingRecheck?: boolean;
};

export type RouteStatusInput = {
  enabled: boolean;
  /** 仅官方线路与失效账号行带账号；第三方与插件线路为 null。 */
  account: OfficialAccount | null;
  usage: AccountUsageSnapshot | null | undefined;
  /** 冷却记录仅在冷却与换号开启时传入。 */
  cooldown: AccountCooldownGroup | null | undefined;
  nowMs?: number;
};

const TONES: Record<RouteStatusKind, RouteStatusTone> = {
  invalid: "danger",
  disabled: "muted",
  cooling: "warning",
  exhausted: "warning",
  siwcInvalid: "warning",
  ok: "success",
};

const INVALID_USAGE_REASONS = new Set(["official_account_invalid", "official_account_credential_rejected"]);

/** 账号记录已标记失效，或额度查询刚发现凭据被拒。 */
export function isAccountCredentialInvalid(
  account: Pick<OfficialAccount, "invalid"> | null | undefined,
  usage: Pick<AccountUsageSnapshot, "reason"> | null | undefined,
) {
  return Boolean(account?.invalid) || INVALID_USAGE_REASONS.has(usage?.reason ?? "");
}

export function invalidCredentialText(
  account: Pick<OfficialAccount, "invalidReason"> | null | undefined,
  usage: Pick<AccountUsageSnapshot, "reason" | "message"> | null | undefined,
) {
  if (usage?.reason === "official_account_credential_rejected") return "官方已拒绝该账号的凭据，需要重新添加";
  return account?.invalidReason || usage?.message || "账号凭据已失效";
}

function exhaustedWindows(usage: AccountUsageSnapshot | null | undefined) {
  if (usage?.status !== "ok") return [];
  return [usage.primary, usage.secondary].filter(
    (window): window is QuotaWindowSnapshot => Boolean(window) && remainingPercent(window!.usedPercent) <= 0,
  );
}

/**
 * 一条线路只显示一个状态，按「凭据失效 > 已停用 > 冷却中 > 额度用尽 > 直连失效 > 正常」取最高一项；
 * 其余命中的问题记入 issues，由界面以「+N」提示并在悬停时列出。
 */
export function resolveRouteStatus({ enabled, account, usage, cooldown, nowMs = Date.now() }: RouteStatusInput): RouteStatus {
  const issues: RouteIssue[] = [];
  if (isAccountCredentialInvalid(account, usage)) {
    issues.push({ kind: "invalid", label: "凭据失效", detail: invalidCredentialText(account, usage) });
  }
  if (!enabled) {
    issues.push({ kind: "disabled", label: "已停用", detail: "线路已停用，不参与模型分发" });
  }
  const cooling = cooldown && cooldown.visible.length > 0 ? cooldown.visible[0] : null;
  if (cooling) {
    const reasons = [...new Set(cooling.entries.map((entry) => formatCooldownKind(entry.kind)))];
    issues.push({ kind: "cooling", label: "冷却中", detail: reasons.join("、") || "冷却中" });
  }
  const exhausted = exhaustedWindows(usage);
  if (exhausted.length > 0) {
    const detail = exhausted.map((window) => {
      const reset = formatResetTime(window.resetsAt, nowMs);
      return `${windowCode(window.windowMinutes)} 额度已用尽${reset ? `，${reset.relative}重置` : ""}`;
    }).join("；");
    issues.push({ kind: "exhausted", label: "额度用尽", detail });
  }
  if (account && !account.invalid && account.siwcStatus === "invalid") {
    issues.push({
      kind: "siwcInvalid",
      label: "直连失效",
      detail: account.siwcInvalidReason || "官方直连授权已失效，需要重新授权",
    });
  }
  const top = issues[0];
  if (!top) {
    return { kind: "ok", tone: TONES.ok, label: "正常", detail: "", issues, extraCount: 0 };
  }
  return {
    kind: top.kind,
    tone: TONES[top.kind],
    label: top.label,
    detail: top.detail,
    issues,
    extraCount: issues.length - 1,
    ...(top.kind === "cooling" && cooling ? { coolingUntil: cooling.until, coolingRecheck: cooling.recheck } : {}),
  };
}

/** 「需处理」只统计要用户动手的状态；主动停用的线路不算。 */
export function statusNeedsAttention(status: Pick<RouteStatus, "kind">) {
  return status.kind === "invalid" || status.kind === "cooling" || status.kind === "exhausted" || status.kind === "siwcInvalid";
}
