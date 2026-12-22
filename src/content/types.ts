export interface DirectionOverride {
  source: string;
  target: string;
  systemPrompt: string;
  userPrompt: string;
}

export interface Expert {
  id: string;
  name: string;
  category: string;
  description: string;
  builtinKey: string;
  enabled: boolean;
  custom: boolean;
  version: number;
  systemPrompt: string;
  userPrompt: string;
  directionOverrides: DirectionOverride[];
}

export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
  sourceLang: string;
  targetLang: string;
  enabled: boolean;
  note: string;
}

export interface Glossary {
  id: string;
  name: string;
  enabled: boolean;
  version: number;
  order: number;
  entries: GlossaryEntry[];
}

export interface ScenePrefs {
  inputInstanceIds: string[] | null;
  selectionInstanceIds: string[] | null;
  screenshotInstanceIds: string[] | null;
  defaultExpertId: string | null;
  defaultGlossaryIds: string[];
}

export const EMPTY_SCENE: ScenePrefs = {
  inputInstanceIds: null,
  selectionInstanceIds: null,
  screenshotInstanceIds: null,
  defaultExpertId: null,
  defaultGlossaryIds: [],
};

export function readExperts(value: unknown): Expert[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Expert => {
      if (!item || typeof item !== 'object') return false;
      const row = item as Partial<Expert>;
      return typeof row.id === 'string' && typeof row.name === 'string';
    })
    .map((item) => ({
      ...item,
      description: item.description ?? '',
      builtinKey: item.builtinKey ?? '',
      enabled: item.enabled !== false,
      custom: Boolean(item.custom),
      version: item.version ?? 1,
      systemPrompt: item.systemPrompt ?? '',
      userPrompt: item.userPrompt ?? '',
      directionOverrides: Array.isArray(item.directionOverrides) ? item.directionOverrides : [],
      category: item.category ?? '',
    }));
}

export function readGlossaries(value: unknown): Glossary[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Glossary => {
      if (!item || typeof item !== 'object') return false;
      return typeof (item as Glossary).id === 'string';
    })
    .map((item) => ({
      ...item,
      name: item.name ?? '术语库',
      enabled: item.enabled !== false,
      version: item.version ?? 1,
      order: item.order ?? 0,
      entries: Array.isArray(item.entries) ? item.entries : [],
    }));
}

export function readScene(value: unknown): ScenePrefs {
  if (!value || typeof value !== 'object') return { ...EMPTY_SCENE, defaultGlossaryIds: [] };
  const row = value as Partial<ScenePrefs>;
  return {
    inputInstanceIds: Array.isArray(row.inputInstanceIds) ? row.inputInstanceIds : null,
    selectionInstanceIds: Array.isArray(row.selectionInstanceIds) ? row.selectionInstanceIds : null,
    screenshotInstanceIds: Array.isArray(row.screenshotInstanceIds)
      ? row.screenshotInstanceIds
      : null,
    defaultExpertId: typeof row.defaultExpertId === 'string' ? row.defaultExpertId : null,
    defaultGlossaryIds: Array.isArray(row.defaultGlossaryIds) ? row.defaultGlossaryIds : [],
  };
}
