import { loadPrefs, loadPrefsState, savePrefs } from './prefs';
import { ensureContent, sendToContent, setNotice } from './pages';
import { getSummary } from './settings';
import { openSidePanel } from './sidepanel';
import type { DisplayMode, PageProgress } from '../shared/messages';

export async function runBrowserCommand(command: string): Promise<void> {
  const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (typeof tab?.id !== 'number') return;
  if (command === 'open-side-panel') {
    const opened = await openSidePanel(tab.id);
    if (!opened.ok) await setNotice(tab.id, opened.message);
    return;
  }
  if (command === 'cycle-provider') {
    const [summary, state] = await Promise.all([getSummary(), loadPrefsState()]);
    const providers = summary.providers;
    if (providers.length <= 1) {
      await setNotice(tab.id, '当前没有其他可切换的翻译服务');
      return;
    }
    const currentId = state.prefs.pageScene.instanceId || summary.defaults.instanceId;
    const currentIndex = providers.findIndex((item) => item.id === currentId);
    const next = providers[(currentIndex + 1) % providers.length];
    if (!next) return;
    try {
      await savePrefs(
        {
          ...state.prefs,
          pageScene: { ...state.prefs.pageScene, instanceId: next.id },
        },
        state.configRevision ?? '',
      );
      await setNotice(tab.id, `已切换网页翻译服务：${next.name}`);
      if (tab.url?.startsWith('http://') || tab.url?.startsWith('https://')) {
        const injected = await ensureContent(tab.id, 0);
        if (injected.ok) {
          await sendToContent(tab.id, 0, injected.documentId, { type: 'config/changed' });
        }
      }
    } catch {
      await setNotice(tab.id, '切换翻译服务失败，请检查客户端连接');
    }
    return;
  }
  if (!tab.url?.startsWith('http://') && !tab.url?.startsWith('https://')) {
    await setNotice(tab.id, '当前页面无法使用该命令');
    return;
  }
  const injected = await ensureContent(tab.id, 0);
  if (!injected.ok) {
    await setNotice(tab.id, injected.message);
    return;
  }
  if (command === 'translate-page') {
    const prefs = await loadPrefs();
    const reply = await sendToContent<{ ok: boolean; message?: string }>(
      tab.id,
      0,
      injected.documentId,
      {
        type: 'menu/page-start',
        scope: prefs.pageScope,
        displayMode: prefs.displayMode,
        overrides: {},
      },
    );
    if (!reply.ok) await setNotice(tab.id, reply.message ?? '无法开始网页翻译');
    return;
  }
  if (command === 'restore-page') {
    await sendToContent(tab.id, 0, undefined, { type: 'page/restore' });
    return;
  }
  if (command === 'toggle-mask') {
    await sendToContent(tab.id, 0, injected.documentId, { type: 'page/toggle-mask' });
    return;
  }
  if (command === 'translate-hover' || command === 'translate-input') {
    const type = command === 'translate-hover' ? 'hover/translate' : 'input/translate';
    await sendToContent(tab.id, 0, injected.documentId, { type });
    return;
  }
  if (command === 'toggle-display') {
    const status = await sendToContent<{ ok: true; progress?: PageProgress }>(
      tab.id,
      0,
      undefined,
      {
        type: 'page/status',
      },
    );
    const current = status.ok ? status.progress?.displayMode : undefined;
    const next: DisplayMode = current === 'translation' ? 'bilingual' : 'translation';
    await sendToContent(tab.id, 0, undefined, { type: 'page/display', displayMode: next });
  }
}
