import type { BrowserSettingsSnapshot, JsonObject } from '../shared/contract';
import { DEFAULT_PREFS } from '../shared/messages';
import { normalizePrefs } from './prefs';
import type {
  BrowserPrefs,
  ConnectionStatus,
  OptionLite,
  SummaryState,
  TaskOverrides,
} from '../shared/messages';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const enabled = (row: JsonObject): boolean => row.enabled !== false;

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

export function resolveInstanceId(snapshot: BrowserSettingsSnapshot, override?: string): string {
  const usable = snapshot.providers.filter((row) => str(row.id) && enabled(row));
  const ids = new Set(usable.map((row) => str(row.id)));
  if (override && ids.has(override)) return override;
  const scene = stringList(snapshot.scenePrefs.selectionInstanceIds).find((id) => ids.has(id));
  if (scene) return scene;
  const preferred = usable.find((row) => row.isDefault === true);
  return str((preferred ?? usable[0])?.id);
}

export function buildSummary(
  snapshot: BrowserSettingsSnapshot | null,
  connection: ConnectionStatus,
  prefs: BrowserPrefs,
): SummaryState {
  if (!snapshot) {
    return {
      connection,
      providers: [],
      experts: [],
      glossaries: [],
      defaults: {
        targetLang: 'zh-CN',
        sourceLang: 'auto',
        instanceId: '',
        expertId: '',
        glossaryIds: [],
      },
      prefs,
    };
  }
  const lite = (rows: JsonObject[]): OptionLite[] =>
    rows
      .filter((row) => str(row.id) && enabled(row))
      .map((row) => ({ id: str(row.id), name: str(row.name) || str(row.id) }));
  const providers = snapshot.providers
    .filter((row) => str(row.id) && enabled(row))
    .map((row) => ({
      id: str(row.id),
      name: str(row.name) || str(row.id),
      isDefault: row.isDefault === true,
    }));
  const experts = lite(snapshot.experts);
  const glossaries = lite(snapshot.glossaries);
  const expertId = str(snapshot.scenePrefs.defaultExpertId);
  const glossaryIds = stringList(snapshot.scenePrefs.defaultGlossaryIds).filter((id) =>
    glossaries.some((item) => item.id === id),
  );
  const prefsRow = snapshot.translatePrefs;
  const sourceLang =
    prefsRow.autoDetectSource === false ? str(prefsRow.sourceLang) || 'auto' : 'auto';
  return {
    connection,
    providers,
    experts,
    glossaries,
    defaults: {
      targetLang: str(prefsRow.primaryTargetLang) || 'zh-CN',
      sourceLang,
      instanceId: resolveInstanceId(snapshot, undefined),
      expertId: experts.some((item) => item.id === expertId) ? expertId : '',
      glossaryIds,
    },
    prefs: normalizePrefs(snapshot.browserPrefs),
    prefsRevision: snapshot.configRevision,
  };
}

export interface ResolvedTask {
  instanceId: string;
  sourceLang: string;
  targetLang: string;
  expertId?: string;
  glossaryIds: string[];
}

export function resolveTask(
  snapshot: BrowserSettingsSnapshot,
  overrides: TaskOverrides,
): ResolvedTask | null {
  const summary = buildSummary(
    snapshot,
    { phase: 'connected', message: '', canTranslate: true, canWriteSettings: false },
    DEFAULT_PREFS,
  );
  const instanceId = resolveInstanceId(snapshot, overrides.instanceId);
  if (!instanceId) return null;
  const expertPool = new Set(summary.experts.map((item) => item.id));
  const glossaryPool = new Set(summary.glossaries.map((item) => item.id));
  const expertId =
    overrides.expertId !== undefined ? overrides.expertId : summary.defaults.expertId;
  const glossaryIds = (overrides.glossaryIds ?? summary.defaults.glossaryIds).filter((id) =>
    glossaryPool.has(id),
  );
  return {
    instanceId,
    sourceLang: overrides.sourceLang || summary.defaults.sourceLang,
    targetLang: overrides.targetLang || summary.defaults.targetLang,
    ...(expertId && expertPool.has(expertId) ? { expertId } : {}),
    glossaryIds,
  };
}
