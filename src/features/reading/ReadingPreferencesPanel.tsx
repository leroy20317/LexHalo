import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import {
  Button,
  CompactSelect,
  CompactSwitch,
  FieldError,
  Input,
  Label,
  TextField,
} from '../../components/ui';
import type { CloudTtsPreferences, ReadingPreferences } from '../../types/reading';
import { isDesktopProduct } from '../../desktop/productShell';
import { useSpeech } from './useSpeech';
import {
  normalizeReadingPreferences,
  speechLanguage,
  isSpeechVoiceCompatible,
} from './speechPreferences';

const EMPTY_CLOUD_TTS: CloudTtsPreferences = {
  enabled: false,
  provider: 'azure-speech',
  region: '',
  voice: '',
};

export function ReadingPreferencesPanel({
  value,
  onChange,
}: {
  value?: ReadingPreferences;
  onChange: (value: ReadingPreferences) => void;
}) {
  const prefs = normalizeReadingPreferences(value);
  const desktop = isDesktopProduct();
  const speech = useSpeech({ autoLoadVoices: desktop, preferences: prefs });
  const [language, setLanguage] = useState('zh-CN');
  const languages = [
    ...new Set(['zh-CN', 'en-US', ...speech.voices.map((voice) => speechLanguage(voice.language))]),
  ].filter(Boolean);
  const names = new Intl.DisplayNames(['zh-CN'], { type: 'language' });
  const matching = speech.voices.filter((voice) =>
    isSpeechVoiceCompatible(voice.language, language),
  );
  const saved =
    prefs.voicesByLanguage[language] ??
    prefs.voicesByLanguage[new Intl.Locale(language).language] ??
    '';
  const unavailable = Boolean(saved && !matching.some((voice) => voice.id === saved));
  const cloudTts = prefs.cloudTts ?? EMPTY_CLOUD_TTS;
  const [showCloudKey, setShowCloudKey] = useState(false);
  const updateCloudTts = (patch: Partial<CloudTtsPreferences>) => {
    onChange({
      ...prefs,
      cloudTts: {
        ...cloudTts,
        provider: 'azure-speech',
        ...patch,
      },
    });
  };
  const samples: Record<string, string> = {
    zh: '你好，欢迎使用朗读。',
    en: 'Hello, welcome to reading.',
    ja: 'こんにちは。',
    ko: '안녕하세요.',
    fr: 'Bonjour.',
    de: 'Guten Tag.',
    es: 'Hola.',
    ru: 'Здравствуйте.',
  };
  return (
    <section id="reading-preferences" className="space-y-5">
      <p className="text-[13px] leading-6 text-ink-muted">
        {cloudTts.enabled
          ? '已启用 Azure Speech。朗读文本会发送到 Microsoft 语音服务，请确认可以上传。'
          : '朗读默认使用本机系统语音，文本不会上传。可选的 Azure Speech 云端朗读需单独开启。'}
        {!desktop ? ' 浏览器环境不支持选择或试听本机声音，请在桌面应用中使用。' : ''}
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <CompactSelect
          label="语言"
          aria-label="朗读语言"
          selectedKey={language}
          onSelectionChange={setLanguage}
          items={languages.map((id) => ({ id, label: names.of(id) ?? id }))}
        />
        <CompactSelect
          label="声音"
          aria-label="朗读声音"
          selectedKey={saved}
          onSelectionChange={(id) =>
            onChange({ ...prefs, voicesByLanguage: { ...prefs.voicesByLanguage, [language]: id } })
          }
          items={[
            { id: '', label: '自动匹配文本语言' },
            ...matching.map((voice) => ({
              id: voice.id,
              label: `${voice.name} · ${voice.language.replaceAll('_', '-')}`,
            })),
            ...(unavailable
              ? [{ id: saved, label: '已保存的声音不可用，请更换', isDisabled: true }]
              : []),
          ]}
          isDisabled={!desktop || speech.isLoadingVoices}
        />
      </div>
      <div className="space-y-2">
        <div className="text-[13px] text-ink-muted">语速 {prefs.rate}×</div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-ink-muted">0.5×</span>
          <input
            aria-label="朗读语速"
            type="range"
            min={0.5}
            max={2}
            step={0.25}
            value={prefs.rate}
            onChange={(event) => onChange({ ...prefs, rate: Number(event.target.value) })}
            className="h-1.5 min-w-0 flex-1 accent-accent"
          />
          <span className="text-xs text-ink-muted">2×</span>
          <Button size="sm" variant="secondary" onPress={() => onChange({ ...prefs, rate: 1 })}>
            恢复 1×
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={!desktop || speech.isLoadingVoices || Boolean(speech.voiceError)}
          onPress={() => {
            if (speech.isSpeaking) void speech.stop();
            else
              void speech
                .speak(
                  samples[new Intl.Locale(language).language] ?? 'LexHalo',
                  'word',
                  undefined,
                  language,
                )
                .catch(() => {});
          }}
        >
          {speech.isSpeaking ? '停止' : '试听'}
        </Button>
        <span role="status" className="text-xs text-ink-muted">
          {!desktop
            ? '请在桌面应用中试听；浏览器环境不播放声音。'
            : (speech.speechError ??
              speech.voiceError ??
              (unavailable
                ? '已保存的声音不可用，朗读时将重新匹配此语言。'
                : matching.length === 0 && !speech.isLoadingVoices
                  ? '系统尚未提供此语言的声音。'
                  : '点击试听按钮播放示例；设置立即保存。'))}
        </span>
      </div>
      <div className="space-y-3 border-t border-hairline pt-4">
        <CompactSwitch
          isSelected={cloudTts.enabled}
          onChange={(enabled) => updateCloudTts({ enabled })}
          aria-label="启用 Azure Speech 云端朗读"
        >
          启用 Azure Speech 云端朗读
        </CompactSwitch>
        {cloudTts.enabled ? (
          <div className="space-y-3">
            <p className="text-[11px] leading-relaxed text-ink-muted">
              使用 Azure Speech 进行云端朗读。
            </p>
            <TextField
              value={cloudTts.region}
              onChange={(region) => updateCloudTts({ region })}
              className="w-full gap-1.5"
            >
              <Label className="p-0 text-xs leading-5 font-semibold text-ink">区域</Label>
              <Input
                aria-label="Azure Speech 区域"
                placeholder="eastasia"
                className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
              />
              {!cloudTts.region.trim() ? (
                <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                  启用后需要填写区域，例如 eastasia
                </FieldError>
              ) : null}
            </TextField>
            <TextField
              type={showCloudKey ? 'text' : 'password'}
              value={cloudTts.apiKey ?? ''}
              onChange={(apiKey) => updateCloudTts({ apiKey })}
              className="w-full gap-1.5"
            >
              <Label className="p-0 text-xs leading-5 font-semibold text-ink">订阅密钥</Label>
              <div className="relative" data-secret-field="">
                <Input
                  aria-label="Azure Speech 订阅密钥"
                  placeholder="••••••••••••••••"
                  className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 pr-10 font-mono text-sm text-ink outline-none focus:border-accent"
                />
                <Button
                  type="button"
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  onPress={() => setShowCloudKey(!showCloudKey)}
                  data-secret-toggle=""
                  className="min-w-0 text-ink-muted hover:text-ink"
                  aria-label={showCloudKey ? '隐藏密钥' : '显示密钥'}
                >
                  {showCloudKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </Button>
              </div>
            </TextField>
            <TextField
              value={cloudTts.voice}
              onChange={(voice) => updateCloudTts({ voice })}
              className="w-full gap-1.5"
            >
              <Label className="p-0 text-xs leading-5 font-semibold text-ink">声音名称</Label>
              <Input
                aria-label="Azure Speech 声音名称"
                placeholder="zh-CN-XiaoxiaoNeural"
                className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
              />
            </TextField>
          </div>
        ) : null}
      </div>
    </section>
  );
}
