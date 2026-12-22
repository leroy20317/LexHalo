import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AppScrollArea,
  Button,
  CompactSelect,
  CompactSwitch,
  ConfirmDialog,
  Input,
  Label,
  TextArea,
  TextField,
} from '../components/ui';
import { Checkbox } from '@heroui/react';
import { Check, Languages, MousePointer2, ScanLine } from 'lucide-react';
import { builtinExperts, restoredBuiltin } from '../content/builtins';
import type { Expert, Glossary, GlossaryEntry, ScenePrefs } from '../content/types';
import type { ProviderConfig } from '../types/ui';
import { ProviderIcon } from '../components/ProviderIcon';

type Section = 'prefs' | 'experts' | 'glossaries';
type SaveResult = void | boolean | Promise<void | boolean>;
type SaveHandler = () => boolean | Promise<boolean>;
export interface ContentSettingsProps {
  experts: Expert[];
  glossaries: Glossary[];
  scene: ScenePrefs;
  providers: ProviderConfig[];
  onExperts: (next: Expert[], nextScene?: ScenePrefs) => SaveResult;
  onGlossaries: (next: Glossary[], nextScene?: ScenePrefs) => SaveResult;
  onScene: (next: ScenePrefs) => SaveResult;
  /** Reserved for the future centralized WebDAV data manager. */
  onImported?: (settings: unknown) => void;
  section?: Section;
  onDirtyChange?: (isDirty: boolean) => void;
  registerSaveHandler?: (handler: SaveHandler) => void;
  onBusyChange?: (busy: boolean) => void;
}

function copyExpert(value: Expert): Expert {
  return { ...value, directionOverrides: value.directionOverrides.map((row) => ({ ...row })) };
}

function copyGlossary(value: Glossary): Glossary {
  return { ...value, entries: value.entries.map((row) => ({ ...row })) };
}

function normalizeSceneForUi(scene: ScenePrefs): ScenePrefs {
  return {
    ...scene,
    inputInstanceIds: scene.inputInstanceIds?.length ? scene.inputInstanceIds : null,
    selectionInstanceIds: scene.selectionInstanceIds?.length ? scene.selectionInstanceIds : null,
    screenshotInstanceIds: scene.screenshotInstanceIds?.length ? scene.screenshotInstanceIds : null,
  };
}

