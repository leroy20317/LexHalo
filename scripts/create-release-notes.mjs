import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = 'https://github.com/leroy20317/LexHalo';
const root = fileURLToPath(new URL('../', import.meta.url));

export function releaseAssetNames(version) {
  return {
    macos: `LexHalo_${version}_macOS-arm64.dmg`,
    windows: `LexHalo_${version}_x64-setup.exe`,
    browser: `LexHalo_${version}_browser.zip`,
  };
}

export function createReleaseNotes({ changelog, version }) {
  const lines = changelog.split(/\r?\n/);
  const heading = lines.indexOf(`## ${version}`);
  if (heading < 0) throw new Error(`CHANGELOG.md 缺少 ${version} 版本说明。`);
  const remaining = lines.slice(heading + 1);
  const nextHeading = remaining.findIndex((line) => line.startsWith('## '));
  const changes = remaining
    .slice(0, nextHeading < 0 ? remaining.length : nextHeading)
    .join('\n')
    .trim();
  if (!changes) throw new Error(`CHANGELOG.md 中的 ${version} 版本说明为空。`);

  const tag = encodeURIComponent(`v${version}`);
  const blobUrl = (path) => `${repository}/blob/${tag}/${path}`;
  const rewriteLinks = (markdown, directory) =>
    markdown.replace(
      /\]\(([^)]+)\)/g,
      (_match, target) => `](${new URL(target, `${repository}/blob/${tag}/${directory}`).href})`,
    );

  const assets = releaseAssetNames(version);
  const downloadSection = [
    '## 下载文件',
    '',
    '从下方 **Assets** 下载对应平台的文件，每个文件右侧可直接复制 SHA-256 校验值。',
    '',
    '| 平台 / 用途 | 文件名 | 说明 |',
    '| --- | --- | --- |',
    `| macOS（Apple silicon，macOS 13+） | \`${assets.macos}\` | 打开镜像后将 \`LexHalo.app\` 拖入“应用程序” |`,
    `| Windows x64 | \`${assets.windows}\` | 运行安装向导（当前用户范围） |`,
    `| Chrome / Edge 浏览器插件 | \`${assets.browser}\` | 解压后在扩展管理页加载或覆盖原目录 |`,
  ].join('\n');

  const installSummary = [
    '<details>',
    '<summary>安装与覆盖升级说明（macOS 首次打开请展开查看）</summary>',
    '',
    '- **macOS 首次安装**：当前安装包为自签名且未经 Apple 公证。首次被系统阻止打开时，前往“系统设置 → 隐私与安全性”选择“仍要打开”并重启应用；首次使用截图或划词翻译时，需分别在“屏幕录制”与“辅助功能”中允许 LexHalo，授权后完全退出应用再重新打开。',
    '- **覆盖升级**：macOS 与 Windows 升级前请先完全退出正在运行的 LexHalo（含菜单栏或托盘图标），再用新版本安装包替换原程序。',
    `- **浏览器插件**：下载 \`${assets.browser}\` 并覆盖解压到原扩展目录，然后在浏览器扩展页重新加载；完整安装与配对步骤见 [浏览器插件说明](${blobUrl('docs/browser-extension.md')})。`,
    '',
    '</details>',
  ].join('\n');

  const footerLinks = [
    `[安装与运行](${blobUrl('docs/installation.md')})`,
    `[浏览器插件说明](${blobUrl('docs/browser-extension.md')})`,
    `[完整更新日志](${blobUrl('CHANGELOG.md')})`,
  ];

  return (
    [
      '## 本次更新',
      rewriteLinks(changes, ''),
      downloadSection,
      installSummary,
      `**相关文档**：${footerLinks.join(' · ')}`,
    ].join('\n\n') + '\n'
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, output] = process.argv.slice(2);
  if (!version || !output)
    throw new Error('用法：node scripts/create-release-notes.mjs X.Y.Z output.md');
  writeFileSync(
    output,
    createReleaseNotes({
      changelog: readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'),
      version,
    }),
  );
}
