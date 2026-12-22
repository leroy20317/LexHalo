import {
  countCodePoints,
  MAX_INPUT_CHARS,
  reassembleChunks,
  splitLongTextIntoChunks,
  type TextChunk,
} from './textProcessing';
import type { TranslateProgressEvent } from './productTranslate';

export interface TranslateSegmentDto {
  id: string;
  order: number;
  text: string;
  separator?: string;
  prefix?: string;
  totalChunks?: number;
}

export function prepareSegmentsForTranslation(
  sourceText: string,
  maxChunkChars = 2000,
): TranslateSegmentDto[] {
  const codePoints = countCodePoints(sourceText);
  if (codePoints > MAX_INPUT_CHARS) {
    throw new Error(
      `文本超出最大长度限制 (${MAX_INPUT_CHARS.toLocaleString()} 字符)，当前 ${codePoints.toLocaleString()} 字符。`,
    );
  }
  const chunks = splitLongTextIntoChunks(sourceText, maxChunkChars);
  return chunks.map((c) => ({
    id: c.id,
    order: c.order,
    text: c.text,
    separator: c.separator,
    prefix: c.prefix,
    totalChunks: c.totalChunks,
  }));
}

interface InstanceChunkState {
  sessionId: string;
  requestId: number;
  instanceId: string;
  runId: number;
  segments: TranslateSegmentDto[];
  chunks: Map<number, TextChunk>;
  status: 'pending' | 'running' | 'success' | 'error' | 'cancelled';
}

export class ChunkSessionTracker {
  private instances = new Map<string, InstanceChunkState>();
  private makeKey(sessionId: string, requestId: number, instanceId: string, runId: number): string {
    return JSON.stringify([sessionId, requestId, instanceId, runId]);
  }
  initTask(
    sessionId: string,
    requestId: number,
    runId: number,
    instanceIds: string[],
    segments: TranslateSegmentDto[],
  ): void {
    for (const instanceId of instanceIds) {
      this.instances.set(this.makeKey(sessionId, requestId, instanceId, runId), {
        sessionId,
        requestId,
        instanceId,
        runId,
        segments: segments.map((segment) => ({ ...segment })),
        chunks: new Map(),
        status: 'pending',
      });
    }
  }
  cancel(sessionId: string, requestId: number, instanceId?: string, runId?: number): void {
    for (const state of this.instances.values()) {
      if (
        state.sessionId === sessionId &&
        state.requestId === requestId &&
        (instanceId === undefined || state.instanceId === instanceId) &&
        (runId === undefined || state.runId === runId)
      ) {
        state.status = 'cancelled';
        state.chunks.clear();
      }
    }
  }
  clear(): void {
    this.instances.clear();
  }

  handleProgress(event: TranslateProgressEvent): TranslateProgressEvent | null {
    const state = this.instances.get(
      this.makeKey(event.sessionId, event.requestId, event.instanceId, event.runId),
    );
    if (!state) return event.chunkIndex === undefined ? event : null;
    if (state.status === 'error' || state.status === 'cancelled' || state.status === 'success')
      return null;
    const fail = (message: string): TranslateProgressEvent => {
      state.status = 'error';
      return { ...event, status: 'error', error: message, errorKind: 'protocol', text: undefined };
    };
    if (event.status === 'error' || event.status === 'cancelled') {
      state.status = event.status;
      return event;
    }
    if (event.chunkIndex !== undefined) {
      const index = event.chunkIndex;
      const segment = Number.isInteger(index) ? state.segments[index] : undefined;
      if (
        !segment ||
        event.chunkTotal !== state.segments.length ||
        event.chunkId !== segment.id ||
        (event.chunkSeparator ?? '') !== (segment.separator ?? '') ||
        (event.chunkPrefix ?? '') !== (segment.prefix ?? '') ||
        typeof event.text !== 'string'
      ) {
        return fail('翻译分块信息不匹配，请重试');
      }
      const prior = state.chunks.get(index);
      if (prior) return prior.text === event.text ? null : fail('收到冲突的分块结果，请重试');
      // Native emits a segment event only after that segment completes. The separate
      // overall success event is still required before exposing a completed result.
      state.chunks.set(index, { ...segment, text: event.text, totalChunks: state.segments.length });
      state.status = 'running';
      return {
        ...event,
        status: 'running',
        text: reassembleChunks([...state.chunks.values()], { strict: false }),
      };
    }
    if (event.status === 'success') {
      if (state.chunks.size !== state.segments.length) return fail('翻译分块不完整，请重试');
      try {
        const text = reassembleChunks([...state.chunks.values()]);
        if (event.text !== text) return fail('翻译汇总结果不一致，请重试');
        state.status = 'success';
        return { ...event, text };
      } catch {
        return fail('翻译分块顺序无效，请重试');
      }
    }
    return { ...event, text: event.text ?? undefined };
  }
}
