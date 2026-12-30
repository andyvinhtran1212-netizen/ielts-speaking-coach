import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

afterEach(() => {
  cleanup();
  delete (window as any).PracticeApp;
  vi.restoreAllMocks();
});

describe('SPK-FOLLOWUP-1 PracticePageShell follow-up buttons (Mục 37)', () => {
  it('hides follow-up button by default and shows both buttons with error/loading states when enabled', () => {
    const requestFollowup = vi.fn();
    const finishSession = vi.fn();
    (window as any).PracticeApp = { requestFollowup, finishSession };

    const controller = new SpeakingPlayerController({ document });
    controller.currentState = 'feedback';
    const { container } = render(<PracticePageShell player={controller as any} />);

    const followupBtn = container.querySelector('#btn-followup') as HTMLButtonElement;
    const finishBtn = container.querySelector('#btn-finish') as HTMLButtonElement;
    expect(followupBtn).not.toBeNull();
    expect(followupBtn.style.display).toBe('none');

    act(() => {
      controller.updateView('feedback', {
        followupVisible: true,
        followupLoading: false,
        followupError: '',
        finishVisible: true,
        finishLabel: 'Xong phiên',
      });
    });

    expect(followupBtn.style.display).toBe('');
    expect(followupBtn.textContent).toBe('Trả lời câu hỏi nối tiếp');
    expect(followupBtn.disabled).toBe(false);
    expect(finishBtn.style.display).toBe('');
    expect(finishBtn.textContent).toBe('Xong phiên');

    fireEvent.click(followupBtn);
    expect(requestFollowup).toHaveBeenCalledTimes(1);

    fireEvent.click(finishBtn);
    expect(finishSession).toHaveBeenCalledTimes(1);

    act(() => {
      controller.updateView('feedback', {
        followupVisible: true,
        followupLoading: true,
      });
    });
    expect(followupBtn.disabled).toBe(true);
    expect(followupBtn.textContent).toBe('Đang tạo câu hỏi…');

    act(() => {
      controller.updateView('feedback', {
        followupVisible: true,
        followupLoading: false,
        followupError: 'Chưa tạo được câu hỏi nối tiếp. Bạn có thể chọn "Xong phiên" để xem kết quả.',
      });
    });
    expect(screen.getByRole('alert').textContent).toContain('Chưa tạo được câu hỏi nối tiếp');
  });

  it('shows "Bỏ qua, xem kết quả" during follow-up prep and recording and calls skipFollowup', () => {
    const skipFollowup = vi.fn();
    (window as any).PracticeApp = { skipFollowup };

    const controller = new SpeakingPlayerController({ document });
    controller.currentState = 'prep';
    const { container } = render(<PracticePageShell player={controller as any} />);

    const skipBtn = container.querySelector('#btn-skip-followup') as HTMLButtonElement;
    expect(skipBtn).not.toBeNull();
    expect(skipBtn.style.display).toBe('none');

    // Prep step of follow-up question
    act(() => {
      controller.updateView('prep', {
        counter: 'Câu hỏi nối tiếp',
        questionText: 'Could that trend reverse in rural areas?',
        inlineRecordingVisible: false,
        startButtonVisible: true,
        skipFollowupVisible: true,
      });
    });
    expect(skipBtn.style.display).toBe('');
    expect(skipBtn.textContent).toBe('Bỏ qua, xem kết quả');
    expect(container.querySelector('#prep-q-counter')?.textContent).toBe('Câu hỏi nối tiếp');
    fireEvent.click(skipBtn);
    expect(skipFollowup).toHaveBeenCalledTimes(1);

    // Active recording step of follow-up question — exit hatch remains visible
    act(() => {
      controller.updateView('prep', {
        inlineRecordingVisible: true,
        startButtonVisible: false,
        skipFollowupVisible: true,
      });
      controller.updateView('recording', { substate: 'recording' });
    });
    expect(skipBtn.style.display).toBe('');
    fireEvent.click(skipBtn);
    expect(skipFollowup).toHaveBeenCalledTimes(2);
  });
});
