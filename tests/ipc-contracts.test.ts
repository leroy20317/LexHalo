// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const isTauriMock = vi.hoisted(() => vi.fn(() => true));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => isTauriMock(),
}));

import { api, errorMessage } from '../src/services/client';
import {
  getBrowserConnectionStatus,
  loadDesktopSettings,
  mergeAppearancePrefs,
  saveDesktopSettings,
  setBrowserConnection,
  type DesktopSettings,
} from '../src/desktop/desktopSettings';

const info = {
  name: 'LexHalo',
  version: '0.1.0',
  platform: 'macos',
  capabilities: { translation: false, capture: false, ocr: false, selection: false },
};

describe('frontend service contract', () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(true);
    invokeMock.mockReset();
  });

  it('uses the shared engine command in desktop mode', async () => {
    invokeMock.mockResolvedValue(info);
    expect(await api.getAppInfo()).toEqual(info);
    expect(invokeMock).toHaveBeenCalledWith('engine', { command: 'get_app_info' });
  });

  it.each([
    null,
    {},
    { ...info, platform: 'unsupported' },
    { ...info, capabilities: { capture: true } },
  ])('rejects malformed core metadata instead of inventing capabilities: %j', async (value) => {
    invokeMock.mockResolvedValue(value);
    await expect(api.getAppInfo()).rejects.toThrow('无效的应用信息');
  });

  it('turns the structured Rust error into a readable error and retains its cause', async () => {
    const cause = { code: 'unavailable', message: '本地服务暂时不可用。' };
    invokeMock.mockRejectedValue(cause);
    await expect(api.getAppInfo()).rejects.toMatchObject({
      message: cause.message,
      cause,
    });
  });
});

describe('desktop error feedback', () => {
  it('retains the actual Rust String error instead of inventing a service outage', () => {
    expect(errorMessage('备份文件已损坏，请重新选择')).toBe('备份文件已损坏，请重新选择');
    expect(errorMessage('已取消选择')).toBe('已取消选择');
  });

  it('retains a message-only desktop error object', () => {
    expect(errorMessage({ message: '无法读取所选文件' })).toBe('无法读取所选文件');
  });
});

function sampleSettings(configRevision?: string): DesktopSettings {
  return {
    version: 2,
    ...(configRevision !== undefined ? { configRevision } : {}),
    providers: [],
    ocr_configs: [],
    translate_prefs: {},
    ocr_prefs: {},
    appearance_prefs: { theme: 'system', alwaysOnTop: false },
    history_prefs: {},
    shortcuts: [],
    network: {},
  };
}

