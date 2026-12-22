import { Check } from 'lucide-react';
import { Button, SectionHeader } from '../../components/ui';

export interface NetworkProxyPanelProps {
  proxyMode: 'direct' | 'system' | 'custom';
  proxyDraftEnabled: boolean;
  proxyDraftScheme: 'http' | 'socks5';
  proxyDraftHost: string;
  proxyDraftPort: string;
  proxyDraftUsername: string;
  proxyDraftPassword: string;
  proxyFormError: string | null;
  onSelectBuiltin: (mode: 'system' | 'direct') => void;
  onSelectCustom: () => void;
  onSchemeChange: (scheme: 'http' | 'socks5') => void;
  onHostChange: (value: string) => void;
  onPortChange: (value: string) => void;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onRevert: () => void;
  onSave: () => void;
}

export function NetworkProxyPanel({
  proxyMode,
  proxyDraftEnabled,
  proxyDraftScheme,
  proxyDraftHost,
  proxyDraftPort,
  proxyDraftUsername,
  proxyDraftPassword,
  proxyFormError,
  onSelectBuiltin,
  onSelectCustom,
  onSchemeChange,
  onHostChange,
  onPortChange,
  onUsernameChange,
  onPasswordChange,
  onRevert,
  onSave,
}: NetworkProxyPanelProps) {
  return (
    <div id="screen-settings-network" data-screen="settings-network" className="space-y-4">
      <SectionHeader title="代理" description="翻译和云端识别按照此设置联网。" />

      <div className="overflow-hidden rounded-xl border border-hairline bg-surface shadow-2xs">
        <div role="group" aria-label="代理">
          {(
            [
              ['system', '跟随系统代理', '用系统里已经设好的代理'],
              ['direct', '直连', '不经过代理'],
              ['custom', '自定义', '填写 HTTP 或 SOCKS5 地址'],
            ] as const
          ).map(([value, label, detail]) => {
            const selected =
              value === 'custom'
                ? proxyDraftEnabled
                : !proxyDraftEnabled &&
                  (value === 'direct' ? proxyMode === 'direct' : proxyMode !== 'direct');
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  if (value === 'custom') {
                    onSelectCustom();
                    return;
                  }
                  onSelectBuiltin(value);
                }}
                className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 text-left last:border-b-0 hover:bg-surface-2"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-ink">{label}</span>
                  <span className="mt-0.5 block text-xs text-ink-secondary">{detail}</span>
                </span>
                <Check
                  size={16}
                  className={selected ? 'shrink-0 text-accent-ink' : 'shrink-0 text-transparent'}
                />
              </button>
            );
          })}
        </div>

        {proxyDraftEnabled ? (
          <div className="border-t border-hairline bg-surface-2 px-4 py-4">
            <div className="flex items-center justify-between" role="group" aria-label="代理协议">
              <span className="text-sm font-medium text-ink">协议</span>
              <div className="flex rounded-lg border border-hairline bg-subtle p-0.5">
                {(
                  [
                    ['http', 'HTTP'],
                    ['socks5', 'SOCKS5'],
                  ] as const
                ).map(([scheme, label]) => (
                  <button
                    key={scheme}
                    type="button"
                    aria-pressed={proxyDraftScheme === scheme}
                    onClick={() => onSchemeChange(scheme)}
                    className={`rounded-md px-3 py-1 text-xs font-medium ${
                      proxyDraftScheme === scheme
                        ? 'bg-surface text-ink shadow-2xs font-semibold'
                        : 'text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
              {(
                [
                  ['服务器地址', proxyDraftHost, onHostChange, 'text', '127.0.0.1'],
                  ['端口', proxyDraftPort, onPortChange, 'text', '7890'],
                  ['用户名', proxyDraftUsername, onUsernameChange, 'text', '可不填'],
                  ['密码', proxyDraftPassword, onPasswordChange, 'password', ''],
                ] as const
              ).map(([label, value, setValue, type, placeholder]) => (
                <label key={label} className="block">
                  <span className="text-xs font-medium text-ink-secondary">{label}</span>
                  <input
                    value={value}
                    type={type}
                    aria-label={label}
                    disabled={!proxyDraftEnabled}
                    inputMode={label === '端口' ? 'numeric' : undefined}
                    placeholder={placeholder}
                    onChange={(event) => setValue(event.target.value)}
                    className="mt-1 h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 text-sm text-ink outline-none placeholder:text-ink-muted focus:border-accent"
                  />
                </label>
              ))}
            </div>

            {proxyFormError ? <p className="mt-3 text-xs text-danger">{proxyFormError}</p> : null}

            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                isDisabled={!proxyDraftEnabled}
                onPress={onRevert}
                className="rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
              >
                撤销
              </Button>
              <Button
                variant="ghost"
                size="sm"
                isDisabled={!proxyDraftEnabled}
                onPress={onSave}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                保存
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
