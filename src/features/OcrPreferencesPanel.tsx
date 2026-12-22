import type { OcrConfig, OcrPreference } from '../types/ui';
import { isRemoteOcrType, resolveOcrExecutor } from '../session/ocrTask';
import { Button, CompactSelect, CompactSwitch, Radio, RadioGroup } from '../components/ui';

export interface OcrPreferencesPanelProps {
  prefs: OcrPreference;
  configs: OcrConfig[];
  onChange: (next: OcrPreference) => void;
  onRequestCloud: () => void;
  onManageServices?: () => void;
}

const CLOUD_LABEL = '接口识别服务';

function configLabel(config: OcrConfig): string {
  return config.name || CLOUD_LABEL;
}

/**
 * OCR preferences: service selection, recognition language, and text processing.
 */
export function OcrPreferencesPanel({
  prefs,
  configs,
  onChange,
  onRequestCloud,
  onManageServices,
}: OcrPreferencesPanelProps) {
  const cloudConfigs = configs.filter(
    (config) => isRemoteOcrType(config.type) && config.enabled !== false,
  );
  const cloudExecutor = resolveOcrExecutor({
    configs,
    engine: 'cloud',
    defaultInstanceId: prefs.defaultInstanceId,
  });
  const selectedCloudId = cloudExecutor.ok ? cloudExecutor.config.id : '';

  return (
    <section
      data-testid="ocr-preferences-panel"
      className="space-y-4 rounded-xl border border-hairline bg-surface p-4 shadow-2xs"
    >
      <div>
        <h2 className="text-base font-bold text-ink">截图文字识别</h2>
        <p className="mt-0.5 text-xs text-ink-secondary">截图后自动提取文字。</p>
      </div>

      <div className="space-y-2">
        <span className="text-xs font-bold text-ink">识别方式</span>
        <RadioGroup
          value={prefs.engine}
          onChange={(value) => {
            if (value === 'cloud') {
              onRequestCloud();
              return;
            }
            if (value === 'local') onChange({ ...prefs, engine: 'local' });
          }}
          aria-label="识别方式"
          className="grid gap-2 sm:grid-cols-2"
        >
          <Radio value="local" className="block">
            <Radio.Content className="flex h-full cursor-pointer items-start gap-2 rounded-lg border border-hairline-strong bg-surface-2 p-3 text-xs">
              <Radio.Control className="mt-0.5 shrink-0">
                <Radio.Indicator />
              </Radio.Control>
              <div>
                <div className="font-bold text-ink">本机识别</div>
                <p className="mt-1 text-[11px] text-ink-secondary">不上传截图，直接在本机完成。</p>
              </div>
            </Radio.Content>
          </Radio>

          <Radio value="cloud" className="block">
            <Radio.Content className="flex h-full cursor-pointer items-start gap-2 rounded-lg border border-hairline-strong bg-surface-2 p-3 text-xs">
              <Radio.Control className="mt-0.5 shrink-0">
                <Radio.Indicator />
              </Radio.Control>
              <div>
                <div className="font-bold text-ink">接口识别</div>
                <p className="mt-1 text-[11px] text-ink-secondary">
                  发送本次截图至云端或自建接口，开始前会再次确认。
                </p>
              </div>
            </Radio.Content>
          </Radio>
        </RadioGroup>
      </div>

      {prefs.engine === 'cloud' ? (
        <div className="space-y-1.5 border-t border-hairline pt-3 text-xs">
          <div className="flex items-center justify-between gap-3">
            <label className="font-semibold text-ink">接口 OCR 服务</label>
            {onManageServices ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={onManageServices}
                className="shrink-0 text-[11px] text-accent hover:underline dark:text-accent"
              >
                {cloudConfigs.length > 0 ? '管理服务' : '添加服务'}
              </Button>
            ) : null}
          </div>
          {cloudConfigs.length > 0 ? (
            <CompactSelect
              selectedKey={selectedCloudId}
              onSelectionChange={(key) => onChange({ ...prefs, defaultInstanceId: key })}
              items={cloudConfigs.map((config) => ({ id: config.id, label: configLabel(config) }))}
              aria-label="接口 OCR 服务"
              placeholder="选择接口 OCR 服务"
            />
          ) : (
            <p className="rounded-lg border border-dashed border-hairline-strong px-3 py-2 text-[11px] text-ink-secondary">
              尚未添加可用的接口 OCR 服务。
            </p>
          )}
        </div>
      ) : null}

      <div className="border-t border-hairline pt-4">
        <span className="text-[11px] font-medium text-ink-muted">识别后处理</span>
        <div className="mt-3 flex flex-col gap-3">
          <CompactSwitch
            isSelected={prefs.removeLineBreaks ?? true}
            onChange={(isSelected) => onChange({ ...prefs, removeLineBreaks: isSelected })}
            layout="row"
            className="w-full"
          >
            合并换行
          </CompactSwitch>
          <CompactSwitch
            isSelected={prefs.removeSpaces ?? false}
            onChange={(isSelected) => onChange({ ...prefs, removeSpaces: isSelected })}
            layout="row"
            className="w-full"
          >
            移除全部空格
          </CompactSwitch>
          <CompactSwitch
            isSelected={Boolean(prefs.autoCopyOcrText)}
            onChange={(isSelected) => onChange({ ...prefs, autoCopyOcrText: isSelected })}
            layout="row"
            description="仅在本次成功识别到非空文字时复制。"
            className="w-full"
          >
            识别后自动复制
          </CompactSwitch>
          <CompactSwitch
            isSelected={Boolean(prefs.silentOcr)}
            onChange={(isSelected) => onChange({ ...prefs, silentOcr: isSelected })}
            layout="row"
            description="成功时不弹出识别结果；失败仍显示提示。"
            className="w-full"
          >
            静默截图识别
          </CompactSwitch>
          <CompactSwitch
            isSelected={prefs.snapToWindow ?? true}
            onChange={(isSelected) => onChange({ ...prefs, snapToWindow: isSelected })}
            layout="row"
            description="截图时悬停自动吸附可见窗口边界，按住 Alt 或拖动可自由框选。"
            className="w-full"
          >
            截图选区窗口智能吸附
          </CompactSwitch>
        </div>
      </div>
    </section>
  );
}