export function ContentSettings({
  experts,
  glossaries,
  scene,
  providers,
  onExperts,
  onGlossaries,
  onScene,
  section: controlledSection,
  onDirtyChange,
  registerSaveHandler,
  onBusyChange,
}: ContentSettingsProps) {
  const [legacySection, setLegacySection] = useState<Section>('prefs');
  const section = controlledSection ?? legacySection;
  const [notice, setNotice] = useState('');
  const [expertDraft, setExpertDraft] = useState<Expert | null>(null);
  const [glossaryDraft, setGlossaryDraft] = useState<Glossary | null>(null);
  const [selectedExpert, setSelectedExpert] = useState('');
  const [selectedGlossary, setSelectedGlossary] = useState('');
  const [confirm, setConfirm] = useState<
    | { kind: 'delete-expert' | 'delete-glossary' | 'restore'; id: string }
    | { kind: 'switch'; id: string; section: Section }
    | { kind: 'leave' | 'create'; section: Section }
    | null
  >(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const saveInFlightRef = useRef(false);
  const prefsInFlightRef = useRef(false);
  const saveRef = useRef<SaveHandler>(() => true);

  const selectedExpertId =
    expertDraft && !experts.some((item) => item.id === expertDraft.id)
      ? expertDraft.id
      : experts.some((item) => item.id === selectedExpert)
        ? selectedExpert
        : (experts[0]?.id ?? '');
  const selectedGlossaryId =
    glossaryDraft && !glossaries.some((item) => item.id === glossaryDraft.id)
      ? glossaryDraft.id
      : glossaries.some((item) => item.id === selectedGlossary)
        ? selectedGlossary
        : (glossaries[0]?.id ?? '');
  const sourceExpert = experts.find((item) => item.id === selectedExpertId) ?? null;
  const sourceGlossary = glossaries.find((item) => item.id === selectedGlossaryId) ?? null;

  const expertDirty = Boolean(
    expertDraft && (!sourceExpert || JSON.stringify(expertDraft) !== JSON.stringify(sourceExpert)),
  );
  const glossaryDirty = Boolean(
    glossaryDraft &&
    (!sourceGlossary || JSON.stringify(glossaryDraft) !== JSON.stringify(sourceGlossary)),
  );
  const dirty =
    section === 'experts' ? expertDirty : section === 'glossaries' ? glossaryDirty : false;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  const busy = saveBusy || prefsBusy || confirmBusy;
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  const saveExpert = useCallback(async (): Promise<boolean> => {
    if (!expertDraft || !expertDirty) return true;
    if (saveInFlightRef.current) return false;
    saveInFlightRef.current = true;
    setSaveBusy(true);
    try {
      const next = experts.some((item) => item.id === expertDraft.id)
        ? experts.map((item) => (item.id === expertDraft.id ? copyExpert(expertDraft) : item))
        : [...experts, copyExpert(expertDraft)];
      const result = await onExperts(next);
      if (result === false) {
        setNotice('保存失败，专家草稿未变');
        return false;
      }
      setNotice('专家已保存');
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存专家失败');
      return false;
    } finally {
      saveInFlightRef.current = false;
      setSaveBusy(false);
    }
  }, [expertDraft, expertDirty, experts, onExperts]);
  const saveGlossary = useCallback(async (): Promise<boolean> => {
    if (!glossaryDraft || !glossaryDirty) return true;
    if (saveInFlightRef.current) return false;
    saveInFlightRef.current = true;
    setSaveBusy(true);
    try {
      const next = glossaries.some((item) => item.id === glossaryDraft.id)
        ? glossaries.map((item) =>
            item.id === glossaryDraft.id ? copyGlossary(glossaryDraft) : item,
          )
        : [...glossaries, copyGlossary(glossaryDraft)];
      const result = await onGlossaries(next);
      if (result === false) {
        setNotice('保存失败，术语库草稿未变');
        return false;
      }
      setNotice('术语库已保存');
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存术语库失败');
      return false;
    } finally {
      saveInFlightRef.current = false;
      setSaveBusy(false);
    }
  }, [glossaries, glossaryDraft, glossaryDirty, onGlossaries]);
  const saveCurrent = useCallback(
    async () =>
      section === 'experts' ? saveExpert() : section === 'glossaries' ? saveGlossary() : true,
    [saveExpert, saveGlossary, section],
  );
  useLayoutEffect(() => {
    saveRef.current = saveCurrent;
  }, [saveCurrent]);
  useEffect(() => {
    registerSaveHandler?.(() => saveRef.current());
  }, [registerSaveHandler]);

  const updateScene = async (next: ScenePrefs) => {
    if (prefsInFlightRef.current) return;
    const protectedKeys = [
      'inputInstanceIds',
      'selectionInstanceIds',
      'screenshotInstanceIds',
    ] as const;
    if (protectedKeys.some((key) => (scene[key]?.length ?? 0) === 1 && next[key]?.length === 0)) {
      setNotice('至少保留一个服务，或点击“沿用自动选择”');
      return;
    }
    prefsInFlightRef.current = true;
    setPrefsBusy(true);
    try {
      const result = await onScene(next);
      if (result === false) setNotice('偏好保存失败，原设置未变');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '偏好保存失败');
    } finally {
      prefsInFlightRef.current = false;
      setPrefsBusy(false);
    }
  };
  const selectExpert = (id: string) => {
    if (id === selectedExpert) return;
    if (section === 'experts' && expertDirty) {
      setConfirm({ kind: 'switch', id, section: 'experts' });
      return;
    }
    setSelectedExpert(id);
    setExpertDraft(null);
  };
  const selectGlossary = (id: string) => {
    if (id === selectedGlossary) return;
    if (section === 'glossaries' && glossaryDirty) {
      setConfirm({ kind: 'switch', id, section: 'glossaries' });
      return;
    }
    setSelectedGlossary(id);
    setGlossaryDraft(null);
  };
  const changeLegacySection = (next: Section) => {
    if (next === section) return;
    if (section === 'experts' && expertDirty) {
      setConfirm({ kind: 'leave', section: next });
      return;
    }
    if (section === 'glossaries' && glossaryDirty) {
      setConfirm({ kind: 'leave', section: next });
      return;
    }
    setLegacySection(next);
  };
  const createExpertDraft = () => {
    const next: Expert = {
      id: `expert-${Date.now()}`,
      name: '新专家',
      category: '通用与任务',
      description: '',
      builtinKey: '',
      enabled: true,
      custom: true,
      version: 1,
      systemPrompt: '',
      userPrompt: '请翻译：\n\n{{text}}',
      directionOverrides: [],
    };
    setSelectedExpert(next.id);
    setExpertDraft(next);
    setNotice('已创建草稿，保存后才会写入');
  };
  const createExpert = () => {
    if (section === 'experts' && expertDirty) {
      setConfirm({ kind: 'create', section: 'experts' });
      return;
    }
    createExpertDraft();
  };
  const createGlossaryDraft = () => {
    const next: Glossary = {
      id: `glossary-${Date.now()}`,
      name: '新术语库',
      enabled: true,
      version: 1,
      order: glossaries.length,
      entries: [],
    };
    setSelectedGlossary(next.id);
    setGlossaryDraft(next);
    setNotice('已创建草稿，保存后才会写入');
  };
  const createGlossary = () => {
    if (section === 'glossaries' && glossaryDirty) {
      setConfirm({ kind: 'create', section: 'glossaries' });
      return;
    }
    createGlossaryDraft();
  };
  const restoreAllBuiltins = async () => {
    if (busy) return;
    const missing = builtinExperts().filter(
      (item) => !experts.some((current) => current.id === item.id),
    );
    if (!missing.length) {
      setNotice('内置专家已全部存在');
      return;
    }
    setConfirmBusy(true);
    try {
      const result = await onExperts([...experts, ...missing]);
      if (result === false) setNotice('恢复内置失败，原专家未变');
      else setNotice('内置专家已恢复');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '恢复内置失败');
    } finally {
      setConfirmBusy(false);
    }
  };
  const confirmAction = async () => {
    if (!confirm || confirmBusy || busy) return;
    setConfirmBusy(true);
    try {
      if (confirm.kind === 'delete-expert') {
        const nextScene =
          scene.defaultExpertId === confirm.id ? { ...scene, defaultExpertId: null } : scene;
        const result = await onExperts(
          experts.filter((item) => item.id !== confirm.id),
          nextScene,
        );
        if (result !== false) {
          setSelectedExpert('');
          setExpertDraft(null);
          setNotice('专家已删除');
        } else setNotice('删除失败，原专家未变');
      } else if (confirm.kind === 'delete-glossary') {
        const nextScene = scene.defaultGlossaryIds.includes(confirm.id)
          ? {
              ...scene,
              defaultGlossaryIds: scene.defaultGlossaryIds.filter((id) => id !== confirm.id),
            }
          : scene;
        const result = await onGlossaries(
          glossaries.filter((item) => item.id !== confirm.id),
          nextScene,
        );
        if (result !== false) {
          setSelectedGlossary('');
          setGlossaryDraft(null);
          setNotice('术语库已删除');
        } else setNotice('删除失败，原术语库未变');
      } else if (confirm.kind === 'switch') {
        if (confirm.section === 'experts') {
          setSelectedExpert(confirm.id);
          setExpertDraft(null);
        } else if (confirm.section === 'glossaries') {
          setSelectedGlossary(confirm.id);
          setGlossaryDraft(null);
        }
      } else if (confirm.kind === 'leave') setLegacySection(confirm.section);
      else if (confirm.kind === 'create') {
        if (confirm.section === 'experts') {
          setSelectedExpert('');
          setExpertDraft(null);
          createExpertDraft();
        } else {
          setSelectedGlossary('');
          setGlossaryDraft(null);
          createGlossaryDraft();
        }
      } else if (confirm.kind === 'restore') {
        const restored = restoredBuiltin(expertDraft ?? sourceExpert!);
        if (restored) {
          setExpertDraft(restored);
          setNotice('已恢复内置内容，请保存以应用');
        }
      }
      setConfirm(null);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败');
    } finally {
      setConfirmBusy(false);
    }
  };

  const deletingDefault =
    (confirm?.kind === 'delete-expert' && confirm.id === scene.defaultExpertId) ||
    (confirm?.kind === 'delete-glossary' && scene.defaultGlossaryIds.includes(confirm.id));
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-3" data-testid="content-settings">
      {controlledSection === undefined ? (
        <nav className="flex shrink-0 gap-1" aria-label="内容设置分区">
          {(['prefs', 'experts', 'glossaries'] as const).map((item) => (
            <Button
              key={item}
              size="sm"
              variant="ghost"
              type="button"
              data-testid={`content-section-${item}`}
              onPress={() => changeLegacySection(item)}
              className={section === item ? 'bg-accent-soft text-accent' : ''}
            >
              {item === 'prefs' ? '场景' : item === 'experts' ? '专家' : '术语'}
            </Button>
          ))}
        </nav>
      ) : null}
      {notice ? (
        <p role="status" className="shrink-0 text-xs text-ink-muted">
          {notice}
        </p>
      ) : null}
      <div className="min-h-0 min-w-0 flex-1">
        {section === 'prefs' ? (
          <PreferencesWorkspace
            experts={experts}
            glossaries={glossaries}
            scene={normalizeSceneForUi(scene)}
            providers={providers}
            onScene={updateScene}
            busy={prefsBusy}
          />
        ) : null}
        {section === 'experts' ? (
          <ExpertsWorkspace
            experts={experts}
            draft={expertDraft ?? sourceExpert}
            selectedId={selectedExpertId}
            onSelect={selectExpert}
            onCreate={createExpert}
            onChange={setExpertDraft}
            onSave={saveExpert}
            onCancel={() => setExpertDraft(null)}
            onDelete={(id) => setConfirm({ kind: 'delete-expert', id })}
            onRestoreAll={restoreAllBuiltins}
            onRestore={() => {
              if (sourceExpert) setConfirm({ kind: 'restore', id: selectedExpertId });
              else setNotice('当前专家没有可恢复的内置版本');
            }}
            scene={scene}
            onScene={updateScene}
            busy={busy}
            dirty={expertDirty}
          />
        ) : null}
        {section === 'glossaries' ? (
          <GlossariesWorkspace
            glossaries={glossaries}
            draft={glossaryDraft ?? sourceGlossary}
            selectedId={selectedGlossaryId}
            onSelect={selectGlossary}
            onCreate={createGlossary}
            onChange={setGlossaryDraft}
            onSave={saveGlossary}
            onCancel={() => setGlossaryDraft(null)}
            onDelete={(id) => setConfirm({ kind: 'delete-glossary', id })}
            scene={scene}
            onScene={updateScene}
            busy={busy}
            dirty={glossaryDirty}
          />
        ) : null}
      </div>
      <ConfirmDialog
        isOpen={Boolean(confirm)}
        title={
          confirm?.kind === 'restore'
            ? '恢复内置专家？'
            : confirm?.kind === 'switch' || confirm?.kind === 'leave'
              ? '放弃未保存修改？'
              : confirm?.kind === 'create'
                ? '确认新建？'
                : '删除内容？'
        }
        description={
          confirm?.kind === 'restore'
            ? '当前草稿中的提示词和语言方向会被内置版本替换。'
            : confirm?.kind === 'switch' || confirm?.kind === 'leave'
              ? '切换内容会丢弃当前草稿，已保存内容不会受到影响。'
              : confirm?.kind === 'create'
                ? '当前未保存修改会被放弃，然后创建新的空白草稿。'
                : deletingDefault
                  ? '这是当前默认内容，删除后会同时取消默认设置；已发任务不受影响。'
                  : '此操作会移除当前内容及其词条，无法从应用内撤销。'
        }
        cancelLabel="取消"
        confirmLabel={
          confirm?.kind === 'restore'
            ? '恢复'
            : confirm?.kind === 'switch' || confirm?.kind === 'leave'
              ? '放弃并切换'
              : confirm?.kind === 'create'
                ? '放弃并新建'
                : '删除'
        }
        onCancel={() => setConfirm(null)}
        onConfirm={() => void confirmAction()}
      />
    </div>
  );
}

