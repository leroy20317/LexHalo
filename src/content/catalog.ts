import catalog from './adapters.json' with { type: 'json' };
import type { ChatProtocol, ProviderConfig, ProviderType } from '../types/ui';

export interface AdapterSpec {
  id: string;
  label: string;
  streaming: boolean;
  genericPrompt: boolean;
  nativeTerms: boolean;
  modelDiscovery: boolean;
  text: boolean;
  secret: string | null;
  docUrl: string;
  docChecked: string;
}

export const ADAPTERS = catalog.adapters as AdapterSpec[];

const CHAT: ChatProtocol[] = [
  'openai',
  'openai-responses',
  'claude',
  'gemini',
  'azure-openai',
  'qwen-mt',
  'hunyuan-mt',
];

export function adapterSpec(id: string): AdapterSpec | undefined {
  return ADAPTERS.find((item) => item.id === id);
}

export function isChatProtocol(type: string): type is ChatProtocol {
  return (CHAT as string[]).includes(type);
}

export function isChatConfig(
  config: ProviderConfig,
): config is Extract<ProviderConfig, { type: ChatProtocol }> {
  return isChatProtocol(config.type);
}

export function isKeylessBuiltin(type: string): boolean {
  return type === 'google-free' || type === 'microsoft-free' || type === 'bilibili';
}

export function supportsGenericPrompt(type: ProviderType): boolean {
  return adapterSpec(type)?.genericPrompt ?? false;
}

export function supportsNativeTerms(type: ProviderType): boolean {
  return adapterSpec(type)?.nativeTerms ?? false;
}

export function supportsModelDiscovery(type: ProviderType): boolean {
  return adapterSpec(type)?.modelDiscovery ?? false;
}

export function supportsMarkdown(type: ProviderType): boolean {
  const spec = adapterSpec(type);
  return Boolean(spec && (spec.genericPrompt || spec.nativeTerms));
}
