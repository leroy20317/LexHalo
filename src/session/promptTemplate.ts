const PLACEHOLDERS = ['text', 'from', 'to'] as const;

/** One-pass expansion. Values are inserted as data and never re-scanned. */
export function expandPromptTemplate(
  template: string,
  vars: { text: string; from: string; to: string },
): string {
  const values: Record<string, string> = {
    text: vars.text,
    from: vars.from,
    to: vars.to,
  };
  return template.replace(/\{\{(text|from|to)\}\}/g, (_match, name: string) => values[name] ?? '');
}

export { PLACEHOLDERS };
