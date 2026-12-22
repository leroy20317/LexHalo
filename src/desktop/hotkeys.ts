import type { ShortcutItem } from '../types/ui';
import { DEFAULT_SHORTCUTS } from '../content/staticCatalog';

const MOD_TOKEN: Record<string, string> = {
  '⌘': 'Meta',
  '⌃': 'Control',
  '⌥': 'Alt',
  '⇧': 'Shift',
};

export type HotkeyPlatform = 'macos' | 'windows' | 'linux' | 'unknown';

type HotkeyDisplayToken = {
  value: string;
  modifier: boolean;
};

export const UNBOUND_HOTKEY_LABEL = '未设置 / 无';

/** 读取当前九项快捷键结构；未设置或结构无效时使用工厂默认值。 */
export function readShortcuts(value: unknown): ShortcutItem[] {
  const defaults = () => DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
  if (!Array.isArray(value) || value.length !== DEFAULT_SHORTCUTS.length) return defaults();
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of value) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return defaults();
    const item = row as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.keys !== 'string' || rows.has(item.id))
      return defaults();
    rows.set(item.id, item);
  }
  if (DEFAULT_SHORTCUTS.some((item) => !rows.has(item.id))) return defaults();
  return DEFAULT_SHORTCUTS.map((item) => {
    const row = rows.get(item.id)!;
    return {
      ...item,
      keys: row.keys as string,
      hasConflict: Boolean(row.hasConflict),
      conflictMsg: typeof row.conflictMsg === 'string' ? row.conflictMsg : undefined,
    };
  });
}

export function isUnboundHotkey(keys: string | null | undefined): boolean {
  if (keys == null) return true;
  const trimmed = keys.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === 'unbound') return true;
  if (trimmed === '无') return true;
  return trimmed.startsWith('未设置');
}

export function formatHotkeyLabel(
  keys: string | null | undefined,
  platform?: HotkeyPlatform | string,
): string {
  return isUnboundHotkey(keys)
    ? UNBOUND_HOTKEY_LABEL
    : formatHotkeyTokens(keys ?? '', detectHotkeyPlatform(platform))
        .map((token) => token.value)
        .join(detectHotkeyPlatform(platform) === 'macos' ? ' ' : '+');
}

export function formatCapturedHotkey(event: KeyboardEvent): string | null {
  if (event.repeat) return null;
  if (['Shift', 'Control', 'Alt', 'Meta', 'Escape'].includes(event.key)) return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push('⌘');
  if (event.ctrlKey) parts.push('⌃');
  if (event.altKey) parts.push('⌥');
  if (event.shiftKey) parts.push('⇧');
  if (parts.length === 0) return null;
  parts.push(hotkeyToken(event));
  return parts.join(' ');
}

/** Same physical combo, ignoring modifier order and Key/Digit prefixes. */
export function shortcutIdentity(keys: string): string {
  const accelerator = hotkeyToAccelerator(keys);
  if (!accelerator) return '';
  const parts = accelerator.split('+').filter(Boolean);
  const code = parts.pop();
  if (!code) return '';
  const normalizedMods = parts.map((part) => {
    const lower = part.toLowerCase();
    if (['meta', 'super', 'cmd', 'command', 'win'].includes(lower)) return 'super';
    if (['ctrl', 'control'].includes(lower)) return 'control';
    if (['alt', 'option', 'opt'].includes(lower)) return 'alt';
    if (['shift'].includes(lower)) return 'shift';
    return lower;
  });
  normalizedMods.sort();
  const normalized =
    code.startsWith('Key') && code.length === 4
      ? code.slice(3).toLowerCase()
      : code.startsWith('Digit') && code.length === 6
        ? code.slice(5)
        : code.toLowerCase();
  return [...normalizedMods, normalized].join('+');
}

function formatAcceleratorModifier(token: string): string {
  if (MOD_TOKEN[token]) return MOD_TOKEN[token];
  const lower = token.trim().toLowerCase();
  if (['meta', 'super', 'win', 'command', 'cmd', '⌘'].includes(lower)) return 'Meta';
  if (['control', 'ctrl', '⌃'].includes(lower)) return 'Control';
  if (['alt', 'option', 'opt', '⌥'].includes(lower)) return 'Alt';
  if (['shift', '⇧'].includes(lower)) return 'Shift';
  return token;
}

export function hotkeyToAccelerator(keys: string): string {
  if (isUnboundHotkey(keys)) return '';
  const tokens = keys.includes('+')
    ? keys
        .trim()
        .split('+')
        .map((s) => s.trim())
        .filter(Boolean)
    : keys.trim().split(/\s+/).filter(Boolean);
  const last = tokens.at(-1);
  if (!last) return '';
  const mods = tokens.slice(0, -1).map(formatAcceleratorModifier);
  return [...mods, tokenToCode(last)].join('+');
}

