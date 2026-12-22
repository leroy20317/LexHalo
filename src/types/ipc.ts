/**
 * IPC and chunked translation contract for EXP-02.
 */

export interface TextChunk {
  id: string;
  index: number;
  text: string;
  separator?: string;
  prefix?: string;
  totalChunks?: number;
  charCount?: number;
}
