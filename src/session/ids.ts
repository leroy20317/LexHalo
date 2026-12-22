let seq = 0;

export function createSessionId(prefix = 'sess'): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export function createOcrTaskId(): string {
  return createSessionId('ocr');
}