describe('browser settings and connection IPC wrappers', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('preserves snapshot configRevision and forwards baseRevision without disguising stale snapshots', async () => {
    const rev1 = 'gen_0001_rev_aaaaaaaaaaaa';
    const rev2 = 'gen_0001_rev_bbbbbbbbbbbb';

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_desktop_settings') {
        return sampleSettings(rev2);
      }
      if (cmd === 'save_desktop_settings') {
        const passed = args?.settings as DesktopSettings | undefined;
        const base = (args?.baseRevision as string | undefined) ?? passed?.configRevision;
        if (!base) {
          throw new Error(`precondition_required: 缺少配置基准修订 (currentRevision=${rev2})`);
        }
        if (base !== rev2) {
          throw new Error(
            `revision_conflict: 配置修订已变化，请重新加载后再保存 (currentRevision=${rev2})`,
          );
        }
        return {
          ...passed,
          configRevision: 'gen_0001_rev_cccccccccccc',
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    const latest = await loadDesktopSettings();
    expect(latest.configRevision).toBe(rev2);

    const staleSnapshot = sampleSettings(rev1);
    await expect(saveDesktopSettings(staleSnapshot)).rejects.toThrow(/revision_conflict/);
    expect(invokeMock).toHaveBeenLastCalledWith('save_desktop_settings', {
      settings: staleSnapshot,
      baseRevision: rev1,
    });

    const missingRevSnapshot = sampleSettings(undefined);
    await expect(saveDesktopSettings(missingRevSnapshot)).rejects.toThrow(/precondition_required/);
    expect(invokeMock).toHaveBeenLastCalledWith('save_desktop_settings', {
      settings: missingRevSnapshot,
    });

    const saved = await saveDesktopSettings(latest);
    expect(saved.configRevision).toBe('gen_0001_rev_cccccccccccc');
    expect(invokeMock).toHaveBeenLastCalledWith('save_desktop_settings', {
      settings: latest,
      baseRevision: rev2,
    });
  });

  it('mergeAppearancePrefs forwards loaded configRevision through saveDesktopSettings', async () => {
    const rev = 'gen_0001_rev_111122223333';
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'load_desktop_settings') {
        return sampleSettings(rev);
      }
      if (cmd === 'save_desktop_settings') {
        return {
          ...(args?.settings as DesktopSettings),
          configRevision: 'gen_0001_rev_444455556666',
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    const result = await mergeAppearancePrefs({ alwaysOnTop: true });
    expect(result.configRevision).toBe('gen_0001_rev_444455556666');
    expect(invokeMock).toHaveBeenLastCalledWith('save_desktop_settings', {
      settings: expect.objectContaining({
        configRevision: rev,
        appearance_prefs: { theme: 'system', alwaysOnTop: true },
      }),
      baseRevision: rev,
    });
  });

  it('invokes browser connection toggle IPC commands with exact contract shapes', async () => {
    const enabledStatus = {
      enabled: true,
      listening: true,
      port: 60830,
      extensionId: 'lfefihcgmhmghgbogcjcpjhdejjpdeak',
    };
    const disabledStatus = {
      enabled: false,
      listening: false,
      port: 60830,
      extensionId: 'lfefihcgmhmghgbogcjcpjhdejjpdeak',
    };

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'get_browser_connection_status':
          return disabledStatus;
        case 'set_browser_connection':
          return args?.enabled ? enabledStatus : disabledStatus;
        default:
          throw new Error(`unexpected command: ${cmd}`);
      }
    });

    const status = await getBrowserConnectionStatus();
    expect(status).toEqual(disabledStatus);
    expect(invokeMock).toHaveBeenCalledWith('get_browser_connection_status');

    const toggled = await setBrowserConnection(true);
    expect(toggled).toEqual(enabledStatus);
    expect(invokeMock).toHaveBeenCalledWith('set_browser_connection', { enabled: true });
  });
});

interface Capability {
  identifier: string;
  windows: string[];
  permissions: string[];
}

describe('packaged desktop command access contract', () => {
  const root = resolve(import.meta.dirname, '..');
  const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');
  const handlerBlock = read('src-tauri/src/lib.rs').split(
    '.invoke_handler(tauri::generate_handler![',
  )[1];
  if (!handlerBlock) throw new Error('Desktop command registration block is missing');
  const commandBlock = handlerBlock.split('])')[0] ?? '';
  const commands = commandBlock
    .split(',')
    .map((part) => part.trim().split('::').at(-1))
    .filter((name): name is string => Boolean(name));
  const manifest = read('src-tauri/build.rs');
  const config = JSON.parse(read('src-tauri/tauri.conf.json')) as {
    app: { security: { capabilities: string[] } };
  };
  const capabilities = readdirSync(resolve(root, 'src-tauri/capabilities'))
    .filter((path) => path.endsWith('.json'))
    .map((path) => JSON.parse(read(`src-tauri/capabilities/${path}`)) as Capability);
  const settingsPermissions = [
    'export_backup_archive',
    'inspect_backup_archive',
    'apply_backup_archive',
    'test_webdav',
    'sync_webdav',
    'inspect_webdav',
    'get_translation_cache_status',
    'set_translation_cache',
    'clear_translation_cache',
    'get_external_api_status',
    'set_external_api',
    'rotate_external_api_token',
    'get_mcp_status',
    'set_mcp_config',
    'get_browser_connection_status',
    'set_browser_connection',
    'export_vocab_anki',
    'export_vocab_eudic',
    'save_desktop_text_file',
  ];

  it('declares every registered application command in the generated permission manifest', () => {
    const missing = commands.filter((name) => !manifest.includes(`"${name}"`));
    expect(missing).toEqual([]);
  });

  it('grants data and integration actions to settings without granting them to capture overlays', () => {
    for (const command of settingsPermissions) {
      const permission = `allow-${command.replaceAll('_', '-')}`;
      const granting = capabilities.filter((capability) =>
        capability.permissions.includes(permission),
      );
      expect(granting.length, `settings must be able to invoke ${command}`).toBeGreaterThan(0);
      expect(granting.some((capability) => capability.windows.includes('settings'))).toBe(true);
      for (const capability of granting) {
        expect(capability.windows).toEqual(['settings']);
        expect(config.app.security.capabilities).toContain(capability.identifier);
      }
    }
  });
});
