import { useCallback, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button, CompactSwitch, SectionCard } from '../../components/ui';
import {
  getBrowserConnectionStatus,
  setBrowserConnection,
  type BrowserConnectionStatus,
} from '../../desktop/desktopSettings';
import { isDesktopProduct } from '../../desktop/productShell';
import { errorMessage } from '../../services/client';

const DEFAULT_STATUS: BrowserConnectionStatus = {
  enabled: false,
  listening: false,
  port: 60830,
  extensionId: 'lfefihcgmhmghgbogcjcpjhdejjpdeak',
};

export function BrowserConnectionPanel() {
  const [status, setStatus] = useState<BrowserConnectionStatus | null>(() =>
    isDesktopProduct() ? null : DEFAULT_STATUS,
  );
  const [loading, setLoading] = useState<boolean>(() => isDesktopProduct());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isDesktopProduct()) {
      setStatus(DEFAULT_STATUS);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await getBrowserConnectionStatus();
      setStatus(next);
      setError(null);
    } catch (caught) {
      setStatus(null);
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isDesktopProduct()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const fetchStatus = () => {
      void getBrowserConnectionStatus()
        .then((next) => {
          if (!cancelled) {
            setStatus(next);
            setError(null);
            setLoading(false);
          }
        })
        .catch((caught) => {
          if (!cancelled) {
            setStatus(null);
            setError(errorMessage(caught));
            setLoading(false);
          }
        });
    };
    fetchStatus();
    void (async () => {
      try {
        const stop = await listen('desktop-settings-changed', () => {
          void getBrowserConnectionStatus()
            .then((next) => {
              if (!cancelled) {
                setStatus(next);
                setError(null);
              }
            })
            .catch(() => undefined);
        });
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // non-tauri environment
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleToggle = async (enabled: boolean) => {
    if (!isDesktopProduct() || !status) {
      setError('当前未取得浏览器连接状态，请先重试读取。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await setBrowserConnection(enabled);
      setStatus(next);
    } catch (caught) {
      setError(errorMessage(caught));
      try {
        setStatus(await getBrowserConnectionStatus());
      } catch {
        setStatus(null);
      }
    } finally {
      setBusy(false);
    }
  };

  const statusText = loading
    ? '正在检测连接状态…'
    : !status
      ? '连接状态未知（读取失败，请点击重试）'
      : !status.enabled
        ? '已关闭'
        : status.listening
          ? `已开启 · 自动信任 LexHalo 扩展（127.0.0.1:${status.port}）`
          : '已开启但未监听，请检查端口占用或重试';

  return (
    <SectionCard className="space-y-3.5">
      <div>
        <h3 className="text-sm font-bold text-ink">浏览器插件连接</h3>
        <p className="m-0 mt-0.5 text-xs text-ink-secondary">
          开启后自动信任本机安装的 LexHalo
          浏览器扩展，支持多个浏览器同时连接，无需配对码或令牌。应用启动后自动保持监听。
        </p>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger-soft p-3 text-xs text-danger"
        >
          <span className="min-w-[200px] flex-1">{error}</span>
          <Button
            size="sm"
            variant="ghost"
            isDisabled={busy || loading}
            onPress={() => void load()}
            className="shrink-0 rounded-lg border border-danger/30 bg-surface px-2.5 py-1 text-xs font-semibold text-danger hover:bg-subtle"
          >
            重试
          </Button>
        </div>
      ) : null}

      <div className="space-y-2">
        <CompactSwitch
          isSelected={status?.enabled ?? false}
          isDisabled={busy || loading || !isDesktopProduct() || status === null}
          onChange={(enabled) => void handleToggle(enabled)}
          aria-label="允许浏览器插件连接"
        >
          允许浏览器插件连接
        </CompactSwitch>

        <div className="flex items-center gap-2 text-xs">
          <span
            className={`inline-block size-2 rounded-full ${
              loading
                ? 'animate-pulse bg-slate-400'
                : !status
                  ? 'bg-rose-500'
                  : !status.enabled
                    ? 'bg-slate-400'
                    : status.listening
                      ? 'bg-emerald-500'
                      : 'bg-amber-500'
            }`}
          />
          <span className="text-ink-secondary" data-testid="browser-connection-status-text">
            {statusText}
          </span>
        </div>
      </div>
    </SectionCard>
  );
}
