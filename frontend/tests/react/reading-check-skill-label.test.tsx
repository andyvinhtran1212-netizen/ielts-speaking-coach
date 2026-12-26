import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// D-432 (item 399): a wrong answer on Reading practice names the skill in
// learner words; a failed check never shows technical words.

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-rd-399' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';

const passage = {
  id: 'passage-399',
  slug: 'skill-label-check',
  title: 'Skill Label Passage',
  body_markdown: 'Paragraph one text.',
  questions: [
    { q_num: 1, question_type: 'short_answer', prompt: 'Who wrote the note?', payload: {} },
  ],
};

let post: ReturnType<typeof vi.fn>;

function installApi(check: () => Promise<unknown>) {
  post = vi.fn(check);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => passage),
      post,
      postWith: vi.fn(async () => ({ links: [] })),
    },
  });
}

async function feedback() {
  return screen.findByText(/^✗ Chưa đúng/, { selector: '.rq-feedback' });
}

async function answerAndCheck() {
  render(<ReadingDetail library="skill" slug="skill-label-check" />);
  const input = (await screen.findByLabelText('Câu 1')) as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'the mayor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
}

function wrong(skillTag: string) {
  return async () => ({
    results: [{ q_num: 1, correct: false, expected: 'the author', skill_tag: skillTag }],
  });
}

describe('Reading practice check: skill label and error copy (READING-CHECK-SKILL-LABEL-1)', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { api?: unknown }).api;
  });

  it('shows the learner label for a known skill tag', async () => {
    installApi(wrong('writer_view_TFNG'));
    await answerAndCheck();
    const status = await feedback();
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toBe("✗ Chưa đúng — kỹ năng cần luyện: Writer's view (T/F/NG). Đáp án: the author");
  });

  it('maps a plain tag too', async () => {
    installApi(wrong('detail'));
    await answerAndCheck();
    expect((await feedback()).textContent).toBe('✗ Chưa đúng — kỹ năng cần luyện: Detail. Đáp án: the author');
  });

  it('shows an unknown tag as it came', async () => {
    installApi(wrong('paraphrase_new'));
    await answerAndCheck();
    expect((await feedback()).textContent).toBe('✗ Chưa đúng — kỹ năng cần luyện: paraphrase_new. Đáp án: the author');
  });

  it('works where Object.hasOwn does not exist (Safari 15.0–15.3)', async () => {
    // jsdom's own CSS code calls Object.hasOwn, so it cannot be deleted for
    // the whole render here. Instead it throws exactly as a missing function
    // would whenever it is asked about the skill-label map, the call this
    // change must not make.
    const original = Object.hasOwn;
    Object.hasOwn = ((target: object, key: PropertyKey) => {
      if (target && Object.prototype.hasOwnProperty.call(target, 'writer_view_TFNG')) {
        throw new TypeError('Object.hasOwn is not a function');
      }
      return original(target, key);
    }) as typeof Object.hasOwn;
    try {
      installApi(wrong('writer_view_TFNG'));
      await answerAndCheck();
      expect((await feedback()).textContent).toBe("✗ Chưa đúng — kỹ năng cần luyện: Writer's view (T/F/NG). Đáp án: the author");
      cleanup();
      installApi(wrong('constructor'));
      await answerAndCheck();
      expect((await feedback()).textContent).toBe('✗ Chưa đúng — kỹ năng cần luyện: constructor. Đáp án: the author');
    } finally {
      Object.hasOwn = original;
    }
  });

  it('a failed check shows plain words, never "contract"', async () => {
    installApi(async () => { throw Object.assign(new Error('boom'), { status: 500 }); });
    await answerAndCheck();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Không kiểm tra được câu này. Bạn thử lại nhé.');
    expect(alert.textContent).not.toMatch(/contract/i);
  });

  it('a malformed check reply also shows the plain words', async () => {
    installApi(async () => ({ results: [] }));
    await answerAndCheck();
    expect((await screen.findByRole('alert')).textContent).toBe('Không kiểm tra được câu này. Bạn thử lại nhé.');
  });

  it('a stale passage (409) still offers "Tải lại bài"', async () => {
    installApi(async () => { throw Object.assign(new Error('stale'), { status: 409 }); });
    await answerAndCheck();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Bài đọc đã thay đổi.');
    expect(screen.getByRole('button', { name: 'Tải lại bài' })).toBeTruthy();
  });
});

describe('Reading practice check: English explanation label (READING-EXPLANATION-EN-LABEL-1, D-466)', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { api?: unknown }).api;
  });

  function withExplanation(explanation: string) {
    return async () => ({
      results: [{ q_num: 1, correct: false, expected: 'the author', skill_tag: 'detail', explanation }],
    });
  }

  it('labels an English explanation', async () => {
    installApi(withExplanation('Line 3 names the author.'));
    await answerAndCheck();
    expect((await feedback()).textContent).toBe(
      '✗ Chưa đúng — kỹ năng cần luyện: Detail. Đáp án: the author — Giải thích (tiếng Anh): Line 3 names the author.',
    );
  });

  it('keeps a Vietnamese explanation as it is', async () => {
    installApi(withExplanation('Dòng 3 nêu tên tác giả.'));
    await answerAndCheck();
    expect((await feedback()).textContent).toBe(
      '✗ Chưa đúng — kỹ năng cần luyện: Detail. Đáp án: the author — Dòng 3 nêu tên tác giả.',
    );
  });
});
