import type {
  ControlSetDefaultModelRequest,
  DefaultProjectMode,
} from '../shared/types.js';

export interface PersistedSettings {
  version: 1;
  readOnly: boolean;
  autoStart: boolean;
  autoStartOptOut?: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  httpsPort?: number;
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
