import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { DATA_FILES, MOBILE_ROUTES, PLUGIN_NAME } from '../shared/protocol.js';
import type { AppUpdateLatestResponse, AppUpdateManifest } from '../shared/types.js';

export const APP_UPDATE_MANIFEST_FILE = 'manifest.json';
export const APP_UPDATE_MAX_MANIFEST_BYTES = 64 * 1024;
export const APP_UPDATE_MAX_APK_BYTES = 512 * 1024 * 1024;
export const APP_UPDATE_APK_MIME_TYPE = 'application/vnd.android.package-archive';
export const APP_UPDATE_DOWNLOAD_FILENAME = 'agy-mobile-connect.apk';

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const ANDROID_PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_VERSION_CODE = 2_147_483_647;

export type AppUpdateUnavailableReason =
  | 'missing_updates_dir'
  | 'missing_manifest'
  | 'invalid_manifest'
  | 'invalid_apk_path'
  | 'missing_apk'
  | 'not_a_file'
  | 'size_mismatch';

export type ResolvedAppUpdate =
  | {
      status: 'available';
      manifest: AppUpdateManifest;
      apkPath: string;
      sizeBytes: number;
    }
  | {
      status: 'unavailable';
      reason: AppUpdateUnavailableReason;
      detail: string;
    };

export function resolveDefaultUpdatesDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.AGY_MOBILE_DATA_DIR && env.AGY_MOBILE_DATA_DIR.trim().length > 0) {
    return resolve(env.AGY_MOBILE_DATA_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
}

export function isSafeRelativeApkFile(apkFile: string): boolean {
  if (
    typeof apkFile !== 'string' ||
    apkFile.length === 0 ||
    apkFile.trim() !== apkFile ||
    CONTROL_CHAR_RE.test(apkFile) ||
    apkFile.includes('\\') ||
    isAbsolute(apkFile)
  ) {
    return false;
  }

  const segments = apkFile.split('/');
  if (segments.length === 0) {
    return false;
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return false;
    }
  }
  return true;
}

export function parseAppUpdateManifest(
  raw: unknown,
): { ok: true; manifest: AppUpdateManifest } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Manifest must be a JSON object.' };
  }

  const obj = raw as Record<string, unknown>;

  if (obj.schemaVersion !== 1) {
    return { ok: false, error: 'Unsupported or missing schemaVersion (expected 1).' };
  }

  if (
    typeof obj.packageName !== 'string' ||
    !ANDROID_PACKAGE_NAME_RE.test(obj.packageName)
  ) {
    return { ok: false, error: 'Invalid or missing packageName.' };
  }

  if (
    typeof obj.versionCode !== 'number' ||
    !Number.isInteger(obj.versionCode) ||
    obj.versionCode <= 0 ||
    obj.versionCode > MAX_VERSION_CODE
  ) {
    return { ok: false, error: 'Invalid or missing versionCode.' };
  }

  if (
    typeof obj.versionName !== 'string' ||
    obj.versionName.trim().length === 0 ||
    CONTROL_CHAR_RE.test(obj.versionName)
  ) {
    return { ok: false, error: 'Invalid or missing versionName.' };
  }

  if (
    typeof obj.minSdk !== 'number' ||
    !Number.isInteger(obj.minSdk) ||
    obj.minSdk < 1 ||
    obj.minSdk > 1000
  ) {
    return { ok: false, error: 'Invalid or missing minSdk.' };
  }

  if (
    typeof obj.abi !== 'string' ||
    obj.abi.trim().length === 0 ||
    CONTROL_CHAR_RE.test(obj.abi)
  ) {
    return { ok: false, error: 'Invalid or missing abi.' };
  }

  if (
    typeof obj.sizeBytes !== 'number' ||
    !Number.isSafeInteger(obj.sizeBytes) ||
    obj.sizeBytes <= 0 ||
    obj.sizeBytes > APP_UPDATE_MAX_APK_BYTES
  ) {
    return { ok: false, error: 'Invalid or out-of-range sizeBytes.' };
  }

  if (typeof obj.sha256 !== 'string' || !HEX_64_RE.test(obj.sha256)) {
    return { ok: false, error: 'Invalid or missing sha256 (expected 64 hex chars).' };
  }

  if (typeof obj.certSha256 !== 'string' || !HEX_64_RE.test(obj.certSha256)) {
    return { ok: false, error: 'Invalid or missing certSha256 (expected 64 hex chars).' };
  }

  if (
    typeof obj.publishedAt !== 'string' ||
    obj.publishedAt.trim().length === 0 ||
    CONTROL_CHAR_RE.test(obj.publishedAt) ||
    Number.isNaN(Date.parse(obj.publishedAt))
  ) {
    return { ok: false, error: 'Invalid or missing publishedAt timestamp.' };
  }

  if (typeof obj.notes !== 'string') {
    return { ok: false, error: 'Invalid or missing notes field.' };
  }

  if (typeof obj.apkFile !== 'string' || obj.apkFile.length === 0) {
    return { ok: false, error: 'Invalid or missing apkFile.' };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      packageName: obj.packageName,
      versionCode: obj.versionCode,
      versionName: obj.versionName,
      minSdk: obj.minSdk,
      abi: obj.abi,
      sizeBytes: obj.sizeBytes,
      sha256: obj.sha256.toLowerCase(),
      certSha256: obj.certSha256.toLowerCase(),
      publishedAt: obj.publishedAt,
      notes: obj.notes,
      apkFile: obj.apkFile,
    },
  };
}

