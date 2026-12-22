import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createReleaseNotes, releaseAssetNames } from '../scripts/create-release-notes.mjs';

it('发布说明提取指定版本并生成带版本号的下划线附件名与折叠安装指引', () => {
  const notes = createReleaseNotes({
    version: '0.1.0',
    changelog:
      '# 更新日志\n\n## 0.10.0\n\n较新版本\n\n## 0.1.0\n\n- 本次更新\n- [安装](docs/installation.md)\n\n## 0.0.9\n\n较早版本\n',
  });
  const assets = releaseAssetNames('0.1.0');
  assert.deepEqual(assets, {
    macos: 'LexHalo_0.1.0_macOS-arm64.dmg',
    windows: 'LexHalo_0.1.0_x64-setup.exe',
    browser: 'LexHalo_0.1.0_browser.zip',
  });
  assert.match(notes, /- 本次更新/);
  assert.doesNotMatch(notes, /较新版本|较早版本/);
  assert.match(notes, /## 下载文件/);
  assert.match(notes, /<details>/);
  for (const file of Object.values(assets)) {
    assert.ok(notes.includes(`\`${file}\``));
  }
  assert.ok(
    notes.includes('https://github.com/leroy20317/LexHalo/blob/v0.1.0/docs/installation.md'),
  );
  assert.ok(
    notes.includes('https://github.com/leroy20317/LexHalo/blob/v0.1.0/docs/browser-extension.md'),
  );
  assert.ok(notes.includes('https://github.com/leroy20317/LexHalo/blob/v0.1.0/CHANGELOG.md'));
  assert.doesNotMatch(notes, /\/compare\/|代码对比/);
});

it('缺少当前版本的更新内容时报告具体版本', () => {
  for (const changelog of ['# 更新日志\n\n## 0.2.0\n\n其他版本\n', '# 更新日志\n\n## 0.1.0\n\n']) {
    assert.throws(() => createReleaseNotes({ changelog, version: '0.1.0' }), /0\.1\.0/);
  }
});
