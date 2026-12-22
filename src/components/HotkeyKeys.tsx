import {
  detectHotkeyPlatform,
  formatHotkeyTokens,
  formatHotkeyLabel,
  isUnboundHotkey,
  type HotkeyPlatform,
} from '../desktop/hotkeys';

export interface HotkeyKeysProps {
  keys: string | null | undefined;
  platform?: HotkeyPlatform | string;
  className?: string;
  compact?: boolean;
}

/** Compact, platform-aware keyboard shortcut display for settings rows. */
export function HotkeyKeys({ keys, platform, className, compact = false }: HotkeyKeysProps) {
  const resolvedPlatform = detectHotkeyPlatform(platform);
  if (isUnboundHotkey(keys)) {
    return <span className={className}>未设置 / 无</span>;
  }

  const tokens = formatHotkeyTokens(keys ?? '', resolvedPlatform);
  const label = formatHotkeyLabel(keys ?? '', resolvedPlatform);
  if (compact && resolvedPlatform !== 'macos' && tokens.length >= 3) {
    return (
      <span
        className={['inline-flex min-w-0 max-w-full overflow-hidden', className]
          .filter(Boolean)
          .join(' ')}
        data-hotkey-platform={resolvedPlatform}
        title={label}
      >
        <kbd className="min-w-0 truncate rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 text-center font-mono text-[11px] font-semibold text-ink shadow-2xs">
          {label}
        </kbd>
      </span>
    );
  }
  return (
    <span
      className={['inline-flex min-w-0 max-w-full items-center gap-1 overflow-hidden', className]
        .filter(Boolean)
        .join(' ')}
      data-hotkey-platform={resolvedPlatform}
      title={label}
    >
      {tokens.map((token, index) => (
        <span key={`${token.value}-${index}`} className="inline-flex items-center gap-1">
          {index > 0 && resolvedPlatform !== 'macos' ? (
            <span aria-hidden="true" className="text-ink-muted">
              +
            </span>
          ) : null}
          <kbd className="min-w-6 rounded-md border border-hairline-strong bg-surface px-1.5 py-0.5 text-center font-mono text-xs font-semibold text-ink shadow-2xs">
            {token.value}
          </kbd>
        </span>
      ))}
    </span>
  );
}
