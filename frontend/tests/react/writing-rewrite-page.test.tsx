// /writing/essays/[id]/rewrite (spec 0090, mục 1423): every sentence of the
// page, and the outcomes a lost reply can have. The server is a small fake that
// keeps attempts by key, like migration 544 does.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'learner-1' } } as any }));
vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async (check: () => boolean) => check() }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));
vi.mock('@/components/learner/learner-frame', () => ({ LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main> }));

import { RewritePage } from '@/app/(authed-v2-writing)/writing/essays/[id]/rewrite/rewrite-page';
import { clearWritingLocalDrafts } from '@/lib/auth/sign-out-state.mjs';
import { listLocalDrafts } from '@/lib/writing-local-draft.mjs';

const ESSAY = 'essay-1';
const BASE = `/api/writing/my-essays/${ESSAY}`;
const P2 = 'Firstly, working from home save a lot of time. My sister is very happy.';
const FEEDBACK = [
  { id: 'mistakeAnalysis:1', source: 'mistakeAnalysis', category: 'mistake', quote: 'working from home save', text: 'Chủ ngữ số ít: saves.' },
  { id: 'ideaDevelopmentAnalysis:1', source: 'ideaDevelopmentAnalysis', category: 'idea_development', quote: 'My sister is very happy', text: 'Ví dụ chưa chứng minh cho ý.' },
];
const GOOD = 'Working from home saves a lot of travelling time, so workers feels less tired.';

type Server = ReturnType<typeof makeServer>;
let server: Server;

const httpError = (status: number, detail?: any) => Object.assign(
  new Error((typeof detail === 'object' ? detail?.message : detail) || `HTTP ${status}`),
  { status, detail: detail ?? null, code: detail?.error_code ?? null },
);
const offline = () => new TypeError('Failed to fetch');

