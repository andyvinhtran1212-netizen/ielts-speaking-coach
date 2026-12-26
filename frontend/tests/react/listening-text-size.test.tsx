import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function makeTestPaper(testType: 'mini' | 'full') {
  return {
    id: `paper-${testType}`,
    title: `Listening ${testType}`,
    test_type: testType,
    audio_url: 'https://audio.fixture.test/paper.wav',
    sections: [{
      section_num: 1,
      title: 'Part 1',
      exercises: [{
        id: 'ex-1',
        exercise_type: 'dictation_gap_fill',
        payload: {
          questions: [{ q_num: 1, prompt: 'Name: ____' }],
          template: { heading: 'Notes', groups: [{ heading: 'Info', items: [{ q_num: 1, prefix: 'Name:' }] }] },
        },
      }],
    }],
  };
}

let api: Record<string, ReturnType<typeof vi.fn>>;
let started: boolean;

function makeAttempt(purpose: string) {
  return {
    attempt_id: 'att-1',
    started_at: new Date().toISOString(),
    time_limit_minutes: 40,
    answers: [],
    renderer_affinity: 'next',
    attempt_purpose: purpose,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  delete document.body.dataset.textSize;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/listening/test/session?id=paper-mini&admin_preview=1');

  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  started = false;

  api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/in-progress')) return { attempt: started ? makeAttempt('full_test') : null };
      return makeTestPaper('mini');
    }),
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: started ? makeAttempt('full_test') : null };
      return { attempt_id: 'att-1', status: 'in_progress' };
    }),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      if (path.includes('/attempts')) {
        started = true;
        return makeAttempt('full_test');
      }
      return { renderer_affinity: 'next' };
    }),
    patch: vi.fn(async () => ({ ok: true })),
    patchWith: vi.fn(async () => ({ ok: true })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete document.body.dataset.textSize;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

describe('Listening text size preference', () => {
  it('reads stored ielts-text-size on mount without overwriting localStorage', async () => {
    localStorage.setItem('ielts-text-size', 'large');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    render(<ListeningTestSession />);
    const select = (await screen.findByLabelText('Text size')) as HTMLSelectElement;

    expect(select.value).toBe('large');
    expect(document.body.dataset.textSize).toBe('large');
    expect(setItemSpy).not.toHaveBeenCalledWith('ielts-text-size', expect.anything());
  });

  it('normalizes invalid stored value to medium without overwriting storage on initial mount', async () => {
    localStorage.setItem('ielts-text-size', 'huge');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    render(<ListeningTestSession />);
    const select = (await screen.findByLabelText('Text size')) as HTMLSelectElement;

    expect(select.value).toBe('medium');
    expect(document.body.dataset.textSize).toBe('medium');
    expect(setItemSpy).not.toHaveBeenCalledWith('ielts-text-size', expect.anything());
    expect(localStorage.getItem('ielts-text-size')).toBe('huge');
  });

  it('persists changes to localStorage and body.dataset.textSize in practice mode', async () => {
    render(<ListeningTestSession />);
    const select = (await screen.findByLabelText('Text size')) as HTMLSelectElement;

    expect(select.value).toBe('medium');
    expect(document.body.dataset.textSize).toBe('medium');

    fireEvent.change(select, { target: { value: 'small' } });
    expect(select.value).toBe('small');
    expect(document.body.dataset.textSize).toBe('small');
    expect(localStorage.getItem('ielts-text-size')).toBe('small');

    fireEvent.change(select, { target: { value: 'large' } });
    expect(select.value).toBe('large');
    expect(document.body.dataset.textSize).toBe('large');
    expect(localStorage.getItem('ielts-text-size')).toBe('large');
  });

  it('restores document.body.dataset.textSize on unmount (deleted when unset, restored when previously set)', async () => {
    localStorage.setItem('ielts-text-size', 'large');
    const first = render(<ListeningTestSession />);
    await screen.findByLabelText('Text size');
    expect(document.body.dataset.textSize).toBe('large');

    first.unmount();
    expect('textSize' in document.body.dataset).toBe(false);

    document.body.dataset.textSize = 'small';
    const second = render(<ListeningTestSession />);
    await screen.findByLabelText('Text size');
    expect(document.body.dataset.textSize).toBe('large');

    second.unmount();
    expect(document.body.dataset.textSize).toBe('small');
  });

  it('renders the Text size control in full test mode alongside Volume', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=paper-full');
    api.get.mockImplementation(async (path: string) => (
      path.includes('/in-progress') ? { attempt: started ? makeAttempt('full_test') : null } : makeTestPaper('full')
    ));
    localStorage.setItem('ielts-text-size', 'small');

    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));

    const select = (await screen.findByLabelText('Text size')) as HTMLSelectElement;
    expect(screen.getByLabelText('Volume')).toBeTruthy();
    expect(select.value).toBe('small');
    expect(document.body.dataset.textSize).toBe('small');

    fireEvent.change(select, { target: { value: 'large' } });
    await waitFor(() => {
      expect(document.body.dataset.textSize).toBe('large');
      expect(localStorage.getItem('ielts-text-size')).toBe('large');
    });
  });

  it('renders the Text size control when Listening runs inside the shared exam room', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=paper-mini');
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
    started = true;
    api.get.mockImplementation(async (path: string) => (
      path.includes('/in-progress') ? { attempt: makeAttempt('practice') } : makeTestPaper('mini')
    ));
    api.getWith.mockImplementation(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: makeAttempt('practice') };
      return { attempt_id: 'att-1', status: 'in_progress' };
    });

    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    const select = (await screen.findByLabelText('Text size')) as HTMLSelectElement;
    expect(screen.getByLabelText('Volume')).toBeTruthy();

    fireEvent.change(select, { target: { value: 'large' } });
    expect(document.body.dataset.textSize).toBe('large');
    expect(localStorage.getItem('ielts-text-size')).toBe('large');
  });
});
