import type { OcrConfig, OcrPreference, ProviderConfig } from '../../types/ui';

export const MAX_ENABLED_PROVIDERS = 8;

export function canEnableProvider(
  list: readonly Pick<ProviderConfig, 'id' | 'enabled'>[],
  targetId?: string,
): boolean {
  const otherEnabled = list.filter((item) => item.enabled && item.id !== targetId).length;
  return otherEnabled < MAX_ENABLED_PROVIDERS;
}

/**
 * 保持已启用项在前、未启用项在后的分区顺序，且保留各分区内部的相对顺序。
 */
export function partitionQueueByEnabled<T extends { enabled: boolean }>(list: readonly T[]): T[] {
  return [...list.filter((item) => item.enabled), ...list.filter((item) => !item.enabled)];
}

/**
 * 保持 `isDefault` 与队列中第一位已启用服务严格一致，避免“首选标记”与 `#1` 顺位脱节。
 */
export function syncDefaultProvider(list: readonly ProviderConfig[]): ProviderConfig[] {
  const firstEnabledId = list.find((item) => item.enabled)?.id;
  return list.map((item) => {
    const shouldBeDefault = Boolean(firstEnabledId && item.id === firstEnabledId);
    if (item.isDefault === shouldBeDefault) return item;
    return { ...item, isDefault: shouldBeDefault };
  });
}

/**
 * 启用/停用服务时，自动将其归入对应分区（停用置于队列末尾，启用置于已启用区末尾），并重新对齐 `#1` 默认标记。
 */
export function toggleProviderInQueue(
  list: readonly ProviderConfig[],
  id: string,
  enabled: boolean,
): ProviderConfig[] {
  const target = list.find((item) => item.id === id);
  if (!target) return syncDefaultProvider(list);

  const updatedTarget: ProviderConfig = {
    ...target,
    enabled,
    status: enabled ? 'ready' : 'disabled',
  };
  const withoutTarget = list.filter((item) => item.id !== id);
  const enabledOthers = withoutTarget.filter((item) => item.enabled);
  const disabledOthers = withoutTarget.filter((item) => !item.enabled);

  const reordered = enabled
    ? [...enabledOthers, updatedTarget, ...disabledOthers]
    : [...enabledOthers, ...disabledOthers, updatedTarget];
  return syncDefaultProvider(reordered);
}

/**
 * 将指定翻译服务置顶至 `#1`、确保其处于启用状态，并同步 `isDefault` 归属。
 */
export function pinProviderAsDefault(
  list: readonly ProviderConfig[],
  id: string,
): ProviderConfig[] {
  const target = list.find((item) => item.id === id);
  if (!target) return syncDefaultProvider(list);
  const pinnedTarget: ProviderConfig = {
    ...target,
    enabled: true,
    status: 'ready',
    isDefault: true,
  };
  const rest = list.filter((item) => item.id !== id);
  return syncDefaultProvider(partitionQueueByEnabled([pinnedTarget, ...rest]));
}

/**
 * 计算当前生效的默认 OCR 实例 ID，严格对齐 `ocrPrefs.engine`（local/cloud）与启用状态。
 */
export function resolveEffectiveDefaultOcrId(
  ocrConfigs: readonly OcrConfig[],
  ocrPrefs: OcrPreference,
): string | undefined {
  const enabledConfigs = ocrConfigs.filter((item) => item.enabled);
  if (enabledConfigs.length === 0) return undefined;

  if (ocrPrefs.engine === 'local') {
    const local = enabledConfigs.find((item) => item.type === 'local-native');
    if (local) return local.id;
  }

  if (ocrPrefs.engine === 'cloud' && ocrPrefs.defaultInstanceId) {
    const preferred = enabledConfigs.find((item) => item.id === ocrPrefs.defaultInstanceId);
    if (preferred) return preferred.id;
  }

  return enabledConfigs[0]?.id;
}
