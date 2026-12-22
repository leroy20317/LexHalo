import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  CompactSwitch,
  ConfirmDialog,
  Input,
  Label,
  SectionCard,
  TextField,
} from '../../components/ui';
import { isDesktopProduct } from '../../desktop/productShell';
import { api, errorMessage } from '../../services/client';
import type { McpStatus } from '../../types/data';

const DEFAULT_MCP_STATUS: McpStatus = {
  enabled: false,
  listening: false,
  port: 60830,
  bind: '127.0.0.1',
  endpoint: 'http://127.0.0.1:60830/mcp',
  token: '',
  rateLimitPerMinute: 30,
  totalCalls: 0,
  rejectedCalls: 0,
  lastCallAt: null,
};

export function buildMcpHttpConfigSnippet(status: McpStatus): string {
  return JSON.stringify(
    {
      mcpServers: {
        lexhalo: {
          type: 'http',
          url: status.endpoint || `http://${status.bind}:${status.port}/mcp`,
          headers: {
            Authorization: `Bearer ${status.token || '<请先启用本机 MCP 服务生成令牌>'}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpStdioConfigSnippet(status: McpStatus): string {
  return JSON.stringify(
    {
      mcpServers: {
        lexhalo: {
          command: 'lexhalo-engine',
          args: [
            'mcp-bridge',
            '--url',
            status.endpoint || `http://${status.bind}:${status.port}/mcp`,
          ],
          env: {
            LEXHALO_MCP_TOKEN: status.token || '<请先启用本机 MCP 服务生成令牌>',
          },
        },
      },
    },
    null,
    2,
  );
}

function parseStrictRateLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 5 || parsed > 120) {
    return null;
  }
  return parsed;
}

