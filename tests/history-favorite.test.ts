// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  isItemStarred,
  toggleFavoriteRecord,
  filterRetainedOnClear,
} from '../src/session/importOcr';
import type { HistoryItem } from '../src/types/ui';

describe('history-favorite pure functions', () => {
  const existingStarredItem: HistoryItem = {
    id: 'hist-1',
    timestamp: '2026-10-26T10:00:00Z',
    sourceText: 'Hello world',
    targetText: '你好，世界',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    provider: 'OpenAI 翻译',
    isStarred: true,
  };

  const existingUnstarredItem: HistoryItem = {
    id: 'hist-2',
    timestamp: '2026-10-26T10:05:00Z',
    sourceText: 'Good morning',
    targetText: '早上好',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    provider: 'DeepL 翻译',
    isStarred: false,
  };

  describe('isItemStarred', () => {
    it('当列表中存在完全匹配且 isStarred 为 true 的条目时返回 true', () => {
      const list = [existingStarredItem, existingUnstarredItem];
      const starred = isItemStarred(list, {
        sourceText: 'Hello world',
        targetText: '你好，世界',
        provider: 'OpenAI 翻译',
      });
      expect(starred).toBe(true);
    });

    it('当条目匹配但 isStarred 为 false 时返回 false', () => {
      const list = [existingStarredItem, existingUnstarredItem];
      const starred = isItemStarred(list, {
        sourceText: 'Good morning',
        targetText: '早上好',
        provider: 'DeepL 翻译',
      });
      expect(starred).toBe(false);
    });

    it('当条目未在历史列表中时返回 false', () => {
      const list = [existingStarredItem];
      const starred = isItemStarred(list, {
        sourceText: 'Unrecorded sentence',
        targetText: '未记录的句子',
      });
      expect(starred).toBe(false);
    });

    it('忽略原文与译文首尾空白字符匹配', () => {
      const list = [existingStarredItem];
      const starred = isItemStarred(list, {
        sourceText: '  Hello world \n',
        targetText: ' 你好，世界 ',
      });
      expect(starred).toBe(true);
    });
  });

  describe('toggleFavoriteRecord - 自动历史关闭场景 (historyPrefs.enabled === false)', () => {
    it('当前译文未自动存入历史时，手动点击收藏仍写入该条且 isStarred 为 true', () => {
      // historyPrefs.enabled 为 false 时，初始 historyList 为空或不含当前新译文
      const historyList: HistoryItem[] = [];

      const result = toggleFavoriteRecord({
        historyList,
        sourceText: 'Autonomous coding agents',
        targetText: '自主编程智能体',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: '本地 Native 翻译',
      });

      expect(result.action).toBe('starred');
      expect(result.itemToSave.isStarred).toBe(true);
      expect(result.itemToSave.sourceText).toBe('Autonomous coding agents');
      expect(result.itemToSave.targetText).toBe('自主编程智能体');
      expect(result.nextList).toHaveLength(1);
      expect(result.nextList[0]?.isStarred).toBe(true);
    });

    it('其他新翻译未点击收藏时不进入历史，已收藏的条目持久保留在列表中', () => {
      let historyList: HistoryItem[] = [];

      // 1. 翻译 A：用户点击收藏
      const starA = toggleFavoriteRecord({
        historyList,
        sourceText: 'Sentence A',
        targetText: '句子 A',
      });
      historyList = starA.nextList;
      expect(historyList).toHaveLength(1);

      // 2. 翻译 B：自动历史关闭，未收藏，不调用 toggleFavoriteRecord，historyList 保持仅有 A
      expect(historyList.map((i) => i.sourceText)).toEqual(['Sentence A']);

      // 3. 翻译 C：用户点击收藏
      const starC = toggleFavoriteRecord({
        historyList,
        sourceText: 'Sentence C',
        targetText: '句子 C',
      });
      historyList = starC.nextList;

      expect(historyList).toHaveLength(2);
      expect(historyList.every((i) => i.isStarred)).toBe(true);
    });
  });

  describe('toggleFavoriteRecord - 切换已存在记录的收藏状态', () => {
    it('对已存在但未收藏的记录调用，将其更新为 isStarred: true', () => {
      const list = [existingUnstarredItem];
      const res = toggleFavoriteRecord({
        historyList: list,
        sourceText: 'Good morning',
        targetText: '早上好',
        provider: 'DeepL 翻译',
      });

      expect(res.action).toBe('starred');
      expect(res.itemToSave.isStarred).toBe(true);
      expect(res.nextList[0]?.isStarred).toBe(true);
    });

    it('对已收藏的记录再次调用，将其取消收藏 (isStarred: false)', () => {
      const list = [existingStarredItem];
      const res = toggleFavoriteRecord({
        historyList: list,
        sourceText: 'Hello world',
        targetText: '你好，世界',
        provider: 'OpenAI 翻译',
      });

      expect(res.action).toBe('unstarred');
      expect(res.itemToSave.isStarred).toBe(false);
      expect(res.nextList[0]?.isStarred).toBe(false);
    });
  });

  describe('清空未收藏历史 (filterRetainedOnClear / clearUnstarred)', () => {
    it('清空未收藏历史后，已收藏的条目不得被删掉，未收藏的条目被清空', () => {
      const mixedList: HistoryItem[] = [
        existingStarredItem,
        existingUnstarredItem,
        {
          id: 'hist-3',
          timestamp: '2026-10-26T10:10:00Z',
          sourceText: 'Favorite phrase',
          targetText: '珍藏短语',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          provider: 'Claude',
          isStarred: true,
        },
      ];

      const retained = filterRetainedOnClear(mixedList);

      expect(retained).toHaveLength(2);
      expect(retained.map((i) => i.id)).toEqual(['hist-1', 'hist-3']);
      expect(retained.every((i) => i.isStarred)).toBe(true);
      expect(retained.some((i) => i.id === 'hist-2')).toBe(false);
    });

    it('在自动历史关闭时手动收藏的条目，在清空未收藏历史后依然被完整保留', () => {
      const manualFavoritedInDisabledMode: HistoryItem = {
        id: 'hist-manual-starred',
        timestamp: '2026-10-26T11:00:00Z',
        sourceText: 'Crucial quote',
        targetText: '重要引言',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: 'Baidu',
        isStarred: true,
      };

      const listWithOnlyStarred = [manualFavoritedInDisabledMode];
      const afterClear = filterRetainedOnClear(listWithOnlyStarred);

      expect(afterClear).toHaveLength(1);
      expect(afterClear[0]?.id).toBe('hist-manual-starred');
    });
  });

  describe('toggleFavoriteRecord - 稳定 recordId 与不可变字段传递', () => {
    it('当传入特定的 recordId 时，新创建的收藏项采用该稳定 ID', () => {
      const stableId = 'hist-session-99-inst-1-1';
      const result = toggleFavoriteRecord({
        historyList: [],
        sourceText: 'Immutable sentence',
        targetText: '不可变语句',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: 'OpenAI 翻译',
        recordId: stableId,
      });

      expect(result.itemToSave.id).toBe(stableId);
      expect(result.itemToSave.sourceLang).toBe('en');
      expect(result.itemToSave.targetLang).toBe('zh-CN');
    });

    it('当存在相同 recordId 的记录时，优先按 ID 匹配并切换星标状态', () => {
      const stableId = 'hist-session-100-inst-2-3';
      const initialItem: HistoryItem = {
        id: stableId,
        timestamp: '2026-10-26T12:00:00Z',
        sourceText: 'Versioned sentence',
        targetText: '带版本语句',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: 'DeepL 翻译',
        isStarred: true,
      };

      const result = toggleFavoriteRecord({
        historyList: [initialItem],
        sourceText: 'Versioned sentence',
        targetText: '带版本语句',
        recordId: stableId,
      });

      expect(result.action).toBe('unstarred');
      expect(result.itemToSave.isStarred).toBe(false);
      expect(result.itemToSave.id).toBe(stableId);
    });
  });
});