function WorkspaceCard({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-hairline bg-surface p-4 ${className}`}>
      {children}
    </section>
  );
}

function ContentChoice({
  children,
  selected,
  disabled,
  onChange,
  detail,
  leading,
}: {
  children: string;
  selected: boolean;
  disabled: boolean;
  onChange: () => void;
  detail?: string;
  leading?: ReactNode;
}) {
  return (
    <Checkbox
      isSelected={selected}
      isDisabled={disabled}
      onChange={onChange}
      className="h-full min-w-0"
    >
      <Checkbox.Content
        className={`flex h-full w-full min-w-0 items-center gap-2.5 rounded-lg border px-2.5 py-2 text-xs transition-colors ${selected ? 'border-accent/60 bg-accent-soft text-ink dark:border-accent/70 ' : 'border-hairline bg-surface text-ink-secondary hover:border-hairline-strong hover:bg-subtle '}`}
      >
        {leading ? (
          <span className="flex size-7 shrink-0 items-center justify-center">{leading}</span>
        ) : null}
        <span className="min-w-0 flex-1 break-words leading-5">
          <span className="block font-medium">{children}</span>
          {detail ? (
            <span title={detail} className="mt-0.5 block truncate text-[11px] text-ink-muted">
              {detail}
            </span>
          ) : null}
        </span>
        <Checkbox.Control className="size-4 shrink-0 rounded border border-hairline-strong data-[selected=true]:border-accent data-[selected=true]:bg-accent">
          <Checkbox.Indicator>
            <Check size={11} className="text-white" />
          </Checkbox.Indicator>
        </Checkbox.Control>
      </Checkbox.Content>
    </Checkbox>
  );
}

function PreferencesWorkspace({
  experts,
  glossaries,
  scene,
  providers,
  onScene,
  busy,
}: {
  experts: Expert[];
  glossaries: Glossary[];
  scene: ScenePrefs;
  providers: ProviderConfig[];
  onScene: (next: ScenePrefs) => void;
  busy: boolean;
}) {
  const available = providers.filter((item) => item.enabled && item.requestMode !== 'manual');
  const rows = [
    {
      key: 'inputInstanceIds',
      label: '输入翻译',
      description: '输入或粘贴文本后，使用这些服务翻译。',
      Icon: Languages,
    },
    {
      key: 'selectionInstanceIds',
      label: '划词翻译',
      description: '读取选中文本后，使用这些服务翻译。',
      Icon: MousePointer2,
    },
    {
      key: 'screenshotInstanceIds',
      label: '截图翻译',
      description: '识别文字后，使用这些服务翻译。',
      Icon: ScanLine,
    },
  ] as const;
  return (
    <WorkspaceCard className="@container/prefs h-full min-h-0 overflow-y-auto space-y-5">
      <div>
        <h2 className="text-base font-semibold text-ink">翻译偏好</h2>
        <p className="mt-1 text-xs text-ink-muted">
          先选默认内容，再决定每个场景是否沿用服务自动选择。
        </p>
      </div>
      <div className="space-y-5">
        <div className="space-y-2">
          <p className="text-xs font-semibold leading-5 text-ink">默认 AI 专家</p>
          <CompactSelect
            aria-label="默认 AI 专家"
            selectedKey={scene.defaultExpertId ?? ''}
            onSelectionChange={(id) => onScene({ ...scene, defaultExpertId: id || null })}
            items={[
              { id: '', label: '不指定，沿用服务默认' },
              ...experts
                .filter((item) => item.enabled)
                .map((item) => ({ id: item.id, label: item.name })),
            ]}
          />
        </div>
        <div className="space-y-2" role="group" aria-label="默认术语库">
          <p className="text-xs font-semibold leading-5 text-ink">默认术语库</p>
          {glossaries.filter((item) => item.enabled).length ? (
            glossaries
              .filter((item) => item.enabled)
              .map((item) => (
                <ContentChoice
                  key={item.id}
                  selected={scene.defaultGlossaryIds.includes(item.id)}
                  disabled={busy}
                  onChange={() =>
                    onScene({
                      ...scene,
                      defaultGlossaryIds: scene.defaultGlossaryIds.includes(item.id)
                        ? scene.defaultGlossaryIds.filter((id) => id !== item.id)
                        : [...scene.defaultGlossaryIds, item.id],
                    })
                  }
                >
                  {item.name}
                </ContentChoice>
              ))
          ) : (
            <p className="text-xs text-ink-muted">暂无启用的术语库，可到“术语库”新建。</p>
          )}
        </div>
      </div>
      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">场景服务策略</h3>
          <p className="mt-1 text-xs text-ink-muted">
            不指定时使用全部启用且非手动服务；指定后只自动发起选中的服务。
          </p>
        </div>
        <div className="min-w-0 divide-y divide-hairline overflow-clip rounded-xl border border-hairline">
          {rows.map(({ key, label, description, Icon }) => {
            const selected = scene[key];
            const setMode = (mode: 'auto' | 'explicit') => {
              if (mode === 'auto') {
                if (selected !== null) onScene({ ...scene, [key]: null });
                return;
              }
              if (selected === null) {
                onScene({
                  ...scene,
                  [key]: available[0] ? [available[0].id] : [],
                });
              }
            };
            return (
              <section key={key} className="min-w-0 p-4">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                      <Icon size={16} aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-sm font-semibold leading-5 text-ink">{label}</h4>
                        <span className="text-[11px] text-ink-muted">
                          {selected === null
                            ? `${available.length} 个可用`
                            : `已选 ${selected.length} 个`}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-4 text-ink-muted">{description}</p>
                    </div>
                  </div>
                  <div
                    className="flex shrink-0 rounded-lg border border-hairline bg-surface p-0.5"
                    role="group"
                    aria-label={`${label}服务模式`}
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      aria-pressed={selected === null}
                      isDisabled={busy}
                      onPress={() => setMode('auto')}
                      className={`h-7 rounded-md px-2.5 text-[11px] ${selected === null ? 'bg-accent-soft font-semibold text-accent' : 'text-ink-muted'}`}
                    >
                      自动选择
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      aria-pressed={selected !== null}
                      isDisabled={busy}
                      onPress={() => setMode('explicit')}
                      className={`h-7 rounded-md px-2.5 text-[11px] ${selected !== null ? 'bg-accent-soft font-semibold text-accent' : 'text-ink-muted'}`}
                    >
                      指定服务
                    </Button>
                  </div>
                </div>
                {selected !== null ? (
                  <div className="mt-3 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-2">
                    {available.length ? (
                      available.map((provider) => (
                        <ContentChoice
                          key={provider.id}
                          disabled={busy}
                          selected={selected.includes(provider.id)}
                          detail={
                            'model' in provider && provider.model ? provider.model : '翻译 API'
                          }
                          leading={
                            <ProviderIcon
                              providerType={provider.type}
                              presetId={provider.presetId}
                              name={provider.name}
                              size={22}
                            />
                          }
                          onChange={() =>
                            onScene({
                              ...scene,
                              [key]: selected.includes(provider.id)
                                ? selected.filter((id) => id !== provider.id)
                                : [...selected, provider.id],
                            })
                          }
                        >
                          {provider.name}
                        </ContentChoice>
                      ))
                    ) : (
                      <p className="text-xs text-ink-muted">暂无可自动调用的服务。</p>
                    )}
                  </div>
                ) : (
                  <p className="mt-3 text-[11px] leading-5 text-ink-muted">
                    跟随所有可用服务，之后新增服务会自动加入。
                  </p>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </WorkspaceCard>
  );
}

function ExpertsWorkspace({
  experts,
  draft,
  selectedId,
  onSelect,
  onCreate,
  onChange,
  onSave,
  onCancel,
  onDelete,
  onRestoreAll,
  onRestore,
  scene,
  onScene,
  busy,
  dirty,
}: {
  experts: Expert[];
  draft: Expert | null;
  selectedId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onChange: (next: Expert | null) => void;
  onSave: () => SaveResult;
  onCancel: () => void;
  onDelete: (id: string) => void;
  onRestoreAll: () => void | Promise<void>;
  onRestore: () => void;
  scene: ScenePrefs;
  onScene: (next: ScenePrefs) => void | Promise<void>;
  busy: boolean;
  dirty: boolean;
}) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = Boolean(
    draft && (!experts.some((item) => item.id === draft.id) || editingId === draft.id),
  );
  const filtered = experts.filter(
    (item) =>
      !query ||
      `${item.name} ${item.category} ${item.description}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const create = () => {
    onCreate();
  };
  const select = (id: string) => {
    if (!dirty || !draft) setEditingId(null);
    onSelect(id);
  };
  const commitAndView = async () => {
    const result = await onSave();
    if (result !== false) setEditingId(null);
  };
  return (
    <div className="@container/content h-full min-h-0">
      <fieldset
        disabled={busy}
        inert={busy || undefined}
        className="h-full min-h-0 w-full min-w-0 border-0 p-0"
      >
        <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-3 @min-[40rem]/content:grid-cols-[200px_minmax(0,1fr)] @min-[40rem]/content:grid-rows-[minmax(0,1fr)]">
          <div className="flex items-center gap-2 @min-[40rem]/content:hidden">
            <CompactSelect
              selectedKey={selectedId || ''}
              onSelectionChange={select}
              items={[
                ...experts.map((item) => ({
                  id: item.id,
                  label: `${item.name} · ${item.category}${item.enabled ? '' : ' · 已停用'}`,
                })),
                ...(draft && !experts.some((item) => item.id === draft.id)
                  ? [{ id: draft.id, label: `${draft.name || '新专家'} · 未保存` }]
                  : []),
              ]}
              aria-label="选择 AI 专家"
              placeholder={experts.length ? '选择 AI 专家' : '暂无 AI 专家'}
              className="min-w-0 flex-1"
              density="compact"
            />
            <Button
              size="sm"
              variant="primary"
              type="button"
              onPress={create}
              isDisabled={busy}
              aria-label="新建 AI 专家"
            >
              新建
            </Button>
            <details className="relative shrink-0">
              <summary className="cursor-pointer list-none rounded-lg border border-hairline px-2.5 py-2 text-xs text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-accent/30">
                更多
              </summary>
              <div className="absolute right-0 top-full z-20 mt-1 flex min-w-28 flex-col rounded-lg border border-hairline bg-surface p-1 shadow-lg">
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  aria-label="恢复内置 AI 专家"
                  onPress={onRestoreAll}
                  isDisabled={busy}
                >
                  恢复内置
                </Button>
              </div>
            </details>
          </div>
          <WorkspaceCard className="hidden min-h-0 overflow-hidden @min-[40rem]/content:flex @min-[40rem]/content:flex-col">
            <div className="shrink-0 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-ink">AI 专家</h2>
                  <p className="text-xs text-ink-muted">按用途选择提示词组合。</p>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  type="button"
                  onPress={create}
                  isDisabled={busy}
                >
                  新建
                </Button>
              </div>
              <TextField value={query} onChange={setQuery}>
                <Input
                  aria-label="搜索 AI 专家"
                  placeholder="搜索名称或分类"
                  className="h-9 w-full rounded-lg border px-3 text-xs"
                />
              </TextField>
            </div>
            <AppScrollArea className="min-h-0 flex-1 space-y-1 overflow-y-auto pt-3" role="list">
              {filtered.map((item) => (
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-pressed={item.id === selectedId}
                    onClick={() => select(item.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        select(item.id);
                      }
                    }}
                    className={`w-full rounded-lg p-2 text-left ${item.id === selectedId ? 'bg-accent-soft' : 'hover:bg-subtle '}`}
                  >
                    <span className="block text-xs font-medium text-ink">{item.name}</span>
                    <span className="mt-1 block text-[11px] text-ink-muted">
                      {item.category} · {item.custom ? '自定义' : '内置'}
                      {item.enabled ? '' : ' · 已停用'}
                    </span>
                  </button>
                </div>
              ))}
              {!filtered.length ? (
                <p className="py-6 text-center text-xs text-ink-muted">
                  没有匹配的专家。可新建，或恢复内置专家。
                </p>
              ) : null}
            </AppScrollArea>
            <div className="flex shrink-0 flex-wrap gap-1 border-t border-hairline pt-3">
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onPress={onRestoreAll}
                isDisabled={busy}
              >
                恢复内置
              </Button>
            </div>
          </WorkspaceCard>
          <WorkspaceCard
            className={`@container/detail min-w-0 min-h-0 ${editing ? 'overflow-clip !p-0' : 'overflow-y-auto'}`}
          >
            {draft ? (
              editing ? (
                <ExpertEditor
                  dirty={dirty}
                  draft={draft}
                  onChange={onChange}
                  onSave={commitAndView}
                  onCancel={() => {
                    onCancel();
                    setEditingId(null);
                  }}
                  onDelete={() => onDelete(draft.id)}
                  onRestore={onRestore}
                  busy={busy}
                />
              ) : (
                <ExpertViewer
                  draft={draft}
                  onEdit={() => setEditingId(draft.id)}
                  isDefault={scene.defaultExpertId === draft.id}
                  onSetDefault={() => onScene({ ...scene, defaultExpertId: draft.id })}
                  busy={busy}
                />
              )
            ) : (
              <EmptyState title="还没有 AI 专家" action="恢复内置专家" onAction={onRestoreAll} />
            )}
          </WorkspaceCard>
        </div>
      </fieldset>
    </div>
  );
}

