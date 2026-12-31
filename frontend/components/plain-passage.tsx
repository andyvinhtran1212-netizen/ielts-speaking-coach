import { useMemo } from 'react';

import { plainPassageParagraphs } from '@/lib/passage-plain.mjs';

/** The passage while the text renderer is missing: readable paragraphs, made as elements, never as HTML. */
export function PlainPassage({ markdown }: { markdown: string }) {
  const blocks = useMemo(() => plainPassageParagraphs(markdown), [markdown]);
  return <div data-passage-plain="">
    {blocks.map((block, index) => <p key={index} style={block.keepLines ? { whiteSpace: 'pre-line' } : undefined}>{block.text}</p>)}
  </div>;
}
