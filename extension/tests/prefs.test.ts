// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { autoStartFor, composeOverrides, normalizePrefs } from '../src/background/prefs';
import { triggerSource } from '../src/content/input-box';
import { cueChunks, cuePlain, linesAt } from '../src/content/subtitles';
import {
  DEFAULT_DEEPLX_ENDPOINT,
  applyProtocolChange,
  providerFromJson,
  serializeProviderDraft,
} from '../src/options/types';
import { DEFAULT_PREFS, type BrowserPrefs, type SiteRule } from '../src/shared/messages';

const rule: SiteRule = {
  host: 'example.com',
  autoTranslate: true,
  paused: false,
  scope: 'main',
  displayMode: 'translation',
  sourceLang: 'en',
  targetLang: 'zh-CN',
  instanceId: 'site-model',
  expertId: 'site-expert',
  glossaryIds: ['site-glossary'],
};

function prefs(patch: Partial<BrowserPrefs> = {}): BrowserPrefs {
  return { ...DEFAULT_PREFS, siteRules: [rule], ...patch };
}

describe('site and scene override order', () => {
  it('keeps explicit fields and fills the rest from the site rule before the scene', () => {
    const next = composeOverrides(
      prefs({
        pageScene: { ...DEFAULT_PREFS.pageScene, instanceId: 'scene-model', targetLang: 'ja' },
      }),
      'example.com',
      'page',
      { sourceLang: 'fr', glossaryIds: [] },
    );
    expect(next.sourceLang).toBe('fr');
    expect(next.glossaryIds).toEqual([]);
    expect(next.instanceId).toBe('site-model');
    expect(next.targetLang).toBe('zh-CN');
  });

  it('starts from a site rule or the global switch, and stops when the site is paused', () => {
    const bySite = autoStartFor(prefs(), 'example.com', true, true);
    expect(bySite).toMatchObject({ start: true, scope: 'main', displayMode: 'translation' });
    const none = autoStartFor(
      prefs({ siteRules: [], autoTranslate: false }),
      'example.com',
      true,
      true,
    );
    expect(none.start).toBe(false);
    const byGlobal = autoStartFor(
      prefs({ siteRules: [], autoTranslate: true }),
      'example.com',
      true,
      true,
    );
    expect(byGlobal.start).toBe(true);
    const paused = autoStartFor(
      prefs({ siteRules: [{ ...rule, paused: true }] }),
      'example.com',
      true,
      true,
    );
    expect(paused.start).toBe(false);
  });
});

describe('DeepLX provider settings', () => {
  it('uses the local POST endpoint by default and keeps the optional token unset', () => {
    const draft = providerFromJson({
      id: 'deeplx-local',
      type: 'deeplx',
      name: '本地 DeepLX',
      secretFields: { apiKey: false },
    });

    expect(draft.endpoint).toBe('');
    const result = serializeProviderDraft(draft);
    expect(result.error).toBeUndefined();
    expect(result.value.endpoint).toBe(DEFAULT_DEEPLX_ENDPOINT);
    expect(result.value.apiKey).toBeUndefined();
    expect(result.secretOperations.apiKey).toBe('keep');
  });

  it('writes a token only through the set secret operation', () => {
    const draft = providerFromJson({
      id: 'deeplx-token',
      type: 'deeplx',
      name: '带令牌的 DeepLX',
      endpoint: 'https://translate.example.test/translate',
      secretFields: { apiKey: false },
    });
    draft.secrets.apiKey!.operation = 'set';
    draft.secrets.apiKey!.newValue = 'token-value';

    const result = serializeProviderDraft(draft);
    expect(result.error).toBeUndefined();
    expect(result.value.endpoint).toBe('https://translate.example.test/translate');
    expect(result.value.apiKey).toBe('token-value');
    expect(result.secretOperations.apiKey).toBe('set');
  });

  it('rejects remote plaintext endpoints and embedded credentials', () => {
    const loopbackRange = providerFromJson({
      type: 'deeplx',
      name: '回环地址',
      endpoint: 'http://127.0.0.2:1188/translate',
    });
    expect(serializeProviderDraft(loopbackRange).error).toBeUndefined();

    const remoteHttp = providerFromJson({
      type: 'deeplx',
      name: '远程 HTTP',
      endpoint: 'http://translate.example.test/translate',
    });
    expect(serializeProviderDraft(remoteHttp).error).toContain('HTTP');

    const credentials = providerFromJson({
      type: 'deeplx',
      name: '带凭据 URL',
      endpoint: 'https://user:password@translate.example.test/translate',
    });
    expect(serializeProviderDraft(credentials).error).toContain('用户名或密码');
  });
});