/** Converts a native accelerator to the stable internal symbol form. */
export function acceleratorToHotkey(spec: string): string {
  if (isUnboundHotkey(spec)) return UNBOUND_HOTKEY_LABEL;
  const tokens = splitHotkeySpec(spec);
  const last = tokens.at(-1);
  if (!last) return UNBOUND_HOTKEY_LABEL;
  const modifiers = tokens.slice(0, -1).map(formatCanonicalModifier);
  return [...modifiers, formatCanonicalKey(last)].join(' ');
}

/**
 * Formats a stored accelerator for a user-facing keyboard display.
 * `platform` specifies the keyboard display conventions.
 */
export function formatHotkeyTokens(
  spec: string,
  platform: HotkeyPlatform = 'macos',
): HotkeyDisplayToken[] {
  if (isUnboundHotkey(spec)) return [];
  const tokens = splitHotkeySpec(spec);
  const last = tokens.at(-1);
  if (!last) return [];

  const modifiers = tokens.slice(0, -1).map((token) => ({
    value: formatModifier(token, platform),
    modifier: true,
  }));
  return [...modifiers, { value: formatKey(last), modifier: false }];
}

/** Detects the host platform without assuming a browser-only API exists. */
export function detectHotkeyPlatform(source?: string): HotkeyPlatform {
  const value = (source ?? readPlatformHint()).toLowerCase();
  if (value.includes('mac') || value.includes('darwin') || value.includes('iphone')) {
    return 'macos';
  }
  if (value.includes('win')) return 'windows';
  if (value.includes('linux') || value.includes('x11')) return 'linux';
  // Unknown platforms use macOS keyboard symbols.
  return 'macos';
}

function readPlatformHint(): string {
  if (typeof navigator === 'undefined') return 'macos';
  const navigatorWithHints = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  return [navigatorWithHints.userAgentData?.platform, navigator.platform, navigator.userAgent]
    .filter(Boolean)
    .join(' ');
}

function splitHotkeySpec(spec: string): string[] {
  return spec.includes('+')
    ? spec
        .split('+')
        .map((token) => token.trim())
        .filter(Boolean)
    : spec.trim().split(/\s+/).filter(Boolean);
}

function formatModifier(token: string, platform: HotkeyPlatform): string {
  const normalized = token.trim().toLowerCase();
  if (platform === 'macos') {
    if (['meta', 'super', 'win', 'command', 'cmd', '⌘'].includes(normalized)) return '⌘';
    if (['control', 'ctrl', '⌃'].includes(normalized)) return '⌃';
    if (['alt', 'option', 'opt', '⌥'].includes(normalized)) return '⌥';
    if (['shift', '⇧'].includes(normalized)) return '⇧';
    return token;
  }

  if (['meta', 'super', 'win', 'command', 'cmd', '⌘'].includes(normalized)) {
    return platform === 'windows' ? 'Win' : 'Super';
  }
  if (['control', 'ctrl', '⌃'].includes(normalized)) return 'Ctrl';
  if (['alt', 'option', 'opt', '⌥'].includes(normalized)) return 'Alt';
  if (['shift', '⇧'].includes(normalized)) return 'Shift';
  return token;
}

function formatCanonicalModifier(token: string): string {
  const normalized = token.trim().toLowerCase();
  if (['meta', 'super', 'win', 'command', 'cmd', '⌘'].includes(normalized)) return '⌘';
  if (['control', 'ctrl', '⌃'].includes(normalized)) return '⌃';
  if (['alt', 'option', 'opt', '⌥'].includes(normalized)) return '⌥';
  if (['shift', '⇧'].includes(normalized)) return '⇧';
  return token;
}

function formatCanonicalKey(token: string): string {
  const trimmed = token.trim();
  if (trimmed.startsWith('Key') && trimmed.length === 4) return trimmed.slice(3);
  if (trimmed.startsWith('Digit') && trimmed.length === 6) return trimmed.slice(5);
  return trimmed;
}

function formatKey(token: string): string {
  const trimmed = token.trim();
  if (trimmed === ' ' || trimmed.toLowerCase() === 'space') return '空格';
  if (trimmed.toLowerCase() === 'escape' || trimmed === 'Esc') return 'Esc';
  if (trimmed.toLowerCase() === 'enter' || trimmed === 'Return') return '回车';
  if (trimmed.toLowerCase() === 'backspace') return '退格';
  if (trimmed.toLowerCase() === 'tab') return 'Tab';
  if (trimmed.startsWith('Key') && trimmed.length === 4) return trimmed.slice(3);
  if (trimmed.startsWith('Digit') && trimmed.length === 6) return trimmed.slice(5);
  return trimmed;
}

function hotkeyToken(event: KeyboardEvent): string {
  if (event.code === 'Space' || event.key === ' ') return 'Space';
  if (event.code.startsWith('Key') && event.code.length === 4) return event.code.slice(3);
  if (event.code.startsWith('Digit') && event.code.length === 6) return event.code.slice(5);
  if (event.key.length === 1) return event.key.toUpperCase();
  return event.key;
}

function tokenToCode(token: string): string {
  if (token === 'Space') return 'Space';
  if (/^[A-Z]$/.test(token)) return `Key${token}`;
  if (/^[0-9]$/.test(token)) return `Digit${token}`;
  return token;
}
