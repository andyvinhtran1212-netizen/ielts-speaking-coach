// WR-RESUBMIT-OLD-TEXT-1 (D-902): after a submission that got no answer, the
// learner edits and submits again. The new text must be the one sent, and when
// the server refuses it the words must stay reachable. The whole page runs here
// with both editors (the exam room and the old one), the real receipt store and
// a fake server that answers like routers/writing_student.py.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'off', accountId: 'u-1' }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { readWritingCopy } from '@/lib/writing-exam-room-model.mjs';
import { clearForeignLocalDrafts, keepLocalDraft, readLocalDraft } from '@/lib/writing-local-draft.mjs';
// Installs the real receipt store on `window`, as the page's layout does.
import '../../public/js/writing-submit-receipt.js';

const receipts = (window as any).WritingSubmitReceipt;
const ME = 'u-1';
const A = 'asg-1';
const PATH = `/api/writing/my-assignments/${A}`;
const PROMPT = { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' };
const essay = (word: string) => Array.from({ length: 260 }, (_, i) => `${word}${i}`).join(' ');
const OLD = essay('old');
const NEW = essay('new');
const KEPT = 'Bản bạn vừa viết chưa được nộp; bạn có thể sao chép lại ở mục Bản viết dở chưa được nộp.';
const CHANGED = 'Bài đã đổi trạng thái hoặc được nộp ở tab khác. Danh sách đã được đồng bộ lại.';
const OTHER_TAB = 'Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.';
const ARCHIVED = { code: 'cohort_archived', message: 'Lớp đã lưu trữ, bài này không nhận bài nộp mới.' };

type Sent = { essay_text: string; request_id: string };
const lost = () => new Error('Failed to fetch');
const refused = (status: number, detail?: unknown) => Object.assign(new Error('refused'), { status, detail });

let sent: Sent[];
let replies: Array<unknown>;
let row: Record<string, unknown>;
let timer: Record<string, unknown>;
let accepted: string | null;
let openRefusal: unknown;
let draft: { draft_text: string; updated_at: string } | null;

/** Each submit takes the next reply; a missing one is an acceptance. An Error is thrown. */
function accept(requestId: string) {
  accepted = requestId;
  draft = null; // the server deletes the draft when it accepts an essay
  row = { ...row, status: 'submitted' };
}
const ack = () => ({ essay_id: 'e-1', assignment_id: A, status: 'submitted' });

beforeEach(() => {
  sent = []; replies = []; accepted = null; openRefusal = null;
  draft = { draft_text: '', updated_at: '2026-12-23T08:00:00Z' };
  row = { id: A, name: 'Bài lớp', status: 'in_progress', renderer_affinity: 'next', writing_prompts: PROMPT };
  timer = { is_timed: false };
  localStorage.clear(); sessionStorage.clear();
  receipts.list(ME).forEach((r: any) => receipts.remove(ME, r.assignmentId));
  resetDraftSavers();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('WritingSubmitReceipt', receipts);
  vi.stubGlobal('WC', { escapeHtml: (value: unknown) => String(value ?? '') });
  const read = async (path: string) => {
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [row] };
    if (path === PATH) return { assignment: row, draft, timer };
    if (path.startsWith(`${PATH}/submission`)) {
      if (!accepted) throw refused(404);
      if (!path.endsWith(accepted)) throw refused(409);
      return ack();
    }
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: [PROMPT] };
    return {};
  };
  const write = async (path: string, body?: any) => {
    if (path.endsWith('/renderer-affinity')) {
      if (openRefusal) throw openRefusal;
      return { renderer_affinity: 'next' };
    }
    if (path.endsWith('/start')) return { started: true, timer };
    if (path === `${PATH}/submit`) {
      sent.push(body);
      const reply = replies.shift();
      if (typeof reply === 'function') return reply(body);
      if (reply) throw reply;
      accept(body.request_id);
      return ack();
    }
    return {};
  };
  vi.stubGlobal('api', {
    get: read, getWith: read, post: write, postWith: write,
    patch: vi.fn(async () => ({})), patchWith: vi.fn(async (_path: string, body: any) => {
      if (accepted) throw refused(409);
      draft = { draft_text: body.draft_text, updated_at: new Date().toISOString() };
      return { assignment_id: A, updated_at: draft.updated_at };
    }),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const box = () => document.querySelector('#modal-essay-textarea') as HTMLTextAreaElement;
const pageNotice = () => document.getElementById('writing-submit-notice')?.textContent ?? '';
const said = () => `${pageNotice()} ${document.querySelector('[data-writing-exam-room-root]')?.textContent ?? ''}`;
const retained = () => document.querySelector<HTMLTextAreaElement>('#retained-drafts textarea')?.value ?? null;
const tabCopy = () => readLocalDraft(sessionStorage, ME, A)?.text ?? null;

describe.each([['exam room', ['writing']], ['old editor', []]])('%s', (_name, surfaces) => {
  const isRoom = surfaces.length > 0;
  const editorOpen = () => (isRoom
    ? document.querySelector('[data-writing-exam-room-root]') !== null
    : document.getElementById('submit-modal')?.classList.contains('hidden') === false);

  /** Loads the page as a fresh visit; `at` opens the assignment straight away. */
  function load(at = `?assignment_id=${A}`) {
    window.history.replaceState(null, '', `/writing/dashboard${at}`);
    vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'test', examRoomSurfaces: surfaces });
    return render(<><WritingShell /><WritingBehavior /></>);
  }
  async function openEditor() {
    const view = load();
    await waitFor(() => {
      expect(editorOpen()).toBe(true);
      expect(isRoom ? box().readOnly : document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false);
    });
    return view;
  }
  async function submit(text: string) {
    const before = sent.length;
    if (box().value !== text) fireEvent.input(box(), { target: { value: text } });
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    if (isRoom) {
      await waitFor(() => expect(document.querySelector('[data-exam-room-submit-confirm]')).toBeTruthy());
      fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
    }
    await waitFor(() => expect(sent.length).toBe(before + 1));
    // The answer has been dealt with: the editor can be used again, or it is gone.
    await waitFor(() => expect(!editorOpen() || !(document.getElementById('modal-btn-submit') as HTMLButtonElement | null)?.disabled).toBe(true));
  }
  /** One submission without an answer, then an edited one with `reply`. */
  async function resubmitEdited(reply: unknown, first: unknown = lost()) {
    replies = [first, reply];
    const view = await openEditor();
    await submit(OLD);
    await submit(NEW);
    return view;
  }

  it.each([['the connection drops', lost()], ['the server answers 503', refused(503)]])(
    'after %s, an edited essay is sent as a new submission', async (_why, first) => {
      await resubmitEdited(undefined, first);
      expect(sent.map((s) => s.essay_text)).toEqual([OLD, NEW]);
      expect(sent[1].request_id).not.toBe(sent[0].request_id);
      await waitFor(() => expect(said()).toMatch(/Đã gửi bài thành công/));
      expect(receipts.list(ME)).toEqual([]);
      expect(retained()).toBeNull();
    });

  it.each([['the same text', OLD], ['only a space added at the end', `${OLD} `]])(
    '%s keeps the request id, so a lost reply is replayed', async (_what, second) => {
      replies = [lost()];
      await openEditor();
      await submit(OLD);
      await submit(second);
      expect(sent[1]).toEqual(sent[0]);
      await waitFor(() => expect(receipts.list(ME)).toEqual([]));
      expect(retained()).toBeNull();
    });

  it('when the first one had arrived, the refused new text is shown under "Bản viết dở" and nothing claims success', async () => {
    await resubmitEdited(() => { accept(sent[0].request_id); throw refused(409); });
    await waitFor(() => expect(editorOpen()).toBe(false));
    await waitFor(() => expect(retained()).toBe(NEW));
    expect(pageNotice()).toContain(`${CHANGED} ${KEPT}`);
    expect(document.body.textContent).not.toMatch(/thành công/);
    expect(receipts.list(ME)).toEqual([]);
  });

  it('when both replies were lost, reloading the page still shows the new text', async () => {
    const view = await resubmitEdited(lost());
    view.unmount();
    sessionStorage.removeItem(`aver:writing-local-draft:v1:${ME}:${A}`); // the receipt is the only copy left
    accept(sent[0].request_id);
    load('');
    await waitFor(() => expect(retained()).toBe(NEW));
    expect(pageNotice()).toContain(`${OTHER_TAB} ${KEPT}`);
    expect(document.body.textContent).not.toMatch(/thành công/);
  });

  it('opening the assignment again keeps the unanswered text too', async () => {
    receipts.begin(ME, A, NEW);
    openRefusal = refused(409);
    load();
    await waitFor(() => expect(tabCopy()).toBe(NEW));
    expect(receipts.list(ME)).toEqual([]);
    await waitFor(() => expect(pageNotice()).toContain(`${OTHER_TAB} ${KEPT}`));
  });

  it('words typed after the unanswered submission are not replaced by its text', async () => {
    receipts.begin(ME, A, OLD);
    keepLocalDraft(sessionStorage, { accountId: ME, assignmentId: A, text: NEW, now: Date.now() + 1000 });
    accept('another-request');
    load('');
    await waitFor(() => expect(retained()).toBe(NEW));
  });

  it('an archived class: the server sentence, the receipt stays, and the open assignment shows the text', async () => {
    await resubmitEdited(() => { row = { ...row, class_archived: true, archive_finish_allowed: false }; throw refused(409, ARCHIVED); });
    await waitFor(() => expect(retained()).toBe(NEW));
    expect(pageNotice()).toContain(ARCHIVED.message);
    expect(pageNotice()).not.toContain(CHANGED);
    expect(receipts.read(ME, A)?.essayText).toBe(NEW);
    expect(document.getElementById('retained-drafts')!.textContent).toContain('chưa được nộp. Hãy sao chép nếu bạn cần.');
    expect(document.getElementById('retained-drafts')!.textContent).not.toContain('Bài đã được nộp');
  });

  it('an archive found when opening keeps the receipt and shows its text', async () => {
    receipts.begin(ME, A, NEW);
    openRefusal = refused(409, ARCHIVED);
    load();
    await waitFor(() => expect(tabCopy()).toBe(NEW));
    expect(receipts.read(ME, A)?.essayText).toBe(NEW);
    await waitFor(() => expect(pageNotice()).toContain(ARCHIVED.message));
    expect(pageNotice()).not.toContain('tab khác');
  });

  it('when this browser cannot keep the copy, the editor stays open with the text and promises nothing', async () => {
    replies = [lost(), refused(409)];
    await openEditor();
    await submit(OLD);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function guarded(this: Storage, key: string, value: string) {
      if (key.startsWith('aver:writing-local-draft:')) throw new DOMException('full', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await submit(NEW);
    await waitFor(() => expect(said()).toContain(CHANGED));
    expect(said()).not.toContain(KEPT);
    expect(editorOpen()).toBe(true);
    expect(box().value).toBe(NEW);
    expect(receipts.read(ME, A)?.essayText).toBe(NEW);
  });

  it('402 right after the text changed: the earlier submission may hold the credit, so no link to buy', async () => {
    const outOfCredits = refused(402, { error_code: 'insufficient_credits', credit_source: 'online' });
    await resubmitEdited(outOfCredits);
    const text = 'Lần nộp trước có thể vẫn đang giữ lượt chấm. Bài của bạn vẫn được giữ; hãy đợi ít phút rồi nộp lại.';
    await waitFor(() => expect(said()).toContain(text));
    expect(screen.queryByRole('link', { name: 'Xem khoá học và lượt AI' })).toBeNull();
    expect(box().value).toBe(NEW);
  });

  /** The page goes away as on a reload, then loads again on the list. */
  function reload(view: { unmount: () => void }, at = '') {
    window.dispatchEvent(new Event('pagehide'));
    view.unmount();
    return load(at);
  }
  const outOfCredits = () => refused(402, { error_code: 'insufficient_credits', credit_source: 'online' });
  const draftSaved = (text: string) => waitFor(() => expect(draft?.draft_text).toBe(text), { timeout: 5000 });

  it('left after an edit without submitting again, and the first one had arrived: the edited words are listed', async () => {
    replies = [lost()];
    const view = await openEditor();
    await submit(OLD);
    accept(sent[0].request_id);
    fireEvent.input(box(), { target: { value: NEW } });
    await new Promise((done) => setTimeout(done, 1100));
    reload(view);
    await waitFor(() => expect(retained()).toBe(NEW));
    expect(pageNotice()).toMatch(/đối chiếu/);
  });

  it('left after the edited draft was saved, and the first one arrives later: the edited words are listed', async () => {
    replies = [lost()];
    const view = await openEditor();
    await submit(OLD);
    fireEvent.input(box(), { target: { value: NEW } });
    await draftSaved(NEW);
    accept(sent[0].request_id);
    reload(view);
    await waitFor(() => expect(retained()).toBe(NEW));
  }, 10000);

  it.each([['402', outOfCredits()], ['403', refused(403)]])(
    '%s on the edited one, its draft is saved, then the first arrives: the edited words are listed', async (status, reply) => {
      const view = await resubmitEdited(reply);
      if (status !== '402') fireEvent.click(document.getElementById('modal-btn-save')!);
      await draftSaved(NEW); // after a 402 the draft goes up by itself
      accept(sent[0].request_id);
      reload(view);
      await waitFor(() => expect(retained()).toBe(NEW));
      expect(pageNotice()).toMatch(/đối chiếu/);
      expect(receipts.list(ME)).toEqual([]);
    }, 10000);

  it('402 on the edited one and the first never arrives: opening again gives the edited words, and they can be submitted', async () => {
    const view = await resubmitEdited(outOfCredits());
    await draftSaved(NEW);
    reload(view, `?assignment_id=${A}`);
    await waitFor(() => expect(box()?.value).toBe(NEW));
    await waitFor(() => expect(box().readOnly).toBe(false));
    const last = `${NEW} thêm một câu`;
    await submit(last);
    expect(sent[2].essay_text).toBe(last);
    await waitFor(() => expect(receipts.list(ME)).toEqual([]));
    expect(retained()).toBeNull();
    expect(tabCopy()).toBeNull();
  }, 10000);

  // WRITING-REOPEN-CHOOSE-1 (D-1157, FR-009 step 1): opened again after a submission that never arrived.
  const TITLE = 'Chọn bản để viết tiếp';
  const LATER = 'Dùng bản viết sau';
  const SUBMITTED = 'Dùng bản lúc bấm nộp';
  const patches = () => (window as any).api.patchWith.mock.calls.map((call: any[]) => call[1].draft_text);
  const type = (text: string) => fireEvent.input(box(), { target: { value: text } });
  const saveNow = () => fireEvent.click(document.getElementById('modal-btn-save')!);
  // The reopen choice dialog can mount slightly past RTL's 1s default on a busy machine (1336).
  const question = () => screen.findByRole('button', { name: LATER }, { timeout: 5_000 });
  const pick = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const reopen = (view: { unmount: () => void }) => reload(view, `?assignment_id=${A}`);
  async function reopened(text: string) {
    await waitFor(() => expect(box()?.value).toBe(text));
    await waitFor(() => expect(box().readOnly).toBe(false));
  }
  async function submitLost(text = OLD) {
    replies = [lost()];
    const view = await openEditor();
    await submit(text);
    return view;
  }

  describe('opened again after a submission that never arrived', () => {
    it('nothing written since: the submitted text opens without a question', async () => {
      reopen(await submitLost());
      await reopened(OLD);
      expect(document.body.textContent).not.toContain(TITLE);
      expect(receipts.read(ME, A)?.essayText).toBe(OLD);
    });

    it.each([['the later text', LATER, NEW], ['the submitted text', SUBMITTED, OLD]])(
      'words written since are on the server: asks, and picking %s opens and submits it', async (_what, button, text) => {
        const view = await submitLost();
        type(NEW);
        saveNow();
        await draftSaved(NEW);
        reopen(view);
        await question();
        // On screen first: the question has the focus, not the box under it.
        await waitFor(() => expect(document.activeElement?.textContent).toBe(LATER));
        const said = document.body.textContent!;
        expect(said).toContain(TITLE);
        expect(said).toContain('Lần nộp trước chưa tới máy chủ, và sau đó bạn có viết thêm.');
        expect(said).toMatch(/Bản viết sau: 260 từ, lúc \d\d:\d\d\./);
        expect(said).toMatch(/Bản lúc bấm nộp: 260 từ, lúc \d\d:\d\d\./);
        expect(said).toContain('Chọn xong, bản còn lại không được giữ.');
        expect(patches().at(-1)).toBe(NEW); // nothing is written over the server's text before the pick
        pick(button);
        await reopened(text);
        expect(receipts.list(ME)).toEqual([]);
        expect(document.body.textContent).not.toContain(TITLE);
        await draftSaved(text);
        if (button === LATER) expect(patches()).not.toContain(OLD);
        await submit(text);
        expect(sent.at(-1)!.essay_text).toBe(text);
        await waitFor(() => expect(receipts.list(ME)).toEqual([]));
        expect(retained()).toBeNull();
      }, 12000);

    it.each([['the later text', LATER, NEW], ['the submitted text', SUBMITTED, OLD]])(
      'words written since without a network: asks, and after picking %s another reload opens it without asking', async (_what, button, text) => {
        const patch = (window as any).api.patchWith.getMockImplementation();
        const view = await submitLost();
        (window as any).api.patchWith.mockImplementation(async () => { throw lost(); });
        await new Promise((done) => setTimeout(done, 5));
        type(NEW);
        const again = reopen(view);
        await question();
        pick(button);
        await reopened(text);
        (window as any).api.patchWith.mockImplementation(patch);
        reopen(again);
        await reopened(text);
        expect(document.body.textContent).not.toContain(TITLE);
      }, 12000);

    it('left without picking: both texts are still there and the question comes back', async () => {
      const view = await submitLost();
      type(NEW);
      saveNow();
      await draftSaved(NEW);
      const again = reopen(view);
      await question();
      reopen(again);
      await question();
      expect(receipts.read(ME, A)?.essayText).toBe(OLD);
      expect(draft?.draft_text).toBe(NEW);
    }, 12000);

    it('the server had it after all: says so and asks nothing', async () => {
      const view = await submitLost();
      type(NEW);
      accept(sent[0].request_id);
      reopen(view);
      await waitFor(() => expect(pageNotice()).toContain('Đã đối chiếu'));
      expect(document.body.textContent).not.toContain(TITLE);
      await waitFor(() => expect(retained()).toBe(NEW));
    });

    it('no network while checking: nothing opens and neither text is lost', async () => {
      const view = await submitLost();
      type(NEW);
      const read = (window as any).api.getWith;
      const offline = async (path: string) => { if (path.includes('/submission')) throw lost(); return read(path); };
      (window as any).api.get = offline;
      (window as any).api.getWith = offline;
      const again = reopen(view);
      await waitFor(() => expect(said()).toContain('Không tải được bài'));
      expect(receipts.read(ME, A)?.essayText).toBe(OLD);
      expect(tabCopy()).toBe(NEW);
      (window as any).api.get = read;
      (window as any).api.getWith = read;
      reopen(again);
      await question();
    });

    it.each([['different words', NEW, true], ['the same words', OLD, false]])(
      'a receipt from before this change, with %s on the server', async (_what, text, asks) => {
        receipts.write({ ...receipts.begin(ME, A, OLD), baseText: undefined });
        draft = { draft_text: text, updated_at: '2026-12-23T08:00:00Z' };
        load();
        if (asks) await question();
        else await reopened(OLD);
        expect(document.body.textContent!.includes(TITLE)).toBe(asks);
      });

    it('a save that left before the submit and landed after it is not something written since', async () => {
      const patch = (window as any).api.patchWith.getMockImplementation();
      let land!: () => void;
      (window as any).api.patchWith.mockImplementationOnce((path: string, body: any) => new Promise((resolve) => {
        land = () => resolve(patch(path, body));
      }));
      replies = [lost()];
      const view = await openEditor();
      type(NEW);
      saveNow();
      await waitFor(() => expect(land).toBeTruthy());
      await submit(OLD);
      land();
      await draftSaved(NEW);
      await waitFor(() => expect(receipts.read(ME, A)?.baseText).toBe(NEW));
      (window as any).api.patchWith.mockImplementation(async () => { throw lost(); });
      reopen(view);
      await reopened(OLD);
      expect(document.body.textContent).not.toContain(TITLE);
    }, 12000);

    it('a paste that only moved the time of the server draft does not count as writing', async () => {
      const view = await submitLost();
      draft = { ...draft!, updated_at: '2030-01-01T00:00:00Z' };
      reopen(view);
      await reopened(OLD);
      expect(document.body.textContent).not.toMatch(/Chọn bản|nơi khác|trên máy này\?/);
    });

    it('the server text also changed elsewhere: one question only, and the receipt goes with the pick', async () => {
      const view = await submitLost();
      await new Promise((done) => setTimeout(done, 5));
      type(NEW);
      draft = { draft_text: essay('phone'), updated_at: '2030-01-01T00:00:00Z' };
      const again = reopen(view);
      const name = isRoom ? 'Dùng bản trên máy này' : 'Dùng bản viết dở trên máy này';
      // Busy CI runs can take >1s to mount the single-choice dialog after reopen.
      await screen.findByRole('button', { name }, { timeout: 5_000 });
      expect(document.body.textContent).not.toContain(TITLE);
      pick(name);
      await reopened(NEW);
      expect(document.body.textContent).not.toContain(TITLE);
      expect(receipts.list(ME)).toEqual([]);
      const more = `${NEW} thêm`;
      type(more);
      saveNow();
      await draftSaved(more);
      reopen(again);
      await reopened(more);
      expect(screen.queryByRole('button', { name })).toBeNull();
    }, 12000);

    it.each([['the text from the other device', LATER, 'phone'], ['the submitted text', SUBMITTED, 'old']])(
      'written on another device with no copy left here: asks, and picking %s opens and keeps it', async (_what, button, word) => {
        const view = await submitLost();
        view.unmount();
        localStorage.clear();
        sessionStorage.removeItem(`aver:writing-local-draft:v1:${ME}:${A}`);
        draft = { draft_text: essay('phone'), updated_at: '2030-01-01T00:00:00Z' };
        load();
        await question();
        pick(button);
        await reopened(essay(word));
        expect(receipts.list(ME)).toEqual([]);
        await draftSaved(essay(word));
      }, 12000);

    it('the same text submitted again after other words were saved: nothing was written since', async () => {
      const view = await submitLost();
      type(NEW);
      saveNow();
      await draftSaved(NEW);
      (window as any).api.patchWith.mockImplementation(async () => { throw lost(); });
      replies = [lost()];
      await submit(OLD);
      expect(sent[1].request_id).toBe(sent[0].request_id);
      reopen(view);
      await reopened(OLD);
      expect(document.body.textContent).not.toContain(TITLE);
    }, 12000);

    it('a browser that cannot keep the picked submitted text does not drop its only copy', async () => {
      const view = await submitLost();
      type(NEW);
      saveNow();
      await draftSaved(NEW);
      reopen(view);
      await question();
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
      (window as any).api.patchWith.mockImplementation(async () => { throw lost(); });
      pick(SUBMITTED);
      await reopened(OLD);
      expect(receipts.read(ME, A)?.essayText).toBe(OLD);
      full.mockRestore();
    }, 12000);

    it('time runs out during the question: nothing is sent until the pick, then that text at once', async () => {
      const view = await submitLost();
      type(NEW);
      saveNow();
      await draftSaved(NEW);
      timer = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 0, is_expired: true };
      reopen(view);
      await question();
      await waitFor(() => expect(document.body.textContent).toContain('Đã hết giờ. Bạn chọn bản nào thì bản đó được nộp ngay.'));
      expect(sent).toHaveLength(1);
      pick(LATER);
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1].essay_text).toBe(NEW);
      expect(sent[1].request_id).not.toBe(sent[0].request_id);
    }, 12000);
  });

  it('a second 402 offers the way to more credits again, and still remembers the first submission', async () => {
    await resubmitEdited(outOfCredits());
    replies = [outOfCredits()];
    await submit(`${NEW} thêm`);
    await waitFor(() => expect(said()).not.toContain('Lần nộp trước có thể'));
    expect(receipts.read(ME, A)).toMatchObject({ requestId: sent[0].request_id, textReplaced: true });
  });

  it('a 402 with no earlier submission keeps its own sentence', async () => {
    replies = [refused(402, { error_code: 'insufficient_credits', credit_source: 'online' })];
    await openEditor();
    await submit(NEW);
    expect(said()).not.toContain('Lần nộp trước có thể');
    if (isRoom) expect(screen.getByRole('link', { name: 'Xem khoá học và lượt AI' })).toBeTruthy();
  });

  it('time runs out with an older submission unanswered: the last text is the one sent', async () => {
    receipts.begin(ME, A, OLD);
    timer = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 2, is_expired: false };
    await openEditor();
    fireEvent.change(box(), { target: { value: NEW } });
    await waitFor(() => expect(sent.length).toBe(1), { timeout: 4000 });
    expect(sent[0].essay_text).toBe(NEW);
  });
});