export function McpSettingsPanel() {
  const [status, setStatus] = useState<McpStatus | null>(() =>
    isDesktopProduct() ? null : DEFAULT_MCP_STATUS,
  );
  const [rateDraft, setRateDraft] = useState<string>('30');
  const [rateDirty, setRateDirty] = useState(false);
  const [loading, setLoading] = useState<boolean>(() => isDesktopProduct());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmRotate, setConfirmRotate] = useState(false);

  const rateDirtyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const selfEventRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);

  const setDraftDirty = useCallback((dirty: boolean) => {
    rateDirtyRef.current = dirty;
    setRateDirty(dirty);
  }, []);

  const applyStatus = useCallback(
    (res: McpStatus, forceRateSync = false) => {
      setStatus(res);
      if (forceRateSync || !rateDirtyRef.current) {
        setRateDraft(String(res.rateLimitPerMinute));
        setDraftDirty(false);
      }
    },
    [setDraftDirty],
  );

  const emitExternalApiChanged = useCallback(() => {
    selfEventRef.current = true;
    try {
      window.dispatchEvent(new CustomEvent('lexhalo:external-api-changed'));
    } finally {
      selfEventRef.current = false;
    }
  }, []);

  const flashNotice = useCallback((msg: string) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(msg);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice((cur) => (cur === msg ? '' : cur));
    }, 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, []);

  const load = useCallback(async () => {
    if (!isDesktopProduct()) {
      applyStatus(DEFAULT_MCP_STATUS, true);
      setLoading(false);
      return;
    }
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const res = await api.getMcpStatus();
      if (seq !== requestSeqRef.current) return;
      applyStatus(res, false);
      setError('');
    } catch (caught) {
      if (seq !== requestSeqRef.current) return;
      setStatus(null);
      setError(errorMessage(caught));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyStatus]);

  useEffect(() => {
    if (!isDesktopProduct()) return;
    let ignore = false;
    const fetchStatus = () => {
      const seq = ++requestSeqRef.current;
      void api
        .getMcpStatus()
        .then((res) => {
          if (!ignore && seq === requestSeqRef.current) {
            applyStatus(res, false);
            setLoading(false);
          }
        })
        .catch((caught) => {
          if (!ignore && seq === requestSeqRef.current) {
            setError(errorMessage(caught));
            setLoading(false);
          }
        });
    };
    fetchStatus();
    const onRefresh = () => {
      if (selfEventRef.current) return;
      fetchStatus();
    };
    window.addEventListener('lexhalo:external-api-changed', onRefresh);
    return () => {
      ignore = true;
      window.removeEventListener('lexhalo:external-api-changed', onRefresh);
    };
  }, [applyStatus]);

  const runMutation = async (
    action: () => Promise<McpStatus>,
    forceRateSync: boolean,
    successMsg?: string,
  ) => {
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setError('');
    try {
      const res = await action();
      if (seq !== requestSeqRef.current) return;
      applyStatus(res, forceRateSync);
      emitExternalApiChanged();
      if (successMsg) flashNotice(successMsg);
    } catch (caught) {
      if (seq !== requestSeqRef.current) return;
      setError(errorMessage(caught));
      try {
        const refreshed = await api.getMcpStatus();
        if (seq === requestSeqRef.current) {
          applyStatus(refreshed, false);
          emitExternalApiChanged();
        }
      } catch {
        if (seq === requestSeqRef.current) {
          setStatus(null);
        }
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setBusy(false);
      }
    }
  };

  const getStatusText = () => {
    if (loading) return '正在检测 MCP 服务状态...';
    if (!status) return 'MCP 状态未知（读取失败，请点击重试）';
    if (!status.enabled) return '已关闭（默认关闭）';
    if (status.listening) return `正在监听 ${status.endpoint}`;
    return '已开启但未监听，请检查端口占用或重试';
  };

  const handleCopySnippet = async (kind: 'http' | 'stdio') => {
    if (!status) return;
    const snippet =
      kind === 'http' ? buildMcpHttpConfigSnippet(status) : buildMcpStdioConfigSnippet(status);
    try {
      await navigator.clipboard.writeText(snippet);
      flashNotice(kind === 'http' ? '已复制 HTTP MCP 配置' : '已复制 stdio 桥接配置');
    } catch {
      setError('复制配置失败，请检查系统剪贴板权限。');
    }
  };

  const handleSaveRateLimit = () => {
    if (!isDesktopProduct() || !status) return;
    const valid = parseStrictRateLimit(rateDraft);
    if (valid === null) {
      setError('速率上限须为 5 到 120 之间的整数（次/分钟）。');
      return;
    }
    void runMutation(
      () => api.setMcpConfig({ enabled: status.enabled, rateLimitPerMinute: valid }),
      true,
      `已保存限流上限（${valid} 次/分钟）`,
    );
  };

  const handleConfirmRotateToken = async () => {
    setConfirmRotate(false);
    if (!isDesktopProduct()) {
      setError('请在桌面应用中轮换令牌。');
      return;
    }
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setError('');
    try {
      await api.rotateExternalApiToken();
      const refreshed = await api.getMcpStatus();
      if (seq !== requestSeqRef.current) return;
      applyStatus(refreshed, false);
      emitExternalApiChanged();
      flashNotice('已重新生成共享 Bearer 令牌');
    } catch (caught) {
      if (seq !== requestSeqRef.current) return;
      setError(errorMessage(caught));
      try {
        const refreshed = await api.getMcpStatus();
        if (seq === requestSeqRef.current) {
          applyStatus(refreshed, false);
          emitExternalApiChanged();
        }
      } catch {
        if (seq === requestSeqRef.current) {
          setStatus(null);
        }
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setBusy(false);
      }
    }
  };

  return (
    <SectionCard className="space-y-4">
      <div id="screen-settings-mcp" data-screen="settings-mcp" className="space-y-4">
        <div>
          <h3 className="text-sm font-bold text-ink">本机 MCP 服务</h3>
          <p className="m-0 mt-0.5 text-xs text-ink-secondary">
            面向本机 AI 客户端暴露标准 MCP 协议工具（服务列表、翻译、离线图片
            OCR、生词本），默认关闭且与浏览器插件互不影响。
          </p>
        </div>

        {error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger-soft p-3 text-xs text-danger"
          >
            <div className="min-w-[200px] flex-1">
              <span className="font-semibold">MCP 服务提示：</span>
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
                setError('当前未取得有效 MCP 状态，请先重试读取。');
                return;
              }
              void runMutation(
                () =>
                  api.setMcpConfig({
                    enabled,
                    rateLimitPerMinute: status.rateLimitPerMinute,
                  }),
                false,
                enabled ? '已开启本机 MCP 服务' : '已关闭本机 MCP 服务',
              );
            }}
            aria-label="启用本机 MCP 服务"
          >
            启用本机 MCP 服务
          </CompactSwitch>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              aria-hidden="true"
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
            <span className="text-ink-secondary" data-testid="mcp-status-text">
              {getStatusText()}
            </span>
            {notice ? (
              <span role="status" className="text-emerald-700 dark:text-emerald-300">
                · {notice}
              </span>
            ) : null}
          </div>
        </div>

        <div className="divide-y divide-hairline rounded-lg border border-hairline bg-surface-2">
          <div className="flex items-center justify-between gap-4 px-3 py-2">
            <p className="m-0 text-xs font-medium text-ink-secondary">Streamable HTTP 端点</p>
            <p
              data-testid="mcp-endpoint"
              className="m-0 font-mono text-xs font-semibold text-ink tabular-nums"
            >
              {status ? status.endpoint : DEFAULT_MCP_STATUS.endpoint}
            </p>
          </div>
          <div className="flex items-center justify-between gap-4 px-3 py-2">
            <p className="m-0 text-xs font-medium text-ink-secondary">Bearer 令牌状态</p>
            <p data-testid="mcp-token-status" className="m-0 text-xs text-ink-secondary">
              {status?.token ? '已就绪（与本机接口共享）' : '未生成（启用后自动生成）'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
            <p className="m-0 text-xs font-medium text-ink-secondary">调用统计</p>
            <p
              data-testid="mcp-audit-stats"
              className="m-0 font-mono text-xs text-ink-secondary tabular-nums"
            >
              已执行 {status?.totalCalls ?? 0} 次 · 限流拦截 {status?.rejectedCalls ?? 0} 次
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <TextField
            value={rateDraft}
            onChange={(val) => {
              setRateDraft(val);
              setDraftDirty(true);
            }}
            isDisabled={busy || loading || !isDesktopProduct() || status === null}
            className="w-44 gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">每分钟调用上限（5–120）</Label>
            <Input aria-label="MCP 每分钟调用上限" type="number" min={5} max={120} />
          </TextField>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={busy || loading || !isDesktopProduct() || status === null || !rateDirty}
            onPress={handleSaveRateLimit}
          >
            保存限流
          </Button>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            isDisabled={!status || loading}
            onPress={() => void handleCopySnippet('http')}
          >
            复制 HTTP 配置
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={!status || loading}
            onPress={() => void handleCopySnippet('stdio')}
          >
            复制 stdio 桥接配置
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={busy || loading || !isDesktopProduct() || status === null}
            onPress={() => setConfirmRotate(true)}
          >
            轮换访问令牌
          </Button>
        </div>

        <p className="m-0 text-xs text-ink-secondary">
          仅接受本机回环连接与有效 Bearer 令牌；不暴露服务密钥，图片识别仅允许 Base64 本机离线
          OCR，禁止任意本地路径读取或远程截屏。
        </p>
      </div>

      <ConfirmDialog
        isOpen={confirmRotate}
        title="确认轮换访问令牌"
        description="重新生成后，旧的本机接口与 MCP Bearer 令牌将立即失效，已配置的外部客户端需更新令牌。"
        confirmLabel="确认轮换"
        cancelLabel="取消"
        onConfirm={() => void handleConfirmRotateToken()}
        onCancel={() => setConfirmRotate(false)}
      />
    </SectionCard>
  );
}
