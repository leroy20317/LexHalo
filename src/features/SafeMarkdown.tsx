import type { ReactNode } from 'react';

function renderInline(value: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(value))) {
    if (match.index > cursor) {
      nodes.push(value.slice(cursor, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${index}`;
    index += 1;
    if (token.startsWith('`')) {
      nodes.push(
        <code key={key} className="rounded bg-subtle px-1 py-0.5 font-mono text-[0.92em] text-ink">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    cursor = match.index + token.length;
  }
  if (cursor < value.length) nodes.push(value.slice(cursor));
  return nodes;
}

/** Renders a small safe subset. Raw HTML is escaped and never executed. */
export function SafeMarkdown({ text }: { text: string }) {
  const blocks = text.split(/```/);
  return (
    <div className="space-y-2 break-words text-sm leading-relaxed text-ink">
      {blocks.map((block, index) => {
        if (index % 2 === 1) {
          return (
            <pre
              key={`code-${index}`}
              className="overflow-x-auto rounded-lg bg-[#141922] px-3 py-2 font-mono text-xs text-[#f2f4f8]"
            >
              {block.replace(/^\w+\n/, '')}
            </pre>
          );
        }
        return block.split(/\n{2,}/).map((paragraph, paragraphIndex) => {
          const lines = paragraph.split('\n').filter((line) => line.length > 0);
          if (lines.length === 0) return null;
          const list = lines.every((line) => /^(\s*[-*]|\s*\d+\.)\s+/.test(line));
          if (list) {
            return (
              <ul key={`${index}-${paragraphIndex}`} className="list-disc space-y-1 ps-4">
                {lines.map((line, lineIndex) => (
                  <li key={lineIndex}>
                    {renderInline(
                      line.replace(/^(\s*[-*]|\s*\d+\.)\s+/, ''),
                      `${index}-${lineIndex}`,
                    )}
                  </li>
                ))}
              </ul>
            );
          }
          return (
            <p key={`${index}-${paragraphIndex}`}>
              {lines.map((line, lineIndex) => (
                <span key={lineIndex}>
                  {lineIndex > 0 ? <br /> : null}
                  {renderInline(line, `${index}-${paragraphIndex}-${lineIndex}`)}
                </span>
              ))}
            </p>
          );
        });
      })}
    </div>
  );
}
