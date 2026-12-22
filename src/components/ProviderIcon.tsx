import React from 'react';
import {
  OpenAI,
  DeepSeek,
  DeepL,
  Baidu,
  Qwen,
  OpenRouter,
  TencentCloud,
  Ollama,
  Azure,
  Google,
  Microsoft,
  Bilibili,
  AlibabaCloud,
  Volcengine,
} from '@lobehub/icons';
import { Cpu, HardDrive, Server } from 'lucide-react';

export interface ProviderIconProps {
  providerType?: string;
  presetId?: string;
  name?: string;
  size?: number;
  className?: string;
  title?: string;
  ariaLabel?: string;
}

/**
 * 服务商图标统一渲染组件 (D03-F18 Section 2.7)
 * 基于 @lobehub/icons 提供官方品牌图标，支持通用 fallback 与浅深色适配。
 */
export const ProviderIcon: React.FC<ProviderIconProps> = ({
  providerType,
  presetId,
  name = '',
  size = 20,
  className = '',
  title,
  ariaLabel,
}) => {
  const normPreset = (presetId || '').toLowerCase();
  const normType = (providerType || '').toLowerCase();
  const normName = name.toLowerCase();

  const iconTitle = title || ariaLabel || name || providerType || 'Provider';
  const a11yProps = {
    'aria-label': ariaLabel || undefined,
    'aria-hidden': ariaLabel ? undefined : true,
    role: ariaLabel ? 'img' : undefined,
  };
  const slotClass = `inline-flex shrink-0 items-center justify-center [&_svg]:block [&_svg]:max-h-full [&_svg]:max-w-full [&_svg]:!size-full ${className}`;
  const slotStyle = { width: size, height: size };

  // 1. 判断是否为特定品牌
  if (normPreset === 'deepseek' || normName.includes('deepseek')) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <DeepSeek size={size} />
      </span>
    );
  }

  if (
    normPreset === 'qwen' ||
    normName.includes('qwen') ||
    normName.includes('千问') ||
    normName.includes('通义') ||
    normName.includes('百炼') ||
    normPreset === 'qwen-mt'
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Qwen size={size} />
      </span>
    );
  }

  if (normPreset === 'openrouter' || normName.includes('openrouter')) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <OpenRouter size={size} />
      </span>
    );
  }

  if (
    normPreset === 'openai' ||
    (normType === 'openai' &&
      (normPreset === '' || normPreset === 'custom' || normPreset === 'openai'))
  ) {
    if (normPreset === 'custom' || normName.includes('自定义')) {
      // 自定义兼容服务：按 2.7 节要求使用通用服务图标，不冒用 OpenAI 官方标志
      return (
        <span
          className={`${slotClass} text-foreground-500`}
          style={slotStyle}
          {...a11yProps}
          title={iconTitle}
        >
          <Server size={size} />
        </span>
      );
    }
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <OpenAI size={size} />
      </span>
    );
  }

  if (
    normType === 'deepl' ||
    normType === 'deeplx' ||
    normPreset === 'deepl' ||
    normPreset === 'deeplx' ||
    normName.includes('deepl')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <DeepL size={size} />
      </span>
    );
  }

  if (
    normType === 'baidu' ||
    normType === 'baidu-ocr' ||
    normPreset === 'baidu' ||
    normPreset === 'baidu-ocr' ||
    normName.includes('百度')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Baidu size={size} />
      </span>
    );
  }

  if (normType === 'ollama' || normPreset === 'ollama' || normName.includes('ollama')) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Ollama size={size} />
      </span>
    );
  }

  if (
    normType === 'tencent-cloud' ||
    normPreset === 'tencent-cloud' ||
    normType === 'tencent-tmt' ||
    normPreset === 'tencent-tmt' ||
    normPreset === 'hunyuan-mt' ||
    normName.includes('腾讯') ||
    normName.includes('混元')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <TencentCloud size={size} />
      </span>
    );
  }

  if (
    normType === 'aliyun-mt' ||
    normPreset === 'aliyun-mt' ||
    normName.includes('阿里云') ||
    normName.includes('阿里翻译')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <AlibabaCloud size={size} />
      </span>
    );
  }

  if (
    normType === 'volcengine-translate' ||
    normPreset === 'volcengine-translate' ||
    normPreset === 'volcengine' ||
    normName.includes('火山')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Volcengine size={size} />
      </span>
    );
  }

  if (
    normType === 'local-native' ||
    normPreset === 'local-native' ||
    normName.includes('本地') ||
    normName.includes('原生')
  ) {
    return (
      <span
        className={`${slotClass} text-foreground-600`}
        style={slotStyle}
        {...a11yProps}
        title={iconTitle}
      >
        <HardDrive size={size} />
      </span>
    );
  }

  if (normType === 'openai-vision' || normType === 'custom-http') {
    return (
      <span
        className={`${slotClass} text-foreground-500`}
        style={slotStyle}
        {...a11yProps}
        title={iconTitle}
      >
        <Server size={size} />
      </span>
    );
  }

  if (
    normType === 'azure-translator' ||
    normPreset === 'azure-translator' ||
    normType === 'azure-openai' ||
    normPreset === 'azure-openai' ||
    normName.includes('azure')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Azure size={size} />
      </span>
    );
  }

  if (
    normType === 'google-translate' ||
    normType === 'google-free' ||
    normPreset === 'google-translate' ||
    normName.includes('google') ||
    normName.includes('谷歌')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Google size={size} />
      </span>
    );
  }

  if (
    normType === 'microsoft-free' ||
    normName.includes('微软') ||
    normName.includes('microsoft') ||
    normName.includes('bing')
  ) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Microsoft size={size} />
      </span>
    );
  }

  if (normType === 'bilibili' || normName.includes('哔哩') || normName.includes('bilibili')) {
    return (
      <span className={slotClass} style={slotStyle} {...a11yProps} title={iconTitle}>
        <Bilibili size={size} />
      </span>
    );
  }

  if (
    normType === 'youdao' ||
    normPreset === 'youdao' ||
    normName.includes('有道') ||
    normType === 'caiyun' ||
    normPreset === 'caiyun' ||
    normName.includes('彩云') ||
    normType === 'niutrans' ||
    normPreset === 'niutrans' ||
    normName.includes('小牛')
  ) {
    return (
      <span
        className={`${slotClass} text-foreground-500`}
        style={slotStyle}
        {...a11yProps}
        title={iconTitle}
      >
        <Server size={size} />
      </span>
    );
  }

  // 通用 Fallback
  return (
    <span
      className={`${slotClass} text-foreground-500`}
      style={slotStyle}
      {...a11yProps}
      title={iconTitle}
    >
      <Cpu size={size} />
    </span>
  );
};
