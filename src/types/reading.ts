export interface CloudTtsPreferences {
  enabled: boolean;
  provider: 'azure-speech';
  region: string;
  voice: string;
  apiKey?: string;
}

export interface ReadingPreferences {
  rate: number;
  voicesByLanguage: Record<string, string>;
  cloudTts?: CloudTtsPreferences;
}

export interface SpeechVoice {
  id: string;
  name: string;
  language: string;
}

export interface SpeakTextRequest {
  text: string;
  voiceId?: string;
  rate?: number;
}

export interface SpeakTextResponse {
  playbackId: string;
}

export interface SpeechStatus {
  playbackId?: string;
  speaking: boolean;
}

export interface DetectLanguageResponse {
  language: string | null;
  confidence: number;
}

export interface DictionaryDefinition {
  definition?: string;
  example?: string;
}

export interface DictionaryMeaning {
  partOfSpeech?: string;
  definitions?: DictionaryDefinition[];
}

export interface DictionaryLicense {
  name?: string;
  url?: string;
}

export interface DictionaryEntry {
  word: string;
  phonetic?: string;
  meanings?: DictionaryMeaning[];
  sourceUrls?: string[];
  license?: DictionaryLicense;
  source?: string;
}

export interface LookupDictionaryRequest {
  word: string;
  allowOnline: boolean;
  network?: unknown;
}

export type SpeechTarget = 'source' | 'target' | 'word' | `instance-${string}` | null;

export interface SpeechController {
  voices: SpeechVoice[];
  selectedVoiceId: string;
  setSelectedVoiceId: (id: string) => void;
  isSpeaking: boolean;
  speakingText: string | null;
  speakingTarget: SpeechTarget;
  isLoadingVoices: boolean;
  voiceError: string | null;
  speechError: string | null;
  speak: (
    text: string,
    target?: SpeechTarget,
    voiceId?: string,
    language?: string,
  ) => Promise<void>;
  stop: () => Promise<void>;
}

export interface ReadingResultBarProps {
  sourceText?: string;
  targetText?: string;
  currentWord?: string;
  onAiExplain?: (word: string) => void;
  aiExplanation?: string | null;
  isAiExplaining?: boolean;
  className?: string;
  isDictionaryOpen?: boolean;
  onToggleDictionary?: () => void;
  initialDictionaryOpen?: boolean;
  speech?: SpeechController;
}
