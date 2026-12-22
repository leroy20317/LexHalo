import raw from './builtin-experts.json' with { type: 'json' };
import type { Expert } from './types';

interface RawExpert {
  id: string;
  builtinKey?: string;
  name: string;
  category: string;
  description?: string;
  system: string;
  user: string;
}

export function builtinExperts(): Expert[] {
  return (raw.experts as RawExpert[]).map((item) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    description: item.description ?? '',
    builtinKey: item.builtinKey ?? '',
    enabled: true,
    custom: false,
    version: 1,
    systemPrompt: item.system,
    userPrompt: item.user,
    directionOverrides: [],
  }));
}

export function restoredBuiltin(current: Expert): Expert | null {
  const source = builtinExperts().find((item) => item.id === current.id);
  if (!source) return null;
  return {
    ...current,
    name: source.name,
    category: source.category,
    description: source.description,
    systemPrompt: source.systemPrompt,
    userPrompt: source.userPrompt,
    directionOverrides: [],
    custom: false,
    version: current.version + 1,
  };
}
