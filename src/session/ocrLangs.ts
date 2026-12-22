/** 本机 OCR 语言包标识与 BCP-47 标签。 */

export const LOCAL_OCR_PACKS: Record<string, { vision: string[]; label: string }> = {
  'zh-en': { vision: ['zh-Hans', 'en-US'], label: '中英混合' },
  en: { vision: ['en-US'], label: '仅英文' },
  ja: { vision: ['ja-JP'], label: '仅日文' },
  ko: { vision: ['ko-KR'], label: '仅韩文' },
  'zh-hant': { vision: ['zh-Hant'], label: '繁体中文' },
};

export function visionLangsForPack(packId: string | undefined): string[] {
  return LOCAL_OCR_PACKS[packId ?? '']?.vision ?? ['zh-Hans', 'en-US'];
}

export function isLocalOcrPackKnown(packId: string | undefined): boolean {
  return Boolean(packId && LOCAL_OCR_PACKS[packId]);
}

/** 规范化语言家族，支持 BCP-47 标签与 Tesseract 模型 ID（chi_sim/chi_tra/eng/jpn/kor）。 */
export function normalizeLanguageFamily(tag: string): string | null {
  const trimmed = tag.trim().toLowerCase();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/_/g, '-');

  // 简体中文
  if (
    normalized === 'chi-sim' ||
    normalized === 'zh-hans' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-sg' ||
    normalized.startsWith('zh-hans-')
  ) {
    return 'zh-Hans';
  }

  // 繁体中文
  if (
    normalized === 'chi-tra' ||
    normalized === 'zh-hant' ||
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized.startsWith('zh-hant-')
  ) {
    return 'zh-Hant';
  }

  // 英文
  if (
    normalized === 'eng' ||
    normalized === 'en' ||
    normalized === 'english' ||
    normalized.startsWith('en-')
  ) {
    return 'en';
  }

  // 日文
  if (
    normalized === 'jpn' ||
    normalized === 'ja' ||
    normalized === 'japanese' ||
    normalized.startsWith('ja-')
  ) {
    return 'ja';
  }

  // 韩文
  if (
    normalized === 'kor' ||
    normalized === 'ko' ||
    normalized === 'korean' ||
    normalized.startsWith('ko-')
  ) {
    return 'ko';
  }

  return null;
}

/** 语言匹配：判断所需语言标签是否由已安装的语言或模型覆盖。 */
export function langTagMatches(needed: string, installed: string): boolean {
  if (needed === installed) return true;
  if (needed.toLowerCase() === installed.toLowerCase()) return true;

  const neededFamily = normalizeLanguageFamily(needed);
  const installedFamily = normalizeLanguageFamily(installed);

  if (neededFamily && installedFamily) {
    return neededFamily === installedFamily;
  }

  // 针对未被家族显式覆盖的泛型标签，回退到基础 BCP-47 前缀匹配（简繁中文严格区分）
  const neededBase = needed.split('-')[0]?.toLowerCase() ?? '';
  const installedBase = installed.split('-')[0]?.toLowerCase() ?? '';
  if (neededBase === 'zh' || installedBase === 'zh') {
    return false;
  }
  return (
    neededBase === installedBase &&
    (installed === installedBase ||
      needed === neededBase ||
      needed.toLowerCase().startsWith(`${installed.toLowerCase()}-`) ||
      installed.toLowerCase().startsWith(`${needed.toLowerCase()}-`))
  );
}

export function isLocalOcrPackAvailable(
  packId: string | undefined,
  supported: string[] | undefined,
): boolean {
  if (!isLocalOcrPackKnown(packId)) return false;
  const needed = visionLangsForPack(packId);
  if (!supported || supported.length === 0) {
    return false;
  }
  return needed.every((tag) => supported.some((item) => langTagMatches(tag, item)));
}

export const LOCAL_VISION_PACKS: Record<string, string[]> = Object.fromEntries(
  Object.entries(LOCAL_OCR_PACKS).map(([id, pack]) => [id, pack.vision]),
);

export function packAvailableOnEngine(
  packId: string,
  supported: string[] | undefined,
  instanceType: string | undefined,
): boolean {
  if (
    instanceType === 'tencent-cloud' ||
    instanceType === 'baidu-ocr' ||
    instanceType === 'openai-vision' ||
    instanceType === 'custom-http'
  ) {
    return true;
  }
  return isLocalOcrPackAvailable(packId, supported);
}
