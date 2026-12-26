import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-sc', email: 'sc@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let apiGet: ReturnType<typeof vi.fn>;
let apiGetWith: ReturnType<typeof vi.fn>;
let apiPost: ReturnType<typeof vi.fn>;
let apiPostWith: ReturnType<typeof vi.fn>;

function makePaper(testType: 'full' | 'practice' = 'full') {
  return {
    id: 'LIS-SC-1',
    title: 'Cambridge Sound Check Paper',
    test_type: testType,
    audio_url: 'https://cdn.test/full.mp3',
    audio_duration_seconds: 120,
    sections: [{
      section_num: 1,
      exercises: [{
        id: 'ex-1',
        payload: {
          questions: [{ q_num: 1, prompt: 'Write the ____' }],
        },
      }],
    }],
  };
}

function setupApi(opts: {
  testType?: 'full' | 'practice';
  inProgressAttempt?: Record<string, unknown> | null;
  admissionRequired?: boolean;
} = {}) {
  const paper = makePaper(opts.testType ?? 'full');
  let created = false;
  apiGet.mockImplementation(async (path: string) => {
    if (opts.admissionRequired && !created) {
      throw Object.assign(new Error('Admission required'), {
        status: 409,
        detail: { reason: 'admission_required' },
      });
    }
    if (path.includes('/attempts/in-progress')) {
      if (opts.inProgressAttempt) return { attempt: opts.inProgressAttempt };
      if (!created) return { attempt: null };
      return {
        attempt: {
          attempt_id: 'att-sc-1',
          started_at: '2026-12-11T00:00:00Z',
          renderer_affinity: 'next',
          attempt_purpose: 'practice',
          answers: [],
        },
      };
    }
    if (path.includes('/api/listening/tests/LIS-SC-1')) {
      return paper;
    }
    return {};
  });
  apiGetWith.mockImplementation(async (path: string) => (path.startsWith('/api/listening/tests/LIS-SC-1') ? paper
    : { attempt_id: opts.inProgressAttempt?.attempt_id ?? 'att-sc-1', protocol: 'question-cas-v1', review_flags: [] }));
  apiPost.mockResolvedValue({ renderer_affinity: 'next' });
  apiPostWith.mockImplementation(async (path: string) => {
    if (path.includes('/write-lease')) return { token: 'tok-sc-1', ttl_seconds: 60 };
    if (path.includes('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.includes('/attempts')) {
      created = true;
      return { attempt_id: 'att-sc-1' };
    }
    return {};
  });
}

beforeEach(() => {
  localStorage.clear();
  apiGet = vi.fn();
  apiGetWith = vi.fn();
  apiPost = vi.fn();
  apiPostWith = vi.fn();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: apiGet,
      getWith: apiGetWith,
      post: apiPost,
      postWith: apiPostWith,
      patch: vi.fn(),
      patchWith: vi.fn(),
    },
  });
  Object.defineProperty(window, 'MockHook', {
    configurable: true,
    value: { active: () => false, attach: vi.fn(async () => {}) },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.className = '';
  document.body.inert = false;
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('LIS-SOUND-CHECK-1 — prestart Sound check & unified volume state', () => {
  it('(a) shows Sound check on full tests only, hiding it on practice and mockEmbed', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'full' });
    render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    expect(within(box).getByText('Put on your headphones and play the sample. Adjust the volume until you can hear it clearly.')).toBeTruthy();
    expect(within(box).getByText(/The sample is not part of the test\./)).toBeTruthy();
    expect(within(box).getByText('The sample is not part of the test. The test has not started.')).toBeTruthy();
    expect(box.textContent).not.toMatch(/timer/i);
    const sampleAudio = box.querySelector('audio') as HTMLAudioElement;
    expect(sampleAudio.getAttribute('src')).toBe('/audio/sound-check.mp3');
    cleanup();

    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'practice' });
    render(<ListeningTestSession />);
    await screen.findByRole('button', { name: 'Start test' });
    expect(screen.queryByRole('region', { name: 'Sound check' })).toBeNull();
    cleanup();

    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1&mock_embed=1&sitting_id=sit-1');
    setupApi({ testType: 'full' });
    render(<ListeningTestSession />);
    await waitFor(() => {
      expect(apiPostWith.mock.calls.some(([path]) => String(path).includes('/attempts'))).toBe(true);
    });
    expect(screen.queryByRole('region', { name: 'Sound check' })).toBeNull();
  });

  it('(a2) keeps the timer sentence before a mock sitting', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1&sitting_id=sit-1');
    setupApi({ testType: 'full' });
    render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    expect(within(box).getByText('The sample is not part of the test. The timer has not started.')).toBeTruthy();
  });

  it('(b) playing the sample uses the dedicated <audio> without starting or posting an attempt', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'full' });
    render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    const playBtn = within(box).getByRole('button', { name: 'Play sample' });
    const sampleAudio = box.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(sampleAudio, 'paused', { configurable: true, get: () => true });

    fireEvent.click(playBtn);
    await waitFor(() => {
      expect(within(box).getByRole('button', { name: 'Pause sample' })).toBeTruthy();
    });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(apiPostWith).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start test' })).toBeTruthy();
  });

  it('(c)-(d) carries prestart volume 0.5 into inprogress audio & slider, and preserves 0.8 across audioReloadKey reloads', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'full' });
    const { container } = render(<ListeningTestSession />);

    const sampleSlider = await screen.findByLabelText('Sound check volume') as HTMLInputElement;
    fireEvent.change(sampleSlider, { target: { value: '50' } });
    expect(sampleSlider.value).toBe('50');

    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));

    const roomSlider = await screen.findByLabelText('Volume') as HTMLInputElement;
    expect(roomSlider.value).toBe('50');
    const roomAudio = container.querySelector('section.ft-sticky audio') as HTMLAudioElement;
    expect(roomAudio).toBeTruthy();
    await waitFor(() => {
      expect(roomAudio.volume).toBe(0.5);
    });

    fireEvent.change(roomSlider, { target: { value: '80' } });
    expect(roomSlider.value).toBe('80');
    expect(roomAudio.volume).toBe(0.8);

    // Trigger audio error -> Reload audio -> increments audioReloadKey and remounts <audio>
    fireEvent.error(roomAudio);
    const reloadBtn = await screen.findByRole('button', { name: 'Reload audio' });
    fireEvent.click(reloadBtn);

    await waitFor(() => {
      const reloadedAudio = container.querySelector('section.ft-sticky audio') as HTMLAudioElement;
      expect(reloadedAudio).toBeTruthy();
      expect(reloadedAudio).not.toBe(roomAudio);
      expect(reloadedAudio.volume).toBe(0.8);
    });
    expect((screen.getByLabelText('Volume') as HTMLInputElement).value).toBe('80');
  });

  it('(e) keeps Sound check visible when resumeAvailable is true while hiding The test has not started', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({
      testType: 'full',
      inProgressAttempt: {
        attempt_id: 'att-res-1',
        started_at: '2026-12-11T00:00:00Z',
        renderer_affinity: 'next',
        attempt_purpose: 'practice',
        answers: [{ q_num: 1, user_answer: 'library' }],
      },
    });
    render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    expect(within(box).getByRole('button', { name: 'Play sample' })).toBeTruthy();
    expect(within(box).getByText('The sample is not part of the test.')).toBeTruthy();
    expect(within(box).queryByText(/The test has not started\./)).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume test' })).toBeTruthy();
  });

  it('(f) renders Sound check in ListeningTestRoom prestart for write_guarded resume attempts and preserves prestart volume', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({
      testType: 'full',
      inProgressAttempt: {
        attempt_id: 'att-guarded-1',
        started_at: '2026-12-11T00:00:00Z',
        renderer_affinity: 'next',
        attempt_purpose: 'practice',
        write_guarded: true,
        answers: [{ q_num: 1, user_answer: 'library' }],
      },
    });
    const { container } = render(<ListeningTestSession />);

    const prestartShell = await waitFor(() => {
      const el = container.querySelector('[data-exam-room-prestart]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    const box = within(prestartShell).getByRole('region', { name: 'Sound check' });
    expect(within(box).getByRole('button', { name: 'Play sample' })).toBeTruthy();
    expect(within(box).getByText('The sample is not part of the test.')).toBeTruthy();
    expect(within(box).queryByText(/The test has not started\./)).toBeNull();

    const sampleSlider = within(box).getByLabelText('Sound check volume') as HTMLInputElement;
    fireEvent.change(sampleSlider, { target: { value: '50' } });
    expect(sampleSlider.value).toBe('50');

    fireEvent.click(within(prestartShell).getByRole('button', { name: 'Resume test' }));
    const roomSlider = await screen.findByLabelText('Volume') as HTMLInputElement;
    expect(roomSlider.value).toBe('50');
    await waitFor(() => {
      const roomAudio = container.querySelector('audio') as HTMLAudioElement;
      expect(roomAudio).toBeTruthy();
      expect(roomAudio.volume).toBe(0.5);
    });
  });

  it('(g) ignores AbortError on fast sample pause and surfaces role=alert on sample load or non-abort playback failure', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'full' });
    render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    const sampleAudio = box.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(sampleAudio, 'paused', { configurable: true, get: () => true });

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValueOnce(
      Object.assign(new Error('interrupted'), { name: 'AbortError' }),
    );
    fireEvent.click(within(box).getByRole('button', { name: 'Play sample' }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1));
    expect(within(box).queryByRole('alert')).toBeNull();

    fireEvent.error(sampleAudio);
    expect(await within(box).findByRole('alert')).toBeTruthy();
  });

  it('(h) renders Sound check on 409 admission_required in both non-room and examRoom prestart, and starts attempt cleanly', async () => {
    for (const useRoom of [false, true]) {
      window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
      if (useRoom) {
        Object.assign(window, { __AVER_RUNTIME_CONFIG__: { examRoomSurfaces: ['listening'] } });
      } else {
        delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
      }
      setupApi({ testType: 'full', admissionRequired: true });
      const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause');
      const { container } = render(<ListeningTestSession />);

      const box = await screen.findByRole('region', { name: 'Sound check' });
      const sampleAudio = box.querySelector('audio') as HTMLAudioElement;
      expect(sampleAudio.getAttribute('src')).toBe('/audio/sound-check.mp3');
      if (useRoom) {
        expect(container.querySelector('[data-exam-room-prestart]')).toBeTruthy();
      }

      const sampleSlider = within(box).getByLabelText('Sound check volume') as HTMLInputElement;
      fireEvent.change(sampleSlider, { target: { value: '45' } });
      fireEvent.click(within(box).getByRole('button', { name: 'Play sample' }));
      await waitFor(() => expect(within(box).getByRole('button', { name: 'Pause sample' })).toBeTruthy());

      fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
      await waitFor(() => {
        expect(apiPostWith.mock.calls.some(([path]) => String(path).endsWith('/attempts'))).toBe(true);
      });
      expect(pauseSpy).toHaveBeenCalled();

      const roomSlider = await screen.findByLabelText('Volume') as HTMLInputElement;
      expect(roomSlider.value).toBe(useRoom ? '0.45' : '45');
      cleanup();
      vi.clearAllMocks();
    }
  });

  it('(i) pauses playing sample audio when ListeningTestSession unmounts after loading -> prestart', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-SC-1');
    setupApi({ testType: 'full' });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause');
    const { unmount } = render(<ListeningTestSession />);

    const box = await screen.findByRole('region', { name: 'Sound check' });
    const sampleAudio = box.querySelector('audio') as HTMLAudioElement;
    Object.defineProperty(sampleAudio, 'paused', { configurable: true, get: () => true });

    fireEvent.click(within(box).getByRole('button', { name: 'Play sample' }));
    await waitFor(() => expect(within(box).getByRole('button', { name: 'Pause sample' })).toBeTruthy());
    expect(pauseSpy).not.toHaveBeenCalled();

    unmount();
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(pauseSpy.mock.instances[0]).toBe(sampleAudio);
  });
});