describe('exam room controller', () => {
  const scope = { ownerKey: ME, assignmentId: A };
  async function room(overrides: Partial<RoomHost> = {}) {
    const host: RoomHost = {
      api: (window as any).api, accountId: ME, isDead: () => false,
      preflight: async () => ({ kind: 'ready', data: { assignment: row, draft: null, timer }, timer }),
      reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
      storage: () => localStorage, tabStorage: () => sessionStorage, ...overrides,
    };
    const controller = createWritingRoomController(host, A, () => {});
    controller.start();
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
    controller.setWriteRight(true);
    return controller;
  }

  it('the automatic retries after time ran out all carry the final text and one request id', async () => {
    vi.useFakeTimers();
    const old = receipts.begin(ME, A, OLD);
    replies = [lost(), lost(), lost(), lost()];
    const controller = await room();
    controller.setText(NEW);
    void controller.expire();
    await vi.advanceTimersByTimeAsync(20000);
    expect(sent.map((s) => s.essay_text)).toEqual([NEW, NEW, NEW, NEW]);
    expect(new Set(sent.map((s) => s.request_id)).size).toBe(1);
    expect(sent[0].request_id).not.toBe(old.requestId);
    expect(controller.getSnapshot().outcome).toBe('unconfirmed_manual');
    controller.dispose();
  });

  it('a saved draft does not drop the device copy while a submission of another text is unanswered', async () => {
    receipts.begin(ME, A, OLD);
    const controller = await room();
    controller.setText(NEW);
    controller.flushCopy();
    controller.saveNow();
    await vi.waitFor(() => expect(controller.isDirty()).toBe(false));
    expect(readWritingCopy(localStorage, scope)?.text).toBe(NEW);

    receipts.remove(ME, A);
    controller.setText(`${NEW} end`);
    controller.flushCopy();
    controller.saveNow();
    await vi.waitFor(() => expect(controller.isDirty()).toBe(false));
    expect(readWritingCopy(localStorage, scope)).toBeNull();
    controller.dispose();
  });

  it('the tab copy follows the box, and goes when the box is back to the submitted text', async () => {
    receipts.begin(ME, A, OLD);
    const controller = await room();
    controller.setText(NEW);
    controller.flushCopy();
    expect(tabCopy()).toBe(NEW);
    controller.setText(OLD);
    await controller.submit();
    expect(tabCopy()).toBeNull();
    controller.dispose();
  });

  it('a page left after sign-out does not keep the words again for the account that has gone', async () => {
    receipts.begin(ME, A, OLD);
    const controller = await room();
    controller.setText(NEW);
    controller.flushCopy();
    clearForeignLocalDrafts(sessionStorage, null);
    controller.dispose();
    expect(tabCopy()).toBeNull();
  });

  it('a refusal for another reason leaves the text in the room copy, so an assignment still open gives it back', async () => {
    replies = [refused(409)];
    const controller = await room();
    controller.setText(NEW);
    await controller.submit();
    expect(controller.getSnapshot().phase).toBe('closed');
    expect(readWritingCopy(localStorage, scope)?.text).toBe(NEW);
    const again = await room();
    expect(again.getText()).toBe(NEW);
    again.dispose();
  });
});
