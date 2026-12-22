import { useEffect, useLayoutEffect, useRef, useState, type FC } from 'react';
import { BookOpen, ExternalLink, Globe, Sparkles, AlertCircle, Loader2 } from 'lucide-react';
import { api } from '../../services/client';
import type { DictionaryEntry } from '../../types/reading';
import { SpeechButton } from './SpeechButton';

export interface DictionaryPanelProps {
  initialWord?: string;
  isSpeaking?: boolean;
  onSpeak?: (text: string) => void;
  onStopSpeech?: () => void;
  onAiExplain?: (word: string) => void;
  onCancelAiExplain?: () => void;
  onWordChange?: (word: string) => void;
  aiExplanation?: string | null;
  isAiExplaining?: boolean;
  aiError?: string | null;
  inline?: boolean;
}

export const DictionaryPanel: FC<DictionaryPanelProps> = ({
  initialWord = '',
  isSpeaking = false,
  onSpeak,
  onStopSpeech,
  onAiExplain,
  onCancelAiExplain,
  onWordChange,
  aiExplanation,
  isAiExplaining = false,
  aiError = null,
  inline = false,
}) => {
  const [word, setWord] = useState(initialWord);
  const [prevInitialWord, setPrevInitialWord] = useState(initialWord);
  const [entries, setEntries] = useState<DictionaryEntry[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  const lookupSeqRef = useRef<number>(0);
  const isFirstMountRef = useRef<boolean>(true);
  const onWordChangeRef = useRef(onWordChange);
  const onCancelAiExplainRef = useRef(onCancelAiExplain);
  useLayoutEffect(() => {
    onWordChangeRef.current = onWordChange;
    onCancelAiExplainRef.current = onCancelAiExplain;
  });

  // When initialWord prop changes from parent: invalidate old queries, end loading, clear old results
  if (initialWord !== prevInitialWord) {
    setIsLoading(false);
    setEntries([]);
    setErrorNotice(null);
    setHasSearched(false);
    setPrevInitialWord(initialWord);
    setWord(initialWord);
  }

  useLayoutEffect(() => {
    lookupSeqRef.current += 1;
  }, [initialWord]);

  useEffect(() => {
    if (isFirstMountRef.current) {
      isFirstMountRef.current = false;
      return;
    }
    if (onWordChangeRef.current) {
      onWordChangeRef.current(initialWord);
    } else {
      onCancelAiExplainRef.current?.();
    }
  }, [initialWord]);

  // Cancel pending requests on unmount
  useEffect(() => {
    return () => {
      lookupSeqRef.current += 1;
      onCancelAiExplainRef.current?.();
    };
  }, []);

  // When user edits word in input: invalidate in-flight search, reset loading, and clear old results
  const handleWordChange = (newWord: string) => {
    lookupSeqRef.current += 1;
    setIsLoading(false);
    setEntries([]);
    setErrorNotice(null);
    setHasSearched(false);
    setWord(newWord);
    if (onWordChangeRef.current) {
      onWordChangeRef.current(newWord);
    } else {
      onCancelAiExplainRef.current?.();
    }
  };

  const handleOnlineLookup = async () => {
    const trimmed = word.trim();
    if (!trimmed) return;

    const currentSeq = ++lookupSeqRef.current;
    setIsLoading(true);
    setErrorNotice(null);

    try {
      const results = await api.lookupDictionary({
        word: trimmed,
        allowOnline: true,
      });

      // Stale response isolation: discard if word was changed or newer lookup initiated
      if (lookupSeqRef.current !== currentSeq) {
        return;
      }

      setEntries(results);
      setHasSearched(true);
      if (results.length === 0) {
        setErrorNotice('未在在线词典中找到该词条，可尝试使用 AI 专家词条解释。');
      }
    } catch {
      if (lookupSeqRef.current !== currentSeq) {
        return;
      }
      setEntries([]);
      setHasSearched(true);
      setErrorNotice('网络查词失败，请检查网络连接或稍后重试。');
    } finally {
      if (lookupSeqRef.current === currentSeq) {
        setIsLoading(false);
      }
    }
  };

  const handleOpenLink = (url: string) => {
    api.openReadingLink(url).catch(() => {});
  };

  return (
    <div
      data-testid={inline ? 'inline-dictionary-panel' : undefined}
      className={
        inline
          ? 'mt-2.5 flex flex-col gap-2.5 border-t border-hairline pt-2.5'
          : 'flex flex-col gap-3 rounded-xl border border-hairline bg-surface p-3.5 shadow-2xs'
      }
      style={{ ['--focus-ring-color' as string]: 'transparent' }}
    >
      {!inline && (
        <div className="flex items-center justify-between border-b border-hairline pb-2">
          <div className="flex items-center gap-2">
            <BookOpen aria-hidden="true" className="h-4 w-4 text-accent" />
            <span className="text-xs font-semibold text-ink">查词与生词释义</span>
          </div>
          <div className="flex items-center gap-1.5">
            {onAiExplain && word.trim() && (
              <button
                type="button"
                onClick={() => onAiExplain(word.trim())}
                disabled={isAiExplaining}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-accent hover:bg-accent-soft disabled:opacity-50"
              >
                <Sparkles aria-hidden="true" className="h-3 w-3" />
                {isAiExplaining ? 'AI 正在解析...' : 'AI 专家解释'}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {inline && (
          <label
            htmlFor="inline-lookup-word-input"
            className="shrink-0 text-xs font-semibold text-ink-secondary"
          >
            查询词
          </label>
        )}
        <input
          id={inline ? 'inline-lookup-word-input' : undefined}
          aria-label="查询词"
          type="text"
          value={word}
          onChange={(e) => handleWordChange(e.target.value)}
          placeholder="输入要查词的单词或短语..."
          className="min-w-[110px] flex-1 rounded-md border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
        />
        <button
          type="button"
          onClick={handleOnlineLookup}
          disabled={isLoading || !word.trim()}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-surface px-2.5 text-xs font-semibold text-ink hover:border-hairline-strong hover:bg-subtle disabled:opacity-45"
        >
          {isLoading ? (
            <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Globe aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          {inline ? '查询' : '查询在线词典'}
        </button>
        {inline && onAiExplain && (
          <button
            type="button"
            onClick={() => onAiExplain(word.trim())}
            disabled={isAiExplaining || !word.trim()}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-surface px-2.5 text-xs font-semibold text-ink hover:border-hairline-strong hover:bg-subtle disabled:opacity-45"
          >
            <Sparkles aria-hidden="true" className="h-3 w-3 text-accent" />
            {isAiExplaining ? '解释中…' : 'AI 解释'}
          </button>
        )}
      </div>

      {!hasSearched && !isLoading && (
        <div className="flex items-start gap-2 rounded-lg bg-surface-2 p-2 text-[11px] text-ink-secondary">
          <AlertCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <div className="leading-relaxed">
            点击“{inline ? '查询' : '查询在线词典'}”将把所填查询词发送至{' '}
            <span className="font-mono font-medium">dictionaryapi.dev</span>{' '}
            获取音标与释义，不会发送整段原文。
          </div>
        </div>
      )}

      {errorNotice && (
        <div data-testid="dict-notice" role="status" className="text-xs text-ink-muted">
          {errorNotice}
        </div>
      )}

      {/* Structured dictionary results */}
      {entries.length > 0 && (
        <div data-testid="dict-entries-list" className="flex flex-col gap-2.5">
          {entries.map((entry, idx) => (
            <div
              key={idx}
              data-testid="dict-entry-card"
              className="flex flex-col gap-2 rounded-lg bg-surface-2 p-2.5 text-xs"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-ink">{entry.word || word}</span>
                  {entry.phonetic && (
                    <span className="font-mono text-accent">{entry.phonetic}</span>
                  )}
                </div>
                {onSpeak && onStopSpeech && entry.word && (
                  <SpeechButton
                    text={entry.word}
                    isSpeaking={isSpeaking}
                    onSpeak={onSpeak}
                    onStop={onStopSpeech}
                    title="发音"
                  />
                )}
              </div>

              <div className="flex flex-col gap-2 pt-0.5">
                {(entry.meanings || []).map((meaning, mIdx) => (
                  <div key={mIdx} className="flex flex-col gap-1">
                    {meaning.partOfSpeech && (
                      <span className="font-semibold italic text-accent">
                        {meaning.partOfSpeech}
                      </span>
                    )}
                    <ul className="list-inside list-disc space-y-1 pl-1 text-ink-secondary">
                      {(meaning.definitions || []).map((def, dIdx) => (
                        <li key={dIdx} className="leading-relaxed">
                          {def.definition && <span>{def.definition}</span>}
                          {def.example && (
                            <div className="pl-4 italic text-ink-muted">例句: “{def.example}”</div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>

              {/* Source Attribution & License display */}
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-1.5 text-[11px] text-ink-muted">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span data-testid="dict-entry-source">
                    来源: {entry.source || 'Free Dictionary API'}
                  </span>
                  {entry.license?.name && (
                    <span
                      data-testid="dict-entry-license"
                      className="inline-flex items-center gap-1"
                    >
                      许可:{' '}
                      {entry.license.url ? (
                        <button
                          type="button"
                          onClick={() => handleOpenLink(entry.license!.url!)}
                          aria-label={entry.license.name}
                          className="text-accent hover:underline"
                        >
                          {entry.license.name}
                        </button>
                      ) : (
                        <span>{entry.license.name}</span>
                      )}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {(entry.sourceUrls || []).map((url, uIdx) => (
                    <button
                      key={uIdx}
                      type="button"
                      onClick={() => handleOpenLink(url)}
                      className="inline-flex items-center gap-0.5 text-accent hover:underline"
                    >
                      <ExternalLink aria-hidden="true" className="h-3 w-3" />
                      源链接
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {aiError && (
        <div
          data-testid="ai-explain-error"
          role="alert"
          className="rounded-md border border-rose-200 bg-rose-50/80 px-2.5 py-1.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
        >
          {aiError}
        </div>
      )}

      {/* AI Explanation section - clearly labeled with a separate heading and disclaimer */}
      {(aiExplanation || isAiExplaining) && (
        <div
          data-testid="ai-explanation-section"
          className="flex flex-col gap-1.5 rounded-lg border border-hairline bg-surface-2 p-2.5 text-xs"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Sparkles aria-hidden="true" className="h-3.5 w-3.5 text-accent" />
              <span data-testid="ai-heading" className="font-semibold text-ink">
                AI 专家词条解释 (非词典原著)
              </span>
              <span
                data-testid="ai-badge"
                className="rounded border border-accent/30 px-1 py-0.5 text-[10px] font-medium text-accent"
              >
                非词典原著 · AI生成
              </span>
            </div>
          </div>
          {isAiExplaining ? (
            <div className="flex items-center gap-2 text-ink-muted">
              <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin text-accent" />
              <span>AI 专家正在解析该词条语境及用法…</span>
            </div>
          ) : (
            <div
              data-testid="ai-explanation-content"
              className="whitespace-pre-wrap leading-relaxed text-ink"
            >
              {aiExplanation}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
