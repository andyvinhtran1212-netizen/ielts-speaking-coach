import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SessionExpiredGate } from '@/components/session-expired-gate';
import { SESSION_EXPIRED_EVENT } from '@/lib/session-expired-model.mjs';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

const MOCK_T09_HINTS = {
  code: 'T09',
  lesson_id: 'ADV-T09',
  title: 'Cities and Urban Life',
  items: [
    {
      headword: 'Metropolis',
      meaning_vi: 'Đại đô thị, thành phố trung tâm rất lớn và sầm uất.',
      part_of_speech: 'noun',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/metropolis.mp3',
    },
    {
      headword: 'Sprawling',
      meaning_vi: 'Trải rộng, mở rộng thiếu kiểm soát ra vùng ngoại ô.',
      part_of_speech: 'adjective',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/sprawling.mp3',
    },
    {
      headword: 'Congestion',
      meaning_vi: 'Tình trạng tắc nghẽn giao thông nghiêm trọng.',
      part_of_speech: 'noun',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/congestion.mp3',
    },
    {
      headword: 'Amenities',
      meaning_vi: 'Các tiện ích công cộng phục vụ đời sống đô thị.',
      part_of_speech: 'noun',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/amenities.mp3',
    },
    {
      headword: 'Gentrification',
      meaning_vi: 'Quá trình chỉnh trang, nâng cấp khu dân cư khiến chi phí tăng.',
      part_of_speech: 'noun',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/gentrification.mp3',
    },
    {
      headword: 'Cosmopolitan',
      meaning_vi: 'Mang tính quốc tế, đa văn hoá.',
      part_of_speech: 'adjective',
      audio_headword: '/assets/advanced-vocab/versions/ADV-T09/abc/vocab/cosmopolitan.mp3',
    },
  ],
};

const createdAudios: Array<{ src: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; removeAttribute: ReturnType<typeof vi.fn>; load: ReturnType<typeof vi.fn> }> = [];

beforeEach(() => {
  createdAudios.length = 0;
  (window as any).api = {
    get: vi.fn(),
    getWith: vi.fn().mockResolvedValue(MOCK_T09_HINTS),
  };
  (globalThis as any).Audio = vi.fn().mockImplementation(function (this: any, src: string) {
    const instance = {
      src,
      play: vi.fn().mockResolvedValue(undefined),
      pause: vi.fn(),
      removeAttribute: vi.fn(),
      load: vi.fn(),
      onended: null as null | (() => void),
      onerror: null as null | (() => void),
    };
    createdAudios.push(instance);
    return instance;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).api;
  delete (window as any).initSupabase;
  delete (window as any).getSupabase;
  delete (window as any).__averSessionExpiredOpen;
  delete (globalThis as any).Audio;
});

function renderPractice(state: string, opts: { frame?: Record<string, unknown>; prep?: Record<string, unknown>; part2?: Record<string, unknown> } = {}) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = state;
  if (opts.frame) controller.updateView('frame', opts.frame);
  if (opts.prep) controller.updateView('prep', opts.prep);
  if (opts.part2) controller.updateView('part2', opts.part2);
  const view = render(<PracticePageShell player={controller as any} />);
  return { controller, ...view };
}

