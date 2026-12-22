export interface Capabilities {
  translation: boolean;
  capture: boolean;
  ocr: boolean;
  selection: boolean;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: 'macos' | 'windows' | 'linux' | 'other';
  capabilities: Capabilities;
}

export interface AppError {
  code: string;
  message: string;
}

export type EngineResponse<T> = { data: T; error?: never } | { error: AppError; data?: never };
