// Item 838 (D-1064, rev 14:08): /admin/mock-reviews keeps in-progress drafts on save failure,
// checks every submitted field (trimmed), reconciles per field using latest refs, offers
// "Kiểm tra lại" on readback failure, gates "Trả kết quả" on unsaved changes / failed readback,
// preserves Speaking section numbering, and sends "" when clearing an existing overall comment.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-838' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const get = vi.fn();
const post = vi.fn();

const KEPT_HINT = 'Nội dung bạn vừa nhập vẫn còn trên màn hình, chưa được lưu.';
const READBACK_FAIL_MSG = 'Chưa biết đã lưu hay chưa. Chữ bạn vừa nhập vẫn còn. Bấm Kiểm tra lại.';

const makeRosterRow = (id: string, status = 'reviewed') => ({
  sitting_id: `s-${id}`,
  review_id: `r-${id}`,
  student_name: `Học viên ${id}`,
  sitting_status: 'all_submitted',
  listening: { score: 30, max: 40, band: 7 },
  reading: { score: 28, max: 40, band: 6.5 },
  writing: { task1_wc: null, task2_wc: null, task1_essay_id: null, task2_essay_id: null, band: null, band_is_final: false },
  speaking: { count: 0, band: 6, band_is_final: false },
  review_status: status,
  claimed: true,
  needs_retest: false,
  retest_flags: {},
});

const makeDetail = (id: string, over: Record<string, unknown> = {}) => ({
  review: {
    id: `r-${id}`,
    sitting_id: `s-${id}`,
    status: 'reviewed',
    claimed_by: 'admin-838',
    final_bands: { listening: 7, reading: 6.5, writing: 6, speaking: 6 },
    ai_draft: { speaking: { bands: { fc: 6, lr: 6, gra: 6, p: 6 } } },
    per_skill_notes: {
      speaking: {
        intro: `Intro gốc ${id}`,
        bands: { fc: 6, lr: 6, gra: 6, p: 6 },
        sections: [
          { title: '1. Fluency & Coherence', body: 'FC gốc', advice: null },
          { title: '2. Lexical Resource', body: 'LR gốc', advice: null },
        ],
      },
    },
    examiner_comment_vi: `Nhận xét gốc ${id}`,
    retest_flags: {},
    ...over,
  },
  sitting: {
    id: `s-${id}`,
    student_name: `Học viên ${id}`,
    status: 'all_submitted',
    listening_attempt_id: null,
    reading_attempt_id: null,
    essay_task1_id: null,
    essay_task2_id: null,
    speaking_session_ids: [],
    writing_submission: {},
  },
  required_skills: ['listening', 'reading', 'writing', 'speaking'],
  blankable_skills: [],
  speaking_machine_bands: null,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

let detailById: Record<string, ReturnType<typeof makeDetail>>;
let failDetailRead: boolean;

beforeEach(() => {
  failDetailRead = false;
  detailById = { 'r-1': makeDetail('1'), 'r-2': makeDetail('2') };
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'e1', code: 'MOCK-01', title: 'Thi thử', status: 'published' }] };
    if (path.endsWith('/roster')) return { roster: [makeRosterRow('1'), makeRosterRow('2')] };
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 2, reviewed_sittings: 2, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    const m = path.match(/^\/admin\/mock-reviews\/([^/]+)$/);
    if (m && detailById[m[1]]) {
      if (failDetailRead) throw new Error('Readback failed');
      return detailById[m[1]];
    }
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
});

async function openReview(id = '1') {
  render(<AdminMockReviews examId="e1" embedded />);
  fireEvent.click(await screen.findByRole('button', { name: `Học viên ${id}` }));
  await screen.findByText('Chốt band & trả kết quả');
}

