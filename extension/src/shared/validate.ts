import {
  validateBrowserCapabilities,
  validateBrowserMutationResult,
  validateBrowserSettingsSnapshot,
  validateBrowserTaskAccepted,
  validateBrowserTaskSnapshot,
  validateErrorBody,
} from './contract';
import type {
  BrowserCapabilities,
  BrowserErrorBody,
  BrowserMutationResult,
  BrowserSettingsSnapshot,
  BrowserTaskAccepted,
  BrowserTaskSnapshot,
} from './contract';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REVISION = /^[A-Za-z0-9_-]{16,128}$/;

export function isRevision(value: unknown): value is string {
  return typeof value === 'string' && REVISION.test(value);
}

export function parseCapabilities(raw: unknown): BrowserCapabilities | null {
  const res = validateBrowserCapabilities(raw);
  if (!res.ok || !isRevision(res.value.configRevision)) return null;
  return res.value;
}

export function parseSettings(raw: unknown): BrowserSettingsSnapshot | null {
  if (!isRecord(raw) || !isRevision(raw.configRevision)) return null;
  const normalized = {
    ...raw,
    providers: raw.providers ?? [],
    experts: raw.experts ?? [],
    glossaries: raw.glossaries ?? [],
    translatePrefs: isRecord(raw.translatePrefs) ? raw.translatePrefs : {},
    scenePrefs: isRecord(raw.scenePrefs) ? raw.scenePrefs : {},
  };
  const res = validateBrowserSettingsSnapshot(normalized);
  return res.ok ? res.value : null;
}

export function parseMutation(raw: unknown): BrowserMutationResult | null {
  const res = validateBrowserMutationResult(raw);
  if (!res.ok || !isRevision(res.value.configRevision)) return null;
  return res.value;
}

export function parseAccepted(raw: unknown): BrowserTaskAccepted | null {
  const res = validateBrowserTaskAccepted(raw);
  return res.ok ? res.value : null;
}

export function parseTask(raw: unknown): BrowserTaskSnapshot | null {
  const res = validateBrowserTaskSnapshot(raw);
  return res.ok ? res.value : null;
}

export function parseErrorBody(raw: unknown): BrowserErrorBody['error'] | null {
  const res = validateErrorBody(raw);
  return res.ok ? res.value.error : null;
}
