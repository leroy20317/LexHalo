export const PNG_DATA_URL_PREFIX: 'data:image/png;base64,';
export function connectSrcTokens(csp: string): string[];
export function cspAllowsDataUrlConnect(csp: string): boolean;
export function decodePngDataUrl(dataUrl: string): Uint8Array;
export function pngDataUrlToBlob(dataUrl: string): Blob;
export type OverlayResultPayload = {
  session_id: number;
  data_url: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
};
export type OverlayResultChecks = {
  payload?: OverlayResultPayload;
  sessionId: () => number | null;
  epoch: () => number;
  ticket: number;
  isGone: () => boolean;
  isAborted: () => boolean;
};
export function overlayCommitStillCurrent(
  input: OverlayResultChecks & {
    payload: OverlayResultPayload;
  },
): boolean;
export function commitOverlayResult(
  input: OverlayResultChecks & {
    payload: OverlayResultPayload;
  },
): Promise<
  | { status: 'ignored'; payload: OverlayResultPayload }
  | { status: 'error'; error: unknown; payload: OverlayResultPayload }
  | {
      status: 'ready';
      blob: Blob;
      payload: OverlayResultPayload;
    }
>;
export function applyOverlayConsumer(
  result:
    | { status: 'ignored'; payload?: OverlayResultPayload }
    | { status: 'error'; error: unknown; payload?: OverlayResultPayload }
    | { status: 'ready'; blob: Blob | null; payload: OverlayResultPayload },
  checks: OverlayResultChecks,
  actions: {
    setError: (message: string) => void;
    setPhase: (phase: string) => void;
    clearCrop: () => void;
    createObjectURL: (blob: Blob) => string;
    setCropUrl: (url: string) => void;
    setCrop: (crop: {
      url: string;
      blob: Blob;
      bounds: { x?: number; y?: number; width?: number; height?: number };
      width?: number;
      height?: number;
    }) => void;
  },
): 'ignored' | 'error' | 'ready';
export function consumeOverlayResult(
  input: OverlayResultChecks & { payload: OverlayResultPayload },
  actions: {
    setError: (message: string) => void;
    setPhase: (phase: string) => void;
    clearCrop: () => void;
    createObjectURL: (blob: Blob) => string;
    setCropUrl: (url: string) => void;
    setCrop: (crop: unknown) => void;
  },
): Promise<'ignored' | 'error' | 'ready'>;
