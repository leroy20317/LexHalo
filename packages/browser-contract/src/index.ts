export * from './generated';
export * from './validate';
import { LIMITS } from './generated';
import type { ErrorBody } from './generated';

export type BrowserErrorBody = ErrorBody;
export const MAX_SEGMENT_CHARS = LIMITS.maxSegmentChars;
export const MAX_REQUEST_BYTES = LIMITS.maxRequestBytes;
export const MAX_PAGE_SEGMENTS = LIMITS.maxPageSegments;
export const MAX_PAGE_CHARS = LIMITS.maxPageChars;
export const MAX_ACTIVE_PAGE_BATCHES = LIMITS.maxActivePageBatches;
