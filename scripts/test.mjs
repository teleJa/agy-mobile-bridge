#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SRC_DIR = join(ROOT, 'src');

const ESM_CJS_SHIM = [
  'import { createRequire as __agyCreateRequire } from "node:module";',
  'const require = __agyCreateRequire(import.meta.url);',
].join('\n');

function findTestFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findTestFiles(full));
    } else if (entry.isFile() && /\.test\.ts$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

async function main() {
  const filterArgs = process.argv.slice(2);
  let testFiles = findTestFiles(SRC_DIR);
  if (filterArgs.length > 0) {
    testFiles = testFiles.filter((file) =>
      filterArgs.some((f) => file.includes(f)),
    );
  }
  if (testFiles.length === 0) {
    console.error('[test] No matching *.test.ts files found under src/');
    process.exit(1);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-mobile-bridge-tests-'));
  try {
    const bundled = [];
    for (const file of testFiles) {
      const rel = relative(SRC_DIR, file).replace(/[/\\]/g, '__').replace(/\.ts$/, '.mjs');
      const outfile = join(tmpDir, rel);
      await esbuild.build({
        entryPoints: [file],
        outfile,
        bundle: true,
        platform: 'node',
        target: 'node20',
        format: 'esm',
        sourcemap: false,
        banner: { js: ESM_CJS_SHIM },
        logLevel: 'silent',
      });
      bundled.push(outfile);
    }

    const res = spawnSync(process.execPath, ['--test', ...bundled], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    process.exitCode = res.status ?? 1;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[test] Runner failed:', err);
  process.exit(1);
});
