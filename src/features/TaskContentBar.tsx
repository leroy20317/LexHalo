import { useMemo, useState } from 'react';
import { Check, ChevronDown, GitCompareArrows, Settings2 } from 'lucide-react';
import { Checkbox, Popover } from '@heroui/react';
import { Button, CompactSelect } from '../components/ui';
import type { Expert, Glossary } from '../content/types';
import { enabledExperts, enabledGlossaries } from '../session/taskSelection';
import type { ProviderConfig } from '../types/ui';

export interface TaskContentSelection {
  expertId: string | null;
  glossaryIds: string[];
}

interface TaskContentBarProps {
  experts: Expert[];
  glossaries: Glossary[];
  expertId: string | null;
  glossaryIds: string[];
  manuals?: ProviderConfig[];
  hasSourceText?: boolean;
  /** Applied once, after the user confirms the local popover draft. */
  onApplyTaskContent?: (selection: TaskContentSelection) => void;
  /** Kept for callers that have not moved to the atomic apply callback yet. */
  onExpertChange?: (id: string | null) => void;
  onGlossariesChange?: (ids: string[]) => void;
  onAppend?: (instanceId: string) => void;
  compact?: boolean;
}

function selectionLabel(
  expertId: string | null,
  glossaryIds: string[],
  experts: Expert[],
  glossaries: Glossary[],
): string {
  const expert = expertId ? experts.find((item) => item.id === expertId)?.name : null;
  const validGlossaryIds = glossaryIds.filter((id) => glossaries.some((item) => item.id === id));
  const glossaryCount = validGlossaryIds.length;
  const hasUnavailableSelection =
    Boolean(expertId && !expert) || validGlossaryIds.length !== glossaryIds.length;
  let summary: string;
  if (!expert && glossaryCount === 0) {
    summary = '服务默认';
  } else if (expert && glossaryCount > 0) {
    summary = `${expert} · ${glossaryCount} 个术语库`;
  } else if (expert) {
    summary = expert;
  } else {
    const firstGlossary = glossaries.find((item) => item.id === validGlossaryIds[0])?.name;
    summary = glossaryCount === 1 && firstGlossary ? firstGlossary : `${glossaryCount} 个术语库`;
  }
  return hasUnavailableSelection ? `${summary} · 所选专家/术语库不可用，请重新选择` : summary;
}

/**
 * Task toolbar: expert and glossary selection summary.
 * Draft changes stay inside the HeroUI popover until the user presses apply.
 */