describe('SPK-ADV-VOCAB-HINTS-1 — collapsible ADV vocab hints in self-practice Part 2/3 prep', () => {
  it('renders collapsed hints in Part 3 self-practice prep, plays audio, and cleans up on unmount', async () => {
    const { container, unmount } = renderPractice('prep', {
      frame: { sessionPart: 3, sessionMode: 'practice', isClassAssignment: false },
      prep: { partBadge: 'Part 3', topic: 'Cities', questionText: 'How have cities changed?' },
    });

    await waitFor(() => {
      expect((window as any).api.getWith).toHaveBeenCalledWith(
        '/api/advanced-vocab/hints/T09?n=6',
        undefined,
        expect.objectContaining({
          noRedirect: true,
          signal: expect.any(AbortSignal),
        }),
      );
    });
    expect((window as any).api.get).not.toHaveBeenCalled();

    const details = container.querySelector('#state-prep details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('Từ vựng gợi ý · Cities and Urban Life (band 7+)');
    expect(within(details).getByText('Gợi ý, không bắt buộc dùng. Chỉ chọn từ bạn đã hiểu.')).toBeTruthy();
    expect(within(details).getAllByRole('listitem')).toHaveLength(6);
    expect(within(details).getByText('Metropolis')).toBeTruthy();

    const playBtn = within(details).getByRole('button', { name: 'Nghe phát âm Metropolis' });
    fireEvent.click(playBtn);
    expect(createdAudios).toHaveLength(1);
    expect(createdAudios[0].src).toBe('/assets/advanced-vocab/versions/ADV-T09/abc/vocab/metropolis.mp3');
    expect(createdAudios[0].play).toHaveBeenCalledTimes(1);

    unmount();
    expect(createdAudios[0].pause).toHaveBeenCalledTimes(1);
    expect(createdAudios[0].removeAttribute).toHaveBeenCalledWith('src');
  });

  it('renders in Part 2 self-practice (p2a and p2b) reusing cached hints, and hides on p2c speaking', async () => {
    const { controller, container } = renderPractice('p2a', {
      frame: { sessionPart: 2, sessionMode: 'practice', isClassAssignment: false },
      part2: { topic: 'A city you have been to and would like to visit again', question: 'Describe a city' },
    });

    await waitFor(() => {
      expect((window as any).api.getWith).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector('#state-p2a details[data-speaking-vocab-hints="T09"]')).not.toBeNull();

    act(() => {
      controller.currentState = 'p2b';
      controller.updateView('part2', { prepTimer: '0:59' });
    });

    const p2bDetails = container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    expect(p2bDetails).not.toBeNull();
    expect(within(p2bDetails).getAllByRole('listitem')).toHaveLength(6);
    expect((window as any).api.getWith).toHaveBeenCalledTimes(1);

    act(() => {
      controller.currentState = 'p2c';
      controller.updateView('part2', { speakTimer: '1:59' });
    });
    expect(container.querySelector('details[data-speaking-vocab-hints]')).toBeNull();
  });

  it.each([
    {
      label: 'Part 1 self-practice',
      state: 'prep',
      frame: { sessionPart: 1, sessionMode: 'practice', isClassAssignment: false },
      prep: { partBadge: 'Part 1', topic: 'Cities' },
    },
    {
      label: 'Full Test Part 2',
      state: 'p2a',
      frame: { sessionPart: 2, sessionMode: 'test_full', fullTestMode: true, testModeBannerVisible: true },
      part2: { topic: 'Cities' },
    },
    {
      label: 'Full Test exam room Part 3',
      state: 'prep',
      frame: { sessionPart: 3, sessionMode: 'test_full', examRoomMode: true, examRoomSessionMode: 'test_full' },
      prep: { partBadge: 'Part 3', topic: 'Cities' },
    },
    {
      label: 'Part Test (test_part)',
      state: 'prep',
      frame: { sessionPart: 3, sessionMode: 'test_part', testModeBannerVisible: true },
      prep: { partBadge: 'Part 3', topic: 'Cities' },
    },
    {
      label: 'Class assignment Part 3',
      state: 'prep',
      frame: { sessionPart: 3, sessionMode: 'practice', isClassAssignment: true },
      prep: { partBadge: 'Part 3', topic: 'Cities' },
    },
    {
      label: 'Unmapped Part 2 topic',
      state: 'p2a',
      frame: { sessionPart: 2, sessionMode: 'practice', isClassAssignment: false },
      part2: { topic: 'An unmapped custom topic xyz' },
    },
    {
      label: 'Mock sitting even when sessionMode reports practice',
      state: 'prep',
      frame: { sessionPart: 3, sessionMode: 'practice', sittingId: 'sit_mock_123' },
      prep: { partBadge: 'Part 3', topic: 'Cities' },
    },
    {
      label: 'fullTestMode true even when sessionMode reports practice',
      state: 'prep',
      frame: { sessionPart: 3, sessionMode: 'practice', fullTestMode: true },
      prep: { partBadge: 'Part 3', topic: 'Cities' },
    },
    {
      label: 'testModeBannerVisible true even when sessionMode reports practice',
      state: 'p2a',
      frame: { sessionPart: 2, sessionMode: 'practice', testModeBannerVisible: true },
      part2: { topic: 'Cities' },
    },
  ])('never renders hints or fetches API for $label', ({ state, frame, prep, part2 }) => {
    const { container } = renderPractice(state, { frame, prep, part2 });
    expect(container.querySelector('details[data-speaking-vocab-hints]')).toBeNull();
    expect((window as any).api.getWith).not.toHaveBeenCalled();
    expect((window as any).api.get).not.toHaveBeenCalled();
  });

  it('stops hint audio on Part 3 inline recording start, Part 2 prep-expiry / speaking start, and same-lesson topic change', async () => {
    const { controller, container } = renderPractice('prep', {
      frame: { sessionPart: 3, sessionMode: 'practice', isClassAssignment: false },
      prep: { partBadge: 'Part 3', topic: 'Cities', inlineRecordingVisible: false },
    });

    await waitFor(() => {
      expect((window as any).api.getWith).toHaveBeenCalledWith(
        '/api/advanced-vocab/hints/T09?n=6',
        undefined,
        expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
      );
    });
    const prepDetails = container.querySelector('#state-prep details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    fireEvent.click(within(prepDetails).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    expect(createdAudios).toHaveLength(1);
    expect(createdAudios[0].pause).toHaveBeenCalledTimes(0);

    // Same-lesson topic switch ("Cities" -> "Quiet places", both T09) must stop active audio immediately.
    act(() => {
      controller.updateView('prep', { topic: 'Quiet places' });
    });
    expect(createdAudios[0].pause).toHaveBeenCalledTimes(1);

    // Play again, then start Part 3 inline recording -> hides hints & stops audio synchronously.
    fireEvent.click(within(container.querySelector('#state-prep details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    expect(createdAudios).toHaveLength(2);
    act(() => {
      controller.updateView('prep', { inlineRecordingVisible: true });
      controller.updateView('recording', { substate: 'recording' });
    });
    expect(createdAudios[1].pause).toHaveBeenCalledTimes(1);
    expect(container.querySelector('#state-prep details[data-speaking-vocab-hints]')).toBeNull();

    // Part 2 prep: play audio in p2b, then expire prepTimer to 0:00 -> stops audio immediately before p2c.
    act(() => {
      controller.currentState = 'p2b';
      controller.updateView('frame', { sessionPart: 2, sessionMode: 'practice' });
      controller.updateView('recording', { substate: 'idle' });
      controller.updateView('part2', { topic: 'Cities', prepTimer: '0:20' });
    });
    const p2bDetails = container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    expect(p2bDetails).not.toBeNull();
    fireEvent.click(within(p2bDetails).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    expect(createdAudios).toHaveLength(3);

    act(() => {
      controller.updateView('part2', { prepTimer: '0:00' });
    });
    expect(createdAudios[2].pause).toHaveBeenCalledTimes(1);
    expect(container.querySelector('#state-p2b details[data-speaking-vocab-hints]')).toBeNull();
  });

  it('pauses hint audio synchronously before recorder start on Part 3 button, Part 2 early-start double-click, and prep expiry', async () => {
    const events: string[] = [];
    const { controller, container } = renderPractice('prep', {
      frame: { sessionPart: 3, sessionMode: 'practice', isClassAssignment: false },
      prep: { partBadge: 'Part 3', topic: 'Cities', inlineRecordingVisible: false, startButtonVisible: true },
    });

    await waitFor(() => {
      expect((window as any).api.getWith).toHaveBeenCalledWith(
        '/api/advanced-vocab/hints/T09?n=6',
        undefined,
        expect.objectContaining({ noRedirect: true, signal: expect.any(AbortSignal) }),
      );
    });

    (window as any).PracticeRecorder = { isStarting: () => true };
    (window as any).PracticeApp = {
      goToRecording: () => {
        (window as any).__averStopSpeakingVocabHintAudio?.('prep');
        events.push('recorder:part3');
      },
      startP2SpeakingEarly: () => {
        (window as any).__averStopSpeakingVocabHintAudio?.('p2');
        events.push('recorder:part2-early');
      },
    };

    fireEvent.click(within(container.querySelector('#state-prep details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    const origPause = createdAudios[0].pause;
    createdAudios[0].pause = vi.fn(() => {
      events.push('audio:pause-0');
      return origPause();
    });

    fireEvent.click(container.querySelector('#prep-start-btn') as HTMLButtonElement);
    expect(events.slice(0, 2)).toEqual(['audio:pause-0', 'recorder:part3']);
    expect(container.querySelector('#state-prep details[data-speaking-vocab-hints]')).toBeNull();

    // If Part 3 direct startRecording fails/is denied while inline recording stays closed, hints recover cleanly.
    (window as any).PracticeRecorder = { isStarting: () => false };
    act(() => {
      (window as any).__averClearSpeakingVocabHintVeto?.('prep');
      controller.updateView('recording', { errorVisible: true, error: 'Bạn đã từ chối quyền microphone.', substate: 'idle' });
    });
    expect(container.querySelector('#state-prep details[data-speaking-vocab-hints="T09"]')).not.toBeNull();

    // Switch to Part 2 prep (p2b): read-only guard keeps Part 2 hints visible while prep time remains.
    let readOnlyBlocked = true;
    (window as any).PracticeApp.startP2SpeakingEarly = () => {
      if (readOnlyBlocked) {
        events.push('recorder:part2-readonly-skip');
        return;
      }
      (window as any).__averStopSpeakingVocabHintAudio?.('p2');
      events.push('recorder:part2-early');
    };
    act(() => {
      controller.currentState = 'p2b';
      controller.updateView('frame', { sessionPart: 2, sessionMode: 'practice' });
      controller.updateView('recording', { errorVisible: false, error: '', substate: 'idle' });
      controller.updateView('part2', { topic: 'Cities', prepTimer: '0:30', notesRevision: 1 });
    });
    const earlyBtn = within(container.querySelector('#state-p2b') as HTMLElement).getByRole('button', { name: /Bắt đầu nói ngay/i });
    fireEvent.click(earlyBtn);
    expect(events.at(-1)).toBe('recorder:part2-readonly-skip');
    expect(container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]')).not.toBeNull();

    // Now unblocked, play hint audio and double-click early start while mic permission is pending.
    readOnlyBlocked = false;
    (window as any).PracticeRecorder = { isStarting: () => true };
    const p2bDetails = container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    fireEvent.click(within(p2bDetails).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    const origPause1 = createdAudios[1].pause;
    createdAudios[1].pause = vi.fn(() => {
      events.push('audio:pause-1');
      return origPause1();
    });

    fireEvent.click(earlyBtn);
    fireEvent.click(earlyBtn);
    expect(events.slice(3, 6)).toEqual(['audio:pause-1', 'recorder:part2-early', 'recorder:part2-early']);
    expect(container.querySelector('#state-p2b details[data-speaking-vocab-hints]')).toBeNull();

    // Owning start settles unsuccessfully with !isStarting() -> restores Part 2 hints.
    (window as any).PracticeRecorder = { isStarting: () => false };
    act(() => {
      (window as any).__averClearSpeakingVocabHintVeto?.('p2');
    });
    expect(container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]')).not.toBeNull();

    // Fresh prep question (notesRevision: 2) + prep-expiry hook stops audio before starting recorder.
    act(() => {
      controller.updateView('part2', { topic: 'Cities', prepTimer: '0:10', notesRevision: 2 });
    });
    const p2bDetails2 = container.querySelector('#state-p2b details[data-speaking-vocab-hints="T09"]') as HTMLDetailsElement;
    expect(p2bDetails2).not.toBeNull();
    fireEvent.click(within(p2bDetails2).getByRole('button', { name: 'Nghe phát âm Metropolis' }));
    const origPause2 = createdAudios[2].pause;
    createdAudios[2].pause = vi.fn(() => {
      events.push('audio:pause-2');
      return origPause2();
    });

    act(() => {
      (window as any).__averStopSpeakingVocabHintAudio('p2');
      events.push('recorder:part2-expiry');
    });
    expect(events.slice(6, 8)).toEqual(['audio:pause-2', 'recorder:part2-expiry']);
    expect(container.querySelector('#state-p2b details[data-speaking-vocab-hints]')).toBeNull();

    delete (window as any).PracticeApp;
    delete (window as any).PracticeRecorder;
  });

  function installDialogModalSpies() {
    const origShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
    const origClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      writable: true,
      value: showModalSpy,
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      writable: true,
      value: closeSpy,
    });
    const restore = () => {
      if (origShowModal) {
        Object.defineProperty(HTMLDialogElement.prototype, 'showModal', origShowModal);
      } else {
        delete (HTMLDialogElement.prototype as any).showModal;
      }
      if (origClose) {
        Object.defineProperty(HTMLDialogElement.prototype, 'close', origClose);
      } else {
        delete (HTMLDialogElement.prototype as any).close;
      }
    };
    return { showModalSpy, restore };
  }

  it('aborts in-flight hints request on recording start and prevents delayed 401 from opening SessionExpiredGate or navigating to login', async () => {
    const { showModalSpy, restore: restoreDialog } = installDialogModalSpies();

    const locationNavigations: string[] = [];
    const actualWindow = window;
    const fakeLocation = {
      hostname: 'localhost',
      pathname: '/practice/session',
      search: '?session_id=session-3317',
      _href: 'http://localhost:3000/practice/session?session_id=session-3317',
      get href() {
        return this._href;
      },
      set href(next: string) {
        locationNavigations.push(`href:${next}`);
        this._href = next;
      },
      replace: vi.fn((next: string) => {
        locationNavigations.push(`replace:${next}`);
      }),
      assign: vi.fn((next: string) => {
        locationNavigations.push(`assign:${next}`);
      }),
    };
    vi.stubGlobal(
      'window',
      new Proxy(actualWindow, {
        get(target, key) {
          if (key === 'location') return fakeLocation;
          return Reflect.get(target, key, target);
        },
      }),
    );

    let resolveDeferredHints!: (response: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveDeferredHints = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    vi.resetModules();
    await import('@/public/js/api.js');

    let expiredAnnouncements = 0;
    const onExpired = () => {
      expiredAnnouncements += 1;
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);

    try {
      const controller = new SpeakingPlayerController({ document });
      controller.currentState = 'prep';
      controller.updateView('frame', {
        sessionPart: 3,
        sessionMode: 'practice',
        isClassAssignment: false,
      });
      controller.updateView('prep', {
        partBadge: 'Part 3',
        topic: 'Cities',
        questionText: 'How have cities changed?',
        inlineRecordingVisible: false,
      });

      const { container } = render(
        <>
          <PracticePageShell player={controller as any} />
          <SessionExpiredGate />
        </>,
      );

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      expect(String(fetchMock.mock.calls[0][0])).toContain('/api/advanced-vocab/hints/T09?n=6');
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);

      // Learner begins recording while the hints request is still pending.
      act(() => {
        controller.updateView('prep', { inlineRecordingVisible: true });
        controller.updateView('recording', { substate: 'recording', timer: '0:01' });
      });

      expect(container.querySelector('#state-prep details[data-speaking-vocab-hints]')).toBeNull();
      expect(capturedSignal?.aborted).toBe(true);

      // Delayed 401 settles after recording has started -> must neither open SessionExpiredGate nor navigate.
      await act(async () => {
        resolveDeferredHints(
          new Response(JSON.stringify({ detail: 'Token expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(showModalSpy).not.toHaveBeenCalled();
      expect(expiredAnnouncements).toBe(0);
      expect(locationNavigations).toEqual([]);
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      restoreDialog();
    }
  });

  it('does not trigger SessionExpiredGate or login navigation when hints return 401 before recording starts', async () => {
    const { showModalSpy, restore: restoreDialog } = installDialogModalSpies();

    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: 'Token expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    vi.resetModules();
    await import('@/public/js/api.js');

    let expiredAnnouncements = 0;
    const onExpired = () => {
      expiredAnnouncements += 1;
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);

    try {
      const controller = new SpeakingPlayerController({ document });
      controller.currentState = 'p2b';
      controller.updateView('frame', {
        sessionPart: 2,
        sessionMode: 'practice',
        isClassAssignment: false,
      });
      controller.updateView('part2', {
        topic: 'Cities',
        prepTimer: '0:45',
      });

      const { container } = render(
        <>
          <PracticePageShell player={controller as any} />
          <SessionExpiredGate />
        </>,
      );

      await waitFor(() => {
        expect(
          within(container.querySelector('#state-p2b') as HTMLElement).getByText(
            'Chưa tải được gợi ý từ vựng lúc này.',
          ),
        ).toBeTruthy();
      });

      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(showModalSpy).not.toHaveBeenCalled();
      expect(expiredAnnouncements).toBe(0);
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      restoreDialog();
    }
  });
});
