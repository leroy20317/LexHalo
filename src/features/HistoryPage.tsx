import { useState } from 'react';
import {
  History,
  Search,
  Star,
  Trash2,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Sparkles,
} from 'lucide-react';
import type { HistoryItem, HistoryPreference } from '../types/ui';
import { api } from '../services/client';

export interface HistoryPageProps {
  historyList?: HistoryItem[];
  onHistoryListChange?: (next: HistoryItem[]) => void | Promise<unknown>;
  historyPrefs?: HistoryPreference;
  onRetranslate?: (item: HistoryItem) => void;
}

export function HistoryPage({
  historyList: propList,
  onHistoryListChange,
  historyPrefs,
  onRetranslate,
}: HistoryPageProps) {
  const [internalList, setInternalList] = useState<HistoryItem[]>(() => propList ?? []);
  const list = onHistoryListChange ? (propList ?? internalList) : internalList;
  const [saveError, setSaveError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 8;

  // Filter
  const filtered = list.filter((item) => {
    if (onlyStarred && !item.isStarred) return false;
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const source = (item.sourceText || '').toLowerCase();
    const target = (item.targetText || '').toLowerCase();
    const provider = (item.provider || '').toLowerCase();
    return source.includes(q) || target.includes(q) || provider.includes(q);
  });

  const totalPages = Math.ceil(filtered.length / pageSize) || 1;
  const pagedItems = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const persist = async (
    next: HistoryItem[],
    items: unknown[],
    mode: 'setStar' | 'deleteItem' | 'clearUnstarred',
  ) => {
    setSaveError(null);
    try {
      if (onHistoryListChange) await onHistoryListChange(next);
      else {
        const file = await api.saveHistoryRecords(items, { mode });
        setInternalList(file.items as HistoryItem[]);
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '保存失败，请重试');
    }
  };
  const handleToggleStar = (item: HistoryItem) => {
    const changed = { ...item, isStarred: !item.isStarred };
    return persist(
      list.map((row) => (row.id === item.id ? changed : row)),
      [changed],
      'setStar',
    );
  };
  const handleDelete = (id: string) =>
    persist(
      list.filter((row) => row.id !== id),
      [{ id }],
      'deleteItem',
    );
  const handleClearUnstarred = () =>
    persist(
      list.filter((row) => row.isStarred),
      [],
      'clearUnstarred',
    );

  const isHistoryDisabled = historyPrefs?.enabled === false;

  return (
    <div className="mx-auto w-full max-w-[1000px] space-y-5 p-4">
      {saveError && (
        <p role="status" className="text-xs text-rose-600 dark:text-rose-400">
          {saveError}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <p className="mb-1 text-xs font-semibold text-accent">本地存储与回看</p>
          <h1 className="text-2xl font-bold tracking-tight text-ink">历史与收藏记录</h1>
          <p className="mt-1 text-xs text-ink-muted">
            全部记录仅保存在本机，支持即时搜索、分页浏览、主动收藏与重译接续。
          </p>
        </div>

        <div className="flex items-center gap-2">
          {list.some((i) => !i.isStarred) && (
            <button
              type="button"
              onClick={handleClearUnstarred}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-surface px-3 py-1.5 text-xs font-medium text-rose-700 shadow-sm hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清空未收藏历史
            </button>
          )}
        </div>
      </div>

      {isHistoryDisabled && (
        <div className="flex items-center gap-2 rounded-xl bg-accent-soft p-3 text-xs text-accent-ink">
          <Sparkles className="h-4 w-4 shrink-0 text-accent" />
          <span>
            提示：自动记录翻译历史已关闭，但您主动点击“收藏”的词句将永久保留在此处，不会被历史清理策略删除。
          </span>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-surface-2 p-3">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setCurrentPage(1);
            }}
            placeholder="搜索原文、译文或服务商..."
            className="w-full rounded-lg border border-hairline bg-surface py-1.5 pl-8 pr-3 text-xs text-ink outline-none focus:border-accent"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setOnlyStarred(!onlyStarred);
              setCurrentPage(1);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              onlyStarred
                ? 'border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200'
                : 'border-hairline bg-surface text-ink-secondary hover:bg-subtle '
            }`}
          >
            <Star className={`h-3.5 w-3.5 ${onlyStarred ? 'fill-amber-400 text-amber-500' : ''}`} />
            只看收藏 ({list.filter((i) => i.isStarred).length})
          </button>
        </div>
      </div>

      {/* Items List */}
      <div className="flex flex-col gap-2.5">
        {pagedItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-hairline-strong py-12 text-center">
            <History className="h-8 w-8 text-ink-muted mb-2" />
            <p className="text-sm font-medium text-ink-secondary">
              {searchQuery ? '没有找到匹配的记录' : '暂无翻译与收藏记录'}
            </p>
            <p className="mt-1 text-xs text-ink-muted">
              在翻译面板中翻译文本或点击星标收藏，记录将自动在此展示。
            </p>
          </div>
        ) : (
          pagedItems.map((item) => (
            <div
              key={item.id}
              className="flex flex-col gap-2 rounded-xl border border-hairline bg-surface p-3.5 shadow-sm transition hover:border-accent/40 dark:hover:border-accent/40"
            >
              <div className="flex items-center justify-between border-b border-hairline pb-2 text-[11px] text-ink-muted">
                <div className="flex items-center gap-2">
                  <span className="font-mono">{item.timestamp}</span>
                  <span>·</span>
                  <span className="rounded bg-subtle px-1.5 py-0.5 font-medium text-ink-secondary">
                    {item.provider}
                  </span>
                  <span>·</span>
                  <span>
                    {item.sourceLang} → {item.targetLang}
                  </span>
                  {item.isEdited && (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-accent-ink">
                      已手工修订
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1">
                  {/* Star Button */}
                  <button
                    type="button"
                    onClick={() => handleToggleStar(item)}
                    title={item.isStarred ? '取消收藏' : '收藏'}
                    className="rounded p-1 text-ink-muted hover:text-amber-500"
                  >
                    <Star
                      className={`h-4 w-4 ${item.isStarred ? 'fill-amber-400 text-amber-500' : ''}`}
                    />
                  </button>

                  {/* Retranslate Button */}
                  {onRetranslate && (
                    <button
                      type="button"
                      onClick={() => onRetranslate(item)}
                      title="以此记录重新翻译"
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-accent hover:bg-accent-soft"
                    >
                      <RotateCcw className="h-3 w-3" />
                      重译
                    </button>
                  )}

                  {/* Delete Button */}
                  <button
                    type="button"
                    onClick={() => handleDelete(item.id)}
                    title="删除此记录"
                    className="rounded p-1 text-ink-muted hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Source & Target text */}
              <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
                <div className="rounded-lg bg-surface-2 p-2.5 text-ink-secondary leading-relaxed select-text">
                  <div className="mb-1 text-[10px] font-semibold text-ink-muted">原文</div>
                  <div className="whitespace-pre-wrap">{item.sourceText}</div>
                </div>
                <div className="rounded-lg bg-accent-soft/40 p-2.5 text-ink dark:bg-accent-soft/30 leading-relaxed select-text">
                  <div className="mb-1 text-[10px] font-semibold text-accent">译文</div>
                  <div className="whitespace-pre-wrap font-medium">{item.targetText}</div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Pagination Controls */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between border-t border-hairline pt-3 text-xs text-ink-muted">
          <span>
            共 {filtered.length} 条记录，第 {currentPage} / {totalPages} 页
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </button>
            <button
              type="button"
              disabled={currentPage >= totalPages}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
