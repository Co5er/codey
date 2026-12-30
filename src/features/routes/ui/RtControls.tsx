import type { CSSProperties, MouseEvent, ReactNode } from "react";

import type { QuotaTone } from "../model/formatters";
import type { RouteStatusTone } from "../model/routeStatus";
import { cx } from "./RtPopover";

export type RtSwitchProps = {
  checked: boolean;
  /** 无障碍名称；开关本身不带可见文字。 */
  label: string;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** 正在保存：保持当前显示并暂时不可操作。 */
  busy?: boolean;
  title?: string;
  className?: string;
  autoFocus?: boolean;
};

/** 即时生效的开关。用原生按钮承载 switch 语义，空格与回车由浏览器处理。 */
export function RtSwitch({ checked, label, onChange, disabled = false, busy = false, title, className, autoFocus }: RtSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      title={title}
      autoFocus={autoFocus}
      className={cx("rt-switch", busy && "is-busy", className)}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        onChange(!checked);
      }}
    />
  );
}

/** 剩余额度细条。数值由旁边的文字给出，细条本身对读屏隐藏。 */
export function RtMeter({ value, tone = "normal", className }: { value: number; tone?: QuotaTone; className?: string }) {
  const width = Math.max(0, Math.min(100, value));
  return (
    <span className={cx("rt-meter", className)} aria-hidden="true">
      <span className={cx("rt-meter-fill", tone !== "normal" && `is-${tone}`)} style={{ width: `${width}%` }} />
    </span>
  );
}

/** 短名称色块头像；色相由线路类型与 ID 决定，明暗主题各有一组亮度与饱和度。 */
export function RtAvatar({ text, hue, muted = false, className }: {
  text: string;
  hue: number;
  muted?: boolean;
  className?: string;
}) {
  const characters = Array.from(text);
  return (
    <span
      className={cx("rt-avatar", characters.length > 2 && "is-small", muted && "is-muted", className)}
      style={{ "--rt-hue": hue } as CSSProperties}
      aria-hidden="true"
    >
      {text}
    </span>
  );
}

export function RtDot({ tone, className }: { tone: RouteStatusTone; className?: string }) {
  return <span className={cx("rt-dot", `is-${tone}`, className)} aria-hidden="true" />;
}

/** 分段选择：同一行里互斥的几个选项。 */
export function RtSegment<T extends string>({ label, value, options, onChange, className }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode; count?: number; tone?: "attention"; disabled?: boolean; title?: string }>;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div className={cx("rt-seg", className)} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={cx("rt-seg-item", option.tone === "attention" && "is-attention")}
          aria-pressed={value === option.value}
          disabled={option.disabled}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
          {option.count !== undefined ? <span className="rt-seg-count">{option.count}</span> : null}
        </button>
      ))}
    </div>
  );
}
