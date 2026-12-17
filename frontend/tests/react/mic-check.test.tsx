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

  function installFakeMedia() {
    const requests: Array<{
      trackStop: ReturnType<typeof vi.fn>;
      resolve: () => void;
    }> = [];
    const getUserMedia = vi.fn(
      () => new Promise((resolve) => {
        const trackStop = vi.fn();
        const stream = {
          active: true,
          getTracks: () => [{ stop: trackStop }],
        };
        requests.push({
          trackStop,
          resolve: () => resolve(stream),
        });
      }),
    );
    const recorderInstances: Array<{
      state: string;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      onstop: (() => void) | null;
      ondataavailable: ((event: unknown) => void) | null;
    }> = [];
    const MediaRecorderMock = vi.fn(function FakeRecorder(this: any) {
      const rec = {
        state: 'inactive',
        mimeType: 'audio/webm',
        onstop: null as (() => void) | null,
        ondataavailable: null as ((event: unknown) => void) | null,
        start: vi.fn(() => {
          rec.state = 'recording';
        }),
        stop: vi.fn(() => {
          rec.state = 'inactive';
          rec.ondataavailable?.({ data: new Blob(['audio-chunk'], { type: 'audio/webm' }) });
          rec.onstop?.();
        }),
      };
      recorderInstances.push(rec);
      return rec;
    }) as unknown as typeof MediaRecorder & { isTypeSupported: (m: string) => boolean };
    MediaRecorderMock.isTypeSupported = () => true;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    Object.defineProperty(window, 'MediaRecorder', {
      configurable: true,
      value: MediaRecorderMock,
    });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      value: MediaRecorderMock,
    });
    return {
      requests,
      get trackStop() {
        return requests[requests.length - 1]?.trackStop;
      },
      getUserMedia,
      MediaRecorderMock,
      recorderInstances,
      resolveStream: (index?: number) => {
        const target = requests[index ?? requests.length - 1];
        target?.resolve();
      },
    };
  }

  it('stops recording, stops media tracks, and returns to idle when leaving #tab-fulltest or hiding the tab', async () => {
    const media = installFakeMedia();
    render(<SpeakingShell />);
    const fulltestTab = document.getElementById('tab-fulltest')!;
    fulltestTab.classList.add('active');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    await act(async () => {
      media.resolveStream();
      await Promise.resolve();
    });

    await waitFor(() => expect(media.recorderInstances).toHaveLength(1));
    expect(media.recorderInstances[0].start).toHaveBeenCalledTimes(1);
    expect(media.trackStop).not.toHaveBeenCalled();

    await act(async () => {
      fulltestTab.classList.remove('active');
      await Promise.resolve();
    });

    await waitFor(() => expect(media.trackStop).toHaveBeenCalledTimes(1));
    expect(media.recorderInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();
  });

  it('cancels a pending getUserMedia request on tab switch so late permission resolution leaves 0 live tracks and 0 recorders', async () => {
    const media = installFakeMedia();
    render(<SpeakingShell />);
    const fulltestTab = document.getElementById('tab-fulltest')!;
    fulltestTab.classList.add('active');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);

    // Switch tab away while browser permission prompt is still open.
    await act(async () => {
      fulltestTab.classList.remove('active');
      await Promise.resolve();
    });

    // User clicks Allow after tab was already hidden.
    await act(async () => {
      media.resolveStream();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(media.trackStop).toHaveBeenCalledTimes(1);
    expect(media.MediaRecorderMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();
  });

  it('cancels active mic check and keeps start usable when clicking #ft-start in SpeakingShell or Start Speaking in MockExamRoom', async () => {
    const media1 = installFakeMedia();
    render(<SpeakingShell />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    await act(async () => {
      media1.resolveStream();
      await Promise.resolve();
    });
    await waitFor(() => expect(media1.recorderInstances).toHaveLength(1));

    const ftStart = document.getElementById('ft-start') as HTMLButtonElement;
    expect(ftStart.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(ftStart);
    });
    expect(media1.recorderInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(media1.trackStop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();

    cleanup();
    const media2 = installFakeMedia();
    const onSpeaking = vi.fn();
    const T = '2026-12-13T10:00:00Z';
    const state = {
      sitting: {
        id: 'sit-d190-cancel',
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

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Test microphone \(5s\)/ }));
    });
    await act(async () => {
      media2.resolveStream();
      await Promise.resolve();
    });
    await waitFor(() => expect(media2.recorderInstances).toHaveLength(1));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start Speaking →' }));
    });
    expect(media2.recorderInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(media2.trackStop).toHaveBeenCalledTimes(1);
    expect(onSpeaking).toHaveBeenCalledTimes(1);
  });

  it('revokes playback objectURL when tab becomes hidden after a recorded preview', async () => {
    const fake = makeController();
    render(<MicCheck createController={() => fake.controller} frameIntervalMs={50} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    await act(async () => {
      fake.emitRecorded(new Blob(['audio'], { type: 'audio/webm' }), 5);
    });
    expect(screen.getByLabelText('Nghe lại bản thử micro')).toBeTruthy();

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mic-check-preview-1');
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('keeps a new permission attempt B recording and playable when cancelled attempt A resolves late', async () => {
    const media = installFakeMedia();
    render(<SpeakingShell />);
    const fulltestTab = document.getElementById('tab-fulltest')!;
    fulltestTab.classList.add('active');

    // Attempt A starts and leaves permission prompt pending.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);

    // Cancel attempt A by leaving tab, then return and start attempt B.
    await act(async () => {
      fulltestTab.classList.remove('active');
      await Promise.resolve();
    });
    await act(async () => {
      fulltestTab.classList.add('active');
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    expect(media.getUserMedia).toHaveBeenCalledTimes(2);

    // Attempt B permission resolves and starts recording.
    await act(async () => {
      media.resolveStream(1);
      await Promise.resolve();
    });
    await waitFor(() => expect(media.recorderInstances).toHaveLength(1));

    // Late permission resolution for cancelled attempt A must stop A's track without disrupting B.
    await act(async () => {
      media.resolveStream(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(media.requests[0].trackStop).toHaveBeenCalledTimes(1);
    expect(media.requests[1].trackStop).not.toHaveBeenCalled();
    expect(media.recorderInstances).toHaveLength(1);
    expect(screen.getByRole('progressbar', { name: 'Mức âm micro' })).toBeTruthy();

    // Attempt B finishes recording and can play back its recorded preview.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dừng thử' }));
    });
    await waitFor(() => expect(screen.getByLabelText('Nghe lại bản thử micro')).toBeTruthy());
    expect(media.recorderInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(media.requests[1].trackStop).toHaveBeenCalledTimes(1);
  });

  it('resets immediately to idle when clicking Dừng thử while getUserMedia permission is pending', async () => {
    const media = installFakeMedia();
    render(<MicCheck />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Thử micro 5 giây/ }));
    });
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);
    const stopBtn = screen.getByRole('button', { name: 'Dừng thử' });

    await act(async () => {
      fireEvent.click(stopBtn);
    });
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dừng thử' })).toBeNull();

    // Late permission resolution after stop must clean up its tracks and stay idle.
    await act(async () => {
      media.resolveStream(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(media.requests[0].trackStop).toHaveBeenCalledTimes(1);
    expect(media.MediaRecorderMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Thử micro 5 giây/ })).toBeTruthy();
  });
});
