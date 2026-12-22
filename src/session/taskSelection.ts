import type { Expert, Glossary, ScenePrefs } from '../content/types';
import type { ProviderConfig } from '../types/ui';

export type TaskOrigin = 'input' | 'selection' | 'screenshot' | 'ocr' | 'history' | 'clipboard';

export function isManualProvider(provider: ProviderConfig): boolean {
  return provider.requestMode === 'manual';
}

export function enabledProviders(providers: ProviderConfig[]): ProviderConfig[] {
  return providers.filter((item) => item.enabled);
}

function sceneIds(scene: ScenePrefs, origin: TaskOrigin): string[] | null {
  if (origin === 'selection') return scene.selectionInstanceIds;
  if (origin === 'screenshot' || origin === 'ocr') return scene.screenshotInstanceIds;
  if (origin === 'clipboard') return scene.inputInstanceIds;
  return scene.inputInstanceIds;
}

/** Automatic instances for a new task. On-demand instances stay out until appended. */
export function automaticInstances(
  providers: ProviderConfig[],
  origin: TaskOrigin,
  scene: ScenePrefs,
): ProviderConfig[] {
  const enabled = enabledProviders(providers);
  const auto = enabled.filter((item) => !isManualProvider(item));
  const selected = sceneIds(scene, origin);
  if (!selected || selected.length === 0) return auto;
  const allowed = new Set(selected);
  return auto.filter((item) => allowed.has(item.id));
}

export function manualInstances(providers: ProviderConfig[]): ProviderConfig[] {
  return enabledProviders(providers).filter((item) => isManualProvider(item));
}

export function taskExpertId(
  scene: ScenePrefs,
  override: string | null | undefined,
): string | null {
  if (override !== undefined) return override;
  return scene.defaultExpertId;
}

export function taskGlossaryIds(scene: ScenePrefs, override: string[] | null): string[] {
  if (override) return override;
  return scene.defaultGlossaryIds;
}

export function enabledExperts(experts: Expert[]): Expert[] {
  return experts.filter((item) => item.enabled);
}

export function enabledGlossaries(glossaries: Glossary[]): Glossary[] {
  return glossaries.filter((item) => item.enabled);
}
