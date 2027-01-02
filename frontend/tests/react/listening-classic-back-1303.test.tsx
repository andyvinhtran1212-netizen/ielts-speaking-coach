import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import type { ComponentProps, ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListeningAnalyticsShell } from '@/app/(authed-listening)/listening/analytics/page-shell';
import { ListeningBrowseShell } from '@/app/(authed-listening)/listening/browse/page-shell';
import { ListeningPracticeShell } from '@/app/(authed-listening)/listening/practice/page-shell';
import { ListeningSkillsShell } from '@/app/(authed-listening)/listening/skills/page-shell';

// Going back to the hub has to load the page: inside a router navigation the
// hub keeps the ?view=all it was opened with and stays on the old look.
// Outside the Next build, next/link resolves to the build that takes over a
// click only when it finds this router.
const router = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(async () => {}),
};
type Router = ComponentProps<typeof RouterContext.Provider>['value'];

let leftToBrowser: boolean | null = null;
function recordClick(event: MouseEvent) {
  leftToBrowser = !event.defaultPrevented;
  event.preventDefault(); // jsdom cannot load a page
}

beforeEach(() => {
  leftToBrowser = null;
  window.addEventListener('click', recordClick);
});
afterEach(() => {
  window.removeEventListener('click', recordClick);
  cleanup();
  vi.clearAllMocks();
});

function open(shell: ReactElement) {
  render(<RouterContext.Provider value={router as unknown as Router}>{shell}</RouterContext.Provider>);
}

const analytics = <ListeningAnalyticsShell>{null}</ListeningAnalyticsShell>;
const browse = <ListeningBrowseShell>{null}</ListeningBrowseShell>;
const practice = <ListeningPracticeShell>{null}</ListeningPracticeShell>;
const skills = <ListeningSkillsShell doneCount={1} totalCount={2} typeCount={3}>{null}</ListeningSkillsShell>;

describe('leaving an old Listening page for the hub', () => {
  it.each([
    ['practice', practice, 'Listening'],
    ['skills', skills, '← Quay lại Listening'],
    ['browse', browse, 'Listening'],
    ['analytics', analytics, 'Listening'],
    ['analytics, "Luyện ngay"', analytics, 'Luyện ngay'],
  ])('%s loads /listening as a page', (_name, shell, label) => {
    open(shell);
    const link = screen.getByRole('link', { name: label });
    expect(link.getAttribute('href')).toBe('/listening');
    fireEvent.click(link);
    expect(leftToBrowser).toBe(true);
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ['practice', practice, 'Mở kho bài nghe', '/listening/browse'],
    ['browse', browse, 'Xem tiến độ', '/listening/analytics'],
  ])('%s keeps the router for its link to another list', (_name, shell, label, href) => {
    open(shell);
    const link = screen.getByRole('link', { name: label });
    expect(link.getAttribute('href')).toBe(href);
    fireEvent.click(link);
    expect(leftToBrowser).toBe(false);
    expect(router.push).toHaveBeenCalledTimes(1);
  });
});
