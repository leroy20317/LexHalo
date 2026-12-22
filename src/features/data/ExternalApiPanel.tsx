import { useCallback, useEffect, useState } from 'react';
import { Button, CompactSwitch, SectionCard } from '../../components/ui';
import { isDesktopProduct } from '../../desktop/productShell';
import { api, errorMessage } from '../../services/client';
import type { ExternalApiStatus } from '../../types/data';

const DEFAULT_STATUS: ExternalApiStatus = {
  enabled: false,
  listening: false,
  port: 60830,
  bind: '127.0.0.1',
  token: '',
};

export function ExternalApiPanel() {
  const [status, setStatus] = useState<ExternalApiStatus | null>(() =>
    isDesktopProduct() ? null : DEFAULT_STATUS,
  );
  const [loading, setLoading] = useState<boolean>(() => isDesktopProduct());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    if (!isDesktopProduct()) {
      setStatus(DEFAULT_STATUS);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await api.getExternalApi();
      setStatus(res);
      setError('');
    } catch (caught) {
      setStatus(null);
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isDesktopProduct()) return;
    let ignore = false;
    const fetchStatus = () => {
      void api
        .getExternalApi()
        .then((res) => {
          if (!ignore) {
            setStatus(res);
            setLoading(false);
          }
        })
        .catch((caught) => {
          if (!ignore) {
            setError(errorMessage(caught));
            setLoading(false);
          }
        });
    };
    fetchStatus();
    const onRefresh = () => fetchStatus();
    window.addEventListener('lexhalo:external-api-changed', onRefresh);
    return () => {
      ignore = true;
      window.removeEventListener('lexhalo:external-api-changed', onRefresh);
    };
  }, []);

  const run = async (action: () => Promise<ExternalApiStatus>) => {
    setBusy(true);
    setError('');
    try {
      const res = await action();
      setStatus(res);
      window.dispatchEvent(new CustomEvent('lexhalo:external-api-changed'));
    } catch (caught) {
      // A failed mutation may have changed the token or stopped the listener.
      // Invalidate the old snapshot and read back the actual state.
      setStatus(null);
      setError(errorMessage(caught));
      try {
        setStatus(await api.getExternalApi());
        window.dispatchEvent(new CustomEvent('lexhalo:external-api-changed'));
      } catch {
        // Keep state unknown and the original operation error visible for retry.
      }
    } finally {
      setBusy(false);
    }
  };

  const getStatusText = () => {
    if (loading) return '正在检测接口状态...';
    if (!status) return '接口状态未知（读取失败，请点击重试）';
    if (!status.enabled) return '已关闭';
    if (status.listening) return `正在监听 ${status.bind}:${status.port}`;
    return '已开启但未监听，请检查端口占用或重试';
  };

  return (
    <SectionCard className="space-y-4">
      <div id="screen-settings-api" data-screen="settings-api" className="space-y-4">
        <div>
          <h3 className="text-sm font-bold text-ink">本机接口</h3>
          <p className="m-0 mt-0.5 text-xs text-ink-secondary">
            启用后仅允许本机访问，供脚本与外部程序通过下方令牌调用，与浏览器插件连接互不影响。
          </p>
        </div>

        {error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger-soft p-3 text-xs text-danger"
          >
            <div className="min-w-[200px] flex-1">
              <span className="font-semibold">接口状态提示：</span>
              <span>{error}</span>
            </div>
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
            onChange={(enabled) => {
              if (!isDesktopProduct() || !status) {
                setError('当前未取得有效接口状态，请先重试读取。');
                return;
              }
              void run(() => api.setExternalApi(enabled));
            }}
            aria-label="启用本机接口"
          >
            启用本机接口
          </CompactSwitch>

          <div className="flex items-center gap-2 text-xs">
            <span
              className={`inline-block size-2 rounded-full ${
                loading
                  ? 'animate-pulse bg-ink-muted'
                  : !status
                    ? 'bg-danger'
                    : !status.enabled
                      ? 'bg-ink-muted'
                      : status.listening
                        ? 'bg-emerald-500'
                        : 'bg-amber-500'
              }`}
            />
            <span className="text-ink-secondary" data-testid="external-api-status-text">
              {getStatusText()}
            </span>
          </div>
        </div>

        <div className="divide-y divide-hairline rounded-lg border border-hairline bg-surface-2">
          <div className="flex items-center justify-between gap-4 px-3 py-2">
            <p className="m-0 text-xs font-medium text-ink-secondary">端口</p>
            <p
              data-testid="external-api-port"
              className="m-0 font-mono text-xs font-semibold text-ink tabular-nums"
            >
              {status ? String(status.port) : '60830'}
            </p>
          </div>
          <div className="space-y-1 px-3 py-2.5">
            <p className="m-0 text-xs font-medium text-ink-secondary">访问令牌</p>
            <p
              data-testid="external-api-token"
              className="m-0 break-all font-mono text-xs text-ink"
            >
              {status?.token ? status.token : status && !status.enabled ? '未开启接口' : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            isDisabled={!status?.token || loading || status === null}
            onPress={async () => {
              if (!status?.token) return;
              await navigator.clipboard.writeText(status.token);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? '已复制' : '复制令牌'}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={busy || loading || !isDesktopProduct() || status === null}
            onPress={() => {
              if (!isDesktopProduct()) {
                setError('请在桌面应用中轮换令牌。');
                return;
              }
              void run(() => api.rotateExternalApiToken());
            }}
          >
            重新生成令牌
          </Button>
        </div>

        <p className="m-0 text-xs text-ink-secondary">
          可供本机脚本与外部工具通过 Bearer 令牌调用，仅接受本机回环请求。
        </p>
      </div>
    </SectionCard>
  );
}
