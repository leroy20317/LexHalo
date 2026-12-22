export interface LanguageOption {
  id: string;
  label: string;
}

export const TARGET_LANGUAGES: LanguageOption[] = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'zh-TW', label: '繁體中文' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
  { id: 'fr', label: 'Français' },
  { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
  { id: 'pt', label: 'Português' },
  { id: 'ru', label: 'Русский' },
  { id: 'it', label: 'Italiano' },
  { id: 'ar', label: 'العربية' },
];

export const SOURCE_LANGUAGES: LanguageOption[] = [
  { id: 'auto', label: '自动检测' },
  ...TARGET_LANGUAGES,
];

export function languageLabel(id: string): string {
  return SOURCE_LANGUAGES.find((item) => item.id === id)?.label ?? id;
}
