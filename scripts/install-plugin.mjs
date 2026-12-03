#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PLUGIN_SRC = join(ROOT, 'plugin');
const PLUGINS_ROOT = join(homedir(), '.gemini', 'config', 'plugins');
const PLUGIN_NAME = 'agy-mobile-bridge';
const PLUGIN_DEST = join(PLUGINS_ROOT, PLUGIN_NAME);

const REQUIRED_ARTIFACTS = [
  'plugin.json',
  'mcp_config.json',
  'sidecars/bridge/sidecar.json',
  'dist/bridge-sidecar.mjs',
  'dist/mcp-server.mjs',
  'dist/desktop-ui/panel.html',
  'dist/mobile-ui/index.html',
];

function findAgyBinary() {
  const candidates = [
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    'agy',
  ];
  for (const candidate of candidates) {
    if (candidate === 'agy' || existsSync(candidate)) {
      return candidate;
    }
  }
  return 'agy';
}

function main() {
  const shouldBuild = process.argv.includes('--build');
  if (shouldBuild) {
    console.log('[install-plugin] Running build first...');
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  for (const rel of REQUIRED_ARTIFACTS) {
    const full = join(PLUGIN_SRC, rel);
    if (!existsSync(full)) {
      throw new Error(
        `Missing required artifact plugin/${rel}. Run "npm run build" (or pass --build) first.`,
      );
    }
  }

  const agyBin = findAgyBinary();
  console.log(`[install-plugin] Validating ${PLUGIN_SRC} with ${agyBin} plugin validate --strict`);
  execFileSync(agyBin, ['plugin', 'validate', '--strict', PLUGIN_SRC], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  mkdirSync(PLUGINS_ROOT, { recursive: true });
  const stageDir = `${PLUGIN_DEST}.staging-${process.pid}`;
  rmSync(stageDir, { recursive: true, force: true });
  cpSync(PLUGIN_SRC, stageDir, { recursive: true });

  // Clean replacement: never leave stale files in installed plugin directory.
  rmSync(PLUGIN_DEST, { recursive: true, force: true });
  renameSync(stageDir, PLUGIN_DEST);

  console.log(`[install-plugin] Synced cleanly to ${PLUGIN_DEST}`);
  execFileSync(agyBin, ['plugin', 'validate', '--strict', PLUGIN_DEST], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  console.log('[install-plugin] Done. Re-open or restart the MCP server in Antigravity if already running.');
}

try {
  main();
} catch (err) {
  console.error('[install-plugin] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
}