function ExpertViewer({
  draft,
  onEdit,
  isDefault,
  onSetDefault,
  busy,
}: {
  draft: Expert;
  onEdit: () => void;
  isDefault: boolean;
  onSetDefault: () => void | Promise<void>;
  busy: boolean;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">{draft.name || '未命名专家'}</h2>
          <p className="mt-1 text-xs text-ink-muted">{draft.description || '暂无用途说明'}</p>
        </div>
        <span className="rounded-full bg-subtle px-2 py-1 text-[11px] text-ink-secondary">
          {draft.enabled ? '已启用' : '已停用'}
        </span>
      </div>
      <dl className="grid gap-3 text-xs md:grid-cols-2">
        <div>
          <dt className="text-ink-muted">分类</dt>
          <dd className="mt-1 font-medium text-ink">{draft.category || '未分类'}</dd>
        </div>
        <div>
          <dt className="text-ink-muted">来源</dt>
          <dd className="mt-1 font-medium text-ink">{draft.custom ? '自定义' : '内置'}</dd>
        </div>
      </dl>
      <details open className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer text-xs font-semibold">提示词</summary>
        <div className="mt-3 space-y-3">
          <div>
            <p className="text-[11px] font-semibold text-ink-muted">系统提示词</p>
            <p className="mt-1 whitespace-pre-wrap text-xs text-ink-secondary">
              {draft.systemPrompt || '未设置'}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-semibold text-ink-muted">用户提示词</p>
            <p className="mt-1 whitespace-pre-wrap text-xs text-ink-secondary">
              {draft.userPrompt || '未设置'}
            </p>
          </div>
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline p-3">
        <div>
          <p className="text-xs font-semibold text-ink">默认翻译专家</p>
          <p className="mt-1 text-[11px] text-ink-muted">用于之后的新翻译，不影响当前已发请求。</p>
          {!draft.enabled ? (
            <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              请先编辑并启用此专家。
            </p>
          ) : null}
        </div>
        {isDefault ? (
          <span className="rounded-full bg-accent-soft px-2 py-1 text-[11px] font-semibold text-accent">
            当前默认专家
          </span>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            onPress={onSetDefault}
            isDisabled={busy || !draft.enabled}
          >
            设为默认专家
          </Button>
        )}
      </div>
      <Button size="sm" variant="primary" type="button" onPress={onEdit} isDisabled={busy}>
        编辑专家
      </Button>
    </div>
  );
}

