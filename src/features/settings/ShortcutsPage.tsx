import type { ShortcutItem } from '../../types/ui';
import { DEFAULT_SHORTCUTS } from '../../content/staticCatalog';
import { HotkeyKeys } from '../../components/HotkeyKeys';
import { Button, SectionHeader } from '../../components/ui';
import { formatHotkeyLabel, hotkeyToAccelerator, isUnboundHotkey } from '../../desktop/hotkeys';

const TRANSLATE_SHORTCUT_IDS = [
  'sc-summon',
  'sc-selection',
  'sc-screenshot-trans',
  'sc-clipboard-trans',
];

const OCR_SHORTCUT_IDS = [
  'sc-screenshot-ocr',
  'sc-silent-ocr',
  'sc-file-ocr',
  'sc-clipboard-ocr',
  'sc-ocr-window',
];

const SHORTCUT_GROUPS = [
  { id: 'translate', title: '翻译与浮窗操作', ids: TRANSLATE_SHORTCUT_IDS },
  { id: 'ocr', title: '截图与文字识别', ids: OCR_SHORTCUT_IDS },
] as const;

export function shortcutRowLabel(id: string): string {
  return DEFAULT_SHORTCUTS.find((item) => item.id === id)?.label ?? '快捷键';
}

export interface ShortcutsPageProps {
  shortcuts: ShortcutItem[];
  shortcutLiveErrors: string[];
  isDesktop: boolean;
  isWindows: boolean;
  runtimePlatform: 'macos' | 'windows' | 'linux' | 'other';
  shortcutUpdating: boolean;
  shortcutStarting: boolean;
  recordingId: string | null;
  onToggleRecord: (scId: string) => void;
  onCancelRecording: (reason?: string) => void;
  onRestoreDefault: (scId: string) => void;
  onClearHotkey: (scId: string) => void;
}

export function ShortcutsPage({
  shortcuts,
  shortcutLiveErrors,
  isDesktop,
  isWindows,
  runtimePlatform,
  shortcutUpdating,
  shortcutStarting,
  recordingId,
  onToggleRecord,
  onCancelRecording,
  onRestoreDefault,
  onClearHotkey,
}: ShortcutsPageProps) {
  return (
    <div id="screen-settings-shortcuts" data-screen="settings-shortcuts" className="space-y-6 pb-6">
      <div>
        <SectionHeader
          title="快捷键"
          description="管理应用全局与窗口快捷键。点击按键录制新组合，Esc 取消；与已有快捷键或系统快捷键冲突时不会保存。"
        />
        {isDesktop && shortcutLiveErrors.length > 0 ? (
          <p className="mt-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
            {shortcutLiveErrors.join('；')}
          </p>
        ) : null}
      </div>

      {SHORTCUT_GROUPS.map((group) => {
        const groupShortcuts = shortcuts.filter((sc) => group.ids.includes(sc.id));
        return (
          <section
            key={group.id}
            aria-labelledby={`shortcut-group-${group.id}`}
            className="space-y-2"
          >
            <h4
              id={`shortcut-group-${group.id}`}
              className="text-xs font-semibold text-ink-secondary"
            >
              {group.title}
            </h4>
            <div className="divide-y divide-hairline rounded-xl border border-hairline bg-surface shadow-2xs">
              {groupShortcuts.map((sc) => {
                const isDefault =
                  hotkeyToAccelerator(sc.keys) === hotkeyToAccelerator(sc.defaultKeys);
                const isClear = isUnboundHotkey(sc.keys);
                const isBusy = shortcutUpdating || shortcutStarting || recordingId !== null;
                const isRecordingThis = recordingId === sc.id;
                const label = shortcutRowLabel(sc.id);

                return (
                  <div
                    key={sc.id}
                    role="group"
                    aria-label={label}
                    className="flex flex-col px-4 py-2.5 transition-colors hover:bg-surface-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="min-w-0 flex-1 truncate text-sm font-normal text-ink">
                        {label}
                      </span>
                      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                        <div className="flex w-[160px] shrink-0 items-center justify-center">
                          {isRecordingThis ? (
                            <div className="flex h-7 w-full items-center justify-between gap-1 rounded-md border border-accent/40 bg-accent-soft px-2 shadow-2xs">
                              <span className="animate-pulse truncate text-xs font-semibold text-accent">
                                请按快捷键
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`取消录制 ${label}`}
                                onPress={() => onCancelRecording('已取消')}
                                className="h-5 shrink-0 rounded px-1.5 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                              >
                                取消
                              </Button>
                            </div>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              isDisabled={
                                shortcutUpdating || shortcutStarting || recordingId !== null
                              }
                              onPress={() => onToggleRecord(sc.id)}
                              aria-label={formatHotkeyLabel(sc.keys, runtimePlatform)}
                              className="flex h-7 w-full items-center justify-center rounded-md border border-hairline bg-subtle text-ink hover:border-hairline-strong hover:bg-accent-soft"
                            >
                              <HotkeyKeys keys={sc.keys} platform={runtimePlatform} compact />
                            </Button>
                          )}
                        </div>

                        <div className="flex w-[124px] shrink-0 items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            isDisabled={isBusy || isDefault}
                            aria-label={`恢复默认 ${label}`}
                            onPress={() => onRestoreDefault(sc.id)}
                            className="h-7 rounded-md px-2 text-xs text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                          >
                            恢复默认
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            isDisabled={isBusy || isClear}
                            aria-label={`清除 ${label}`}
                            onPress={() => onClearHotkey(sc.id)}
                            className="h-7 rounded-md px-2 text-xs text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                          >
                            清除
                          </Button>
                        </div>
                      </div>
                    </div>

                    {sc.hasConflict ? (
                      <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-danger/30 bg-danger-soft p-2 text-xs text-danger">
                        <span>{sc.conflictMsg}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          isDisabled={shortcutUpdating || shortcutStarting || recordingId !== null}
                          onPress={() => onRestoreDefault(sc.id)}
                          className="rounded bg-danger px-2 py-0.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-40"
                        >
                          恢复默认
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      <section aria-labelledby="shortcut-group-inapp" className="space-y-2">
        <h4 id="shortcut-group-inapp" className="text-xs font-semibold text-ink-secondary">
          应用内快捷键
        </h4>
        <div className="divide-y divide-hairline rounded-xl border border-hairline bg-surface shadow-2xs">
          <div
            role="group"
            aria-label="偏好设置"
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 truncate">
              <span className="truncate text-sm font-normal text-ink">偏好设置</span>
              <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                应用内固定
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              <div className="flex h-7 w-[160px] shrink-0 items-center justify-center rounded-md border border-hairline bg-subtle px-2.5">
                <HotkeyKeys
                  keys={isWindows ? 'Ctrl+,' : 'Meta+,'}
                  platform={runtimePlatform}
                  compact
                />
              </div>
              <div className="w-[124px] shrink-0 max-sm:hidden" aria-hidden="true" />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
