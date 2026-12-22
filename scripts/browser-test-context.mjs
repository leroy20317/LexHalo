import { chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function openTestExtension(extensionPath, options = {}) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'lexhalo-browser-test-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: options.headless ?? true,
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      ...(options.channel ? { channel: options.channel } : {}),
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--no-first-run'],
    });
    const browser = context.browser();
    const cdp = await browser.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked', {
      path: path.resolve(extensionPath),
    });
    const origin = `chrome-extension://${id}`;
    const worker =
      context.serviceWorkers().find((item) => item.url().startsWith(`${origin}/`)) ??
      (await context.waitForEvent('serviceworker', {
        predicate: (item) => item.url().startsWith(`${origin}/`),
        timeout: 15000,
      }));
    return {
      context,
      worker,
      id,
      origin,
      version: browser.version(),
      async close() {
        try {
          await context.close();
        } finally {
          await rm(profile, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    try {
      await context?.close();
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
    throw error;
  }
}
