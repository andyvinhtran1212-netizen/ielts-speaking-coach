import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VocabularyStudy } from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/study';

// Item 1044: an answer that failed to send, edited after a reload, is sent as the learner sees it now.
vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }) }));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: async () => ({}) }));

type Body = { client_id: string; index?: number; answer?: string; rating?: string | null; answers?: string[] };
const refused = (message: string) => Object.assign(new Error(message), { status: 409 });
const offline = () => new TypeError('Failed to fetch');

/** Two invented words, and the rules the server applies to an answer (migration 317). */
function server(mode: string) {
  const items = ['lamp', 'river'].map((headword, i) => ({
    card_id: `card-${i}`, prompt: `Nghĩa ${i + 1}`,
    card: mode === 'flashcards' ? { id: `card-${i}`, headword, gloss_vi: `Nghĩa ${i + 1}` } : null,
  }));
  const session: any = { id: 'session-1', set_id: 'set-1', title: 'Invented set', revision: 1, mode, items, answers: [], completed: false, correct: null };
  const receipts = new Map<string, { content: string; reply: any }>();
  const written: Body[] = [];
  return {
    written,
    read: () => structuredClone(session),
    accept(body: Body) {
      const { client_id: id, ...content } = body;
      const known = receipts.get(id);
      if (known) {
        if (known.content !== JSON.stringify(content)) throw refused('replay_conflict');
        return known.reply;
      }
      if (session.completed) throw refused('Phiên đã hoàn tất.');
      if (mode !== 'test' && content.index !== session.answers.length) throw refused('Câu này đã lưu.');
      if (mode === 'flashcards' && !content.rating) throw Object.assign(new Error('Chọn mức nhớ.'), { status: 422 });
      const rows = mode === 'test' ? content.answers! : [content.answer!];
      for (const answer of rows) {
        const index = session.answers.length;
        const expected = ['lamp', 'river'][index];
        session.answers.push({ index, answer, expected, correct: mode === 'flashcards' ? null : answer === expected, rating: content.rating ?? null });
      }
      session.completed = session.answers.length === items.length;
      session.correct = session.answers.filter((row: any) => row.correct).length;
      written.push(body);
      receipts.set(id, { content: JSON.stringify(content), reply: structuredClone(session) });
      return structuredClone(session);
    },
  };
}

let sent: Body[];
let net: (body: Body) => unknown;
let app: ReturnType<typeof server>;

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); sent = []; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function start(mode: string) {
  app = server(mode);
  net = () => { throw offline(); };
  const post = vi.fn(async (_path: string, body: Body) => { sent.push(structuredClone(body)); return net(body); });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => app.read()), post, postWith: post } });
  return render(<VocabularyStudy sessionId="session-1" />);
}
/** Answers what is on screen: `word` in the first box, or `rating` on a card. */
async function answer(mode: string, word: string, rating: string) {
  if (mode === 'flashcards') {
    fireEvent.click(await screen.findByRole('button', { name: 'Lật thẻ xem nghĩa' }));
    fireEvent.click(screen.getByRole('button', { name: rating }));
    return;
  }
  fireEvent.change((await screen.findAllByRole('textbox'))[0], { target: { value: word } });
  fireEvent.click(screen.getByRole('button', { name: mode === 'test' ? 'Nộp bài kiểm tra' : 'Kiểm tra và lưu' }));
}
const again = () => screen.findByRole('button', { name: 'Thử lại' });
const ready = async (mode: string) => { if (mode === 'flashcards') await screen.findByRole('button', { name: 'Lật thẻ xem nghĩa' }); else await screen.findAllByRole('textbox'); };

describe.each(['learn', 'cloze', 'test', 'flashcards'])('%s: an answer that did not reach the server', (mode) => {
  const shown = (word: string, rating: string) => (mode === 'test' ? { answers: [word, ''] }
    : { index: 0, answer: mode === 'flashcards' ? '' : word, rating: mode === 'flashcards' ? rating : null });

  it('edited after a reload: the new answer goes out under a new ID', async () => {
    const page = start(mode);
    await answer(mode, 'lmap', 'Chưa nhớ'); await again();
    page.unmount(); net = (body) => app.accept(body);
    render(<VocabularyStudy sessionId="session-1" />);
    await answer(mode, 'lamp', 'Nhớ');
    await waitFor(() => expect(app.written).toHaveLength(1));
    expect(sent[1]).toEqual({ client_id: expect.any(String), ...shown('lamp', 'good') });
    expect(sent[1].client_id).not.toBe(sent[0].client_id);
  });

  it('sent again after a reload without a change: the same request', async () => {
    const page = start(mode);
    await answer(mode, 'lamp', 'Khó nhớ'); await again();
    page.unmount(); net = (body) => app.accept(body);
    render(<VocabularyStudy sessionId="session-1" />);
    await answer(mode, 'lamp', 'Khó nhớ');
    await waitFor(() => expect(app.written).toHaveLength(1));
    expect(sent[1]).toEqual(sent[0]);
  });

  it('"Thử lại" sends the same request, with the rating of the card', async () => {
    start(mode);
    await answer(mode, 'lamp', 'Khó nhớ');
    const button = await again();
    net = (body) => app.accept(body);
    fireEvent.click(button);
    await waitFor(() => expect(app.written).toHaveLength(1));
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).toMatchObject(shown('lamp', 'hard'));
  });

  it('the old answer landed late: "Thử lại" reads the session, unlocks it and writes nothing', async () => {
    const page = start(mode);
    await answer(mode, 'lmap', 'Chưa nhớ'); await again();
    page.unmount(); net = (body) => app.accept(body);
    render(<VocabularyStudy sessionId="session-1" />);
    await ready(mode);
    app.accept(sent[0]);
    await answer(mode, 'lamp', 'Nhớ');
    fireEvent.click(await again());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull());
    expect(sent).toHaveLength(2);
    expect(app.written).toEqual([sent[0]]);
    if (mode === 'test') {
      expect(await screen.findByText('Phiên học đã hoàn tất')).toBeTruthy();
      return;
    }
    await answer(mode, 'river', 'Nhớ');
    await waitFor(() => expect(app.written).toHaveLength(2));
    expect(app.written[1].index).toBe(1);
  });
});