export function TaskContentBar({
  experts,
  glossaries,
  expertId,
  glossaryIds,
  manuals = [],
  hasSourceText = true,
  onApplyTaskContent,
  onExpertChange,
  onGlossariesChange,
  onAppend,
  compact = false,
}: TaskContentBarProps) {
  const usableExperts = enabledExperts(experts);
  const usableGlossaries = enabledGlossaries(glossaries);
  const [configOpen, setConfigOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [draftExpertId, setDraftExpertId] = useState<string | null>(() =>
    usableExperts.some((item) => item.id === expertId) ? expertId : null,
  );
  const [draftGlossaryIds, setDraftGlossaryIds] = useState<string[]>(() =>
    glossaryIds.filter((id) => usableGlossaries.some((item) => item.id === id)),
  );

  const summary = useMemo(
    () => selectionLabel(expertId, glossaryIds, usableExperts, usableGlossaries),
    [expertId, glossaryIds, usableExperts, usableGlossaries],
  );

  const applyDraft = () => {
    const next = {
      expertId: usableExperts.some((item) => item.id === draftExpertId) ? draftExpertId : null,
      glossaryIds: draftGlossaryIds.filter((id) => usableGlossaries.some((item) => item.id === id)),
    };
    if (onApplyTaskContent) {
      onApplyTaskContent(next);
    } else {
      onExpertChange?.(next.expertId);
      onGlossariesChange?.(next.glossaryIds);
    }
    setConfigOpen(false);
  };

  const cancelDraft = () => {
    setDraftExpertId(usableExperts.some((item) => item.id === expertId) ? expertId : null);
    setDraftGlossaryIds(
      glossaryIds.filter((id) => usableGlossaries.some((item) => item.id === id)),
    );
    setConfigOpen(false);
  };

  const toggleGlossary = (id: string, selected: boolean) => {
    setDraftGlossaryIds((current) =>
      selected ? [...current, id] : current.filter((currentId) => currentId !== id),
    );
  };

  const hasActiveContent = Boolean(expertId) || glossaryIds.length > 0;

  return (
    <div
      data-testid="task-content-bar"
      className={
        compact
          ? 'flex min-w-0 items-center gap-1'
          : 'flex flex-wrap items-center gap-1.5 rounded-xl border border-hairline bg-surface-2 px-2 py-1.5 [@media(max-height:500px)]:border-0 [@media(max-height:500px)]:bg-transparent [@media(max-height:500px)]:p-0'
      }
    >
      <Popover
        isOpen={configOpen}
        onOpenChange={(open) => {
          if (open) {
            setDraftExpertId(usableExperts.some((item) => item.id === expertId) ? expertId : null);
            setDraftGlossaryIds(
              glossaryIds.filter((id) => usableGlossaries.some((item) => item.id === id)),
            );
          }
          setConfigOpen(open);
        }}
      >
        <Popover.Trigger<'button'>
          render={(props) => <button {...props} type="button" />}
          data-testid="task-content-summary"
          aria-label="编辑本次翻译设置"
          className={
            compact
              ? `inline-flex h-6 min-w-0 max-w-[200px] cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.98] ${
                  hasActiveContent
                    ? 'bg-accent-soft text-accent-ink hover:opacity-90'
                    : 'bg-subtle/70 text-ink-secondary hover:bg-subtle hover:text-ink'
                }`
              : 'button button--sm button--ghost flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-semibold text-ink-secondary hover:bg-surface hover:text-ink'
          }
        >
          <Settings2
            size={compact ? 11 : 13}
            className={`shrink-0 ${hasActiveContent ? 'text-accent-ink' : 'text-ink-muted'}`}
          />
          <span className={compact ? 'truncate' : 'max-w-[210px] truncate'}>{summary}</span>
          <ChevronDown size={11} className="shrink-0 opacity-60" />
        </Popover.Trigger>
        <Popover.Content
          placement="bottom start"
          className="z-[400] max-h-[calc(100dvh-24px)] w-[300px] flex flex-col overflow-clip overscroll-contain rounded-xl border border-hairline bg-surface p-0 shadow-xl"
        >
          <Popover.Dialog
            aria-label="本次翻译设置"
            className="flex min-h-0 flex-1 flex-col p-3 outline-none"
          >
            <Popover.Heading className="shrink-0 text-xs font-bold text-ink">
              本次翻译设置
            </Popover.Heading>
            <p className="mt-1 shrink-0 text-[11px] leading-relaxed text-ink-muted">
              {hasSourceText
                ? '只影响当前原文。应用后会重新翻译。'
                : '应用后用于下一次翻译，当前没有原文可重新翻译。'}
            </p>
            <div className="mt-3 min-h-0 flex-1 space-y-2.5 overflow-y-auto">
              <CompactSelect
                label="AI 专家"
                aria-label="本次 AI 专家"
                density="compact"
                selectedKey={draftExpertId ?? ''}
                onSelectionChange={(key) => setDraftExpertId(key || null)}
                items={[
                  { id: '', label: '不指定专家' },
                  ...usableExperts.map((item) => ({ id: item.id, label: item.name })),
                ]}
              />
              {usableGlossaries.length > 0 ? (
                <fieldset className="space-y-1.5">
                  <legend className="text-xs font-semibold text-ink">术语库</legend>
                  <div className="space-y-1">
                    {usableGlossaries.map((item) => (
                      <Checkbox
                        key={item.id}
                        isSelected={draftGlossaryIds.includes(item.id)}
                        onChange={(selected) => toggleGlossary(item.id, selected)}
                        className="flex items-center gap-2 rounded-md px-1 py-1 text-xs text-ink-secondary hover:bg-subtle"
                      >
                        <Checkbox.Content className="flex w-full min-w-0 items-center gap-2 text-xs">
                          <Checkbox.Control className="size-4 rounded border border-hairline-strong data-[selected=true]:border-accent data-[selected=true]:bg-accent">
                            <Checkbox.Indicator>
                              <Check size={11} className="text-white" />
                            </Checkbox.Indicator>
                          </Checkbox.Control>
                          <span className="min-w-0 break-words">{item.name}</span>
                        </Checkbox.Content>
                      </Checkbox>
                    ))}
                  </div>
                </fieldset>
              ) : (
                <p className="rounded-lg bg-surface-2 px-2 py-1.5 text-[11px] text-ink-muted">
                  尚未启用术语库，可在设置中添加。
                </p>
              )}
            </div>
            <div className="mt-3 flex shrink-0 justify-end gap-1.5 border-t border-hairline pt-2.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="task-content-cancel"
                onPress={cancelDraft}
                className="rounded-lg px-2.5 py-1 text-xs text-ink-secondary hover:bg-subtle"
              >
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="task-content-apply"
                onPress={applyDraft}
                className="rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                {hasSourceText ? '应用并重新翻译' : '应用设置'}
              </Button>
            </div>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>

      {manuals.length > 0 && onAppend ? (
        <Popover isOpen={compareOpen} onOpenChange={setCompareOpen}>
          <Popover.Trigger<'button'>
            render={(props) => <button {...props} type="button" />}
            data-testid="task-content-compare"
            aria-label="选择比较译文服务"
            className="button button--sm button--ghost flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-ink-secondary hover:bg-surface hover:text-ink"
          >
            <GitCompareArrows size={13} />
            比较译文
          </Popover.Trigger>
          <Popover.Content
            placement="bottom start"
            className="z-[400] max-h-[calc(100dvh-24px)] w-[250px] overflow-y-auto overscroll-contain rounded-xl border border-hairline bg-surface p-0 shadow-xl"
          >
            <Popover.Dialog aria-label="选择比较译文服务" className="p-2 outline-none">
              <Popover.Heading className="px-1 py-1 text-xs font-bold text-ink">
                选择一个服务比较
              </Popover.Heading>
              <p className="px-1 pb-1 text-[11px] text-ink-muted">只追加未显示的按需服务。</p>
              <div className="space-y-0.5">
                {manuals.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`append-instance-${item.id}`}
                    onPress={() => {
                      onAppend(item.id);
                      setCompareOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-ink-secondary hover:bg-accent-soft hover:text-ink"
                  >
                    <span className="truncate">{item.name}</span>
                    <span className="text-[11px] text-ink-muted">追加</span>
                  </Button>
                ))}
              </div>
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
      ) : null}
    </div>
  );
}
