import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Check, Clock, Copy, Sparkles } from 'lucide-react';
import { AppScrollArea, Button, Label, TextArea, TextField } from '../components/ui';
import type { HistoryItem, RetranslateRequest } from '../types/ui';

export interface HistorySaveMeta {
  draftRevision: number;
}

export interface HistoryDetailPageProps {
  item: HistoryItem;
  onBack: () => void;
  onCancel: () => void;
  onSave: (updated: HistoryItem, meta?: HistorySaveMeta) => void | boolean | Promise<boolean>;
  onSendToTranslate: (req: RetranslateRequest) => void;
  onDirtyChange?: (isDirty: boolean) => void;
  onDraftRevisionChange?: (revision: number) => void;
  registerSaveHandler?: (handler: () => boolean | Promise<boolean>) => void;
}

export function HistoryDetailPage({
  item,
  onBack,
  onCancel,
  onSave,
  onSendToTranslate,
  onDirtyChange,
  onDraftRevisionChange,
  registerSaveHandler,
}: HistoryDetailPageProps) {
  const originalSnapshotText = item.originalTargetText || item.targetText;
  const initialEditText = item.targetText;

  const [editedText, setEditedText] = useState(initialEditText);
  const [draftRevision, setDraftRevision] = useState(0);
  const [copiedField, setCopiedField] = useState<'source' | 'snapshot' | null>(null);

  const updateEditedText = useCallback((value: string | ((prev: string) => string)) => {
    setEditedText(value);
    setDraftRevision((current) => current + 1);
  }, []);

  // 脏状态计算: 是否修改了译文
  const isDirty = useMemo(() => {
    return editedText.trim() !== initialEditText.trim();
  }, [editedText, initialEditText]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    onDraftRevisionChange?.(draftRevision);
  }, [draftRevision, onDraftRevisionChange]);

  const handleSaveInternal = useCallback(async (): Promise<boolean> => {
    try {
      const result = onSave(
        {
          ...item,
          targetText: editedText,
          originalTargetText: originalSnapshotText,
          isEdited: true,
          editedAt: '刚刚 (手工修订)',
        },
        { draftRevision },
      );
      if (result && typeof (result as Promise<boolean>).then === 'function') {
        return (await result) !== false;
      }
      return result !== false;
    } catch {
      return false;
    }
  }, [item, editedText, originalSnapshotText, onSave, draftRevision]);

  useEffect(() => {
    if (registerSaveHandler) {
      registerSaveHandler(handleSaveInternal);
    }
  }, [registerSaveHandler, handleSaveInternal]);

  // Esc 取消/离开校验，Cmd/Ctrl+S 快捷保存
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (isDirty) {
          void handleSaveInternal();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel, isDirty, handleSaveInternal]);

  const handleCopy = (field: 'source' | 'snapshot', text: string) => {
    navigator.clipboard?.writeText(text);
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 1500);
  };

  const handleCleanLineBreaks = () => {
    updateEditedText((prev) =>
      prev
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
  };

  const handleCleanSpaces = () => {
    updateEditedText((prev) => prev.replace(/[ \t]+/g, ' ').trim());
  };

  const handleResetToSnapshot = () => {
    updateEditedText(originalSnapshotText);
  };

  return (
    <div
      data-testid="history-detail-page"
      className="flex h-full flex-col min-w-0 overflow-hidden bg-surface text-ink"
    >
      {/* 页头 */}
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-hairline bg-surface px-6">
        <div className="flex items-center gap-3">
          <Button
            size="sm"
            variant="ghost"
            type="button"
            data-testid="back-to-history-list-btn"
            onPress={onBack}
            className="flex items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            <ArrowLeft size={13} />
            <span>返回历史列表</span>
          </Button>
          <div className="h-4 w-px bg-subtle" />
          <div>
            <h2 className="text-sm font-semibold text-ink">历史记录详情与修订</h2>
            <div className="flex items-center gap-2 text-[11px] text-ink-muted">
              <span className="flex items-center gap-1">
                <Clock size={11} /> {item.timestamp}
              </span>
              <span>·</span>
              <span>服务快照: {item.provider}</span>
            </div>
          </div>
        </div>
        <span className="rounded-full bg-subtle px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary">
          {item.sourceLang} → {item.targetLang}
        </span>
      </div>

      {/* 滚动内容区 */}
      <AppScrollArea className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        {/* 原文卡片 (只读) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-ink">任务原文 (只读)</label>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              onPress={() => handleCopy('source', item.sourceText)}
              className="flex items-center gap-1 text-[11px] text-accent hover:text-accent-hover"
            >
              {copiedField === 'source' ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedField === 'source' ? '已复制' : '复制原文'}</span>
            </Button>
          </div>
          <div className="rounded-xl border border-hairline bg-surface-2 p-3.5 text-xs leading-relaxed text-ink select-text">
            {item.sourceText}
          </div>
        </div>

        {/* 原始翻译快照卡片 (不可变) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-ink">原始翻译快照 (不可变)</label>
              <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent-ink dark:bg-accent-soft/60 -ink">
                原快照不可变契约
              </span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              onPress={() => handleCopy('snapshot', originalSnapshotText)}
              className="flex items-center gap-1 text-[11px] text-accent hover:text-accent-hover"
            >
              {copiedField === 'snapshot' ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedField === 'snapshot' ? '已复制' : '复制快照'}</span>
            </Button>
          </div>
          <div className="rounded-xl border border-hairline bg-surface-2 p-3.5 text-xs leading-relaxed text-ink-secondary select-text">
            {originalSnapshotText}
          </div>
          <p className="text-[11px] text-ink-secondary">
            受不可变契约保护，记录生成时的初始翻译结果不被后续修改篡改。
          </p>
        </div>

        {/* 手工修订译文区 (可编辑) */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-ink">手工修订译文</label>
              {item.isEdited && (
                <span
                  data-testid="history-edited-badge"
                  className="rounded bg-info-soft px-1.5 py-0.5 text-[10px] font-medium text-info-fg"
                >
                  已手工修订
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onPress={handleCleanLineBreaks}
                className="rounded border border-hairline bg-surface px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-subtle"
              >
                去换行
              </Button>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onPress={handleCleanSpaces}
                className="rounded border border-hairline bg-surface px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-subtle"
              >
                去空格
              </Button>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onPress={handleResetToSnapshot}
                className="rounded border border-hairline bg-surface px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-subtle"
              >
                重置为快照
              </Button>
            </div>
          </div>
          <TextField value={editedText} onChange={updateEditedText} className="w-full">
            <Label className="sr-only">手工修订译文</Label>
            <TextArea
              data-testid="history-edit-textarea"
              aria-label="手工修订译文"
              rows={4}
              placeholder="在此对译文进行原位编辑微调……"
              className="w-full rounded-xl border border-hairline-strong bg-surface p-3 text-xs leading-relaxed text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
          </TextField>
        </div>
      </AppScrollArea>

      {/* 固定页脚 */}
      <div className="flex h-12 shrink-0 items-center justify-between border-t border-hairline px-6 bg-surface-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="history-retranslate-btn"
          onPress={() =>
            onSendToTranslate({
              sourceText: item.sourceText,
              sourceLang: item.sourceLang,
              targetLang: item.targetLang,
              originalRecordId: item.id,
            })
          }
          className="flex h-8 items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft px-3 py-1.5 text-xs font-semibold text-accent-ink hover:bg-accent-soft dark:border-accent/40 dark:bg-accent-soft/40 -ink dark:hover:bg-accent-soft/70"
        >
          <Sparkles size={13} />
          <span>送入浮窗重新翻译</span>
        </Button>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="history-edit-cancel-btn"
            onPress={onCancel}
            className="h-8 rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="history-edit-save-btn"
            onPress={() => handleSaveInternal()}
            className="h-8 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:bg-accent-hover"
          >
            保存修订
          </Button>
        </div>
      </div>
    </div>
  );
}
