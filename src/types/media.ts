export interface NormalizedImage {
  imageDataUrl: string;
  width: number;
  height: number;
  mimeType: string;
}

export interface QrResult {
  values: string[];
}

export interface CapturedRegionResult {
  dataUrl: string;
  width: number;
  height: number;
}

export type FragmentStatus = 'pending' | 'recognizing' | 'done' | 'error' | 'canceled';

export interface OrderedFragment {
  id: string;
  imageDataUrl: string;
  text: string;
  status: FragmentStatus;
  error?: string;
  revision: number;
  width?: number;
  height?: number;
  sessionId?: number;
  requestId?: number;
  runId?: number;
  configRevision?: string;
  safeEndpoint?: string;
  instanceId?: string;
  provider?: string;
  intent?: 'ocr' | 'formula';
  confirmUpload?: boolean;
  region?: { x: number; y: number; width: number; height: number; monitorId?: number };
}

export type CaptureFragment = OrderedFragment;

export type SessionActionType =
  'pick-images' | 'import-images' | 'clipboard-ocr' | 'show-ocr-window';

export interface TraySessionAction {
  type: SessionActionType;
  ticket: number;
  images?: NormalizedImage[];
  isValid?: () => boolean;
}
