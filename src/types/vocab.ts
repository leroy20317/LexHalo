export interface VocabItem {
  sourceText: string;
  targetText: string;
  sourceLang?: string;
  targetLang?: string;
}

export interface VocabExportReport {
  total: number;
  success: number;
  skipped: number;
  failed: number;
  errors: string[];
  message: string;
}

export interface AnkiExportConfig {
  endpoint: string;
  deckName: string;
  modelName: string;
  frontField: string;
  backField: string;
  allowDuplicate: boolean;
}

export interface EudicExportConfig {
  token: string;
  bookId: string;
}

export type VocabTarget = 'anki' | 'eudic';
