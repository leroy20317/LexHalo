import { ArrowDown, ArrowUp, Star, Trash2 } from 'lucide-react';
import type { OcrConfig, TencentCloudOcrConfig } from '../../types/ui';
import { ProviderIcon } from '../../components/ProviderIcon';
import { Button, CompactSwitch, RankBadge, StatusBadge, Tooltip } from '../../components/ui';
import { partitionQueueByEnabled } from './queueUtils';

function ocrEndpointHost(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return ['http:', 'https:'].includes(url.protocol) && url.host ? url.host : '未配置地址';
  } catch {
    return '未配置地址';
  }
}

function credentialMissing(value: unknown): boolean {
  return typeof value !== 'string';
}

export interface OcrQueuePanelProps {
  ocrConfigs: OcrConfig[];
  isWindows: boolean;
  defaultOcrId?: string;
  onToggleOcr: (id: string, enabled: boolean) => void;
  onReorderOcr?: (activeId: string, targetId: string, after?: boolean) => void;
  onSetDefaultOcr?: (id: string) => void;
  onEditOcr: (config: OcrConfig) => void;
  onRequestDeleteOcr: (id: string) => void;
}

export function OcrQueuePanel({
  ocrConfigs,
  isWindows,
  defaultOcrId,
  onToggleOcr,
  onReorderOcr,
  onSetDefaultOcr,
  onEditOcr,
  onRequestDeleteOcr,
}: OcrQueuePanelProps) {
  const regions: Record<string, string> = {
    'ap-guangzhou': '广州',
    'ap-shanghai': '上海',
    'ap-beijing': '北京',
  };

  const orderedOcr = partitionQueueByEnabled(ocrConfigs);
  const enabledOcr = orderedOcr.filter((c) => c.enabled);
  const effectiveDefaultId = defaultOcrId || enabledOcr[0]?.id;

  return (
    <div role="list" aria-label="文字识别服务列表" className="space-y-2">
      {orderedOcr.map((c, idx) => {
        const isNative = c.type === 'local-native';
        const isDefault = c.id === effectiveDefaultId && c.enabled;
        const rank = c.enabled ? enabledOcr.findIndex((item) => item.id === c.id) + 1 : 0;
        const isFirstDisabled = !c.enabled && idx === enabledOcr.length;
        const prevCandidate = idx > 0 ? orderedOcr[idx - 1] : undefined;
        const nextCandidate = idx < orderedOcr.length - 1 ? orderedOcr[idx + 1] : undefined;
        const prevItem = prevCandidate?.enabled === c.enabled ? prevCandidate : undefined;
        const nextItem = nextCandidate?.enabled === c.enabled ? nextCandidate : undefined;
        const ocrCredentialIssue =
          isNative || c.type === 'openai-vision' || c.type === 'custom-http'
            ? false
            : c.type === 'baidu-ocr'
              ? credentialMissing(c.apiKey)
              : credentialMissing((c as TencentCloudOcrConfig).secretId);

        const typeLabel = isNative
          ? '内置'
          : c.type === 'tencent-cloud'
            ? '腾讯云'
            : c.type === 'baidu-ocr'
              ? '百度 OCR'
              : c.type === 'openai-vision'
                ? '视觉模型'
                : 'HTTP OCR';

        const summaryText =
          c.type === 'local-native'
            ? isWindows && !c.installedLanguages?.length
              ? '当前 Windows 版本暂不支持本机文字识别'
              : '本机识别 · 截图不上传'
            : c.type === 'tencent-cloud'
              ? `${c.apiType === 'general-accurate' ? '通用文字高精度' : '通用印刷体识别'} · ${regions[c.region] ?? c.region}`
              : c.type === 'baidu-ocr'
                ? `${c.apiType === 'accurate-basic' ? '通用文字高精度' : '通用印刷体识别'} · 官方接口`
                : c.type === 'openai-vision'
                  ? `${c.model || '尚未指定模型'} · ${ocrEndpointHost(c.endpoint)}`
                  : `${c.bodyFormat === 'multipart' ? 'Multipart' : 'JSON'} · ${ocrEndpointHost(c.endpoint)}`;

        return (
          <div key={c.id} className="space-y-2">
            {isFirstDisabled ? (
              <div
                role="presentation"
                data-testid="disabled-ocr-divider"
                className="flex items-center gap-2 pt-2 text-[11px] font-semibold text-ink-muted"
              >
                <span>未启用识别服务</span>
                <span className="h-px flex-1 bg-hairline" />
              </div>
            ) : null}
            <div
              role="listitem"
              aria-label={`文字识别服务 ${c.name}`}
              data-ocr-id={c.id}
              className={`relative grid grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 rounded-xl border px-3.5 py-2.5 transition-colors ${
                c.enabled
                  ? 'border-hairline bg-surface shadow-2xs'
                  : 'border-hairline bg-surface-2 text-ink-muted opacity-80'
              }`}
            >
              <span className="col-start-1 row-span-2 row-start-1 flex size-9 shrink-0 items-center justify-center self-center rounded-lg bg-subtle text-ink">
                <ProviderIcon providerType={c.type} name={c.name} size={22} />
              </span>

              <div className="col-start-2 row-start-1 flex min-h-7 min-w-0 flex-wrap items-center gap-1.5">
                {rank > 0 ? <RankBadge rank={rank} isPreferred={isDefault} /> : null}
                <span title={c.name} className="truncate text-[13px] font-semibold text-ink">
                  {c.name}
                </span>
                <StatusBadge tone={isNative ? 'local' : 'cloud'}>
                  {isNative ? '本机离线' : '云端确认'}
                </StatusBadge>
              </div>

              <div className="col-start-3 row-start-1 flex h-7 items-center justify-end gap-1.5">
                <span className="px-1.5 text-[11px] text-ink-muted">{typeLabel}</span>
                {onReorderOcr ? (
                  <div className="flex items-center gap-1">
                    <Button
                      isIconOnly
                      variant="ghost"
                      size="sm"
                      isDisabled={!prevItem}
                      aria-label={`上移 ${c.name}`}
                      onPress={() => {
                        if (prevItem) onReorderOcr(c.id, prevItem.id, false);
                      }}
                      className="size-6 min-h-6 min-w-6 rounded-md border border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                    >
                      <ArrowUp size={12} />
                    </Button>
                    <Button
                      isIconOnly
                      variant="ghost"
                      size="sm"
                      isDisabled={!nextItem}
                      aria-label={`下移 ${c.name}`}
                      onPress={() => {
                        if (nextItem) onReorderOcr(c.id, nextItem.id, true);
                      }}
                      className="size-6 min-h-6 min-w-6 rounded-md border border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                    >
                      <ArrowDown size={12} />
                    </Button>
                  </div>
                ) : null}
                {isDefault ? (
                  <span className="inline-flex h-6 items-center gap-1 rounded-md bg-accent-soft px-2 text-[11px] font-semibold text-accent-ink">
                    <Star size={11} className="fill-current" />
                    默认
                  </span>
                ) : c.enabled && onSetDefaultOcr ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => onSetDefaultOcr(c.id)}
                    className="inline-flex h-6 min-h-6 items-center gap-1 rounded-md border border-hairline px-2 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                  >
                    设为默认
                  </Button>
                ) : null}
              </div>

              <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 text-[11px]">
                <p title={summaryText} className="min-w-0 truncate text-xs text-ink-secondary">
                  {summaryText}
                </p>
                {c.enabled &&
                c.status === 'ready' &&
                typeof c.latencyMs === 'number' &&
                Number.isFinite(c.latencyMs) &&
                c.latencyMs >= 0 ? (
                  <span
                    title={`上次测试 ${c.latencyMs} ms`}
                    className="shrink-0 rounded bg-success-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-success tabular-nums"
                  >
                    {c.latencyMs} ms
                  </span>
                ) : null}
                {!c.enabled ? <span className="shrink-0 text-ink-muted">已停用</span> : null}
              </div>

              <div className="col-start-3 row-start-2 flex h-7 items-center justify-end gap-1.5">
                <CompactSwitch
                  isSelected={c.enabled}
                  onChange={(enabled) => onToggleOcr(c.id, enabled)}
                  layout="inline"
                >
                  {c.enabled ? '启用' : '停用'}
                </CompactSwitch>
                {!isNative ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => onEditOcr(c)}
                      aria-label="配置参数"
                      className="h-7 min-h-7 shrink-0 rounded-lg border border-hairline px-2.5 text-xs text-ink-secondary hover:bg-subtle hover:text-ink"
                    >
                      设置
                    </Button>
                    <Tooltip delay={350}>
                      <Tooltip.Trigger role="presentation" className="inline-flex">
                        <Button
                          variant="ghost"
                          size="sm"
                          isIconOnly
                          onPress={() => onRequestDeleteOcr(c.id)}
                          aria-label="删除 OCR 服务实例"
                          className="size-7 min-w-7 text-ink-muted hover:bg-danger-soft hover:text-danger"
                        >
                          <Trash2 size={14} />
                        </Button>
                      </Tooltip.Trigger>
                      <Tooltip.Content>删除</Tooltip.Content>
                    </Tooltip>
                  </>
                ) : null}
              </div>

              {ocrCredentialIssue ? (
                <p
                  data-testid="missing-credential-notice"
                  role="status"
                  className="col-span-2 col-start-2 mt-1 text-[11px] leading-4 text-warning"
                >
                  凭据缺失，请重新填写
                </p>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
