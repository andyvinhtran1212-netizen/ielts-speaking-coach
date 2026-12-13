import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MicCheck, type MicCheckController } from '@/components/learner/mic-check';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingRecorderError } from '@/lib/speaking-recorder-controller.mjs';
import { MOCK_ROOM_COPY, MockExamRoom } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-room';
import type { MockState } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('@/lib/use-full-test-gate', () => ({
  useFullTestGate: () => ({ decision: 'allowed', minViewportPx: 768, width: 1280 }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-d190', email: 'd190@example.test' } }),
}));

function makeController({
  analyser = { fftSize: 8, getByteTimeDomainData: (buf: Uint8Array) => buf.fill(160) },
  startImpl,
}: {
  analyser?: { fftSize?: number; getByteTimeDomainData?: (buf: Uint8Array) => void } | null;
  startImpl?: (opts: {
    maxSeconds?: number;
    onTick?: (elapsed: number) => void;
    onRecorded?: (blob: Blob, elapsed: number) => void;
  }) => Promise<boolean>;
} = {}) {
  let callbacks: { onTick?: (elapsed: number) => void; onRecorded?: (blob: Blob, elapsed: number) => void } = {};
  let blob: Blob | null = null;
  const start = vi.fn(async (opts = {}) => {
    callbacks = opts;
    if (startImpl) return startImpl(opts);
    return true;
  });
  const stop = vi.fn(() => true);
  const release = vi.fn(() => {
    blob = null;
  });
  const controller: MicCheckController = {
    start,
    stop,
    release,
    getAnalyser: () => analyser,
    getBlob: () => blob,
  };
  return {
    controller,
    start,
    stop,
    release,
    emitRecorded(nextBlob: Blob, elapsed = 5) {
      blob = nextBlob;
      callbacks.onRecorded?.(nextBlob, elapsed);
    },
    emitTick(elapsed: number) {
      callbacks.onTick?.(elapsed);
    },
  };
}

let createObjectUrlSpy: ReturnType<typeof vi.fn>;
let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;
let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  createObjectUrlSpy = vi.fn(() => 'blob:mic-check-preview-1');
  revokeObjectUrlSpy = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrlSpy });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrlSpy });
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D-190 MicCheck component', () => {
  it('starts a 5s check, meters input, plays back audible recording, and releases on completion and unmount without network calls', async () => {
    const fake = makeController();
    const { unmount } = render(
      <MicCheck createController={() => fake.controller} frameIntervalMs={50} />,
    );

    expect(screen.getByText('Trên iPhone có thể được hỏi quyền micro thêm một lần khi vào bài.')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    expect(fake.start).toHaveBeenCalledWith(expect.objectContaining({ maxSeconds: 5 }));
    expect(screen.getByRole('progressbar', { name: 'Mức âm micro' })).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(600);
      fake.emitTick(2);
    });
    expect(screen.getByText('Đang ghi thử micro… còn 3s')).toBeTruthy();

    await act(async () => {
      fake.emitRecorded(new Blob(['audio'], { type: 'audio/webm' }), 5);
    });

    expect(fake.release).toHaveBeenCalledTimes(1);
    const audio = screen.getByLabelText('Nghe lại bản thử micro') as HTMLAudioElement;
    expect(audio.getAttribute('src')).toBe('blob:mic-check-preview-1');
    expect(screen.getByText('Nghe rõ? Nếu rõ thì bắt đầu.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xong' }));
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mic-check-preview-1');
    expect(fake.release).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    unmount();
    expect(fake.release).toHaveBeenCalledTimes(3);
  });

  it('reports silent take when recording stays below threshold', async () => {
    const fake = makeController({
      analyser: { fftSize: 8, getByteTimeDomainData: (buf) => buf.fill(128) },
    });
    render(<MicCheck createController={() => fake.controller} frameIntervalMs={50} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      fake.emitRecorded(new Blob(['silence'], { type: 'audio/webm' }), 5);
    });

    expect(screen.getByText(/Không nghe thấy tiếng/)).toBeTruthy();
    expect(screen.getByLabelText('Nghe lại bản thử micro')).toBeTruthy();
  });

  it('reports unmeasured status instead of silent when analyser is null and still allows playback', async () => {
    const fake = makeController({ analyser: null });
    render(<MicCheck createController={() => fake.controller} frameIntervalMs={50} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      fake.emitRecorded(new Blob(['audio'], { type: 'audio/webm' }), 5);
    });

    const status = screen.getByRole('status');
    expect(status.getAttribute('data-mic-check-verdict')).toBe('unmeasured');
    expect(status.textContent?.toLowerCase()).toContain('không đo được mức âm');
    expect(screen.queryByText(/Không nghe thấy tiếng/)).toBeNull();
    expect(screen.getByLabelText('Nghe lại bản thử micro')).toBeTruthy();
  });

  it('surfaces permission_denied error message and releases controller cleanly', async () => {
    const permError = new SpeakingRecorderError(
      'permission_denied',
      'Bạn đã từ chối quyền microphone. Hãy cho phép trong thanh địa chỉ trình duyệt rồi thử lại.',
    );
    const fake = makeController({
      startImpl: async () => {
        throw permError;
      },
    });
    const { unmount } = render(<MicCheck createController={() => fake.controller} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });

    expect(screen.getByRole('alert').textContent).toBe(permError.message);
    expect(fake.release).toHaveBeenCalledTimes(1);

    unmount();
    expect(fake.release).toHaveBeenCalledTimes(2);
  });
});

