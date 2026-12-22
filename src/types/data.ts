export interface BackupIncludes {
  providers: boolean;
  experts: boolean;
  glossaries: boolean;
  scenePrefs: boolean;
  preferences: boolean;
  history: boolean;
  favorites: boolean;
}

export interface BackupSummary {
  providersCount: number;
  expertsCount: number;
  glossariesCount: number;
  historyCount: number;
  favoritesCount: number;
}

export interface BackupManifest {
  manifestVersion: number;
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  deviceId: string;
  includes: BackupIncludes;
  summary: BackupSummary;
}

export interface BackupInspectResult {
  path: string;
  manifest: BackupManifest;
  missingCredentialIds: string[];
}

export interface BackupExportResult {
  path: string;
  manifest: BackupManifest;
}

export interface BackupRestoreResult {
  missingCredentialIds: string[];
  restoredHistory: boolean;
}

export interface WebDavConfig {
  url: string;
  username: string;
  password: string;
  remotePath: string;
  includeHistory: boolean;
}

export interface WebDavStatus {
  ok: boolean;
  message: string;
}

export interface ExternalApiStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  bind: string;
  token: string;
}

export interface McpStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  bind: string;
  endpoint: string;
  token: string;
  rateLimitPerMinute: number;
  totalCalls: number;
  rejectedCalls: number;
  lastCallAt?: number | null;
}

export interface TranslationCacheConfig {
  enabled: boolean;
  maxEntries: number;
  ttlHours: number;
}

export interface TranslationCacheStatus {
  enabled: boolean;
  maxEntries: number;
  ttlHours: number;
  entries: number;
  fileSizeBytes: number;
}

export type WebDavConflict =
  'none' | 'remote-only' | 'local-newer' | 'remote-newer' | 'both-changed' | 'incompatible';

export interface WebDavInspectResult {
  ok: boolean;
  message: string;
  remote?: BackupInspectResult;
  conflict: WebDavConflict;
  remoteEtag?: string;
  conditionalWrite: boolean;
}
