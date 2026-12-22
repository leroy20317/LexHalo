import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { build } from 'vite';

const extRoot = fileURLToPath(new URL('.', import.meta.url));
const distDir = path.join(extRoot, 'dist');
const contractEntry = fileURLToPath(
  new URL('../packages/browser-contract/src/index.ts', import.meta.url),
);
const isWatch = process.argv.includes('--watch');

const sharedAlias = {
  '@': path.join(extRoot, 'src'),
  '@lexhalo/browser-contract': contractEntry,
};

async function copyStaticAssets() {
  await mkdir(path.join(distDir, 'icons'), { recursive: true });
  await cp(path.join(extRoot, 'manifest.json'), path.join(distDir, 'manifest.json'));
  await cp(path.join(extRoot, '..', 'LICENSE'), path.join(distDir, 'LICENSE'));
  const iconNames = await readdir(path.join(extRoot, 'icons'));
  for (const name of iconNames) {
    if (name.startsWith('.')) continue;
    await cp(path.join(extRoot, 'icons', name), path.join(distDir, 'icons', name));
  }
}

await rm(distDir, { recursive: true, force: true });

await build({
  root: extRoot,
  configFile: false,
  plugins: [tailwindcss(), react()],
  resolve: { alias: sharedAlias },
  build: {
    outDir: distDir,
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: false,
    watch: isWatch ? {} : null,
    rollupOptions: {
      input: {
        popup: path.join(extRoot, 'popup.html'),
        options: path.join(extRoot, 'options.html'),
        translate: path.join(extRoot, 'translate.html'),
        background: path.join(extRoot, 'src/background/index.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});

await build({
  root: extRoot,
  configFile: false,
  plugins: [tailwindcss()],
  resolve: { alias: sharedAlias },
  build: {
    outDir: distDir,
    emptyOutDir: false,
    sourcemap: false,
    watch: isWatch ? {} : null,
    lib: {
      entry: path.join(extRoot, 'src/content/index.ts'),
      name: 'LexHaloContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
  },
});

await build({
  root: extRoot,
  configFile: false,
  plugins: [],
  resolve: { alias: sharedAlias },
  build: {
    outDir: distDir,
    emptyOutDir: false,
    sourcemap: false,
    watch: isWatch ? {} : null,
    lib: {
      entry: path.join(extRoot, 'src/content/subtitle-hook.ts'),
      name: 'LexHaloSubtitleHook',
      formats: ['iife'],
      fileName: () => 'subtitle-hook.js',
    },
  },
});

await copyStaticAssets();
