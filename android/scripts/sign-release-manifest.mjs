#!/usr/bin/env node
/**
 * Sign or verify an Android GitHub Release auto-update manifest (latest.json)
 * using Ed25519 (pure Node >=20 node:crypto, zero external dependencies).
 *
 * Sign mode:
 *   UPDATE_ED25519_PRIVATE_KEY_B64=<32-byte-seed-b64> \
 *   node android/scripts/sign-release-manifest.mjs \
 *     --apk <path> \
 *     --apk-name <asset-filename> \
 *     --version-code <N> \
 *     --version-name <X.Y.Z> \
 *     --min-sdk 26 \
 *     --abi arm64-v8a \
 *     --cert-sha256 <64-hex> \
 *     --notes "<text>" \
 *     --out <latest.json>
 *
 * Verify mode (no private key required):
 *   node android/scripts/sign-release-manifest.mjs \
 *     --verify <latest.json> \
 *     [--apk <path>]
 *
 * Optional overrides (primarily for automated tests / custom forks):
 *   --public-key <64-hex>         Override pinned Ed25519 public key hex
 *   --public-key-file <path>      Override path to release-public-key.txt
 *   --expected-cert-sha256 <hex>  Override pinned APK cert SHA-256 hex
 *   --cert-sha256-file <path>     Override path to release-signing-cert-sha256.txt
 *   --published-at <iso8601>      Override publishedAt timestamp in sign mode
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_KEY_FILE = path.join(SCRIPT_DIR, 'release-public-key.txt');
const DEFAULT_CERT_SHA256_FILE = path.join(SCRIPT_DIR, 'release-signing-cert-sha256.txt');

const EXPECTED_PACKAGE_NAME = 'work.tbruce.agymobile';
const MAX_APK_BYTES = 512 * 1024 * 1024; // 512 MiB
const HEX64_RE = /^[0-9a-f]{64}$/;
const VERSION_NAME_RE = /^[0-9A-Za-z._+-]{1,64}$/;

// RFC 8410 Ed25519 DER prefixes:
//   PKCS#8 PrivateKeyInfo wrapping a 32-byte raw Ed25519 seed
//   SubjectPublicKeyInfo wrapping a 32-byte raw Ed25519 public key
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function usage() {
  return [
    'Usage:',
    '  Sign:',
    '    UPDATE_ED25519_PRIVATE_KEY_B64=<b64> node android/scripts/sign-release-manifest.mjs \\',
    '      --apk <path> --apk-name <filename> --version-code <N> --version-name <X.Y.Z> \\',
    '      --min-sdk 26 --abi arm64-v8a --cert-sha256 <64-hex> --notes "<text>" --out <latest.json>',
    '  Verify:',
    '    node android/scripts/sign-release-manifest.mjs --verify <latest.json> [--apk <path>]',
  ].join('\n');
}

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {};
  const valueFlags = new Set([
    'apk',
    'apk-name',
    'version-code',
    'version-name',
    'min-sdk',
    'abi',
    'cert-sha256',
    'notes',
    'out',
    'verify',
    'public-key',
    'public-key-file',
    'expected-cert-sha256',
    'cert-sha256-file',
    'published-at',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      fail(`Unexpected positional argument: ${arg}`);
    }
    const eqIdx = arg.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
      if (!valueFlags.has(key)) {
        fail(`Unknown option: --${key}`);
      }
    } else {
      key = arg.slice(2);
      if (!valueFlags.has(key)) {
        fail(`Unknown option: --${key}`);
      }
      if (i + 1 >= argv.length) {
        fail(`Option --${key} requires a value`);
      }
      val = argv[i + 1];
      i += 1;
    }
    opts[key] = val;
  }
  return opts;
}

function normalizeHex64(raw, label) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!HEX64_RE.test(normalized)) {
    throw new Error(`${label} must be exactly 64 hex characters`);
  }
  return normalized;
}

function decodeStrictBase64(raw, label) {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a base64 string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error(`${label} is not valid standard base64`);
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.toString('base64') !== trimmed) {
    throw new Error(`${label} is not canonical standard base64`);
  }
  return buf;
}

function loadPinnedHex64(directValue, filePath, defaultFilePath, label) {
  if (directValue !== undefined) {
    return normalizeHex64(directValue, label);
  }
  const target = filePath || defaultFilePath;
  if (!fs.existsSync(target)) {
    throw new Error(`${label} file not found: ${target}`);
  }
  return normalizeHex64(fs.readFileSync(target, 'utf8'), label);
}

function publicKeyObjectFromHex(pubHex) {
  const rawPub = Buffer.from(pubHex, 'hex');
  if (rawPub.length !== 32) {
    throw new Error('Ed25519 public key must be 32 bytes');
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: 'der',
    type: 'spki',
  });
}

function privateKeyObjectFromSeedB64(seedB64) {
  const seed = decodeStrictBase64(seedB64, 'UPDATE_ED25519_PRIVATE_KEY_B64');
  if (seed.length !== 32) {
    throw new Error('UPDATE_ED25519_PRIVATE_KEY_B64 must decode to exactly 32 raw bytes');
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

function rawPublicKeyHexFromKeyObject(pubKeyObj) {
  const spki = pubKeyObj.export({ format: 'der', type: 'spki' });
  if (spki.length !== 44 || !spki.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('Derived public key is not a valid Ed25519 SPKI key');
  }
  return spki.subarray(12).toString('hex');
}

function validateSafeAssetFilename(name, label) {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`${label} must be a non-empty filename`);
  }
  if (name !== name.trim() || name.includes('/') || name.includes('\\') || name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`${label} must be a plain asset filename without path traversal`);
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`${label} contains control characters`);
  }
  return name;
}

function parsePositiveInt(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(s)) {
    throw new Error(`${label} must be a positive integer`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) {
    throw new Error(`${label} is out of 32-bit positive integer range`);
  }
  return n;
}

async function inspectApkFile(apkPath) {
  let stat;
  try {
    stat = fs.statSync(apkPath);
  } catch (err) {
    throw new Error(`APK file not accessible (${apkPath}): ${err.message}`);
  }
  if (!stat.isFile()) {
    throw new Error(`APK path is not a regular file: ${apkPath}`);
  }
  if (stat.size <= 0 || stat.size > MAX_APK_BYTES) {
    throw new Error(`APK size out of allowed range (1..${MAX_APK_BYTES} bytes): ${stat.size}`);
  }
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(apkPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return {
    sizeBytes: stat.size,
    sha256: hash.digest('hex'),
  };
}

function validateManifestObject(manifest, pinnedCertSha256) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Manifest payload must be a JSON object');
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  }
  if (manifest.packageName !== EXPECTED_PACKAGE_NAME) {
    throw new Error(`Unexpected manifest packageName: ${manifest.packageName}`);
  }
  if (!Number.isInteger(manifest.versionCode) || manifest.versionCode <= 0) {
    throw new Error(`Invalid manifest versionCode: ${manifest.versionCode}`);
  }
  if (typeof manifest.versionName !== 'string' || !VERSION_NAME_RE.test(manifest.versionName)) {
    throw new Error(`Invalid manifest versionName: ${manifest.versionName}`);
  }
  if (!Number.isInteger(manifest.minSdk) || manifest.minSdk <= 0) {
    throw new Error(`Invalid manifest minSdk: ${manifest.minSdk}`);
  }
  if (typeof manifest.abi !== 'string' || manifest.abi.trim().length === 0) {
    throw new Error('Invalid manifest abi');
  }
  if (!Number.isInteger(manifest.sizeBytes) || manifest.sizeBytes <= 0 || manifest.sizeBytes > MAX_APK_BYTES) {
    throw new Error(`Invalid manifest sizeBytes: ${manifest.sizeBytes}`);
  }
  const sha = normalizeHex64(manifest.sha256, 'manifest.sha256');
  const certSha = normalizeHex64(manifest.certSha256, 'manifest.certSha256');
  if (pinnedCertSha256 && certSha !== pinnedCertSha256) {
    throw new Error(`manifest.certSha256 (${certSha}) does not match pinned signing certificate (${pinnedCertSha256})`);
  }
  if (typeof manifest.publishedAt !== 'string' || Number.isNaN(Date.parse(manifest.publishedAt))) {
    throw new Error(`Invalid manifest publishedAt: ${manifest.publishedAt}`);
  }
  if (typeof manifest.notes !== 'string') {
    throw new Error('manifest.notes must be a string');
  }
  validateSafeAssetFilename(manifest.apkFile, 'manifest.apkFile');

  return { sha, certSha };
}

async function runSign(opts) {
  const apkPath = opts.apk;
  const outPath = opts.out;
  if (!apkPath) throw new Error('--apk is required');
  if (!outPath) throw new Error('--out is required');

  const apkName = validateSafeAssetFilename(opts['apk-name'] || path.basename(apkPath), '--apk-name');
  const versionCode = parsePositiveInt(opts['version-code'], '--version-code');
  const versionName = String(opts['version-name'] ?? '').trim();
  if (!VERSION_NAME_RE.test(versionName)) {
    throw new Error('--version-name is required and must contain only valid version characters');
  }
  const minSdk = parsePositiveInt(opts['min-sdk'] ?? '26', '--min-sdk');
  const abi = String(opts.abi ?? 'arm64-v8a').trim();
  if (!abi) throw new Error('--abi must be non-empty');
  const certSha256 = normalizeHex64(opts['cert-sha256'], '--cert-sha256');
  const notes = opts.notes !== undefined ? String(opts.notes) : '';
  const publishedAt = opts['published-at'] ? String(opts['published-at']).trim() : new Date().toISOString();
  if (Number.isNaN(Date.parse(publishedAt))) {
    throw new Error(`--published-at is not a valid ISO-8601 timestamp: ${publishedAt}`);
  }

  const pinnedPubKeyHex = loadPinnedHex64(
    opts['public-key'],
    opts['public-key-file'],
    DEFAULT_PUBLIC_KEY_FILE,
    'release public key',
  );
  const pinnedCertSha256 = loadPinnedHex64(
    opts['expected-cert-sha256'],
    opts['cert-sha256-file'],
    DEFAULT_CERT_SHA256_FILE,
    'pinned signing certificate SHA-256',
  );
  if (certSha256 !== pinnedCertSha256) {
    throw new Error(
      `--cert-sha256 (${certSha256}) does not match pinned signing certificate (${pinnedCertSha256})`,
    );
  }

  const seedB64 = process.env.UPDATE_ED25519_PRIVATE_KEY_B64;
  if (!seedB64 || !seedB64.trim()) {
    throw new Error('Environment variable UPDATE_ED25519_PRIVATE_KEY_B64 is required for signing');
  }

  const privKeyObj = privateKeyObjectFromSeedB64(seedB64);
  const derivedPubKeyObj = crypto.createPublicKey(privKeyObj);
  const derivedPubHex = rawPublicKeyHexFromKeyObject(derivedPubKeyObj);
  if (derivedPubHex !== pinnedPubKeyHex) {
    throw new Error(
      `Derived Ed25519 public key (${derivedPubHex}) does not match pinned release public key (${pinnedPubKeyHex})`,
    );
  }

  const apkInfo = await inspectApkFile(apkPath);

  // Canonical UTF-8 JSON with fixed key order matching AppUpdateManifest.
  const manifest = {
    schemaVersion: 1,
    packageName: EXPECTED_PACKAGE_NAME,
    versionCode,
    versionName,
    minSdk,
    abi,
    sizeBytes: apkInfo.sizeBytes,
    sha256: apkInfo.sha256,
    certSha256,
    publishedAt,
    notes,
    apkFile: apkName,
  };
  validateManifestObject(manifest, pinnedCertSha256);

  const manifestRawBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  const signatureBytes = crypto.sign(null, manifestRawBytes, privKeyObj);
  if (signatureBytes.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${signatureBytes.length}`);
  }

  // Immediate self-verification with the pinned public key object.
  const pinnedPubKeyObj = publicKeyObjectFromHex(pinnedPubKeyHex);
  if (!crypto.verify(null, manifestRawBytes, pinnedPubKeyObj, signatureBytes)) {
    throw new Error('Immediate Ed25519 signature self-verification failed');
  }

  const envelope = {
    schemaVersion: 1,
    algorithm: 'ed25519',
    manifest: manifestRawBytes.toString('base64'),
    signature: signatureBytes.toString('base64'),
  };

  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const tmpOut = `${resolvedOut}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpOut, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(tmpOut, resolvedOut);
  } catch (err) {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  process.stdout.write(
    `Signed ${resolvedOut}: v${versionName} (vc=${versionCode}) apk=${apkName} size=${apkInfo.sizeBytes} sha256=${apkInfo.sha256} pubkey=${pinnedPubKeyHex}\n`,
  );
}

async function runVerify(opts) {
  const envelopePath = opts.verify;
  if (!envelopePath) throw new Error('--verify requires a path to latest.json');

  const pinnedPubKeyHex = loadPinnedHex64(
    opts['public-key'],
    opts['public-key-file'],
    DEFAULT_PUBLIC_KEY_FILE,
    'release public key',
  );
  const pinnedCertSha256 = loadPinnedHex64(
    opts['expected-cert-sha256'],
    opts['cert-sha256-file'],
    DEFAULT_CERT_SHA256_FILE,
    'pinned signing certificate SHA-256',
  );

  let rawText;
  try {
    rawText = fs.readFileSync(envelopePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read envelope file (${envelopePath}): ${err.message}`);
  }

  let envelope;
  try {
    envelope = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Envelope JSON parse failed: ${err.message}`);
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Envelope must be a JSON object');
  }
  if (envelope.schemaVersion !== 1) {
    throw new Error(`Unsupported envelope schemaVersion: ${envelope.schemaVersion}`);
  }
  if (envelope.algorithm !== 'ed25519') {
    throw new Error(`Unsupported envelope algorithm: ${envelope.algorithm}`);
  }

  const manifestRawBytes = decodeStrictBase64(envelope.manifest, 'envelope.manifest');
  const signatureBytes = decodeStrictBase64(envelope.signature, 'envelope.signature');
  if (signatureBytes.length !== 64) {
    throw new Error(`Invalid Ed25519 signature byte length: ${signatureBytes.length}`);
  }

  const pubKeyObj = publicKeyObjectFromHex(pinnedPubKeyHex);
  const verified = crypto.verify(null, manifestRawBytes, pubKeyObj, signatureBytes);
  if (!verified) {
    throw new Error('Ed25519 signature verification FAILED');
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRawBytes.toString('utf8'));
  } catch (err) {
    throw new Error(`Signed manifest JSON parse failed: ${err.message}`);
  }
  validateManifestObject(manifest, pinnedCertSha256);

  if (opts.apk) {
    const apkInfo = await inspectApkFile(opts.apk);
    if (apkInfo.sizeBytes !== manifest.sizeBytes) {
      throw new Error(
        `APK size mismatch: file is ${apkInfo.sizeBytes} bytes, manifest declares ${manifest.sizeBytes} bytes`,
      );
    }
    if (apkInfo.sha256 !== manifest.sha256) {
      throw new Error(
        `APK SHA-256 mismatch: file is ${apkInfo.sha256}, manifest declares ${manifest.sha256}`,
      );
    }
  }

  process.stdout.write(
    `Verified ${path.resolve(envelopePath)}: Ed25519 OK, v${manifest.versionName} (vc=${manifest.versionCode}) apk=${manifest.apkFile} size=${manifest.sizeBytes} sha256=${manifest.sha256}${opts.apk ? ' (APK matched)' : ''}\n`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (opts.verify) {
    await runVerify(opts);
  } else {
    await runSign(opts);
  }
}

main().catch((err) => {
  fail(err && err.message ? err.message : String(err));
});
