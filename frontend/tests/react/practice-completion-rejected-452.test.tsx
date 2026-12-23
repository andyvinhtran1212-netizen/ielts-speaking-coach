import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'u1' } }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));

afterEach(() => {
  cleanup();
  delete (window as any).PracticeApp;
});

describe('PracticePageShell rejected-answer completion UI (#452, D-514)', () => {
  it('hides Đã ghi nhận đủ 3 Part, lists rejected answers, and invokes reRecordRejectedAnswer', () => {
    const reRecordRejectedAnswer = vi.fn();
    (window as any).PracticeApp = { reRecordRejectedAnswer };
    const player = new SpeakingPlayerController({ document });
    player.currentState = 'completion';
    player.updateView('completion', {
      eyebrowVisible: false,
      title: 'Còn 2 câu cần ghi lại',
      description: 'Bài chưa được chốt. Hãy kiểm tra micro rồi ghi lại các câu dưới đây.',
      statusTone: 'error',
      statusText: '',
      rejectedItems: [
        { sessionId: 'p1', questionId: 'q3', label: 'Part 1, câu 3: không nghe được tiếng nói' },
        { sessionId: 'p2', questionId: 'q1', label: 'Part 2, câu 1: bản ghi quá ngắn' },
      ],
      reRecordVisible: true,
      retryVisible: false,
      infoVisible: false,
      ctasVisible: false,
    });

    render(<PracticePageShell player={player as any} />);

    expect(screen.queryByText('Đã ghi nhận đủ 3 Part')).toBeNull();
    expect(screen.getByText('Còn 2 câu cần ghi lại')).toBeTruthy();
    expect(screen.getByText('Bài chưa được chốt. Hãy kiểm tra micro rồi ghi lại các câu dưới đây.')).toBeTruthy();
    expect(screen.getByText('Part 1, câu 3: không nghe được tiếng nói')).toBeTruthy();
    expect(screen.getByText('Part 2, câu 1: bản ghi quá ngắn')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Ghi lại câu này' }));
    expect(reRecordRejectedAnswer).toHaveBeenCalledTimes(1);
  });
});