function makeServer() {
  const s = {
    history: [] as any[],
    running: null as null | { request_id: string; paragraph_index: number },
    posts: [] as Array<{ paragraph_index: number; rewrite_text: string; request_id: string }>,
    dailyUsed: 0,
    blocked: { 1: [], 2: [], 3: [] } as Record<number, string[]>,
    patch: {} as Record<number, any>,
    general: [] as any[],
    readError: null as unknown,
    reads: 0,
    /** Replaces the answer of the next POSTs, one each; `save` commits first. */
    script: [] as Array<(body: any, save: () => any) => any>,
    save(body: any) {
      const row = {
        request_id: body.request_id, paragraph_index: body.paragraph_index, attempt_number: s.history.length + 1,
        rewrite_text: body.rewrite_text, word_count: 14, created_at: '2026-12-31T04:58:00Z',
        overlap_flagged: false, overlap_phrases: [],
        ai_comparison_json: { items: [
          { feedback_id: 'mistakeAnalysis:1', label: 'đã xử lý', quote: 'Working from home saves', note: 'Động từ đã chia đúng.' },
          { feedback_id: 'ideaDevelopmentAnalysis:1', label: 'còn', quote: '', note: 'Vẫn chưa có ví dụ.' },
          { feedback_id: null, label: 'lỗi mới', quote: 'workers feels', note: 'Chủ ngữ số nhiều: feel.' },
        ] },
      };
      s.history.push(row);
      s.dailyUsed += 1;
      return row;
    },
    view() {
      const texts: Record<number, string> = { 1: 'Nowadays more people work from home.', 2: P2, 3: 'In conclusion, I believe it is good.' };
      return {
        essay_id: ESSAY, disclaimer: 'Đây không phải điểm',
        quota_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date()),
        daily_limit: 5, daily_used: s.dailyUsed, daily_remaining: Math.max(0, 5 - s.dailyUsed),
        daily_calls_limit: 8, daily_calls_used: 0, daily_calls_remaining: 8,
        general_feedback: s.general, selection_cap_enabled: false, ignore_source_overlap_enabled: false,
        paragraphs: [1, 2, 3].map((index) => {
          const history = s.history.filter((row) => row.paragraph_index === index);
          const inFlight = s.running?.paragraph_index === index;
          const used = history.length + (inFlight ? 1 : 0);
          return {
            paragraph_index: index, text: texts[index],
            feedback_items: index === 2 ? FEEDBACK : index === 3 ? [{ ...FEEDBACK[0], id: 'mistakeAnalysis:2', quote: 'it is good' }] : [],
            omitted_feedback: [], source_too_long: false, too_long_reason: null,
            paragraph_limit: 3, paragraph_used: used, paragraph_remaining: Math.max(0, 3 - used),
            paragraph_calls_limit: 5, paragraph_calls_used: 0, paragraph_calls_remaining: 5,
            blocked_reasons: [...s.blocked[index], ...(used >= 3 ? ['paragraph_limit_reached'] : []), ...(s.dailyUsed >= 5 ? ['daily_limit_reached'] : [])],
            in_flight: inFlight, history, ...s.patch[index],
          };
        }),
      };
    },
  };
  return s;
}

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount(props: { asked?: number | null } = {}) {
  let ui!: ReturnType<typeof render>;
  await act(async () => { ui = render(<RewritePage essayId={ESSAY} askedParagraph={props.asked ?? 2} />); });
  await flush();
  return ui;
}
const box = () => screen.getByRole('textbox', { name: 'Bản viết lại' }) as HTMLTextAreaElement;
const button = () => screen.getByRole('button', { name: /Nộp bản viết lại|Nhận lại kết quả|Đang đối chiếu/ }) as HTMLButtonElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
async function send(value?: string) {
  if (value !== undefined) type(value);
  await act(async () => { fireEvent.submit(box().closest('form')!); });
  await flush();
}
const words = (count: number) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ');
const resultHeading = () => screen.queryByRole('heading', { name: 'Kết quả viết lại Đoạn 2' });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false, now: new Date('2026-12-31T05:00:00Z') });
  sessionStorage.clear();
  auth.value = { status: 'signed-in', user: { id: 'learner-1' } };
  server = makeServer();
  const getWith = vi.fn(async (path: string) => {
    if (path === BASE) return { essay: { prompt_text: 'More people now work from home.' }, rewrite_enabled: true };
    if (path !== `${BASE}/rewrites`) throw httpError(404);
    server.reads += 1;
    if (server.readError) throw server.readError;
    return structuredClone(server.view());
  });
  const postWith = vi.fn(async (_path: string, body: any) => {
    server.posts.push(body);
    const save = () => server.save(body);
    const step = server.script.shift();
    if (step) return step(body, save);
    const known = server.history.find((row) => row.request_id === body.request_id);
    return { status: 'succeeded', idempotent: Boolean(known) || undefined, rewrite: known ?? save(), omitted_feedback: [] };
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { base: 'http://api.test', getWith, postWith } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('trước khi nộp', () => {
  it('đoạn gốc nằm sẵn trong ô, kèm nhận xét, đề và số lượt', async () => {
    await mount();
    expect(box().value).toBe(P2);
    expect(screen.getByText('Còn 3/3 lượt cho đoạn này, 5/5 lượt hôm nay')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /Lỗi cần sửa.*Chủ ngữ số ít/ })).toBeTruthy();
    expect(screen.getByText('More people now work from home.')).toBeTruthy();
    expect(screen.getByText(/Đây không phải điểm/)).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    // Nothing changed yet: a stray press must not spend one of three turns.
    expect(button().disabled).toBe(true);
  });

  it('đoạn không có nhận xét thì không mở được, đổi đoạn thì địa chỉ đổi theo', async () => {
    await mount();
    const nav = screen.getByRole('navigation', { name: 'Các đoạn của bài' });
    expect(within(nav).queryByRole('button', { name: /Đoạn 1/ })).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: /Đoạn 3/ }));
    expect(box().value).toBe('In conclusion, I believe it is good.');
    expect(new URL(window.location.href).searchParams.get('doan')).toBe('3');
  });

  it('quá 140 từ: ghi số từ, khoá nút, không cắt chữ', async () => {
    await mount();
    type(words(141));
    expect(screen.getAllByText('141 từ, tối đa 140 từ').length).toBeGreaterThan(0);
    expect(button().disabled).toBe(true);
    expect(box().value).toBe(words(141));
    await send();
    expect(server.posts).toHaveLength(0);
    type(words(140));
    expect(screen.queryByText(/tối đa 140 từ/)).toBeNull();
    expect(button().disabled).toBe(false);
  });

  it('đoạn gốc quá dài: khoá từ đầu', async () => {
    server.patch[2] = { text: words(400), source_too_long: true };
    await mount();
    const reason = screen.getByText('Đoạn này dài quá nên chưa viết lại ở đây được');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Nộp/ })).toBeNull();
    expect(screen.queryByText(/lượt cho đoạn này/)).toBeNull();
    // The reason is read before the long paragraph, not after it.
    expect(reason.compareDocumentPosition(screen.getByText(/word0 /)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('phần dài là nhận xét thì không đổ cho đoạn, nháp cũ vẫn đọc được', async () => {
    const first = await mount();
    type('Draft two');
    first.unmount();
    server.patch[2] = { source_too_long: true };
    await mount();
    expect(screen.getByText('Draft two')).toBeTruthy();
    expect(screen.queryByText('Đoạn này dài quá nên chưa viết lại ở đây được')).toBeNull();
    expect(screen.getByText('Nhận xét của đoạn này dài quá nên chưa đối chiếu ở đây được')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('chỉ thêm khoảng trắng, hoặc gõ lại y đoạn gốc hay bản trước, thì chưa nộp được', async () => {
    server.save({ request_id: 'a', paragraph_index: 2, rewrite_text: GOOD });
    await mount();
    for (const same of [`  ${GOOD.replace(' ', '\n  ')} `, P2, `${P2} `]) {
      type(same);
      expect(button().disabled).toBe(true);
      expect(screen.getByText('Bạn sửa đoạn này rồi mới nộp được.')).toBeTruthy();
    }
    type(`${GOOD} More.`);
    expect(button().disabled).toBe(false);
  });

  it.each([
    [['paragraph_limit_reached'], ['Đoạn này đã dùng hết 3/3 lượt viết lại']],
    [['daily_limit_reached'], ['Đã hết 5/5 lượt hôm nay. Mở lại lúc 00:00']],
    [['paragraph_calls_limit_reached'], ['Đoạn này tạm dừng nhận bản mới vì đã thử nhiều lần không thành công']],
    [['daily_calls_limit_reached'], ['Hôm nay hệ thống đã thử nhiều lần. Mở lại lúc 00:00']],
    [['paragraph_limit_reached', 'daily_limit_reached'], ['Đoạn này đã dùng hết 3/3 lượt viết lại', 'Các đoạn khác cũng đã hết 5/5 lượt hôm nay, mở lại lúc 00:00']],
    [['paragraph_limit_reached', 'daily_calls_limit_reached'], ['Đoạn này đã dùng hết 3/3 lượt viết lại', 'Các đoạn khác cũng tạm dừng vì hôm nay hệ thống đã thử nhiều lần, mở lại lúc 00:00']],
  ])('hết lượt %j', async (reasons, lines) => {
    server.blocked[2] = reasons;
    await mount();
    type(GOOD);
    for (const line of lines) expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByText('Lỗi')).toBeNull();
    expect(screen.queryByText('Cảnh báo')).toBeNull();
    expect(screen.queryAllByText(/00:00/)).toHaveLength(lines.filter((line) => line.includes('00:00')).length);
    expect(button().disabled).toBe(true);
    expect(box().value).toBe(GOOD);
  });

  it('nhận xét không vào lượt này ghi rõ', async () => {
    server.patch[2] = { feedback_items: [FEEDBACK[0]], omitted_feedback: [FEEDBACK[1]] };
    await mount();
    expect(screen.getByRole('checkbox', { name: /Ví dụ chưa chứng minh.*Chưa đối chiếu lần này/ })).toBeTruthy();
  });

  it.each([[404, 'Bài này chưa mở phần viết lại từng đoạn.'], [409, 'Phiếu nhận xét của bài này chưa được trả.'], [410, 'Bài này đã hết thời hạn xem.']])('máy chủ trả %d', async (status, title) => {
    server.readError = httpError(status);
    await mount();
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('không tải được thì thử lại được', async () => {
    server.readError = offline();
    await mount();
    server.readError = null;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); });
    await flush();
    expect(box().value).toBe(P2);
  });
});

describe('kết quả', () => {
  it('ba nhãn kèm trích dẫn, không điểm, số lượt giảm', async () => {
    await mount();
    await send(GOOD);
    expect(resultHeading()).toBeTruthy();
    expect(document.activeElement).toBe(resultHeading());
    expect(screen.getByText('1 nhận xét đã xử lý · 1 còn · 1 lỗi mới')).toBeTruthy();
    expect(screen.getAllByText(/Đây không phải điểm/).length).toBeGreaterThan(0);
    const rows = within(screen.getByRole('list', { name: 'Từng nhận xét sau khi viết lại' })).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[0]).toContain('Đã xử lý');
    expect(rows[0]).toContain('Working from home saves');
    expect(rows[1]).toContain('Còn');
    expect(rows[2]).toMatch(/^A.*Lỗi mới.*workers feels/);
    expect(screen.getByText('Còn 2/3 lượt cho đoạn này, 4/5 lượt hôm nay')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Viết lại đoạn này lần nữa' }));
    expect(screen.getByText('Còn 2/3 lượt cho đoạn này, 4/5 lượt hôm nay')).toBeTruthy();
    expect(box().value).toBe(GOOD);
    expect(sessionStorage.length).toBe(0);
  });

  it('nhận xét bị sót hiện là chưa đối chiếu', async () => {
    server.script.push((_body, save) => {
      const row = save();
      row.ai_comparison_json.items = [{ feedback_id: 'mistakeAnalysis:1', label: 'chưa đối chiếu lần này', quote: '', note: 'x' }];
      return { status: 'succeeded', rewrite: row };
    });
    await mount();
    await send(GOOD);
    expect(screen.getByText('0 nhận xét đã xử lý · 0 còn · 0 lỗi mới · 2 chưa đối chiếu lần này')).toBeTruthy();
    expect(screen.getAllByText('Chưa đối chiếu lần này')).toHaveLength(2);
  });

  it('trùng bản sửa thì nêu cụm bị trùng', async () => {
    server.script.push((_body, save) => ({ status: 'succeeded', rewrite: Object.assign(save(), { overlap_flagged: true, overlap_phrases: ['saves a lot of travelling time so workers'] }) }));
    await mount();
    await send(GOOD);
    expect(screen.getByText('Trùng bản sửa.')).toBeTruthy();
    expect(screen.getByText('saves a lot of travelling time so workers')).toBeTruthy();
  });

  it('hết 3 lượt thì xem lại được ba bản, không có nút viết tiếp', async () => {
    for (const id of ['a', 'b', 'c']) server.save({ request_id: id, paragraph_index: 2, rewrite_text: `Bản ${id}` });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Xem kết quả lần trước' }));
    expect(screen.getByText('Bản c')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lần 1' }));
    expect(screen.getByText('Bản a')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Viết lại đoạn này lần nữa' })).toBeNull();
    expect(screen.getByText('Đoạn này đã dùng hết 3/3 lượt viết lại')).toBeTruthy();
  });
});

describe('lỗi và mất trả lời', () => {
  it('mất trả lời nhưng đã lưu: đọc lại ra kết quả, không gửi lần hai', async () => {
    server.script.push((_body, save) => { save(); throw offline(); });
    await mount();
    await send(GOOD);
    expect(resultHeading()).toBeTruthy();
    expect(server.posts).toHaveLength(1);
    expect(sessionStorage.length).toBe(0);
  });

  it('mất trả lời rồi sửa chữ: nhận lại kết quả thì gửi bản cũ, khoá cũ, chữ mới còn là nháp', async () => {
    server.script.push(() => { throw offline(); });
    await mount();
    await send(GOOD);
    expect(screen.queryByText(/lượt cho đoạn này/)).toBeNull();
    const edited = `${GOOD} ${words(140)}`;
    type(edited);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Nhận lại kết quả' })); });
    await flush();
    expect(server.posts[1]).toEqual(server.posts[0]);
    expect(resultHeading()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Viết lại đoạn này lần nữa' }));
    expect(box().value).toBe(edited);
  });

  it('chưa tới máy chủ: giữ chữ, nộp lại bằng đúng khoá cũ', async () => {
    server.script.push(() => { throw offline(); });
    await mount();
    await send(GOOD);
    expect(screen.getByText('Chưa nhận được kết quả của lần gửi vừa rồi.')).toBeTruthy();
    expect(box().value).toBe(GOOD);
    await send();
    expect(server.posts[1].request_id).toBe(server.posts[0].request_id);
    expect(resultHeading()).toBeTruthy();
  });

  it('đọc lại cũng hỏng: khoá cũ vẫn được dùng', async () => {
    server.script.push((_body, save) => { save(); server.readError = offline(); throw offline(); });
    await mount();
    await send(GOOD);
    expect(box().value).toBe(GOOD);
    server.readError = null;
    await send();
    expect(server.posts[1].request_id).toBe(server.posts[0].request_id);
    expect(server.history).toHaveLength(1);
    expect(resultHeading()).toBeTruthy();
  });

  it('máy chủ treo: hết giờ chờ thì thả nút, chữ còn', async () => {
    server.script.push(() => new Promise(() => {}));
    await mount();
    await send(GOOD);
    expect(button().getAttribute('aria-busy')).toBe('true');
    await flush(80_000);
    expect(screen.getByText('Chưa nhận được kết quả của lần gửi vừa rồi.')).toBeTruthy();
    expect(box().value).toBe(GOOD);
    expect(button().disabled).toBe(false);
  });

  it('503 vì AI đang tạm dừng mà bản cũ đã có: hiện kết quả, không báo mất bài', async () => {
    server.script.push((_body, save) => { save(); server.readError = offline(); throw offline(); });
    await mount();
    await send(GOOD);
    server.readError = null;
    server.script.push(() => { throw httpError(503, { error_code: 'ai_paused', message: 'Tạm dừng' }); });
    await send();
    expect(resultHeading()).toBeTruthy();
  });

  it('lượt hỏng hẳn: giữ chữ, lần sau dùng khoá mới', async () => {
    server.script.push(() => { throw httpError(503, { error_code: 'timeout', message: 'Chưa đối chiếu được' }); });
    await mount();
    await send(GOOD);
    expect(screen.getByText('Chưa đối chiếu được bản này.')).toBeTruthy();
    expect(box().value).toBe(GOOD);
    await send();
    expect(server.posts[1].request_id).not.toBe(server.posts[0].request_id);
    expect(resultHeading()).toBeTruthy();
  });

  it('nhận lại một lượt đã hỏng: báo hỏng, lần nộp sau dùng khoá mới', async () => {
    server.script.push(() => { throw offline(); }, () => ({ status: 'timed_out', error_code: 'timed_out' }));
    await mount();
    await send(GOOD);
    await send();
    expect(screen.getByText('Chưa đối chiếu được bản này.')).toBeTruthy();
    expect(screen.getByText(/Chữ bạn viết vẫn còn, bạn có thể nộp lại\./)).toBeTruthy();
    expect(screen.getByText('Còn 3/3 lượt cho đoạn này, 5/5 lượt hôm nay')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Nộp bản viết lại' })).toBeTruthy();
    await send();
    expect(server.posts).toHaveLength(3);
    expect(server.posts[1].request_id).toBe(server.posts[0].request_id);
    expect(server.posts[2].request_id).not.toBe(server.posts[0].request_id);
    expect(resultHeading()).toBeTruthy();
  });

  it('sửa chữ khi lượt trước đã lưu mà mất trả lời: hiện kết quả đó, giữ bản đang viết', async () => {
    server.script.push((_body, save) => { save(); server.readError = offline(); throw offline(); });
    await mount();
    await send(GOOD);
    server.readError = null;
    await send(`${GOOD} More.`);
    expect(server.posts[1]).toEqual(server.posts[0]);
    expect(server.history).toHaveLength(1);
    expect(resultHeading()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Viết lại đoạn này lần nữa' }));
    expect(box().value).toBe(`${GOOD} More.`);
    await send();
    expect(server.posts[2].request_id).not.toBe(server.posts[0].request_id);
    expect(server.posts[2].rewrite_text).toBe(`${GOOD} More.`);
  });

  it('còn đang chạy: tự hỏi lại tới khi có kết quả', async () => {
    server.script.push((body) => { server.running = body; throw offline(); });
    await mount();
    await send(GOOD);
    expect(screen.getByText('Đang đối chiếu bản viết lại của đoạn này.')).toBeTruthy();
    expect(button().disabled).toBe(true);
    await flush(4_000);
    expect(resultHeading()).toBeNull();
    const body = server.running!;
    server.running = null;
    server.save({ ...server.posts[0], ...body });
    await flush(4_000);
    expect(resultHeading()).toBeTruthy();
    expect(server.posts).toHaveLength(1);
  });

  it('đang chạy rồi hỏng: thả nút, khoá mới cho lần sau', async () => {
    server.script.push((body) => { server.running = body; throw offline(); });
    await mount();
    await send(GOOD);
    server.running = null;
    await flush(4_000);
    expect(screen.getByText('Chưa đối chiếu được bản này.')).toBeTruthy();
    expect(box().value).toBe(GOOD);
    await send();
    expect(server.posts[1].request_id).not.toBe(server.posts[0].request_id);
  });

  it('chờ mãi không xong thì ngừng hỏi và cho kiểm tra lại', async () => {
    server.running = { request_id: 'other-tab', paragraph_index: 2 };
    await mount();
    for (let i = 0; i < 31; i += 1) await flush(4_000);
    const reads = server.reads;
    await flush(60_000);
    expect(server.reads).toBe(reads);
    server.running = null;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' })); });
    await flush();
    expect(screen.queryByRole('button', { name: 'Kiểm tra lại' })).toBeNull();
  });

  it('429: hiện đúng câu hết lượt, kể cả khi đọc lại hỏng', async () => {
    server.script.push(() => { server.readError = offline(); throw httpError(429, { error_code: 'daily_limit_reached', message: 'Đã chạm hạn mức viết lại.', daily_limit_hit: true }); });
    await mount();
    await send(GOOD);
    expect(screen.getByText('Đã hết 5/5 lượt hôm nay. Mở lại lúc 00:00')).toBeTruthy();
    expect(box().value).toBe(GOOD);
  });

  it('422 vì quá dài: cùng câu với lúc khoá từ đầu, không trừ lượt', async () => {
    const message = 'Nội dung đối chiếu của lượt này quá dài nên tạm chưa gửi được.';
    server.script.push(() => { throw httpError(422, { error_code: 'payload_too_long', message }); });
    await mount();
    await send(GOOD);
    expect(screen.getByText(/Nhận xét của đoạn này dài quá nên chưa đối chiếu ở đây được/)).toBeTruthy();
    expect(screen.getByText('Còn 3/3 lượt cho đoạn này, 5/5 lượt hôm nay')).toBeTruthy();
    expect(box().value).toBe(GOOD);
  });

  it('tải lại trang giữa lúc gửi: đọc ra kết quả của lượt đó', async () => {
    server.script.push(() => new Promise(() => {}));
    const first = await mount();
    await send(GOOD);
    first.unmount();
    server.save(server.posts[0]);
    await mount();
    expect(resultHeading()).toBeTruthy();
    expect(server.posts).toHaveLength(1);
  });

  it('trang bị ẩn lúc đang gửi vẫn có kết quả khi quay lại', async () => {
    let answer!: (value: any) => void;
    server.script.push((_body, save) => new Promise((done) => { answer = () => done({ status: 'succeeded', rewrite: save() }); }));
    const tree = (mode: 'visible' | 'hidden') => <Activity mode={mode}><RewritePage essayId={ESSAY} askedParagraph={2} /></Activity>;
    const ui = render(tree('visible'));
    await flush();
    await send(GOOD);
    ui.rerender(tree('hidden'));
    await act(async () => { answer(null); });
    await flush();
    ui.rerender(tree('visible'));
    await flush();
    expect(resultHeading()).toBeTruthy();
  });

  it('sang ngày mới thì đọc lại số lượt', async () => {
    server.dailyUsed = 5;
    await mount();
    expect(screen.getByText(/Đã hết 5\/5 lượt hôm nay/)).toBeTruthy();
    vi.setSystemTime(new Date('2026-12-31T17:00:05Z'));
    server.dailyUsed = 0;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await flush();
    expect(screen.queryByText(/Đã hết 5\/5 lượt hôm nay/)).toBeNull();
  });
});

describe('nháp', () => {
  it('gõ dở rồi tải lại trang thì chữ còn, mỗi đoạn một bản', async () => {
    const first = await mount();
    type('Draft two');
    expect(screen.getByText('Đã lưu nháp lúc 12:00, 31/12')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Đoạn 3/ }));
    type('Draft three');
    first.unmount();
    await mount();
    expect(box().value).toBe('Draft two');
    fireEvent.click(screen.getByRole('button', { name: /Đoạn 3/ }));
    expect(box().value).toBe('Draft three');
  });

  it('hai tài khoản trên một máy: người sau không thấy chữ của người trước', async () => {
    const ui = await mount();
    type('Chữ của người thứ nhất');
    auth.value = { status: 'signed-in', user: { id: 'learner-2' } };
    await act(async () => { ui.rerender(<RewritePage essayId={ESSAY} askedParagraph={2} />); });
    await flush();
    expect(box().value).toBe(P2);
    type('Chữ của người thứ hai');
    auth.value = { status: 'signed-in', user: { id: 'learner-1' } };
    await act(async () => { ui.rerender(<RewritePage essayId={ESSAY} askedParagraph={2} />); });
    await flush();
    expect(box().value).toBe('Chữ của người thứ nhất');
  });

  it('đăng xuất thì xoá cả nháp và lượt đang chờ', async () => {
    server.script.push(() => { throw offline(); });
    const ui = await mount();
    await send(GOOD);
    type('Đang viết tiếp');
    expect(sessionStorage.length).toBe(2);
    ui.unmount();
    clearWritingLocalDrafts();
    expect(sessionStorage.length).toBe(0);
    await mount();
    expect(box().value).toBe(P2);
  });

  it('nháp viết lại không lẫn vào danh sách bài Writing chưa nộp', async () => {
    await mount();
    type('Draft two');
    expect(sessionStorage.length).toBe(1);
    expect(listLocalDrafts(sessionStorage, 'learner-1')).toEqual([]);
  });

  it('trình duyệt không cho lưu: nói ra, vẫn nộp được', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    await mount();
    type(GOOD);
    expect(screen.getByText(/Trình duyệt này không lưu được nháp/)).toBeTruthy();
    await send();
    expect(resultHeading()).toBeTruthy();
  });
});

describe('hai đoạn cùng lúc', () => {
  const openThird = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Đoạn 3/ })); }); await flush(); };

  it('đoạn kia đang đối chiếu: nói rõ vì sao chưa nộp được, xong thì nộp được', async () => {
    await mount();
    let answer!: () => void;
    server.script.push((_body, save) => new Promise((resolve) => { answer = () => resolve({ status: 'succeeded', rewrite: save(), omitted_feedback: [] }); }));
    await send(GOOD);
    await openThird();
    type('In conclusion, I believe that it is a good change.');
    expect(button().disabled).toBe(true);
    expect(screen.getByText(/^Đoạn 2 đang được đối chiếu\. Xong đoạn đó bạn nộp được đoạn này\.$/)).toBeTruthy();
    await act(async () => { answer(); });
    await flush();
    expect(button().disabled).toBe(false);
    await send();
    expect(server.posts.map((body) => body.paragraph_index)).toEqual([2, 3]);
  });

  it('kết quả của đoạn kia về lúc đang gõ: con trỏ vẫn ở ô viết', async () => {
    await mount();
    let answer!: () => void;
    server.script.push((_body, save) => new Promise((resolve) => { answer = () => resolve({ status: 'succeeded', rewrite: save(), omitted_feedback: [] }); }));
    await send(GOOD);
    await openThird();
    box().focus();
    type('In conclusion, I believe');
    await act(async () => { answer(); });
    await flush();
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe('In conclusion, I believe');
  });
});

describe('khoá của lượt gửi', () => {
  it.each([502, 504])('cổng phía trước trả %d: nộp lại bằng đúng khoá cũ', async (status) => {
    server.script.push(() => { throw httpError(status); });
    await mount();
    await send(GOOD);
    await send();
    expect(server.posts[1].request_id).toBe(server.posts[0].request_id);
  });

  it('đoạn đang chạy một lượt khác: lượt đó xong thì không báo bản này hỏng', async () => {
    server.script.push(() => {
      server.running = { request_id: 'other', paragraph_index: 2 };
      throw httpError(409, { error_code: 'paragraph_in_flight', message: 'x' });
    });
    await mount();
    await send(GOOD);
    server.running = null;
    await flush(4_100);
    expect(screen.queryByText('Chưa đối chiếu được bản này.')).toBeNull();
    expect(box().value).toBe(GOOD);
    await send();
    expect(server.posts[1].request_id).not.toBe(server.posts[0].request_id);
  });
});
