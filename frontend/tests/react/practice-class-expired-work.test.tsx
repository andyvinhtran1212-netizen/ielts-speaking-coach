// Item 1290: where the page shell puts the two texts about class work that was
// not handed in within 24 hours (their wording: practice-class-expired-work.test.mjs).
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));

afterEach(cleanup);

const OLD = { text: 'Bài bạn làm lần trước chưa được nộp.', href: '/result?session_id=old-1' };

function open(state: string, views: Record<string, object> = {}) {
  const player = new SpeakingPlayerController({ document });
  player.currentState = state;
  Object.entries(views).forEach(([name, patch]) => player.updateView(name, patch));
  const { container } = render(<PracticePageShell player={player as any} />);
  return container.querySelector(`#state-${state}`) as HTMLElement;
}

describe('the frame about the earlier session', () => {
  it.each([['sheet', 'sheet'], ['prep', 'prep'], ['p2a', 'prep']])('%s: says it and links to the old answers', (state, view) => {
    const root = open(state, { [view]: { expiredWork: OLD } });
    expect(within(root).getByRole('note').textContent).toContain(OLD.text);
    expect(within(root).getByRole('link', { name: 'Xem lại bài cũ' }).getAttribute('href')).toBe(OLD.href);
  });

  it('no link when the old answers cannot be opened', () => {
    const root = open('sheet', { sheet: { expiredWork: { ...OLD, href: '' } } });
    expect(within(root).getByRole('note').textContent).toContain(OLD.text);
    expect(within(root).queryByRole('link', { name: 'Xem lại bài cũ' })).toBeNull();
  });

  it.each(['sheet', 'prep', 'p2a'])('%s: nothing by default', (state) => {
    expect(within(open(state)).queryByRole('note')).toBeNull();
  });
});

describe('the line about when to hand in', () => {
  it('stands under the saved-answers sentence of the sheet', () => {
    const root = open('sheet', { sheet: { submitNote: 'Đã lưu 1/3 câu.', deadlineNote: 'Nhớ bấm Nộp bài.' } });
    const saved = within(root).getByText('Đã lưu 1/3 câu.');
    expect(saved.compareDocumentPosition(within(root).getByText('Nhớ bấm Nộp bài.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('stands with the finish button on the feedback screen', () => {
    const root = open('feedback', { feedback: { finishVisible: true, nextVisible: false, deadlineNote: 'Nhớ bấm nút này.' } });
    expect(root.querySelector('#btn-finish')!.parentElement!.textContent).toContain('Nhớ bấm nút này.');
    expect(screen.getAllByText('Nhớ bấm nút này.')).toHaveLength(1);
  });
});
