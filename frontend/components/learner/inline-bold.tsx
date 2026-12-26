import type { ReactNode } from 'react';

/**
 * Renders paired inline `**bold**` markers as `<strong>` elements without HTML injection.
 * Unpaired `**` markers, empty/whitespace pairs, and raw HTML tags remain literal text.
 */
export function InlineBold({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const open = text.indexOf('**', cursor);
    if (open === -1) {
      parts.push(text.slice(cursor));
      break;
    }

    const close = text.indexOf('**', open + 2);
    if (close === -1) {
      parts.push(text.slice(cursor));
      break;
    }

    const inner = text.slice(open + 2, close);
    if (!inner.trim()) {
      parts.push(text.slice(cursor, close + 2));
      cursor = close + 2;
      continue;
    }
    if (inner.includes('\n')) {
      parts.push(text.slice(cursor, open + 2));
      cursor = open + 2;
      continue;
    }

    if (open > cursor) {
      parts.push(text.slice(cursor, open));
    }
    parts.push(<strong key={open}>{inner}</strong>);
    cursor = close + 2;
  }

  return <>{parts}</>;
}
