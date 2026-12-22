import React, { useEffect, useState } from 'react';
import { QrCode, Copy, Check, X, AlertTriangle } from 'lucide-react';
import { markSelfCopiedText } from '../automation/useClipboardListener';
import { api } from '../../services/client';

interface QrModalProps {
  isOpen: boolean;
  onClose: () => void;
  values: string[];
}

export const QrModal: React.FC<QrModalProps> = ({ isOpen, onClose, values }) => {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleCopy = async (val: string, index: number) => {
    markSelfCopiedText(val);
    await api.writeClipboardText(val);
    setCopiedIndex(index);
    setTimeout(() => setCopiedIndex(null), 1500);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="二维码识别结果"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-hairline bg-surface p-4 shadow-2xl">
        <div className="flex items-center justify-between border-b border-hairline pb-2">
          <div className="flex items-center gap-2">
            <QrCode className="h-5 w-5 text-accent" />
            <h3 className="text-sm font-semibold text-ink">二维码识别结果</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-start gap-2 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span>
            安全提示：LexHalo
            仅展示并支持复制二维码内容，为保护系统与隐私安全，严禁自动打开或执行链接。
          </span>
        </div>

        <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
          {values.length === 0 ? (
            <div className="py-6 text-center text-xs text-ink-muted">图片中未检测到有效二维码</div>
          ) : (
            values.map((val, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-surface-2 p-2.5"
              >
                <div className="break-all font-mono text-xs text-ink select-all">{val}</div>
                <button
                  type="button"
                  onClick={() => handleCopy(val, idx)}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary shadow-sm border border-hairline hover:bg-subtle"
                >
                  {copiedIndex === idx ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-green-600" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      复制
                    </>
                  )}
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-subtle px-4 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};
