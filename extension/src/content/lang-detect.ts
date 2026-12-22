const TRAD_CHARS = new Set(
  '這為說國會時發經體點學機進關開對實當過問長從與應變讓無產動見現給樣還義號際書電處數來後裏裡麼點萬專業東兩嚴個臨舉樂習鄉買亂爭於虧雲亞親億僅侖倉儀們價眾優夥傘偉傳傷倫偽佇餘佛作傭佩佳例供依俠侶僥偵側僑儈儕儂盡繁體語譯',
);

const SIMP_CHARS = new Set(
  '这为说国会时发经体点学机进关开对实当过问长从与应变让无产动见现给样还义号际书电处数来后里么万专业东两严个临举乐习乡买乱争于亏云亚亲亿仅仑仓仪们价众优伙伞伟传伤伦伪余佛作佣佩佳例供依侠侣侥侦侧侨侩侪侬尽繁体语译',
);

const STOPWORDS: Record<string, Set<string>> = {
  en: new Set([
    'the',
    'and',
    'that',
    'have',
    'for',
    'not',
    'with',
    'you',
    'this',
    'but',
    'his',
    'from',
    'they',
    'she',
    'which',
    'would',
    'there',
    'their',
    'what',
    'about',
    'when',
    'will',
    'are',
    'was',
    'is',
  ]),
  fr: new Set([
    'le',
    'la',
    'les',
    'des',
    'une',
    'est',
    'dans',
    'pour',
    'pas',
    'que',
    'qui',
    'avec',
    'sur',
    'ce',
    'cette',
    'ceci',
    'sont',
    'nous',
    'vous',
    'mais',
    'aux',
    'comme',
    'plus',
    'tout',
    'être',
  ]),
  de: new Set([
    'der',
    'die',
    'das',
    'und',
    'ist',
    'ein',
    'eine',
    'nicht',
    'mit',
    'auf',
    'für',
    'von',
    'den',
    'dem',
    'des',
    'sich',
    'auch',
    'als',
    'werden',
    'sind',
    'aus',
    'nach',
    'bei',
    'wie',
    'oder',
  ]),
  es: new Set([
    'el',
    'los',
    'las',
    'una',
    'con',
    'por',
    'para',
    'como',
    'pero',
    'más',
    'este',
    'esta',
    'esto',
    'son',
    'del',
    'que',
    'sus',
    'entre',
    'sobre',
    'desde',
    'también',
    'muy',
    'puede',
    'todos',
    'tiene',
  ]),
  pt: new Set([
    'não',
    'uma',
    'com',
    'para',
    'por',
    'mais',
    'como',
    'mas',
    'dos',
    'das',
    'nos',
    'nas',
    'isso',
    'isto',
    'esta',
    'este',
    'são',
    'muito',
    'também',
    'entre',
    'sobre',
    'quando',
    'pode',
    'seus',
    'suas',
  ]),
  it: new Set([
    'il',
    'gli',
    'che',
    'non',
    'per',
    'una',
    'sono',
    'con',
    'come',
    'questo',
    'questa',
    'questi',
    'anche',
    'più',
    'della',
    'delle',
    'degli',
    'nel',
    'nella',
    'tutto',
    'tutti',
    'molto',
    'dalla',
    'essere',
    'hanno',
  ]),
  nl: new Set([
    'het',
    'een',
    'van',
    'met',
    'voor',
    'zijn',
    'niet',
    'maar',
    'dat',
    'ook',
    'aan',
    'werd',
    'naar',
    'door',
    'heeft',
    'deze',
    'dit',
    'worden',
    'bij',
    'uit',
    'als',
    'nog',
    'wel',
    'omdat',
    'meer',
  ]),
  vi: new Set([
    'của',
    'và',
    'là',
    'trong',
    'cho',
    'không',
    'được',
    'với',
    'những',
    'các',
    'này',
    'một',
    'có',
    'từ',
    'khi',
    'đã',
    'người',
    'về',
    'như',
    'tại',
    'nhiều',
    'hơn',
    'đến',
    'cũng',
    'nếu',
  ]),
  tr: new Set([
    'bir',
    've',
    'bu',
    'için',
    'ile',
    'olan',
    'gibi',
    'daha',
    'çok',
    'ama',
    'ancak',
    'olarak',
    'var',
    'yok',
    'ben',
    'sen',
    'biz',
    'siz',
    'onlar',
    'değil',
    'kadar',
    'sonra',
    'önce',
    'nasıl',
    'neden',
  ]),
  pl: new Set([
    'nie',
    'jest',
    'się',
    'jak',
    'ale',
    'czy',
    'dla',
    'przez',
    'oraz',
    'jako',
    'może',
    'bardzo',
    'tylko',
    'tego',
    'który',
    'która',
    'które',
    'wszystko',
    'będzie',
    'gdzie',
    'kiedy',
    'już',
    'jeszcze',
    'tutaj',
    'przed',
  ]),
};

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

