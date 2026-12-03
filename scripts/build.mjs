#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST_DIR = join(ROOT, 'plugin', 'dist');
const DESKTOP_UI_DIR = join(DIST_DIR, 'desktop-ui');
const MOBILE_UI_DIR = join(DIST_DIR, 'mobile-ui');

const ESM_CJS_SHIM = [
  'import { createRequire as __agyCreateRequire } from "node:module";',
  'const require = __agyCreateRequire(import.meta.url);',
].join('\n');

async function buildNodeBundle(entryPoint, outfile) {
  await esbuild.build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    banner: { js: ESM_CJS_SHIM },
    logLevel: 'info',
  });
}

function runVite(configFile) {
  const viteBin = join(ROOT, 'node_modules', '.bin', 'vite');
  execFileSync(viteBin, ['build', '--config', configFile], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

function formatKb(filePath) {
  const bytes = statSync(filePath).size;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

async function main() {
  mkdirSync(DIST_DIR, { recursive: true });

  console.log('[build] Bundling bridge sidecar -> plugin/dist/bridge-sidecar.mjs');
  await buildNodeBundle(
    join(ROOT, 'src', 'bridge', 'index.ts'),
    join(DIST_DIR, 'bridge-sidecar.mjs'),
  );

  console.log('[build] Bundling MCP server -> plugin/dist/mcp-server.mjs');
  await buildNodeBundle(
    join(ROOT, 'src', 'mcp', 'server.ts'),
    join(DIST_DIR, 'mcp-server.mjs'),
  );

  console.log('[build] Building desktop MCP App UI -> plugin/dist/desktop-ui/panel.html');
  rmSync(DESKTOP_UI_DIR, { recursive: true, force: true });
  runVite(join(ROOT, 'vite.desktop.config.ts'));
  const desktopIndex = join(DESKTOP_UI_DIR, 'index.html');
  const desktopPanel = join(DESKTOP_UI_DIR, 'panel.html');
  if (existsSync(desktopIndex)) {
    renameSync(desktopIndex, desktopPanel);
  }
  if (!existsSync(desktopPanel)) {
    throw new Error(`Expected single-file MCP App output at ${desktopPanel}`);
  }

  console.log('[build] Building mobile PWA -> plugin/dist/mobile-ui/');
  rmSync(MOBILE_UI_DIR, { recursive: true, force: true });
  runVite(join(ROOT, 'vite.mobile.config.ts'));
  if (!existsSync(join(MOBILE_UI_DIR, 'index.html'))) {
    throw new Error(`Expected mobile PWA output at ${join(MOBILE_UI_DIR, 'index.html')}`);
  }

  console.log('[build] Complete:');
  console.log(`  - plugin/dist/bridge-sidecar.mjs (${formatKb(join(DIST_DIR, 'bridge-sidecar.mjs'))})`);
  console.log(`  - plugin/dist/mcp-server.mjs (${formatKb(join(DIST_DIR, 'mcp-server.mjs'))})`);
  console.log(`  - plugin/dist/desktop-ui/panel.html (${formatKb(desktopPanel)})`);
  console.log(`  - plugin/dist/mobile-ui/index.html (${formatKb(join(MOBILE_UI_DIR, 'index.html'))})`);
}

main().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
