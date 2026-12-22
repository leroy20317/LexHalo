import { createHash, createPublicKey } from 'node:crypto';
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
export const extensionBuild = path.join(repositoryRoot, 'extension', 'dist');
export const EXPECTED_EXTENSION_ID = 'lfefihcgmhmghgbogcjcpjhdejjpdeak';

function deriveExtensionIdFromKey(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
  const normalizedDer = publicKey.export({ format: 'der', type: 'spki' });
  const hash = createHash('sha256').update(normalizedDer).digest();
  return Array.from(
    hash.subarray(0, 16),
    (b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0x0f)),
  ).join('');
}

export async function verifyBrowserPackage(directory = extensionBuild) {
  const files = [];
  async function visit(relative = '') {
    for (const name of (await readdir(path.join(directory, relative))).sort()) {
      const entry = path.posix.join(relative, name);
      const stat = await lstat(path.join(directory, entry));
      if (stat.isSymbolicLink()) throw new Error(`插件包不允许符号链接：${entry}`);
      if (stat.isDirectory()) await visit(entry);
      else {
        if (!stat.isFile()) throw new Error(`插件包包含非文件条目：${entry}`);
        if (
          /\.(?:map|pem|key)$/i.test(entry) ||
          entry.split('/').some((part) => part.startsWith('.')) ||
          /(?:^|\/)(?:desktop-settings|credentials)\.json$/i.test(entry)
        ) {
          throw new Error(`插件包包含禁止分发的文件：${entry}`);
        }
        files.push(entry);
      }
    }
  }
  await visit();
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error('插件必须使用 Manifest V3。');
  if (!/^\d+(?:\.\d+){0,3}$/.test(manifest.version)) throw new Error('插件版本无效。');
  if (manifest.update_url || manifest.externally_connectable) {
    throw new Error('插件包包含未授权的安装或外部通信配置。');
  }
  if (manifest.key !== undefined) {
    if (typeof manifest.key !== 'string' || !manifest.key.trim()) {
      throw new Error('插件 manifest.key 格式无效。');
    }
    let derivedId;
    try {
      derivedId = deriveExtensionIdFromKey(manifest.key.trim());
    } catch {
      throw new Error('插件 manifest.key 不是有效的 SPKI 公钥。');
    }
    if (derivedId !== EXPECTED_EXTENSION_ID) {
      throw new Error(`插件 manifest.key 派生的扩展 ID 与预期不符：${derivedId}`);
    }
  }
  const permissions = new Set(['activeTab', 'scripting', 'storage', 'contextMenus', 'sidePanel']);
  for (const permission of [
    ...(manifest.permissions ?? []),
    ...(manifest.optional_permissions ?? []),
  ]) {
    if (!permissions.has(permission)) throw new Error(`未授权的插件权限：${permission}`);
  }
  const hosts = new Set(manifest.host_permissions ?? []);
  for (const host of hosts) {
    if (!['http://127.0.0.1:60830/*', 'http://*/*', 'https://*/*'].includes(host)) {
      throw new Error(`未授权的常驻主机权限：${host}`);
    }
  }
  for (const host of ['http://127.0.0.1:60830/*', 'http://*/*', 'https://*/*']) {
    if (!hosts.has(host)) throw new Error(`缺少常驻主机权限：${host}`);
  }
  for (const host of manifest.optional_host_permissions ?? []) {
    if (!['http://*/*', 'https://*/*'].includes(host)) {
      throw new Error(`未授权的可选主机范围：${host}`);
    }
  }
  const requireLocalFile = (name) => {
    if (typeof name !== 'string' || !files.includes(name)) {
      throw new Error(`插件入口文件不存在：${String(name)}`);
    }
  };
  requireLocalFile('LICENSE');
  const license = await readFile(path.join(directory, 'LICENSE'));
  if (!license.equals(await readFile(path.join(repositoryRoot, 'LICENSE')))) {
    throw new Error('插件包许可证与仓库 LICENSE 不一致。');
  }
  requireLocalFile(manifest.background?.service_worker);
  requireLocalFile(manifest.action?.default_popup);
  requireLocalFile(manifest.options_ui?.page ?? manifest.options_page);
  if (manifest.side_panel?.default_path) requireLocalFile(manifest.side_panel.default_path);
  for (const name of Object.values(manifest.icons ?? {})) requireLocalFile(name);
  for (const name of Object.values(manifest.action?.default_icon ?? {})) requireLocalFile(name);
  const scripts = manifest.content_scripts ?? [];
  if (!scripts.some((content) => (content.js ?? []).includes('content.js'))) {
    throw new Error('缺少页面内容脚本 content.js。');
  }
  for (const content of scripts) {
    const matches = content.matches ?? [];
    if (matches.length === 0) throw new Error('内容脚本缺少匹配范围。');
    for (const match of matches) {
      if (!['http://*/*', 'https://*/*'].includes(match)) {
        throw new Error(`未授权的内容脚本范围：${match}`);
      }
    }
    for (const name of [...(content.js ?? []), ...(content.css ?? [])]) requireLocalFile(name);
  }
  const csp = manifest.content_security_policy?.extension_pages ?? '';
  if (/unsafe-eval|https?:|\*/i.test(csp)) throw new Error('插件页面 CSP 允许远程执行。');
  for (const file of files.filter((name) => /\.html$/.test(name))) {
    const html = await readFile(path.join(directory, file), 'utf8');
    if (/<script\b[^>]*\bsrc\s*=\s*["']https?:/i.test(html)) {
      throw new Error(`插件页面加载远程脚本：${file}`);
    }
  }
  for (const file of files.filter((name) => /\.js$/.test(name))) {
    const javascript = await readFile(path.join(directory, file), 'utf8');
    if (/__TAURI_INTERNALS__|\/__lexhalo\/invoke|IsolatedMockDispatcher/.test(javascript)) {
      throw new Error(`插件包含桌面或演示运行时：${file}`);
    }
  }
  if (files.length > 65535) throw new Error('插件文件数量超出打包限制。');
  return { files, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { files, manifest } = await verifyBrowserPackage();
  console.log(`插件包检查通过：${manifest.version}，${files.length} 个文件。`);
}