describe('D-190 integration in /speaking and MockExamRoom', () => {
  it('mounts Vietnamese MicCheck above #ft-start in SpeakingShell and keeps #ft-start enabled', async () => {
    render(<SpeakingShell />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy());
    expect(screen.queryByText('Kiểm tra microphone trước khi bắt đầu')).toBeNull();
    const startBtn = document.getElementById('ft-start') as HTMLButtonElement;
    expect(startBtn).toBeTruthy();
    expect(startBtn.disabled).toBe(false);
    expect(screen.getByText('Trên iPhone có thể được hỏi quyền micro thêm một lần khi vào bài.')).toBeTruthy();
  });

  it('renders bilingual MOCK_ROOM_COPY.micCheck above enabled Start Speaking → in MockExamRoom speakingPending', () => {
    const onSpeaking = vi.fn();
    const T = '2026-12-13T10:00:00Z';
    const state: MockState = {
      sitting: {
        id: 'sit-d190',
        status: 'speaking_pending',
        activeSection: null,
        submittedSections: ['listening', 'reading', 'writing'],
        listeningSubmittedAt: T,
        readingSubmittedAt: T,
        writingSubmittedAt: T,
        speakingSubmittedAt: null,
        sectionStarts: {},
        currentSectionStartedAt: null,
      },
      exam: {
        id: 'exam-d190',
        title: 'Mock D-190',
        examMode: 'sequential',
        assignedSkills: ['listening', 'reading', 'writing', 'speaking'],
        reviewSlaDays: 3,
      },
      selfPaced: null,
      writing: { task1: { text: '' }, task2: { text: '' } },
    } as unknown as MockState;

    render(
      <MockExamRoom
        state={state}
        view="submitted"
        section={null}
        remaining={0}
        timerLive={false}
        connection={null}
        collecting={false}
        openingSpeaking={false}
        writingSave={{ state: 'idle' }}
        outcome={null}
        nextBanner={null}
        fatal={null}
        capture={null}
        frameQuestions={null}
        ownerKey="owner-d190"
        session="active"
        onStart={vi.fn()}
        onSpeaking={onSpeaking}
        onReload={vi.fn()}
        onSubmitSection={vi.fn()}
        onRetrySubmit={vi.fn()}
        saveLocalCopy={vi.fn()}
        reloadFromServer={vi.fn()}
        onWriteRightChange={vi.fn()}
        onGuardStateChange={vi.fn()}
        flushForExit={vi.fn(async () => {})}
        losesWork={() => false}
      />,
    );

    expect(MOCK_ROOM_COPY.micCheck.idleButton.en).toContain('Test microphone');
    expect(screen.getByRole('button', { name: /Test microphone \(5s\)/ })).toBeTruthy();
    expect(screen.getByText('Thử micro 5 giây')).toBeTruthy();
    const startBtn = screen.getByRole('button', { name: 'Start Speaking →' }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(false);
    fireEvent.click(startBtn);
    expect(onSpeaking).toHaveBeenCalledTimes(1);
  });
});
