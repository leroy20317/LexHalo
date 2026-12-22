import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { extensionBuild, repositoryRoot, verifyBrowserPackage } from './verify-browser-package.mjs';

const { files } = await verifyBrowserPackage();
const records = [];
const entries = [];
let offset = 0;
for (const file of files) {
  const name = Buffer.from(file);
  const source = await readFile(path.join(extensionBuild, file));
  const compressed = deflateRawSync(source);
  if (source.length > 0xffffffff || compressed.length > 0xffffffff) {
    throw new Error(`插件文件超出 ZIP 大小限制：${file}`);
  }
  const checksum = crc32(source);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(source.length, 22);
  local.writeUInt16LE(name.length, 26);
  entries.push(local, name, compressed);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(source.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  records.push(central, name);
  offset += local.length + name.length + compressed.length;
}
const directory = Buffer.concat(records);
if (offset + directory.length > 0xffffffff) throw new Error('插件包超出 ZIP 大小限制。');
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(directory.length, 12);
end.writeUInt32LE(offset, 16);
const archive = Buffer.concat([...entries, directory, end]);
const output = path.join(repositoryRoot, 'artifacts', 'browser');
await mkdir(output, { recursive: true });
const temporary = path.join(output, '.LexHalo-browser.zip.tmp');
try {
  await writeFile(temporary, archive);
  await rename(temporary, path.join(output, 'LexHalo-browser.zip'));
  const checksum = createHash('sha256').update(archive).digest('hex');
  await writeFile(path.join(output, 'SHA256SUMS'), `${checksum}  LexHalo-browser.zip\n`);
} finally {
  await rm(temporary, { force: true });
}

const unpacked = path.join(output, 'LexHalo-browser');
await mkdir(unpacked, { recursive: true });
const expected = new Set(files);
async function removeStale(relative = '') {
  for (const name of await readdir(path.join(unpacked, relative))) {
    const entry = relative ? `${relative}/${name}` : name;
    const keptFile = expected.has(entry);
    const keptDirectory = files.some((file) => file.startsWith(`${entry}/`));
    if (!keptFile && !keptDirectory) {
      await rm(path.join(unpacked, entry), { recursive: true, force: true });
    } else if (keptDirectory) {
      await removeStale(entry);
    }
  }
}
await removeStale();
for (const file of files) {
  const destination = path.join(unpacked, file);
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(path.join(extensionBuild, file), destination);
}
console.log('插件包已写入 artifacts/browser/LexHalo-browser.zip。');
console.log('已解压到 artifacts/browser/LexHalo-browser/。');
