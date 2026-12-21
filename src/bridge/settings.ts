import type {
  ControlSetDefaultModelRequest,
  ControlSetUpdateSettingsRequest,
  DefaultProjectMode,
  UpdateChannel,
} from '../shared/types.js';

export const DEFAULT_AUTO_START = true;
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'stable';
export const DEFAULT_AUTO_CHECK_UPDATES = true;
export const DEFAULT_AUTO_INSTALL_UPDATES = false;

export interface PersistedSettings {
  version: 1;
  readOnly: boolean;
  autoStart: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  httpsPort?: number;
  updateChannel?: UpdateChannel;
  autoCheckUpdates?: boolean;
  autoInstallUpdates?: boolean;
}

export const MODEL_ID_REGEX = /^[a-zA-Z0-9._:-]+$/;
export const MAX_MODEL_ID_LENGTH = 120;

export function validateHttpsPort(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
    return null;
  }
  return raw;
}

export class SettingsValidationError extends Error {
  readonly code = 'INVALID_REQUEST';
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

export function validateModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_MODEL_ID_LENGTH) {
    return null;
  }
  if (!MODEL_ID_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function validateDefaultProjectMode(raw: unknown): DefaultProjectMode | null {
  if (raw === 'remember_last' || raw === 'none') {
    return raw;
  }
  return null;
}

export function validateUpdateChannel(raw: unknown): UpdateChannel | null {
  if (raw === 'stable' || raw === 'beta') {
    return raw;
  }
  return null;
}

export type UpdateSettingsParseResult =
  | { ok: true; data: ControlSetUpdateSettingsRequest }
  | { ok: false; error: string };

export function parseUpdateSettings(
  input: Record<string, unknown>,
): UpdateSettingsParseResult {
  const hasChannel =
    Object.prototype.hasOwnProperty.call(input, 'updateChannel') &&
    input.updateChannel !== undefined;
  const hasAutoCheck =
    Object.prototype.hasOwnProperty.call(input, 'autoCheckUpdates') &&
    input.autoCheckUpdates !== undefined;
  const hasAutoInstall =
    Object.prototype.hasOwnProperty.call(input, 'autoInstallUpdates') &&
    input.autoInstallUpdates !== undefined;

  if (!hasChannel && !hasAutoCheck && !hasAutoInstall) {
    return {
      ok: false,
      error:
        'At least one of updateChannel, autoCheckUpdates, or autoInstallUpdates must be provided.',
    };
  }

  const data: ControlSetUpdateSettingsRequest = {};

  if (hasChannel) {
    const validChannel = validateUpdateChannel(input.updateChannel);
    if (!validChannel) {
      return {
        ok: false,
        error: 'Invalid updateChannel: must be "stable" or "beta".',
      };
    }
    data.updateChannel = validChannel;
  }

  if (hasAutoCheck) {
    if (typeof input.autoCheckUpdates !== 'boolean') {
      return {
        ok: false,
        error: 'Invalid autoCheckUpdates: must be a boolean.',
      };
    }
    data.autoCheckUpdates = input.autoCheckUpdates;
  }

  if (hasAutoInstall) {
    if (typeof input.autoInstallUpdates !== 'boolean') {
      return {
        ok: false,
        error: 'Invalid autoInstallUpdates: must be a boolean.',
      };
    }
    data.autoInstallUpdates = input.autoInstallUpdates;
  }

  return { ok: true, data };
}

export type SettingsUpdateParseResult =
  | { ok: true; data: ControlSetDefaultModelRequest }
  | { ok: false; error: string };

export function parseSettingsUpdate(
  input: Record<string, unknown>,
): SettingsUpdateParseResult {
  const hasModel = Object.prototype.hasOwnProperty.call(input, 'defaultModel') &&
    input.defaultModel !== undefined;
  const hasProjectMode =
    Object.prototype.hasOwnProperty.call(input, 'defaultProjectMode') &&
    input.defaultProjectMode !== undefined;

  if (!hasModel && !hasProjectMode) {
    return {
      ok: false,
      error: 'At least one of defaultModel or defaultProjectMode must be provided.',
    };
  }

  const data: ControlSetDefaultModelRequest = {};

  if (hasModel) {
    const validModel = validateModelId(input.defaultModel);
    if (!validModel) {
      return {
        ok: false,
        error:
          'Invalid defaultModel: must be a non-empty string (1..120 chars) matching /^[a-zA-Z0-9._:-]+$/.',
      };
    }
    data.defaultModel = validModel;
  }

  if (hasProjectMode) {
    const validMode = validateDefaultProjectMode(input.defaultProjectMode);
    if (!validMode) {
      return {
        ok: false,
        error: 'Invalid defaultProjectMode: must be "remember_last" or "none".',
      };
    }
    data.defaultProjectMode = validMode;
  }

  return { ok: true, data };
}
