// COURSELESSON-0064 FR-040 / FR-049: the reading text of a lesson, shared by the learner's lesson page and the
// guest's free preview. Pure (no React, no fetch), but DOMPurify needs a DOM, so callers run it after hydration
// (in an effect), never while the server renders.
import DOMPurify from 'dompurify';
import { Marked, Renderer } from 'marked';

import { headingIds } from './course-learner-model.mjs';

/** Markdown → safe HTML. Raw HTML in the text is dropped; headings get the anchors of `tableOfContents`;
 *  each table sits in a numbered, keyboard-scrollable region (`.lesson-table`, styled by both pages). */
export function renderLessonBody(markdown: string): string {
  const ids = headingIds(markdown);
  let next = 0;
  let tables = 0;
  const plain = new Renderer();
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      html: () => '',
      heading(text: string, level: number) {
        if (level === 2 || level === 3) {
          const id = ids[next++];
          return `<h${level}${id ? ` id="${id}"` : ''}>${text}</h${level}>\n`;
        }
        return `<h${level}>${text}</h${level}>\n`;
      },
      table(header: string, body: string) {
        tables += 1;
        const label = `Bảng ${tables}, cuộn ngang để xem hết`;
        return `<div class="lesson-table" role="region" aria-label="${label}" tabindex="0">\n${plain.table(header, body)}</div>\n`;
      },
    },
  });
  const html = marked.parse(markdown, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'] });
}
