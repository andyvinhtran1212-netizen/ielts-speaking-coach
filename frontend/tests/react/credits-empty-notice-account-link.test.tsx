// Item 361 (CREDITS-EMPTY-NOTICE-DEDUPE-1, D-381): the shared "Hết lượt chấm AI"
// block takes an optional account link for the skill hub. The Writing result
// passes none, so its copy is unchanged (credits-empty-notice.test.tsx).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';

afterEach(cleanup);

const LINK = 'Xem khoá học và lượt AI';

describe('CreditsEmptyNotice accountHref', () => {
  it.each([
    ['no credit_source (generic)', {}],
    ['online, renew not known', { source: 'online' as const }],
    ['online + can_renew', { source: 'online' as const, canRenew: true, renewHref: '/courses/x/enroll' }],
    ['online + cannot renew', { source: 'online' as const, canRenew: false }],
  ])('%s: shows the account link after the draft note', (_name, props) => {
    render(<CreditsEmptyNotice accountHref="/account" {...props} />);
    expect(screen.getByRole('link', { name: LINK }).getAttribute('href')).toBe('/account');
    expect(screen.getByText(/được lưu nháp và không trừ lượt/)).toBeTruthy();
  });

  it('class: no account link, the teacher grants credits', () => {
    render(<CreditsEmptyNotice source="class" accountHref="/account" />);
    expect(screen.queryByRole('link', { name: LINK })).toBeNull();
    expect(screen.getByText(/Liên hệ giáo viên/)).toBeTruthy();
  });

  it.each([[undefined], [null], ['']])('accountHref %s: no account link', (href) => {
    render(<CreditsEmptyNotice accountHref={href} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('live is passed to the notice; default stays the warning alert', () => {
    const { container, unmount } = render(<CreditsEmptyNotice live="status" />);
    expect(container.querySelector('[role="status"]')).toBeTruthy();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    unmount();
    const again = render(<CreditsEmptyNotice />);
    expect(again.container.querySelector('[role="alert"]')).toBeTruthy();
  });

  it('draftNote replaces the default draft line on every branch', () => {
    for (const source of [undefined, 'class', 'online'] as const) {
      const view = render(<CreditsEmptyNotice source={source} draftNote="Câu riêng." />);
      expect(view.container.textContent).toContain('Câu riêng.');
      expect(view.container.textContent).not.toMatch(/lưu nháp/);
      view.unmount();
    }
  });
});
