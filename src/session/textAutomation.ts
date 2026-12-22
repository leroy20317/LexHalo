import { normalizeReadingPreferences } from '../features/reading/speechPreferences';
import { formatParagraphs, convertNamingFormat, type NamingFormat } from './textProcessing';
import { markSelfCopiedText } from '../features/automation/useClipboardListener';
import type { TranslationPreference } from '../types/ui';

export const INPUT_DEBOUNCE_MS = 800;
export const DEFAULT_LANGUAGE_DETECT_CONFIDENCE = 0.6;
export const MIN_LANGUAGE_DETECT_CONFIDENCE = 0.3;
export const MAX_LANGUAGE_DETECT_CONFIDENCE = 0.95;

export function clampLanguageDetectConfidence(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_LANGUAGE_DETECT_CONFIDENCE;
  }
  return Math.min(
    MAX_LANGUAGE_DETECT_CONFIDENCE,
    Math.max(MIN_LANGUAGE_DETECT_CONFIDENCE, Math.round(value * 100) / 100),
  );
}

/**
 * Normalizes translation preferences, ensuring inputAutoTranslate and clipboardListen
 * default to false if omitted or undefined in legacy configurations.
 */
export function normalizeTranslatePrefs(
  prefs?: Partial<TranslationPreference> | null,
): TranslationPreference {
  return {
    autoDetectSource: prefs?.autoDetectSource ?? true,
    primaryTargetLang: prefs?.primaryTargetLang ?? 'zh-CN',
    secondaryTargetLang: prefs?.secondaryTargetLang ?? 'en',
    languageDetectConfidence: clampLanguageDetectConfidence(prefs?.languageDetectConfidence),
    windowsClipboardFallback: prefs?.windowsClipboardFallback ?? true,
    selectionTranslate: Boolean(prefs?.selectionTranslate),
    screenshotAutoTranslate: Boolean(prefs?.screenshotAutoTranslate),
    cleanLineBreaks: prefs?.cleanLineBreaks ?? true,
    autoCopyTranslation: Boolean(prefs?.autoCopyTranslation),
    reading: normalizeReadingPreferences(prefs?.reading),
    inputAutoTranslate: Boolean(prefs?.inputAutoTranslate),
    clipboardListen: Boolean(prefs?.clipboardListen),
  };
}

export interface ShouldAutoTranslateParams {
  enabled: boolean;
  isComposing: boolean;
  sourceText: string;
  lastSubmittedText: string;
}

/**
 * Pure decision function for input auto-translation.
 * Rules:
 * - When enabled is false: returns false.
 * - When isComposing is true: returns false.
 * - When text is empty/whitespace: returns false.
 * - When trimmed text matches lastSubmittedText: returns false (no duplicate submissions).
 * - Otherwise: returns true.
 */
export function shouldTriggerAutoTranslate({
  enabled,
  isComposing,
  sourceText,
  lastSubmittedText,
}: ShouldAutoTranslateParams): boolean {
  if (!enabled) return false;
  if (isComposing) return false;
  const trimmed = sourceText.trim();
  if (!trimmed) return false;
  if (trimmed === lastSubmittedText.trim()) return false;
  return true;
}

export interface ShouldProcessClipboardParams {
  enabled: boolean;
  isPaused: boolean;
  rawText: string | null | undefined;
  lastText: string;
  isSelfCopied: (text: string) => boolean;
}

/**
 * Pure decision function for processing clipboard text.
 * Rules:
 * - When enabled is false or isPaused is true: returns false.
 * - When rawText is empty or whitespace: returns false.
 * - When rawText matches last processed text: returns false (deduplication).
 * - When text is in selfCopied registry (copied by LexHalo): returns false.
 * - Otherwise: returns true with trimmed text.
 */
export function shouldProcessClipboardText({
  enabled,
  isPaused,
  rawText,
  lastText,
  isSelfCopied,
}: ShouldProcessClipboardParams): { shouldProcess: boolean; text: string } {
  if (!enabled || isPaused) {
    return { shouldProcess: false, text: '' };
  }
  if (!rawText) {
    return { shouldProcess: false, text: '' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { shouldProcess: false, text: '' };
  }
  if (trimmed === lastText.trim()) {
    return { shouldProcess: false, text: '' };
  }
  if (isSelfCopied(trimmed)) {
    return { shouldProcess: false, text: '' };
  }
  return { shouldProcess: true, text: trimmed };
}

export interface ParagraphFormatResult {
  formattedText: string;
  changed: boolean;
  undoOriginalText: string | null;
}

/**
 * Format paragraphs and record undo information if text changed.
 */
export function applyFormatParagraphs(currentText: string): ParagraphFormatResult {
  const res = formatParagraphs(currentText);
  return {
    formattedText: res.formatted,
    changed: res.changed,
    undoOriginalText: res.changed ? currentText : null,
  };
}

/**
 * Restore original text before paragraph formatting.
 */
export function undoFormatParagraphs(undoOriginalText: string | null): string | null {
  return undoOriginalText;
}

export interface NamingCopyResult {
  success: boolean;
  formattedName: string;
}

/**
 * Converts text to the specified naming convention, registers it in selfCopiedTexts,
 * and writes to clipboard if writeClipboard is provided.
 */
export function formatAndCopyNaming(
  text: string,
  format: NamingFormat = 'camel',
  writeClipboard?: (text: string) => void,
): NamingCopyResult {
  const converted = convertNamingFormat(text, format);
  if (!converted) {
    return { success: false, formattedName: '' };
  }
  markSelfCopiedText(converted);
  writeClipboard?.(converted);
  return { success: true, formattedName: converted };
}
