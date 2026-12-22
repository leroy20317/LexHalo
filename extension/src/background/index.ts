import { initStorageAccess } from './client';
import { runBrowserCommand } from './commands';
import { handleMenuClick, rebuildMenus } from './menus';
import { clearTabState, injectTabFrames, sendToContent } from './pages';
import { handleMessage, onTabNavigated } from './router';
import { noteSideStartup } from './sidepanel';
import { reconcileSites } from './sites';
import { cancelAllTasks, cancelTabTasks, dropTabRecords } from './tasks';
import { invalidateCaches } from './settings';
import { normalizePrefs } from './prefs';
import { checkExtensionUpdate, clearExtensionUpdateCache } from './updater';

const accessReady = initStorageAccess().catch(() => undefined);

function guardContext() {
  return { extensionId: chrome.runtime.id, baseUrl: chrome.runtime.getURL('') };
}

async function initialise(): Promise<void> {
  await accessReady;
  await Promise.allSettled([rebuildMenus(), reconcileSites()]);
}

chrome.runtime.onInstalled.addListener(() => {
  void clearExtensionUpdateCache().finally(() => initialise());
});
chrome.runtime.onStartup.addListener(() => {
  void noteSideStartup().finally(() => {
    void initialise();
    void checkExtensionUpdate({ force: false }).catch(() => undefined);
  });
});

chrome.commands.onCommand.addListener((command) => {
  void runBrowserCommand(command);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  accessReady
    .then(() => handleMessage(message, sender, guardContext()))
    .then(sendResponse, () =>
      sendResponse({ ok: false, code: 'internal', message: '后台处理失败' }),
    );
  return true;
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void accessReady.then(() => handleMenuClick(info, tab));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    void onTabNavigated(tabId);
    if (changeInfo.status === 'loading') void clearTabState(tabId);
  }
  if (changeInfo.status === 'complete') void injectTabFrames(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void cancelTabTasks(tabId).finally(() => dropTabRecords(tabId));
  void clearTabState(tabId);
});

chrome.permissions.onAdded.addListener(() => {
  void reconcileSites();
});
chrome.permissions.onRemoved.addListener(() => {
  invalidateCaches();
  void cancelAllTasks().catch(() => undefined);
  void reconcileSites();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  const change = changes.browserPrefs;
  if (
    areaName !== 'local' ||
    !change ||
    JSON.stringify(change.oldValue) === JSON.stringify(change.newValue)
  )
    return;
  void accessReady
    .then(async () => {
      await rebuildMenus(normalizePrefs(change.newValue)).catch(() => undefined);
      const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
      await Promise.allSettled(
        tabs.map((tab) =>
          typeof tab.id === 'number'
            ? sendToContent(tab.id, 0, undefined, { type: 'config/changed' })
            : Promise.resolve(),
        ),
      );
    })
    .catch(() => undefined);
});