export function resolvePublishedAppUpdate(dataDir: string): ResolvedAppUpdate {
  const updatesDir = join(resolve(dataDir), DATA_FILES.UPDATES_DIR);

  if (!existsSync(updatesDir)) {
    return {
      status: 'unavailable',
      reason: 'missing_updates_dir',
      detail: 'Updates directory does not exist.',
    };
  }

  let updatesRootReal: string;
  try {
    updatesRootReal = realpathSync(updatesDir);
    if (!statSync(updatesRootReal).isDirectory()) {
      return {
        status: 'unavailable',
        reason: 'missing_updates_dir',
        detail: 'Updates path is not a directory.',
      };
    }
  } catch {
    return {
      status: 'unavailable',
      reason: 'missing_updates_dir',
      detail: 'Unable to inspect updates directory.',
    };
  }

  const manifestCandidate = join(updatesRootReal, APP_UPDATE_MANIFEST_FILE);
  if (!existsSync(manifestCandidate)) {
    return {
      status: 'unavailable',
      reason: 'missing_manifest',
      detail: 'manifest.json is not present.',
    };
  }

  let manifestReal: string;
  try {
    manifestReal = realpathSync(manifestCandidate);
  } catch {
    return {
      status: 'unavailable',
      reason: 'missing_manifest',
      detail: 'Unable to resolve manifest.json.',
    };
  }

  if (!manifestReal.startsWith(updatesRootReal + sep)) {
    return {
      status: 'unavailable',
      reason: 'invalid_manifest',
      detail: 'manifest.json escapes updates directory.',
    };
  }

  let rawManifestText: string;
  try {
    const manifestStat = statSync(manifestReal);
    if (!manifestStat.isFile() || manifestStat.size > APP_UPDATE_MAX_MANIFEST_BYTES) {
      return {
        status: 'unavailable',
        reason: 'invalid_manifest',
        detail: 'manifest.json is not a valid regular file within size limits.',
      };
    }
    rawManifestText = readFileSync(manifestReal, 'utf8');
  } catch {
    return {
      status: 'unavailable',
      reason: 'invalid_manifest',
      detail: 'Failed to read manifest.json.',
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawManifestText);
  } catch {
    return {
      status: 'unavailable',
      reason: 'invalid_manifest',
      detail: 'manifest.json contains malformed JSON.',
    };
  }

  const parsed = parseAppUpdateManifest(parsedJson);
  if (!parsed.ok) {
    return {
      status: 'unavailable',
      reason: 'invalid_manifest',
      detail: parsed.error,
    };
  }

  const { manifest } = parsed;

  if (!isSafeRelativeApkFile(manifest.apkFile)) {
    return {
      status: 'unavailable',
      reason: 'invalid_apk_path',
      detail: 'apkFile must be a safe relative path inside updates/.',
    };
  }

  const candidateApkPath = resolve(updatesRootReal, manifest.apkFile);
  if (!candidateApkPath.startsWith(updatesRootReal + sep)) {
    return {
      status: 'unavailable',
      reason: 'invalid_apk_path',
      detail: 'apkFile escapes updates/ directory.',
    };
  }

  if (!existsSync(candidateApkPath)) {
    return {
      status: 'unavailable',
      reason: 'missing_apk',
      detail: 'Published APK file does not exist.',
    };
  }

  let apkRealPath: string;
  try {
    apkRealPath = realpathSync(candidateApkPath);
  } catch {
    return {
      status: 'unavailable',
      reason: 'missing_apk',
      detail: 'Unable to resolve published APK file.',
    };
  }

  if (!apkRealPath.startsWith(updatesRootReal + sep)) {
    return {
      status: 'unavailable',
      reason: 'invalid_apk_path',
      detail: 'Published APK realpath escapes updates/ directory.',
    };
  }

  let apkStat: ReturnType<typeof statSync>;
  try {
    apkStat = statSync(apkRealPath);
  } catch {
    return {
      status: 'unavailable',
      reason: 'missing_apk',
      detail: 'Unable to stat published APK file.',
    };
  }

  if (!apkStat.isFile()) {
    return {
      status: 'unavailable',
      reason: 'not_a_file',
      detail: 'Published APK path is not a regular file.',
    };
  }

  if (apkStat.size !== manifest.sizeBytes) {
    return {
      status: 'unavailable',
      reason: 'size_mismatch',
      detail: `APK size (${apkStat.size}) does not match manifest sizeBytes (${manifest.sizeBytes}).`,
    };
  }

  return {
    status: 'available',
    manifest,
    apkPath: apkRealPath,
    sizeBytes: apkStat.size,
  };
}

export function toAppUpdateLatestResponse(
  resolved: ResolvedAppUpdate,
): AppUpdateLatestResponse {
  if (resolved.status !== 'available') {
    return { available: false };
  }
  return {
    available: true,
    manifest: resolved.manifest,
    downloadPath: MOBILE_ROUTES.APP_UPDATE_APK,
  };
}
