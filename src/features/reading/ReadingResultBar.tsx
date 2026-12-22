import { useState, type FC } from 'react';
import { Volume2, Square, BookOpen, ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import type { ReadingResultBarProps } from '../../types/reading';
import { useSpeech } from './useSpeech';
import { DictionaryPanel } from './DictionaryPanel';

export const ReadingResultBar: FC<ReadingResultBarProps> = ({
  sourceText = '',
  targetText = '',
  currentWord = '',
  onAiExplain,
  aiExplanation = null,
  isAiExplaining = false,
  className = '',
  isDictionaryOpen: controlledIsDictOpen,
  onToggleDictionary,
  initialDictionaryOpen = false,
  speech: customSpeech,
}) => {
  // 使用传入的语音实例；未提供时使用组件内实例。
  const defaultSpeech = useSpeech({ autoLoadVoices: !customSpeech });
  const speech = customSpeech || defaultSpeech;

  const [internalDictOpen, setInternalDictOpen] = useState(initialDictionaryOpen);
  const isDictOpen = controlledIsDictOpen !== undefined ? controlledIsDictOpen : internalDictOpen;

  const handleToggleDict = () => {
    if (onToggleDictionary) {
      onToggleDictionary();
    } else {
      setInternalDictOpen((prev) => !prev);
    }
  };

  const hasSource = Boolean(sourceText && sourceText.trim());
  const hasTarget = Boolean(targetText && targetText.trim());
  const canSpeak = !speech.voiceError;

  const isSpeakingSource = speech.isSpeaking && speech.speakingTarget === 'source';
  const isSpeakingTarget = speech.isSpeaking && speech.speakingTarget === 'target';

  const handleSpeakSource = () => {
    if (!hasSource || !canSpeak) return;
    if (isSpeakingSource) {
      speech.stop().catch(() => {});
    } else {
      speech.speak(sourceText.trim(), 'source').catch(() => {});
    }
  };

  const handleSpeakTarget = () => {
    if (!hasTarget || !canSpeak) return;
    if (isSpeakingTarget) {
      speech.stop().catch(() => {});
    } else {
      speech.speak(targetText.trim(), 'target').catch(() => {});
    }
  };

  const handleStop = () => {
    speech.stop().catch(() => {});
  };

  const lookupWord =
    (currentWord && currentWord.trim()) ||
    (sourceText ? sourceText.trim().split(/\s+/)[0] || '' : '');

  return (
    <div
      data-testid="reading-result-bar"
      className={`flex flex-col gap-2 rounded-lg border border-hairline bg-surface-2 p-2 text-xs ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Actions group */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* 朗读原文 */}
          <button
            type="button"
            onClick={handleSpeakSource}
            disabled={!hasSource || !canSpeak}
            title={isSpeakingSource ? '停止朗读原文' : '朗读原文'}
            aria-label={isSpeakingSource ? '停止朗读原文' : '朗读原文'}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              isSpeakingSource
                ? 'bg-accent text-accent-fg shadow-sm'
                : 'bg-surface text-ink-secondary hover:bg-subtle hover:text-ink border border-hairline '
            } disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            <Volume2 className="h-3.5 w-3.5" />
            <span>{isSpeakingSource ? '停止原文' : '朗读原文'}</span>
          </button>

          {/* 朗读译文 */}
          <button
            type="button"
            onClick={handleSpeakTarget}
            disabled={!hasTarget || !canSpeak}
            title={isSpeakingTarget ? '停止朗读译文' : '朗读译文'}
            aria-label={isSpeakingTarget ? '停止朗读译文' : '朗读译文'}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              isSpeakingTarget
                ? 'bg-accent text-accent-fg shadow-sm'
                : 'bg-surface text-ink-secondary hover:bg-subtle hover:text-ink border border-hairline '
            } disabled:opacity-40 disabled:cursor-not-allowed`}
          >
            <Volume2 className="h-3.5 w-3.5" />
            <span>{isSpeakingTarget ? '停止译文' : '朗读译文'}</span>
          </button>

          {/* 停止 */}
          <button
            type="button"
            onClick={handleStop}
            disabled={!speech.isSpeaking}
            title="停止"
            aria-label="停止"
            className="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Square className="h-3 w-3 fill-current" />
            <span>停止</span>
          </button>

          {/* Voice Selection for Consumer */}
          {speech.voices.length > 0 && (
            <select
              data-testid="speech-voice-select"
              value={speech.selectedVoiceId}
              onChange={(e) => speech.setSelectedVoiceId(e.target.value)}
              aria-label="选择朗读声线"
              title="选择朗读声线"
              className="h-6 rounded border border-hairline bg-surface px-1.5 text-[11px] text-ink-secondary outline-none hover:border-hairline-strong"
            >
              {speech.voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} ({v.language})
                </option>
              ))}
            </select>
          )}

          {/* 词典入口 */}
          <button
            type="button"
            onClick={handleToggleDict}
            title="词典"
            aria-label="词典"
            aria-expanded={isDictOpen}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              isDictOpen
                ? 'bg-accent-soft text-accent-ink'
                : 'border border-hairline bg-surface text-ink-secondary hover:bg-subtle '
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 text-accent" />
            <span>词典</span>
            {aiExplanation && (
              <span
                data-testid="ai-indicator-badge"
                title="已生成 AI 解释"
                className="flex h-2 w-2 rounded-full bg-accent"
              />
            )}
            {isDictOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>

          {/* Quick AI explain trigger if callback provided */}
          {onAiExplain && lookupWord && (
            <button
              type="button"
              onClick={() => onAiExplain(lookupWord)}
              disabled={isAiExplaining}
              data-testid="quick-ai-explain-button"
              title="触发 AI 解释"
              className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-2 py-1 text-xs font-medium text-accent-ink hover:bg-accent-soft/80 disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3 text-accent" />
              <span>{isAiExplaining ? 'AI解析中...' : 'AI解释'}</span>
            </button>
          )}
        </div>

        {/* Status / Notice area near controls */}
        <div className="flex items-center gap-2">
          {speech.voiceError && (
            <span
              role="status"
              data-testid="voice-error-notice"
              className="text-xs text-amber-600 dark:text-amber-400"
            >
              {speech.voiceError}
            </span>
          )}

          {speech.speechError && !speech.voiceError && (
            <span
              role="alert"
              data-testid="speech-error-notice"
              className="text-xs text-rose-500 dark:text-rose-400"
            >
              {speech.speechError}
            </span>
          )}

          {speech.isSpeaking && (
            <span
              data-testid="speaking-status-indicator"
              className="text-xs font-medium text-accent"
            >
              {isSpeakingSource
                ? '正在朗读原文...'
                : isSpeakingTarget
                  ? '正在朗读译文...'
                  : '正在朗读...'}
            </span>
          )}
        </div>
      </div>

      {/* Collapsible Dictionary Panel */}
      {isDictOpen && (
        <div data-testid="embedded-dictionary-panel" className="mt-1">
          <DictionaryPanel
            initialWord={lookupWord}
            isSpeaking={speech.isSpeaking}
            onSpeak={(text) => speech.speak(text, 'word').catch(() => {})}
            onStopSpeech={handleStop}
            onAiExplain={onAiExplain}
            aiExplanation={aiExplanation}
            isAiExplaining={isAiExplaining}
          />
        </div>
      )}
    </div>
  );
};