describe('item 838 (rev 14:08): /admin/mock-reviews draft safety', () => {
  it.each([
    ['409', Object.assign(new Error('Conflict 409'), { status: 409 })],
    ['422', Object.assign(new Error('Invalid 422'), { status: 422 })],
    ['500', Object.assign(new Error('Server 500'), { status: 500 })],
    ['network', new TypeError('Failed to fetch')],
  ])('saveBands keeps comment and disables release on %s error', async (_label, err) => {
    post.mockRejectedValueOnce(err);
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Nhận xét đang gõ dở' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    // Re-query DOM after alert.
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Nhận xét đang gõ dở');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Còn thay đổi chưa lưu')).toBeTruthy();

    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Nhận xét đang gõ dở' });
      return { ok: true };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText('Còn thay đổi chưa lưu')).toBeNull();
  });

  it.each([
    ['409', Object.assign(new Error('Conflict 409'), { status: 409 })],
    ['422', Object.assign(new Error('Invalid 422'), { status: 422 })],
    ['500', Object.assign(new Error('Server 500'), { status: 500 })],
    ['network', new TypeError('Failed to fetch')],
  ])('saveSpeaking keeps intro and disables release on %s error', async (_label, err) => {
    post.mockRejectedValueOnce(err);
    await openReview('1');
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    fireEvent.change(screen.getByLabelText('Nhận xét chung'), { target: { value: 'Intro Speaking giữ lại' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    expect((screen.getByLabelText('Nhận xét chung') as HTMLTextAreaElement).value).toBe('Intro Speaking giữ lại');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('network error after server persisted reports saved and syncs saved fields', async () => {
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Đã lưu phía server' });
      throw new TypeError('Connection dropped');
    });
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Đã lưu phía server' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Hệ thống đã xác nhận dù phản hồi ban đầu bị gián đoạn.');
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Đã lưu phía server');
  });

  it('only editing retest flag and getting 500 reports error and keeps flag', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('500'), { status: 500 }));
    await openReview('1');
    const flag = document.querySelectorAll('.mrr-band-grid input[type="checkbox"]')[0] as HTMLInputElement;
    fireEvent.click(flag);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    const flagAfter = document.querySelectorAll('.mrr-band-grid input[type="checkbox"]')[0] as HTMLInputElement;
    expect(flagAfter.checked).toBe(true);
  });

  it('editing one Speaking section body and getting 500 reports error and keeps text', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('500'), { status: 500 }));
    await openReview('1');
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    const bodies = screen.getAllByPlaceholderText('Nhận xét') as HTMLTextAreaElement[];
    fireEvent.change(bodies[1], { target: { value: 'Sửa mục 2 bị 500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(KEPT_HINT);
    expect((screen.getAllByPlaceholderText('Nhận xét')[1] as HTMLTextAreaElement).value).toBe('Sửa mục 2 bị 500');
  });

  it('saving Speaking keeps dirty Reading band untouched', async () => {
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', {
        per_skill_notes: {
          speaking: {
            intro: 'Intro gốc 1',
            bands: { fc: 6, lr: 6, gra: 6, p: 6 },
            sections: [
              { title: '1. Fluency & Coherence', body: 'FC gốc', advice: null },
              { title: '2. Lexical Resource', body: 'LR gốc', advice: null },
            ],
          },
        },
      });
      return { ok: true };
    });
    await openReview('1');
    const readingInput = document.querySelectorAll('.mrr-band-grid input[type="number"]')[1] as HTMLInputElement;
    fireEvent.change(readingInput, { target: { value: '8.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu bài chấm Speaking.'));
    expect((document.querySelectorAll('.mrr-band-grid input[type="number"]')[1] as HTMLInputElement).value).toBe('8.5');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('typing more while save request is in flight preserves the newer text', async () => {
    let releasePost!: () => void;
    post.mockImplementationOnce(() => new Promise((resolve) => {
      releasePost = () => {
        detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Bản gửi đầu' });
        resolve({ ok: true });
      };
    }));
    await openReview('1');
    const commentBox = screen.getByLabelText('Nhận xét tổng cho học viên');
    fireEvent.change(commentBox, { target: { value: 'Bản gửi đầu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    // Teacher continues typing while request is in flight.
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Bản gửi đầu + gõ thêm' } });
    releasePost();

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu band cuối'));
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Bản gửi đầu + gõ thêm');
  });

  it('readback failure keeps review & draft open and offers working "Kiểm tra lại"', async () => {
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Nhận xét gốc 1' });
      failDetailRead = true;
      return { ok: true };
    });
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Chữ còn khi readback lỗi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(READBACK_FAIL_MSG);
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Chữ còn khi readback lỗi');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);

    failDetailRead = false;
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    // The save never landed: the recheck must say so, not report success.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(KEPT_HINT));
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Chữ còn khi readback lỗi');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('"Kiểm tra lại" confirms a save that did land and re-enables release', async () => {
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: 'Đã ghi' });
      failDetailRead = true;
      throw new TypeError('Failed to fetch');
    });
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Đã ghi ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await screen.findByRole('alert');

    failDetailRead = false;
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu band cuối'));
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Đã ghi');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('first Speaking save fills the empty Speaking band and keeps a hand-typed one', async () => {
    const first = (over: Record<string, unknown> = {}) => makeDetail('1', { status: 'claimed', final_bands: {}, ai_draft: {}, per_skill_notes: {}, examiner_comment_vi: null, ...over });
    const saved = first({
      ai_draft: { speaking: { band: 7, bands: { fc: 7, lr: 7, gra: 7, p: 7 } } },
      per_skill_notes: { speaking: { intro: 'I', bands: { fc: 7, lr: 7, gra: 7, p: 7 }, sections: [] } },
    });
    const speakingBand = () => document.querySelectorAll('.mrr-band-grid input[type="number"]')[3] as HTMLInputElement;
    for (const typed of ['', '6.5']) {
      detailById['r-1'] = first();
      post.mockImplementationOnce(async () => { detailById['r-1'] = saved; return { ok: true }; });
      await openReview('1');
      if (typed) fireEvent.change(speakingBand(), { target: { value: typed } });
      fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
      for (let i = 0; i < 4; i += 1) fireEvent.change(document.querySelectorAll('.mrr-skill-panel input[type="number"]')[i], { target: { value: '7' } });
      fireEvent.change(screen.getByLabelText('Nhận xét chung'), { target: { value: 'I' } });
      fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));
      await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu bài chấm Speaking.'));
      expect(speakingBand().value).toBe(typed || '7');
      cleanup();
    }
  });

  it('Speaking section 1 empty and section 2 filled stays in slot 2 after reload', async () => {
    detailById['r-1'] = makeDetail('1', {
      per_skill_notes: {
        speaking: {
          intro: '',
          bands: { fc: 6, lr: 6.5, gra: 6, p: 6 },
          sections: [{ title: '2. Lexical Resource', body: 'Chỉ mục 2 có chữ', advice: 'Mẹo mục 2' }],
        },
      },
    });
    await openReview('1');
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    const bodies = screen.getAllByPlaceholderText('Nhận xét') as HTMLTextAreaElement[];
    const advices = screen.getAllByPlaceholderText('Cách luyện') as HTMLTextAreaElement[];
    expect(bodies[0].value).toBe('');
    expect(bodies[1].value).toBe('Chỉ mục 2 có chữ');
    expect(advices[1].value).toBe('Mẹo mục 2');
  });

  it('clearing an existing overall comment sends empty string "" instead of null', async () => {
    post.mockImplementationOnce(async (_path: string, body: { examiner_comment_vi: string | null }) => {
      expect(body.examiner_comment_vi).toBe('');
      detailById['r-1'] = makeDetail('1', { examiner_comment_vi: '' });
      return { ok: true };
    });
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã lưu band cuối'));
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('');
  });

  it('editing a band without saving disables "Trả kết quả" and saving re-enables it', async () => {
    await openReview('1');
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(false);
    const listeningInput = document.querySelectorAll('.mrr-band-grid input[type="number"]')[0] as HTMLInputElement;
    fireEvent.change(listeningInput, { target: { value: '8' } });
    expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Còn thay đổi chưa lưu')).toBeTruthy();

    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { final_bands: { listening: 8, reading: 6.5, writing: 6, speaking: 6 } });
      return { ok: true };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Trả kết quả' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('opening another review after save failure does not leak previous draft', async () => {
    post.mockRejectedValueOnce(new Error('500'));
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Chữ của hồ sơ 1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: '← Bảng lớp' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Học viên 2' }));
    await screen.findByText('Chốt band & trả kết quả');
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Nhận xét gốc 2');
    expect(screen.queryByText('Còn thay đổi chưa lưu')).toBeNull();
  });

  it('claiming review preserves in-progress comment draft', async () => {
    detailById['r-1'] = makeDetail('1', { status: 'queued', claimed_by: null });
    post.mockImplementationOnce(async () => {
      detailById['r-1'] = makeDetail('1', { status: 'claimed', claimed_by: 'admin-838' });
      return { ok: true };
    });
    await openReview('1');
    fireEvent.change(screen.getByLabelText('Nhận xét tổng cho học viên'), { target: { value: 'Chữ gõ trước khi nhận bài' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nhận bài để chấm' }));

    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Đã nhận hồ sơ.'));
    expect((screen.getByLabelText('Nhận xét tổng cho học viên') as HTMLTextAreaElement).value).toBe('Chữ gõ trước khi nhận bài');
  });
});
