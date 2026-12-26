import { webcrypto } from 'node:crypto';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { freshDraftDocument } from '../helpers/fresh-draft-document';

const navState = vi.hoisted(() => ({
  params: new URLSearchParams('from=skill&skill=skimming'),
  user: { id: 'skim-learner-1', email: 'skim@example.test' },
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => navState.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: navState.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({ isLearnerTabPersistenceSupported: () => true }));

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await webcrypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const BODY_MD = 'Skimming reveals the central argument quickly without reading every detail.';
const TRANS_VI = 'Đọc lướt giúp nắm luận điểm chính nhanh chóng.';
const EVIDENCE_SOURCE = 'central argument quickly';

async function buildSkimDetail({
  slug = 'skim-article-1',
  skillFocus = 'skimming' as string | null,
  wordCount = 600 as number | null,
  questionCount = 2,
}: {
  slug?: string;
  skillFocus?: string | null;
  wordCount?: number | null;
  questionCount?: number;
} = {}) {
  const sourceSha = await sha256Hex(BODY_MD);
  const translationSha = await sha256Hex(TRANS_VI);
  return {
    id: `passage-${slug}`,
    slug,
    title: `Skim Passage ${slug}`,
    skill_focus: skillFocus,
    word_count: wordCount,
    estimated_minutes: 6,
    body_markdown: BODY_MD,
    translation_vi: TRANS_VI,
    glossary: [{ term: 'Skimming', definition: 'Đọc lướt tìm ý chính.' }],
    grammar_focus: [
      {
        title: 'Participle clause',
        example: '**Skimming** helps learners move fast.',
        explanation: 'Acts as subject.',
      },
    ],
    practice_support: {
      schema_version: 1,
      source_sha256: sourceSha,
      translation_sha256: translationSha,
      units: [],
      illustrations: [],
    },
    questions: Array.from({ length: questionCount }, (_, idx) => ({
      q_num: idx + 1,
      question_type: 'gap_text',
      prompt: `Question ${idx + 1}`,
      payload: {},
    })),
    evidenceSourceSha: sourceSha,
  };
}

function setupDetailApi(detail: Awaited<ReturnType<typeof buildSkimDetail>>, library: 'skill' | 'vocab' = 'skill') {
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith(`/api/reading/${library}/${detail.slug}`)) return detail;
    if (path.startsWith(`/api/reading/${library}?`)) {
      return { items: [{ slug: detail.slug, title: detail.title }], total: 1 };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  const post = vi.fn(async (_path: string, body: { answers: Array<{ q_num: number }> }) => {
    const qNum = body.answers[0].q_num;
    return {
      results: [
        {
          q_num: qNum,
          correct: true,
          expected: 'main idea',
          explanation: 'Matches passage argument.',
          evidence: qNum === 1
            ? {
                source: EVIDENCE_SOURCE,
                precision: 'quote',
                source_sha256: detail.evidenceSourceSha,
                illustrations: [],
              }
            : null,
        },
      ],
    };
  });
  const postWith = vi.fn(async () => ({ links: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post, postWith } });
  return { getWith, post, postWith };
}

async function renderSkimDetail(
  detailOpts?: Parameters<typeof buildSkimDetail>[0],
  library: 'skill' | 'vocab' = 'skill',
) {
  const detail = await buildSkimDetail(detailOpts);
  const api = setupDetailApi(detail, library);
  const view = render(
    <StrictMode>
      <ReadingDetail library={library} slug={detail.slug} />
    </StrictMode>,
  );
  await screen.findByRole('textbox', { name: 'Câu 1' });
  return { detail, api, view };
}

beforeEach(() => {
  navState.params = new URLSearchParams('from=skill&skill=skimming');
  freshDraftDocument();
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn() } });
  Object.defineProperty(window, 'renderMarkdown', {
    configurable: true,
    value: (text: string) => DOMPurify.sanitize(marked.parse(text) as string),
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.name = '';
});

describe('D-198 / READING-SKIM-TIMER-1', () => {
  it('only renders the skim toggle on /reading/skill when skillFocus is skimming', async () => {
    await renderSkimDetail({ slug: 'skim-only', skillFocus: 'skimming', wordCount: 600 }, 'skill');
    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toContain('2 phút');
    expect(screen.queryByRole('timer')).toBeNull();
    cleanup();

    for (const nonSkim of ['scanning', 'detail', null] as const) {
      await renderSkimDetail({ slug: `non-skim-${String(nonSkim)}`, skillFocus: nonSkim }, 'skill');
      expect(screen.queryByRole('switch', { name: /Luyện có giờ/ })).toBeNull();
      cleanup();
    }

    await renderSkimDetail({ slug: 'vocab-skim', skillFocus: 'skimming' }, 'vocab');
    expect(screen.queryByRole('switch', { name: /Luyện có giờ/ })).toBeNull();
  });

  it.each([
    { wordCount: null, expectedMinutes: '2 phút', expectedClock: '2:00' },
    { wordCount: 0, expectedMinutes: '2 phút', expectedClock: '2:00' },
    { wordCount: 300, expectedMinutes: '1 phút', expectedClock: '1:00' },
    { wordCount: 301, expectedMinutes: '2 phút', expectedClock: '2:00' },
    { wordCount: 601, expectedMinutes: '3 phút', expectedClock: '3:00' },
    { wordCount: 2000, expectedMinutes: '3 phút', expectedClock: '3:00' },
  ])('calculates duration for wordCount=$wordCount as $expectedClock', async ({ wordCount, expectedMinutes, expectedClock }) => {
    await renderSkimDetail({ slug: `dur-${String(wordCount)}`, wordCount });
    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    expect(toggle.textContent).toContain(expectedMinutes);
    fireEvent.click(toggle);
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toBe(expectedClock);
    expect(timer.getAttribute('aria-live')).toBe('off');
  });

  it('uses aria-live="off" on timer and announces politely exactly twice (at 30s and 0:00)', async () => {
    const { api } = await renderSkimDetail({ slug: 'a11y-announce', wordCount: 600 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    fireEvent.click(toggle);

    const timer = screen.getByRole('timer');
    expect(timer.getAttribute('aria-live')).toBe('off');

    const liveStatus = toggle.closest('.rv-skim-controls')!.querySelector('[aria-live="polite"]')!;
    expect(liveStatus.textContent).toBe('');

    act(() => { vi.advanceTimersByTime(89_000); });
    expect(screen.getByRole('timer').textContent).toBe('0:31');
    expect(liveStatus.textContent).toBe('');

    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByRole('timer').textContent).toBe('0:30');
    expect(liveStatus.textContent).toBe('Còn 30 giây đọc lướt.');

    act(() => { vi.advanceTimersByTime(29_000); });
    expect(screen.getByRole('timer').textContent).toBe('0:01');
    expect(liveStatus.textContent).toBe('Còn 30 giây đọc lướt.');

    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByRole('timer').textContent).toBe('0:00');
    expect(liveStatus.textContent).toContain('Đã hết giờ đọc lướt');

    // No network calls triggered by toggle or expiry.
    expect(api.post).not.toHaveBeenCalled();
  });

  it('collapses reader & tablist without unmounting ReadingPanes, moves focus if inside reader, preserves drafts, and restores on Mở lại bài', async () => {
    const { view } = await renderSkimDetail({ slug: 'collapse-reopen', wordCount: 300 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const q1 = screen.getByRole('textbox', { name: 'Câu 1' }) as HTMLInputElement;
    fireEvent.change(q1, { target: { value: 'draft main idea' } });

    const translationTab = screen.getByRole('tab', { name: 'Bài dịch' });
    fireEvent.click(translationTab);
    expect(translationTab.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('switch', { name: /Luyện có giờ/ }));
    translationTab.focus();
    expect(document.activeElement).toBe(translationTab);

    act(() => { vi.advanceTimersByTime(60_000); });

    const panesWrap = view.container.querySelector('.rv-reader__panes') as HTMLElement;
    expect(panesWrap.hasAttribute('hidden')).toBe(true);
    expect(view.container.querySelector('.rv-panes')).toBeTruthy();

    const reopenBtn = screen.getByRole('button', { name: 'Mở lại bài' });
    expect(screen.getByText('Bài đọc đã thu lại · trả lời theo ý chính bạn nhớ')).toBeTruthy();
    expect(document.activeElement).toBe(reopenBtn);
    expect(q1.value).toBe('draft main idea');

    fireEvent.click(reopenBtn);
    expect(panesWrap.hasAttribute('hidden')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Mở lại bài' })).toBeNull();
    expect(screen.getByRole('switch', { name: /Luyện có giờ/ }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Bài dịch' }).getAttribute('aria-selected')).toBe('true');
    expect(q1.value).toBe('draft main idea');
  });

  it('keeps focus on question input when time expires outside rv-reader', async () => {
    await renderSkimDetail({ slug: 'focus-outside', wordCount: 300 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    fireEvent.click(screen.getByRole('switch', { name: /Luyện có giờ/ }));
    const q1 = screen.getByRole('textbox', { name: 'Câu 1' });
    q1.focus();

    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();
    expect(document.activeElement).toBe(q1);
  });

  it('does NOT reopen on non-final Kiểm tra, reopens on onLocate (with highlight/scroll/onReturn) and on allChecked', async () => {
    const { view } = await renderSkimDetail({ slug: 'locate-and-allchecked', wordCount: 300, questionCount: 2 });
    await screen.findByText(new RegExp(EVIDENCE_SOURCE));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const translationTab = screen.getByRole('tab', { name: 'Bài dịch' });
    fireEvent.click(translationTab);
    fireEvent.click(screen.getByRole('switch', { name: /Luyện có giờ/ }));

    act(() => { vi.advanceTimersByTime(60_000); });
    const panesWrap = view.container.querySelector('.rv-reader__panes') as HTMLElement;
    expect(panesWrap.hasAttribute('hidden')).toBe(true);

    // Non-final Kiểm tra (Question 1 of 2) keeps frame collapsed.
    const q1 = screen.getByRole('textbox', { name: 'Câu 1' });
    fireEvent.change(q1, { target: { value: 'main idea' } });
    fireEvent.click(within(q1.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));
    const locateBtn = await screen.findByRole('button', { name: 'Xem căn cứ trong bài' });
    expect(panesWrap.hasAttribute('hidden')).toBe(true);
    expect(screen.getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();

    // Clicking evidence link reopens frame, switches back to Văn bản gốc, marks evidence, and supports onReturn.
    fireEvent.click(locateBtn);
    expect(panesWrap.hasAttribute('hidden')).toBe(false);
    expect(screen.getByRole('tab', { name: 'Văn bản gốc' }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => {
      const mark = view.container.querySelector('.rp-evidence');
      expect(mark?.textContent).toContain(EVIDENCE_SOURCE);
    });
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Trở lại câu 1' }));
    expect(document.activeElement?.id).toBe('rq-card-1');

    // Now test allChecked auto-reopen from collapsed state on a fresh timer run.
    fireEvent.click(screen.getByRole('switch', { name: /Luyện có giờ/ })); // OFF
    fireEvent.click(screen.getByRole('switch', { name: /Luyện có giờ/ })); // ON
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(panesWrap.hasAttribute('hidden')).toBe(true);

    const q2 = screen.getByRole('textbox', { name: 'Câu 2' });
    fireEvent.change(q2, { target: { value: 'final answer' } });
    fireEvent.click(within(q2.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));

    await waitFor(() => expect(panesWrap.hasAttribute('hidden')).toBe(false));
    expect(screen.queryByRole('button', { name: 'Mở lại bài' })).toBeNull();
  });

  it('guards toggle and retryExercise against reopening collapsed reader, handles throttled deadline jumps, and closes open ReadingDialog cleanly', async () => {
    const { view } = await renderSkimDetail({ slug: 'r2-regressions', wordCount: 300, questionCount: 1 });
    await screen.findByText(new RegExp(EVIDENCE_SOURCE));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    // Complete Q1 so allChecked is already true BEFORE timer starts.
    const q1 = screen.getByRole('textbox', { name: 'Câu 1' });
    fireEvent.change(q1, { target: { value: 'main idea' } });
    fireEvent.click(within(q1.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByRole('button', { name: 'Xem căn cứ trong bài' });

    // Start timer, open glossary ReadingDialog (focus moves inside dialog inside articleRef), then simulate a 60s throttled jump in 1 tick.
    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Định nghĩa: Skimming' }));
    expect(screen.getByRole('dialog')).toBeTruthy();

    vi.setSystemTime(Date.now() + 60_000);
    act(() => { vi.advanceTimersByTime(1_000); });

    const panesWrap = view.container.querySelector('.rv-reader__panes') as HTMLElement;
    expect(panesWrap.hasAttribute('hidden')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    const reopenBtn = screen.getByRole('button', { name: 'Mở lại bài' });
    expect(document.activeElement).toBe(reopenBtn);

    // Clicking toggle switch while collapsed is disabled and must NOT reopen reader.
    expect(toggle.hasAttribute('disabled')).toBe(true);
    fireEvent.click(toggle);
    expect(panesWrap.hasAttribute('hidden')).toBe(true);
    expect(screen.getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();

    // Clicking Làm lại (when allChecked was true before expiry) clears answers but preserves collapsed reader.
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại' }));
    expect((screen.getByRole('textbox', { name: 'Câu 1' }) as HTMLInputElement).value).toBe('');
    expect(panesWrap.hasAttribute('hidden')).toBe(true);
    expect(screen.getByRole('button', { name: 'Mở lại bài' })).toBeTruthy();

    // Clicking Mở lại bài restores reader cleanly, re-enables toggle + restores focus, with no stale dialog.
    fireEvent.click(reopenBtn);
    expect(panesWrap.hasAttribute('hidden')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toggle.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it('announces accurate remaining seconds when returning from a throttled tab at 0:01', async () => {
    await renderSkimDetail({ slug: 'delayed-wakeup-1s', wordCount: 300, questionCount: 1 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    fireEvent.click(toggle);
    const liveStatus = toggle.closest('.rv-skim-controls')!.querySelector('[aria-live="polite"]')!;

    vi.setSystemTime(Date.now() + 59_000);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });

    expect(screen.getByRole('timer').textContent).toBe('0:01');
    expect(liveStatus.textContent).toBe('Còn 1 giây đọc lướt.');
  });

  it('moves focus to Mở lại bài when the focused skim switch is disabled on expiry', async () => {
    await renderSkimDetail({ slug: 'focused-switch-expiry', wordCount: 300, questionCount: 1 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    toggle.focus();
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);

    act(() => { vi.advanceTimersByTime(60_000); });
    const reopenBtn = screen.getByRole('button', { name: 'Mở lại bài' });
    expect(toggle.hasAttribute('disabled')).toBe(true);
    expect(document.activeElement).toBe(reopenBtn);
  });

  it('returns focus to the skim switch when async allChecked auto-reopens while Mở lại bài is focused', async () => {
    await renderSkimDetail({ slug: 'reopen-focus-allchecked', wordCount: 300, questionCount: 1 });
    let resolveCheck!: (value: unknown) => void;
    const deferredCheck = new Promise((resolve) => { resolveCheck = resolve; });
    (window as unknown as { api: { post: ReturnType<typeof vi.fn> } }).api.post = vi.fn(() => deferredCheck);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const toggle = screen.getByRole('switch', { name: /Luyện có giờ/ });
    fireEvent.click(toggle);
    const q1 = screen.getByRole('textbox', { name: 'Câu 1' });
    fireEvent.change(q1, { target: { value: 'main idea' } });
    fireEvent.click(within(q1.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));

    act(() => { vi.advanceTimersByTime(60_000); });
    const reopenBtn = screen.getByRole('button', { name: 'Mở lại bài' });
    reopenBtn.focus();
    expect(document.activeElement).toBe(reopenBtn);

    await act(async () => {
      resolveCheck({
        results: [{ q_num: 1, correct: true, expected: 'main idea', explanation: 'Matches passage argument.', evidence: EVIDENCE_SOURCE }],
      });
      await deferredCheck;
    });

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mở lại bài' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('switch', { name: /Luyện có giờ/ }));
  });
});
