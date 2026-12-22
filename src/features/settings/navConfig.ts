import {
  Boxes,
  Captions,
  FolderSync,
  History,
  Info,
  Keyboard,
  Network,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { ScreenId } from '../../types/ui';

export type AtelierSettingsPageId =
  | 'services'
  | 'experts'
  | 'subtitles'
  | 'history'
  | 'preferences'
  | 'shortcuts'
  | 'interconnect'
  | 'data-perms'
  | 'about';

export interface SettingsNavSpec {
  id: AtelierSettingsPageId;
  label: string;
  targetScreen: ScreenId;
  icon: typeof Boxes;
  groupId: 'core' | 'assets' | 'system';
}

export const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  id: 'core' | 'assets' | 'system';
  title: string;
  items: SettingsNavSpec[];
}> = [
  {
    id: 'core',
    title: '核心能力',
    items: [
      {
        id: 'services',
        label: '服务总览',
        targetScreen: 'settings-services',
        icon: Boxes,
        groupId: 'core',
      },
      {
        id: 'experts',
        label: 'AI 专家与术语',
        targetScreen: 'settings-experts',
        icon: Sparkles,
        groupId: 'core',
      },
    ],
  },
  {
    id: 'assets',
    title: '资产工作台',
    items: [
      {
        id: 'subtitles',
        label: '字幕翻译',
        targetScreen: 'settings-subtitles',
        icon: Captions,
        groupId: 'assets',
      },
      {
        id: 'history',
        label: '历史与生词本',
        targetScreen: 'settings-history',
        icon: History,
        groupId: 'assets',
      },
    ],
  },
  {
    id: 'system',
    title: '偏好与系统',
    items: [
      {
        id: 'preferences',
        label: '常规与朗读',
        targetScreen: 'settings-preferences',
        icon: SlidersHorizontal,
        groupId: 'system',
      },
      {
        id: 'shortcuts',
        label: '快捷键',
        targetScreen: 'settings-shortcuts',
        icon: Keyboard,
        groupId: 'system',
      },
      {
        id: 'interconnect',
        label: '浏览器与接口',
        targetScreen: 'settings-api',
        icon: Network,
        groupId: 'system',
      },
      {
        id: 'data-perms',
        label: '数据与权限',
        targetScreen: 'settings-data',
        icon: FolderSync,
        groupId: 'system',
      },
      {
        id: 'about',
        label: '关于',
        targetScreen: 'settings-about',
        icon: Info,
        groupId: 'system',
      },
    ],
  },
];

export function resolveAtelierPageId(activeTab: string): AtelierSettingsPageId {
  switch (activeTab) {
    case 'services':
      return 'services';
    case 'experts':
    case 'glossaries':
      return 'experts';
    case 'subtitles':
      return 'subtitles';
    case 'history':
      return 'history';
    case 'preferences':
    case 'ocr-preferences':
    case 'appearance':
      return 'preferences';
    case 'shortcuts':
      return 'shortcuts';
    case 'api':
    case 'network':
      return 'interconnect';
    case 'data':
    case 'perms':
      return 'data-perms';
    case 'about':
      return 'about';
    default:
      return 'services';
  }
}