function ExpertEditor({
  draft,
  onChange,
  onSave,
  onCancel,
  onDelete,
  onRestore,
  busy,
  dirty,
}: {
  draft: Expert;
  onChange: (next: Expert) => void;
  onSave: () => SaveResult;
  onCancel: () => void;
  onDelete: () => void;
  onRestore: () => void;
  busy: boolean;
  dirty: boolean;
}) {
  const patch = (next: Partial<Expert>) =>
    onChange({ ...draft, ...next, custom: true, version: draft.version + 1 });
  return (
    <div
      className={`flex h-full min-h-0 flex-col ${busy ? 'pointer-events-none opacity-70' : ''}`}
      aria-busy={busy}
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">{draft.name || '未命名专家'}</h2>
            <p className="mt-1 text-xs text-ink-muted">
              {draft.custom ? '自定义专家' : `内置 · ${draft.category || '未分类'}`}
            </p>
          </div>
          <CompactSwitch
            isSelected={draft.enabled}
            onChange={(enabled) => patch({ enabled })}
            layout="inline"
          >
            启用
          </CompactSwitch>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <TextField value={draft.name} onChange={(name) => patch({ name })}>
            <Label className="text-xs font-semibold">名称</Label>
            <Input aria-label="专家名称" className="h-9 rounded-lg border px-3 text-xs" />
          </TextField>
          <TextField value={draft.category} onChange={(category) => patch({ category })}>
            <Label className="text-xs font-semibold">分类</Label>
            <Input aria-label="专家分类" className="h-9 rounded-lg border px-3 text-xs" />
          </TextField>
        </div>
        <TextField value={draft.description} onChange={(description) => patch({ description })}>
          <Label className="text-xs font-semibold">用途说明</Label>
          <Input aria-label="专家用途说明" className="h-9 w-full rounded-lg border px-3 text-xs" />
        </TextField>
        <div className="space-y-3">
          <TextField
            value={draft.systemPrompt}
            onChange={(systemPrompt) => patch({ systemPrompt })}
          >
            <Label className="text-xs font-semibold">系统提示词</Label>
            <TextArea
              aria-label="系统提示词"
              className="min-h-32 w-full rounded-lg border px-3 py-2 text-xs"
            />
          </TextField>
          <TextField value={draft.userPrompt} onChange={(userPrompt) => patch({ userPrompt })}>
            <Label className="text-xs font-semibold">用户提示词</Label>
            <TextArea
              aria-label="用户提示词"
              className="min-h-32 w-full rounded-lg border px-3 py-2 text-xs"
            />
          </TextField>
        </div>
        <details className="rounded-lg border border-hairline p-3">
          <summary className="cursor-pointer text-xs font-semibold">
            语言方向覆盖（{draft.directionOverrides.length}）
          </summary>
          <div className="mt-3 space-y-3">
            {draft.directionOverrides.map((row, index) => (
              <div key={`direction-${index}`} className="rounded-lg bg-surface-2 p-2">
                <div className="grid gap-2 md:grid-cols-2">
                  <TextField
                    value={row.source}
                    onChange={(source) =>
                      onChange({
                        ...draft,
                        directionOverrides: draft.directionOverrides.map((item, i) =>
                          i === index ? { ...item, source } : item,
                        ),
                      })
                    }
                  >
                    <Input
                      aria-label="来源语言"
                      placeholder="来源，如 en"
                      className="h-8 rounded-lg border px-2 text-xs"
                    />
                  </TextField>
                  <TextField
                    value={row.target}
                    onChange={(target) =>
                      onChange({
                        ...draft,
                        directionOverrides: draft.directionOverrides.map((item, i) =>
                          i === index ? { ...item, target } : item,
                        ),
                      })
                    }
                  >
                    <Input
                      aria-label="目标语言"
                      placeholder="目标，如 ja"
                      className="h-8 rounded-lg border px-2 text-xs"
                    />
                  </TextField>
                </div>
                <TextField
                  value={row.systemPrompt}
                  onChange={(systemPrompt) =>
                    onChange({
                      ...draft,
                      directionOverrides: draft.directionOverrides.map((item, i) =>
                        i === index ? { ...item, systemPrompt } : item,
                      ),
                    })
                  }
                >
                  <TextArea
                    aria-label="该方向的系统提示词"
                    className="mt-2 min-h-16 w-full rounded-lg border px-2 py-1 text-xs"
                  />
                </TextField>
                <TextField
                  value={row.userPrompt}
                  onChange={(userPrompt) =>
                    onChange({
                      ...draft,
                      directionOverrides: draft.directionOverrides.map((item, i) =>
                        i === index ? { ...item, userPrompt } : item,
                      ),
                    })
                  }
                >
                  <TextArea
                    aria-label="该方向的用户提示词"
                    className="mt-2 min-h-16 w-full rounded-lg border px-2 py-1 text-xs"
                  />
                </TextField>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  onPress={() =>
                    onChange({
                      ...draft,
                      directionOverrides: draft.directionOverrides.filter((_, i) => i !== index),
                    })
                  }
                >
                  删除这个方向
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              variant="ghost"
              type="button"
              onPress={() =>
                onChange({
                  ...draft,
                  directionOverrides: [
                    ...draft.directionOverrides,
                    {
                      source: 'en',
                      target: 'ja',
                      systemPrompt: draft.systemPrompt,
                      userPrompt: draft.userPrompt,
                    },
                  ],
                })
              }
            >
              添加语言方向
            </Button>
          </div>
        </details>
        <details className="rounded-lg border border-hairline p-3">
          <summary className="cursor-pointer text-xs font-semibold">提示词预览</summary>
          <p className="mt-2 whitespace-pre-wrap text-xs text-ink-secondary">
            {draft.userPrompt
              .replaceAll('{{from}}', '英语')
              .replaceAll('{{to}}', '简体中文')
              .replaceAll('{{text}}', '示例原文')}
          </p>
        </details>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 [&_.button]:text-xs border-t border-hairline bg-surface p-4 pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            type="button"
            isDisabled={busy || !dirty}
            onPress={onSave}
          >
            保存专家
          </Button>
          <Button size="sm" variant="ghost" type="button" onPress={onCancel}>
            取消
          </Button>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" type="button" onPress={onRestore}>
            恢复内置内容
          </Button>
          <Button size="sm" variant="ghost" type="button" onPress={onDelete}>
            删除
          </Button>
        </div>
      </div>
    </div>
  );
}

function GlossariesWorkspace({
  glossaries,
  draft,
  selectedId,
  onSelect,
  onCreate,
  onChange,
  onSave,
  onCancel,
  onDelete,
  scene,
  onScene,
  busy,
  dirty,
}: {
  glossaries: Glossary[];
  draft: Glossary | null;
  selectedId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onChange: (next: Glossary | null) => void;
  onSave: () => SaveResult;
  onCancel: () => void;
  onDelete: (id: string) => void;
  scene: ScenePrefs;
  onScene: (next: ScenePrefs) => void | Promise<void>;
  busy: boolean;
  dirty: boolean;
}) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = Boolean(
    draft && (!glossaries.some((item) => item.id === draft.id) || editingId === draft.id),
  );
  const filtered = glossaries.filter(
    (item) => !query || item.name.toLowerCase().includes(query.toLowerCase()),
  );
  const create = () => {
    onCreate();
  };
  const select = (id: string) => {
    if (!dirty || !draft) setEditingId(null);
    onSelect(id);
  };
  const commitAndView = async () => {
    const result = await onSave();
    if (result !== false) setEditingId(null);
  };
  return (
    <div className="@container/content h-full min-h-0">
      <fieldset
        disabled={busy}
        inert={busy || undefined}
        className="h-full min-h-0 w-full min-w-0 border-0 p-0"
      >
        <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-3 @min-[40rem]/content:grid-cols-[200px_minmax(0,1fr)] @min-[40rem]/content:grid-rows-[minmax(0,1fr)]">
          <div className="flex items-center gap-2 @min-[40rem]/content:hidden">
            <CompactSelect
              selectedKey={selectedId || ''}
              onSelectionChange={select}
              items={[
                ...glossaries.map((item) => ({
                  id: item.id,
                  label: `${item.name}${item.enabled ? '' : ' · 已停用'}`,
                })),
                ...(draft && !glossaries.some((item) => item.id === draft.id)
                  ? [{ id: draft.id, label: `${draft.name || '新术语库'} · 未保存` }]
                  : []),
              ]}
              aria-label="选择术语库"
              placeholder={glossaries.length ? '选择术语库' : '暂无术语库'}
              className="min-w-0 flex-1"
              density="compact"
            />
            <Button
              size="sm"
              variant="primary"
              type="button"
              onPress={create}
              isDisabled={busy}
              aria-label="新建术语库"
            >
              新建
            </Button>
          </div>
          <WorkspaceCard className="hidden min-h-0 overflow-hidden @min-[40rem]/content:flex @min-[40rem]/content:flex-col">
            <div className="shrink-0 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-ink">术语库</h2>
                  <p className="text-xs text-ink-muted">把常用译法集中管理。</p>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  type="button"
                  onPress={create}
                  isDisabled={busy}
                >
                  新建
                </Button>
              </div>
              <TextField value={query} onChange={setQuery}>
                <Input
                  aria-label="搜索术语库"
                  placeholder="搜索术语库"
                  className="h-9 w-full rounded-lg border px-3 text-xs"
                />
              </TextField>
            </div>
            <AppScrollArea className="min-h-0 flex-1 space-y-1 overflow-y-auto pt-3" role="list">
              {filtered.map((item) => (
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-pressed={item.id === selectedId}
                    onClick={() => select(item.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        select(item.id);
                      }
                    }}
                    className={`w-full rounded-lg p-2 text-left ${item.id === selectedId ? 'bg-accent-soft' : 'hover:bg-subtle '}`}
                  >
                    <span className="block text-xs font-medium text-ink">{item.name}</span>
                    <span className="mt-1 block text-[11px] text-ink-muted">
                      {item.entries.length} 个词条 · {item.enabled ? '启用' : '停用'}
                    </span>
                  </button>
                </div>
              ))}
              {!filtered.length ? (
                <p className="py-6 text-center text-xs text-ink-muted">没有术语库。可新建。</p>
              ) : null}
            </AppScrollArea>
          </WorkspaceCard>
          <WorkspaceCard
            className={`@container/detail min-w-0 min-h-0 ${editing ? 'overflow-clip !p-0' : 'overflow-y-auto'}`}
          >
            {draft ? (
              editing ? (
                <GlossaryEditor
                  dirty={dirty}
                  draft={draft}
                  onChange={onChange}
                  onSave={commitAndView}
                  onCancel={() => {
                    onCancel();
                    setEditingId(null);
                  }}
                  onDelete={() => onDelete(draft.id)}
                  busy={busy}
                />
              ) : (
                <GlossaryViewer
                  draft={draft}
                  onEdit={() => setEditingId(draft.id)}
                  isDefault={scene.defaultGlossaryIds.includes(draft.id)}
                  onToggleDefault={() =>
                    onScene({
                      ...scene,
                      defaultGlossaryIds: scene.defaultGlossaryIds.includes(draft.id)
                        ? scene.defaultGlossaryIds.filter((id) => id !== draft.id)
                        : [...scene.defaultGlossaryIds, draft.id],
                    })
                  }
                  busy={busy}
                />
              )
            ) : (
              <EmptyState title="还没有术语库" action="新建术语库" onAction={create} />
            )}
          </WorkspaceCard>
        </div>
      </fieldset>
    </div>
  );
}

function GlossaryViewer({
  draft,
  onEdit,
  isDefault,
  onToggleDefault,
  busy,
}: {
  draft: Glossary;
  onEdit: () => void;
  isDefault: boolean;
  onToggleDefault: () => void | Promise<void>;
  busy: boolean;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">{draft.name || '未命名术语库'}</h2>
          <p className="mt-1 text-xs text-ink-muted">
            {draft.entries.length} 个词条 · {draft.enabled ? '已启用' : '已停用'}
          </p>
        </div>
        <Button size="sm" variant="primary" type="button" onPress={onEdit} isDisabled={busy}>
          编辑术语库
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline p-3">
        <div>
          <p className="text-xs font-semibold text-ink">默认翻译术语库</p>
          <p className="mt-1 text-[11px] text-ink-muted">用于之后的新翻译，不影响当前已发请求。</p>
          {!draft.enabled ? (
            <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              请先编辑并启用此术语库。
            </p>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          onPress={onToggleDefault}
          isDisabled={busy || !draft.enabled}
        >
          {isDefault ? '取消默认翻译' : '用于默认翻译'}
        </Button>
      </div>
      <div className="space-y-2 rounded-lg border border-hairline p-2">
        {draft.entries.slice(0, 12).map((entry) => (
          <article key={entry.id} className="rounded-md border border-hairline p-3 text-xs">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <p className="text-[11px] text-ink-muted">原词</p>
                <p className="mt-1 break-words text-ink">{entry.source || '—'}</p>
              </div>
              <div className="min-w-0">
                <p className="text-[11px] text-ink-muted">译词</p>
                <p className="mt-1 break-words text-ink">{entry.target || '—'}</p>
              </div>
              <div className="min-w-0">
                <p className="text-[11px] text-ink-muted">语言方向</p>
                <p className="mt-1 break-words text-ink-secondary">
                  {entry.sourceLang || '*'} → {entry.targetLang || '*'}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-[11px] text-ink-muted">备注摘要</p>
                <p className="mt-1 break-words text-ink-secondary">{entry.note || '—'}</p>
              </div>
            </div>
          </article>
        ))}
        {draft.entries.length > 12 ? (
          <p className="border-t border-hairline px-3 py-2 text-[11px] text-ink-muted">
            仅预览前 12 条，编辑后可查看全部。
          </p>
        ) : null}
        {!draft.entries.length ? (
          <p className="p-5 text-center text-xs text-ink-muted">还没有词条。</p>
        ) : null}
      </div>
    </div>
  );
}

function GlossaryEditor({
  draft,
  onChange,
  onSave,
  onCancel,
  onDelete,
  busy,
  dirty,
}: {
  draft: Glossary;
  onChange: (next: Glossary) => void;
  onSave: () => SaveResult;
  onCancel: () => void;
  onDelete: () => void;
  busy: boolean;
  dirty: boolean;
}) {
  const patch = (next: Partial<Glossary>) =>
    onChange({ ...draft, ...next, version: draft.version + 1 });
  const patchEntry = (index: number, next: Partial<GlossaryEntry>) =>
    onChange({
      ...draft,
      version: draft.version + 1,
      entries: draft.entries.map((entry, i) => (i === index ? { ...entry, ...next } : entry)),
    });
  return (
    <div
      className={`flex h-full min-h-0 flex-col ${busy ? 'pointer-events-none opacity-70' : ''}`}
      aria-busy={busy}
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">{draft.name || '未命名术语库'}</h2>
            <p className="mt-1 text-xs text-ink-muted">{draft.entries.length} 个词条</p>
          </div>
          <CompactSwitch
            isSelected={draft.enabled}
            onChange={(enabled) => patch({ enabled })}
            layout="inline"
          >
            启用
          </CompactSwitch>
        </div>
        <TextField value={draft.name} onChange={(name) => patch({ name })}>
          <Label className="text-xs font-semibold">术语库名称</Label>
          <Input aria-label="术语库名称" className="h-9 w-full rounded-lg border px-3 text-xs" />
        </TextField>
        <div className="overflow-hidden rounded-lg border border-hairline">
          <div className="w-full min-w-0">
            {draft.entries.map((entry, index) => (
              <div
                key={entry.id}
                className="grid grid-cols-1 gap-3 border-b border-hairline p-3 last:border-b-0 @min-[26rem]/detail:grid-cols-2"
              >
                <TextField
                  value={entry.source}
                  onChange={(source) => patchEntry(index, { source })}
                >
                  <Label className="text-[11px] text-ink-muted">原文</Label>
                  <Input
                    aria-label={`原文-${index + 1}`}
                    className="h-8 rounded-lg border px-2 text-xs"
                  />
                </TextField>
                <TextField
                  value={entry.target}
                  onChange={(target) => patchEntry(index, { target })}
                >
                  <Label className="text-[11px] text-ink-muted">译文</Label>
                  <Input
                    aria-label={`译文-${index + 1}`}
                    className="h-8 rounded-lg border px-2 text-xs"
                  />
                </TextField>
                <TextField
                  value={entry.sourceLang}
                  onChange={(sourceLang) => patchEntry(index, { sourceLang })}
                >
                  <Label className="text-[11px] text-ink-muted">来源语言</Label>
                  <Input
                    aria-label={`来源语言-${index + 1}`}
                    placeholder="来源语言，如 en"
                    className="h-8 rounded-lg border px-2 text-xs"
                  />
                </TextField>
                <TextField
                  value={entry.targetLang}
                  onChange={(targetLang) => patchEntry(index, { targetLang })}
                >
                  <Label className="text-[11px] text-ink-muted">目标语言</Label>
                  <Input
                    aria-label={`目标语言-${index + 1}`}
                    placeholder="目标语言，如 zh-CN"
                    className="h-8 rounded-lg border px-2 text-xs"
                  />
                </TextField>
                <TextField
                  value={entry.note}
                  onChange={(note) => patchEntry(index, { note })}
                  className="@min-[26rem]/detail:col-span-2"
                >
                  <Label className="text-[11px] text-ink-muted">备注</Label>
                  <Input
                    aria-label={`备注-${index + 1}`}
                    placeholder="备注（可选）"
                    className="h-8 w-full rounded-lg border px-2 text-xs"
                  />
                </TextField>
                <Button
                  size="sm"
                  className="justify-self-start text-xs"
                  variant="ghost"
                  type="button"
                  onPress={() =>
                    onChange({
                      ...draft,
                      version: draft.version + 1,
                      entries: draft.entries.filter((_, i) => i !== index),
                    })
                  }
                >
                  删除词条
                </Button>
              </div>
            ))}
            {!draft.entries.length ? (
              <p className="p-5 text-center text-xs text-ink-muted">
                还没有词条，点击“添加词条”开始。
              </p>
            ) : null}
          </div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          onPress={() =>
            onChange({
              ...draft,
              version: draft.version + 1,
              entries: [
                ...draft.entries,
                {
                  id: `entry-${Date.now()}`,
                  source: '',
                  target: '',
                  sourceLang: 'en',
                  targetLang: 'zh-CN',
                  enabled: true,
                  note: '',
                },
              ],
            })
          }
        >
          添加词条
        </Button>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 [&_.button]:text-xs border-t border-hairline bg-surface p-4 pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            type="button"
            isDisabled={busy || !dirty}
            onPress={onSave}
          >
            保存术语库
          </Button>
          <Button size="sm" variant="ghost" type="button" onPress={onCancel}>
            取消
          </Button>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" type="button" onPress={onDelete}>
            删除术语库
          </Button>
        </div>
      </div>
    </div>
  );
}

function EmptyState({
  title,
  action,
  onAction,
}: {
  title: string;
  action: string;
  onAction: () => void;
}) {
  return (
    <div className="flex min-h-56 flex-col items-center justify-center gap-2 text-center">
      <p className="text-sm font-medium text-ink-secondary">{title}</p>
      <Button size="sm" variant="primary" type="button" onPress={onAction}>
        {action}
      </Button>
    </div>
  );
}
