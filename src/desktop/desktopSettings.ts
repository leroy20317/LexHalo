import { invoke } from '@tauri-apps/api/core';

export interface DesktopSettings {
  version: number;
  configRevision?: string;
  providers: unknown;
  ocr_configs: unknown;
  translate_prefs: unknown;
  ocr_prefs: unknown;
  appearance_prefs: unknown;
  history_prefs: unknown;
  shortcuts: unknown;
  network: unknown;
  experts?: unknown;
  glossaries?: unknown;
  scene_prefs?: unknown;
  browser_prefs?: unknown;
  webdav?: unknown;
  cache?: unknown;
  external_api?: unknown;
  cloud_tts?: unknown;
}

export interface BrowserConnectionStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  extensionId: string;
}

export async function loadDesktopSettings(): Promise<DesktopSettings> {
  return invoke<DesktopSettings>('load_desktop_settings');
}

export async function saveDesktopSettings(
  settings: DesktopSettings,
  baseRevision?: string,
): Promise<DesktopSettings> {
  const effectiveBase = baseRevision ?? settings.configRevision;
  const payload: Record<string, unknown> = {
    settings:
      effectiveBase !== undefined && settings.configRevision === undefined
        ? { ...settings, configRevision: effectiveBase }
        : settings,
  };
  if (effectiveBase !== undefined) {
    payload.baseRevision = effectiveBase;
  }
  return invoke<DesktopSettings>('save_desktop_settings', payload);
}

export async function getBrowserConnectionStatus(): Promise<BrowserConnectionStatus> {
  return invoke<BrowserConnectionStatus>('get_browser_connection_status');
}

export async function setBrowserConnection(enabled: boolean): Promise<BrowserConnectionStatus> {
  return invoke<BrowserConnectionStatus>('set_browser_connection', { enabled });
}

/** Load current disk settings, merge one appearance field, then save. Never invent an empty store. */
export async function mergeAppearancePrefs(
  patch: Record<string, unknown>,
): Promise<DesktopSettings> {
  const current = await loadDesktopSettings();
  const existing =
    current.appearance_prefs &&
    typeof current.appearance_prefs === 'object' &&
    !Array.isArray(current.appearance_prefs)
      ? { ...(current.appearance_prefs as Record<string, unknown>) }
      : {};
  return saveDesktopSettings({
    ...current,
    appearance_prefs: { ...existing, ...patch },
  });
}

export async function closeDesktopSettings(): Promise<void> {
  await invoke('close_desktop_settings');
}

export async function copyPngImage(dataUrl: string): Promise<void> {
  await invoke('copy_png_image', { dataUrl });
}

export async function listOcrLanguages(): Promise<string[]> {
  return invoke<string[]>('list_ocr_languages');
}
