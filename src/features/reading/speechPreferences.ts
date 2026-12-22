import type { CloudTtsPreferences, ReadingPreferences, SpeechVoice } from '../../types/reading';

/** Canonical BCP-47 tag; keep region and script instead of truncating to a language. */
export function speechLanguage(value: string | undefined): string {
  if (!value || value === 'auto') return '';
  try {
    return new Intl.Locale(value.replaceAll('_', '-')).toString();
  } catch {
    return '';
  }
}

function localeInfo(value: string) {
  const tag = speechLanguage(value);
  if (!tag) return null;
  const locale = new Intl.Locale(tag);
  const full = locale.maximize();
  const cantonese =
    locale.language === 'yue' ||
    (locale.language === 'zh' && ['HK', 'MO'].includes(full.region ?? ''));
  return {
    locale,
    full,
    family: cantonese ? 'yue' : locale.language === 'zh' ? `zh-${full.script}` : locale.language,
  };
}

export function isSpeechVoiceCompatible(voiceLanguage: string, requestedLanguage: string): boolean {
  const voice = localeInfo(voiceLanguage);
  const requested = localeInfo(requestedLanguage);
  if (!voice || !requested || voice.family !== requested.family) return false;
  if (requested.locale.region && voice.full.region !== requested.full.region) return false;
  if (requested.locale.script && voice.full.script !== requested.full.script) return false;
  return true;
}

function normalizeCloudTts(
  value?: Partial<ReadingPreferences>['cloudTts'],
): CloudTtsPreferences | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const region = typeof value.region === 'string' ? value.region.trim() : '';
  const voice = typeof value.voice === 'string' ? value.voice.trim() : '';
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey : '';
  return {
    enabled: Boolean(value.enabled),
    provider: 'azure-speech',
    region,
    voice,
    ...(apiKey ? { apiKey } : {}),
  };
}

export function normalizeReadingPreferences(
  value?: Partial<ReadingPreferences>,
): ReadingPreferences {
  const rate = value?.rate;
  const raw = value?.voicesByLanguage;
  const entries = raw && typeof raw === 'object' ? Object.entries(raw) : [];
  const cloudTts = normalizeCloudTts(value?.cloudTts);
  return {
    rate: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0.5 && rate <= 2 ? rate : 1,
    voicesByLanguage: Object.fromEntries(
      entries.flatMap(([key, id]) => {
        const tag = speechLanguage(key);
        return tag && typeof id === 'string' && id.length <= 256 ? [[tag, id]] : [];
      }),
    ),
    ...(cloudTts ? { cloudTts } : {}),
  };
}

const EFFECT_VOICES =
  /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Hysterical|Organ|Pipe Organ|Trinoids|Whisper|Zarvox|Wobble|Jester|Superstar)\b/i;

/** Only unambiguous scripts are a fallback when native detection is unavailable. */
export function inferSpeechLanguage(text: string): string {
  if (/[\u3040-\u30ff]/u.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/u.test(text)) return 'ko';
  return '';
}

export function resolveSpeechVoice(
  voices: SpeechVoice[],
  language: string,
  preferences?: Partial<ReadingPreferences>,
): string | undefined {
  const tag = speechLanguage(language);
  if (!tag) return undefined;
  const prefs = normalizeReadingPreferences(preferences);
  const matching = voices.filter((voice) => isSpeechVoiceCompatible(voice.language, tag));
  const base = new Intl.Locale(tag).language;
  const saved = prefs.voicesByLanguage[tag] ?? prefs.voicesByLanguage[base];
  if (saved && matching.some((voice) => voice.id === saved)) return saved;
  const normal = matching.filter((voice) => !EFFECT_VOICES.test(voice.name));
  // Preserve the requested locale before using a same-language regional fallback.
  const exact = normal.filter((voice) => speechLanguage(voice.language) === tag);
  const candidates = exact.length ? exact : normal;
  const preferred = candidates.find((voice) =>
    /^(Ting-?ting|Samantha|Daniel|Kyoko|Yuna|Alex)(?:\b|$)/i.test(voice.name),
  );
  return preferred?.id ?? candidates[0]?.id;
}