describe('behavior defaults and privacy mask normalization', () => {
  it('turns hover and input on when older preferences omit them', () => {
    const next = normalizePrefs({ ...DEFAULT_PREFS, behavior: { minChars: 4 } });
    expect(next.behavior.hoverKey).toBe('alt');
    expect(next.behavior.inputEnabled).toBe(true);
    expect(next.behavior.inputTrigger).toBe('space');
    expect(next.behavior.inputRepeats).toBe(3);
    expect(next.behavior.hoverDelay).toBe(380);
    expect(next.behavior.hoverToggle).toBe(true);
    expect(next.behavior.subtitleEnabled).toBe(true);
    expect(next.behavior.subtitleAuto).toBe(false);
    expect(next.behavior.subtitleShortcut).toBe(true);
    expect(next.behavior.subtitleMode).toBe('bilingual');
    expect(triggerSource('雾还贴在岸边。  ', 'space', 3)).toBe('雾还贴在岸边。');
    const cues = [
      { start: 0, end: 1.2, text: cuePlain('The <i>fog</i> still held the shore.') },
      { start: 1.2, end: 3, text: 'The fishing boats put their lights out.' },
    ];
    expect(linesAt(cues, 0.4).map((cue) => cue.text)).toEqual(['The fog still held the shore.']);
    expect(
      cueChunks(
        cues.map((cue) => cue.text),
        1,
      ),
    ).toHaveLength(2);
    expect(next.behavior.minChars).toBe(4);
  });

  it('defaults privacyMask to false and retains true when configured', () => {
    expect(normalizePrefs(DEFAULT_PREFS).behavior.privacyMask).toBe(false);
    expect(
      normalizePrefs({
        ...DEFAULT_PREFS,
        behavior: { ...DEFAULT_PREFS.behavior, privacyMask: true },
      }).behavior.privacyMask,
    ).toBe(true);
  });
});

describe('provider protocol defaults', () => {
  it('prefills official OpenAI baseUrl for new drafts', () => {
    const draft = providerFromJson();
    expect(draft.type).toBe('openai');
    expect(draft.baseUrl).toBe('https://api.openai.com/v1');
  });

  it('syncs official URLs and defaults when switching protocols', () => {
    const initial = providerFromJson();

    const gemini = applyProtocolChange(initial, 'gemini');
    expect(gemini.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');

    const claude = applyProtocolChange(gemini, 'claude');
    expect(claude.baseUrl).toBe('https://api.anthropic.com');

    const responses = applyProtocolChange(claude, 'openai-responses');
    expect(responses.baseUrl).toBe('https://api.openai.com/v1');

    const qwen = applyProtocolChange(responses, 'qwen-mt');
    expect(qwen.baseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');

    const hunyuan = applyProtocolChange(qwen, 'hunyuan-mt');
    expect(hunyuan.baseUrl).toBe('https://api.hunyuan.cloud.tencent.com/v1');

    const azure = applyProtocolChange(hunyuan, 'azure-openai');
    expect(azure.baseUrl).toBe('');
    expect(azure.apiVersion).toBe('2024-10-21');

    const ollama = applyProtocolChange(azure, 'ollama');
    expect(ollama.endpoint).toBe('http://127.0.0.1:11434');

    const deeplx = applyProtocolChange(ollama, 'deeplx');
    expect(deeplx.endpoint).toBe(DEFAULT_DEEPLX_ENDPOINT);
    expect(deeplx.secrets.apiKey).toEqual({ configured: false, operation: 'clear', newValue: '' });
  });
});
