export function createCaptureBinding(): {
  boundId: number | null;
  expectedRequest: number | null;
  stashedResult: { session_id: number; [key: string]: unknown } | null;
  stashedCancel: number | null;
};
export function resetBinding(binding: {
  boundId: number | null;
  expectedRequest: number | null;
  stashedResult: unknown;
  stashedCancel: number | null;
}): void;
export function expectCaptureRequest(
  binding: {
    boundId: number | null;
    expectedRequest: number | null;
    stashedResult: unknown;
    stashedCancel: number | null;
  },
  requestId: number,
): void;
export function boundSessionId(binding: { boundId: number | null }): number | null;
export function matchesBoundSession(
  binding: { boundId: number | null },
  sessionId: number,
): boolean;
export function bindCaptureSession(
  binding: {
    boundId: number | null;
    expectedRequest: number | null;
    stashedResult: { session_id: number } | null;
    stashedCancel: number | null;
  },
  sessionId: number,
  requestId: number,
): { result: { session_id: number } | null; cancel: boolean; ignored: boolean };
export function ingestOverlayResult(
  binding: {
    boundId: number | null;
    stashedResult: unknown;
  },
  payload: { session_id: number },
): { kind: 'stashed' | 'ignored' } | { kind: 'apply'; payload: { session_id: number } };
export function ingestOverlayCancelled(
  binding: {
    boundId: number | null;
    stashedCancel: number | null;
  },
  sessionId: number,
): { kind: 'stashed' | 'ignored' | 'apply' };
export function loadOverlayFrame(input: {
  invoke: (
    command: string,
    args: { sessionId: number },
  ) => Promise<{
    data_url: string;
    width: number;
    height: number;
    monitor: { name: string };
  }>;
  sessionId: number;
  isGone: () => boolean;
  epoch: () => number;
  ticket: number;
  retries?: number;
  delay?: () => Promise<void>;
}): Promise<
  | { status: 'ignored' }
  | { status: 'error'; error: unknown }
  | {
      status: 'ready';
      frame: {
        data_url: string;
        width: number;
        height: number;
        monitor: { name: string };
      };
    }
>;
