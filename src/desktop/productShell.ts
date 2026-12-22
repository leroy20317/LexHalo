import { isTauri } from '@tauri-apps/api/core';
import type { LocalNativeOcrConfig, TranslationSnapshot } from '../types/ui';

/** Packaged desktop App, not the 0.12 dual-window review shell. */
export function isDesktopProduct(): boolean {
  if (import.meta.env.MODE === 'test') {
    const flag = (globalThis as { __LEXHALO_DESKTOP_PRODUCT__?: boolean })
      .__LEXHALO_DESKTOP_PRODUCT__;
    if (typeof flag === 'boolean') return flag;
    return false;
  }
  return isTauri();
}

export function productSurface(): 'main' | 'settings' {
  return (globalThis as { __LEXHALO_PRODUCT_WINDOW__?: string }).__LEXHALO_PRODUCT_WINDOW__ ===
    'settings'
    ? 'settings'
    : 'main';
}

/** Packaged App is float or settings. Never the 0.12 review `both` / `workbench` canvas. */
export type ProductWindowMode = 'floating' | 'settings';

export function productWindowMode(mode: string | null | undefined): ProductWindowMode {
  return mode === 'settings' ? 'settings' : 'floating';
}

/** 宽度固定。高度是内容上限。 */
export const PRODUCT_FLOAT_SIZE = { width: 436, height: 680 } as const;
export const PRODUCT_SETTINGS_SIZE = { width: 920, height: 640 } as const;

export const EMPTY_PRODUCT_SNAPSHOT: TranslationSnapshot = {
  revision: 1,
  sourceText: '',
  timestamp: '',
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  guidance: null,
};

export type ProductPlatform = 'macos' | 'windows' | 'linux' | 'other';

export function detectProductPlatform(source?: string): ProductPlatform {
  const hint =
    source !== undefined
      ? source
      : typeof navigator !== 'undefined'
        ? [
            (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
              ?.platform,
            navigator.platform,
            navigator.userAgent,
          ]
            .filter(Boolean)
            .join(' ')
        : '';

  const lower = hint.toLowerCase();
  if (lower.includes('darwin') || lower.includes('mac')) {
    return 'macos';
  }
  if (lower.includes('win')) {
    return 'windows';
  }
  if (lower.includes('linux')) {
    return 'linux';
  }
  return 'other';
}

export function getProductLocalOcr(
  platform?: string,
  installedLanguages: string[] = [],
): LocalNativeOcrConfig {
  const resolved = detectProductPlatform(platform);
  const isWindows = resolved === 'windows';
  const isMac = resolved === 'macos';
  return {
    id: 'local-native',
    type: 'local-native',
    name: isWindows ? '本机 Windows OCR' : isMac ? '本机 Vision OCR' : '本机 OCR',
    enabled: true,
    status: 'ready',
    isBuiltin: true,
    engineName: isWindows ? 'Windows OCR' : isMac ? 'macOS Vision' : '本机 OCR',
    installedLanguages: Array.isArray(installedLanguages) ? installedLanguages : [],
  };
}

export function harmonizeLocalOcrConfig(
  config: LocalNativeOcrConfig,
  platform?: string,
  actualLanguages?: string[] | null,
): LocalNativeOcrConfig {
  const p = detectProductPlatform(platform);
  const engineName = p === 'windows' ? 'Windows OCR' : p === 'macos' ? 'macOS Vision' : '本机 OCR';
  const installedLanguages = Array.isArray(actualLanguages) ? actualLanguages : [];

  return {
    ...config,
    engineName,
    installedLanguages,
  };
}

export const PRODUCT_LOCAL_OCR: LocalNativeOcrConfig = getProductLocalOcr();

async function currentWindow() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

export async function applyProductWindowSize(kind: 'float' | 'settings'): Promise<void> {
  await applyProductWindowChrome(kind);
}

export async function applyProductWindowChrome(kind: 'float' | 'settings'): Promise<void> {
  if (!isDesktopProduct()) return;
  if (kind === 'settings' && productSurface() !== 'settings') return;
  if (kind === 'float' && productSurface() !== 'main') return;
  const { LogicalSize } = await import('@tauri-apps/api/dpi');
  const window = await currentWindow();
  await window.setDecorations(kind === 'settings');
  if (kind === 'settings') {
    await window.setMinSize(new LogicalSize(760, 520));
    await window.setSize(
      new LogicalSize(PRODUCT_SETTINGS_SIZE.width, PRODUCT_SETTINGS_SIZE.height),
    );
    await window.center();
    return;
  }
  await window.setMinSize(new LogicalSize(420, 120));
  await window.setMaxSize(new LogicalSize(1600, PRODUCT_FLOAT_SIZE.height));
}

export async function openDesktopSettings(): Promise<void> {
  if (!isDesktopProduct()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('open_desktop_settings');
}

export async function setProductAlwaysOnTop(on: boolean): Promise<void> {
  if (!isDesktopProduct()) return;
  const window = await currentWindow();
  if (detectProductPlatform() === 'macos' && productSurface() === 'main') {
    await window.setAlwaysOnTop(true);
    return;
  }
  await window.setAlwaysOnTop(on);
}

export async function hideProductWindow(): Promise<void> {
  if (!isDesktopProduct()) return;
  const window = await currentWindow();
  await window.hide();
}

export async function showProductWindow(): Promise<void> {
  if (!isDesktopProduct() || productSurface() !== 'main') return;
  try {
    const window = await currentWindow();
    await window.show();
    if (detectProductPlatform() !== 'macos') {
      await window.setFocus();
    }
  } catch {
    /* hidden launch and tests must not surface a window API failure */
  }
}

export async function fitFloatWindow(input: { height: number; place: boolean }): Promise<void> {
  if (!isDesktopProduct() || productSurface() !== 'main') return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('fit_float_height', {
      height: input.height,
      place: input.place,
    });
  } catch {
    if (input.place) await showProductWindow();
  }
}

export async function showProductWindowAtCursor(): Promise<void> {
  if (!isDesktopProduct() || productSurface() !== 'main') return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('place_float_at_cursor');
    if (detectProductPlatform() === 'macos') {
      return;
    }
  } catch {
    /* 定位失败时仍继续显示浮窗 */
  }
  await showProductWindow();
}
