// H57 (EXAMROOM-0066 QA H53): the exam top bar must not widen the page at 390px.
// jsdom has no layout, so the geometry (scrollWidth <= 390) is measured in a real
// browser against this CSS (see the PR); here we pin the markup and the rule.
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FocusShell, FocusTimer } from '@/components/ui/shell/focus-shell';

afterEach(() => cleanup());

const CSS = readFileSync(join(__dirname, '..', '..', 'components', 'ui', 'shell', 'focus-shell.module.css'), 'utf8');
const PHONE = CSS.slice(CSS.indexOf('@media (max-width: 767px)'));
const LONG = 'Reading · Cambridge IELTS 18 Academic Reading Test 3 with a very long name that cannot fit on a phone';

describe('exam top bar on a phone (H57)', () => {
  it('keeps the whole long title in the DOM; only the look is cut with an ellipsis', () => {
    render(
      <FocusShell mode="exam" title={LONG} detail="Passage 1 of 3" exitHref="/home" hasUnsavedWork={() => false}
        right={<FocusTimer label="Time remaining" value="13:58" />} onAbandon={vi.fn()}>
        <p>Body</p>
      </FocusShell>,
    );
    const title = screen.getByText(LONG).closest('p') as HTMLElement;
    expect(title.textContent).toContain(LONG);
    expect(title.textContent).toContain('Passage 1 of 3');
    expect(screen.getByRole('timer', { name: 'Time remaining' }).textContent).toBe('13:58');
    expect(screen.getByRole('button', { name: /Abandon test/ })).toBeTruthy();
  });

  it('title cell can shrink and is cut with an ellipsis (rule exists)', () => {
    expect(CSS).toMatch(/\.title\.title \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
  });

  it('a bar with two buttons on the left wraps to two rows only on phones', () => {
    const rule = PHONE.match(/\.bar:has\(\.start > :nth-child\(2\)\) \{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toContain('height: auto');
    expect(rule![0]).toContain('grid-template-areas: "start start" "title end"');
    // Nothing before the phone media query mentions the two-button case (>= 768px is unchanged).
    expect(CSS.slice(0, CSS.indexOf('@media (max-width: 767px)'))).not.toContain(':has(.start');
  });
});