function detectHanVariant(text: string): 'zh-CN' | 'zh-TW' {
  let trad = 0;
  let simp = 0;
  for (const ch of text) {
    if (TRAD_CHARS.has(ch) && !SIMP_CHARS.has(ch)) trad += 1;
    else if (SIMP_CHARS.has(ch) && !TRAD_CHARS.has(ch)) simp += 1;
  }
  return trad > simp && trad >= 1 ? 'zh-TW' : 'zh-CN';
}

function detectLatinLanguage(text: string): string {
  const scores = {
    en: 0,
    fr: 0,
    de: 0,
    es: 0,
    pt: 0,
    it: 0,
    nl: 0,
    vi: 0,
    tr: 0,
    pl: 0,
  };

  scores.vi += countMatches(text, /[ơưđăạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹ]/giu) * 3;
  scores.de += countMatches(text, /ß/g) * 4 + countMatches(text, /[äöü]/giu) * 1.5;
  scores.fr += countMatches(text, /[çœèêàùîûô]/giu) * 1.5;
  scores.es += countMatches(text, /[ñ¿¡]/giu) * 3 + countMatches(text, /[áéíóú]/giu) * 0.5;
  scores.pt += countMatches(text, /[ãõ]/giu) * 3 + countMatches(text, /ç/giu) * 1;
  scores.it += countMatches(text, /[àèéìòù]/giu) * 1;
  scores.tr += countMatches(text, /[ğşıİ]/gu) * 3;
  scores.pl += countMatches(text, /[łąęśźżćń]/giu) * 2.5;

  const words = text.toLowerCase().match(/[\p{Script=Latin}]+/gu) ?? [];
  for (const word of words) {
    for (const [lang, dict] of Object.entries(STOPWORDS)) {
      if (dict.has(word)) {
        const key = lang as keyof typeof scores;
        scores[key] += 2;
      }
    }
  }

  let bestLang = 'en';
  let bestScore = 0;
  let tied = false;
  for (const [lang, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
      tied = false;
    } else if (score === bestScore && score > 0) {
      tied = true;
    }
  }
  if (bestScore < 2 || tied) return 'en';
  return bestLang;
}

/** 基于字形区间与拉丁停用词特征的离线轻量语种识别。 */
export function detectLanguage(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  const compact = text.replace(/\s+/g, '');
  const total = [...compact].length || 1;

  if (countMatches(compact, /\p{Script=Hiragana}|\p{Script=Katakana}/gu) / total > 0.05)
    return 'ja';
  if (countMatches(compact, /\p{Script=Hangul}/gu) / total > 0.15) return 'ko';
  if (countMatches(compact, /\p{Script=Han}/gu) / total > 0.25) return detectHanVariant(compact);
  if (countMatches(compact, /\p{Script=Cyrillic}/gu) / total > 0.25) return 'ru';
  if (countMatches(compact, /\p{Script=Arabic}/gu) / total > 0.25) return 'ar';
  if (countMatches(compact, /\p{Script=Thai}/gu) / total > 0.25) return 'th';
  if (countMatches(compact, /\p{Script=Devanagari}/gu) / total > 0.25) return 'hi';
  if (countMatches(compact, /\p{Script=Greek}/gu) / total > 0.25) return 'el';
  if (countMatches(compact, /\p{Script=Hebrew}/gu) / total > 0.25) return 'he';
  if (countMatches(compact, /\p{Script=Latin}/gu) / total >= 0.45) {
    return detectLatinLanguage(text);
  }
  return '';
}
