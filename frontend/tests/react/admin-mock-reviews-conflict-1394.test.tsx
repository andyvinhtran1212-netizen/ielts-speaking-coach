// Mục 1394 (D-1855) Commit 3: behavioral tests for decision_version conflict handling
// in /admin/mock-reviews (stale save, dynamic banner, "Dùng bản đang lưu" keeping
// Speaking draft, "Lưu bản đang hiện trên màn hình" resubmitting with new version,
// release conflict closing dialog with no overwrite button, and background reload
// not overwriting decision_version).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1394' }) }));

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';

const get = vi.fn();
const post = vi.fn();

const V1 = 'a'.repeat(64);
const V2 = 'b'.repeat(64);
const V3 = 'c'.repeat(64);

const makeRosterRow = () => ({
  sitting_id: 's-1',
  review_id: 'r-1',
  student_name: 'Nguyễn Học Viên Giả',
  sitting_status: 'all_submitted',
  listening: { score: 25, max: 40, band: 6 },
  reading: { score: 25, max: 40, band: 6 },
  writing: { task1_wc: 150, task2_wc: 250, task1_essay_id: null, task2_essay_id: null, band: 6.5, band_is_final: false },
  speaking: { count: 0, band: null, band_is_final: false },
  review_status: 'reviewed',
  claimed: true,
  needs_retest: false,
  retest_flags: {},
  band_mismatches: [],
});

const makeDetail = (version: string, over: Record<string, unknown> = {}) => ({
  decision_version: version,
  review: {
    id: 'r-1',
    sitting_id: 's-1',
    status: 'reviewed',
    claimed_by: 'admin-1394',
    final_bands: { listening: 6, reading: 6, writing: 6.5 },
    ai_draft: {},
    per_skill_notes: {
      speaking: {
        intro: 'Intro ban đầu',
        bands: { fc: 6, lr: 6, gra: 6, p: 6 },
        sections: [{ title: '1. Fluency & Coherence', body: 'FC ban đầu', advice: null }],
      },
    },
    examiner_comment_vi: 'Nhận xét ban đầu',
    retest_flags: {},
    band_mismatches: [],
    ...over,
  },
  sitting: {
    id: 's-1',
    student_name: 'Nguyễn Học Viên Giả',
    status: 'all_submitted',
    listening_attempt_id: null,
    reading_attempt_id: null,
    essay_task1_id: null,
    essay_task2_id: null,
    speaking_session_ids: [],
    writing_submission: {},
  },
  required_skills: ['listening', 'reading', 'writing'],
  blankable_skills: [],
  speaking_machine_bands: null,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

let currentDetail: ReturnType<typeof makeDetail>;

beforeEach(() => {
  currentDetail = makeDetail(V1);
  window.api = { get, getWith: get, post } as unknown as typeof window.api;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams') return { exams: [{ id: 'e1', code: 'MOCK-1', title: 'Đề 1', status: 'published' }] };
    if (path.endsWith('/roster')) return { roster: [makeRosterRow()] };
    if (path.endsWith('/retest-summary')) {
      return { total_sittings: 1, reviewed_sittings: 1, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
    }
    if (path === '/admin/mock-reviews/r-1') return currentDetail;
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => {
  cleanup();
  get.mockReset();
  post.mockReset();
});

async function openReview() {
  render(<AdminMockReviews examId="e1" embedded />);
  fireEvent.click(await screen.findByRole('button', { name: 'Nguyễn Học Viên Giả' }));
  await screen.findByText('Chốt band & trả kết quả');
}

describe('item 1394: /admin/mock-reviews decision_version conflict UI', () => {
  it('shows dynamic review_changed banner, preserves typed Speaking on "Dùng bản đang lưu", and updates version', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('Hồ sơ này vừa được lưu ở một tab khác.'), {
      status: 409,
      detail: { code: 'review_changed', message: 'Hồ sơ này vừa được lưu ở một tab khác.' },
    }));

    await openReview();

    // Edit Speaking draft first (must NOT be wiped by "Dùng bản đang lưu").
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    const introBox = await screen.findByLabelText('Nhận xét chung');
    fireEvent.change(introBox, { target: { value: 'Speaking đang gõ dở' } });

    // Edit Listening to 5 while another tab saved V2 (Nghe 6, Đọc 6, Viết 6.5, Nói 6).
    const listeningInput = screen.getByRole('spinbutton', { name: /Listening/ });
    fireEvent.change(listeningInput, { target: { value: '5' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /Speaking/ }), { target: { value: '6' } });

    currentDetail = makeDetail(V2, { final_bands: { listening: 6, reading: 6, writing: 6.5, speaking: 6 } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    const alert = await screen.findByText(/Hồ sơ này vừa được lưu ở một tab khác\. Band đang lưu: Nghe 6, Đọc 6, Viết 6\.5, Nói 6\. Ô khác với màn này: Nghe\./);
    expect(alert).toBeTruthy();

    // Speaking text still intact before AND after clicking "Dùng bản đang lưu".
    fireEvent.click(screen.getByRole('button', { name: 'Dùng bản đang lưu' }));
    await waitFor(() => {
      expect((screen.getByRole('spinbutton', { name: /Listening/ }) as HTMLInputElement).value).toBe('6');
    });
    expect((screen.getByLabelText('Nhận xét chung') as HTMLTextAreaElement).value).toBe('Speaking đang gõ dở');

    // Subsequent save sends V2 (adopted from "Dùng bản đang lưu").
    post.mockResolvedValueOnce({ status: 'reviewed' });
    currentDetail = makeDetail(V3, { final_bands: { listening: 6, reading: 6, writing: 6.5, speaking: 6 } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].decision_version).toBe(V2);
  });

  it('"Lưu bản đang hiện trên màn hình" resubmits screen values with the latest version and shows exact 3-skill banner', async () => {
    currentDetail = makeDetail(V1, { per_skill_notes: {} });
    post
      .mockRejectedValueOnce(Object.assign(new Error('changed'), {
        status: 409,
        detail: { code: 'review_changed', message: 'changed' },
      }))
      .mockResolvedValueOnce({ status: 'reviewed' });

    await openReview();
    fireEvent.change(screen.getByRole('spinbutton', { name: /Listening/ }), { target: { value: '5' } });
    currentDetail = makeDetail(V2, { per_skill_notes: {}, final_bands: { listening: 6, reading: 6, writing: 6.5 } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));

    await screen.findByText(/Hồ sơ này vừa được lưu ở một tab khác\. Band đang lưu: Nghe 6, Đọc 6, Viết 6\.5\. Ô khác với màn này: Nghe\./);
    await screen.findByRole('button', { name: 'Lưu bản đang hiện trên màn hình' });
    currentDetail = makeDetail(V3, { per_skill_notes: {}, final_bands: { listening: 5, reading: 6, writing: 6.5 } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bản đang hiện trên màn hình' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[0][1].decision_version).toBe(V1);
    expect(post.mock.calls[1][1].decision_version).toBe(V2);
    expect(post.mock.calls[1][1].final_bands.listening).toBe(5);
  });

  it('release conflict shows banner, closes dialog, and offers no overwrite-release button', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('changed'), {
      status: 409,
      detail: { code: 'review_changed', message: 'changed' },
    }));

    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Trả kết quả' }));
    const dialog = await screen.findByRole('dialog');
    currentDetail = makeDetail(V2, { final_bands: { listening: 6.5, reading: 6, writing: 6.5 } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận công bố' }));

    await screen.findByText(/Hồ sơ này vừa được lưu ở một tab khác\./);
    // Releasing again keeps being refused until the review is reopened, so say how.
    expect(screen.getByText(/mở lại hồ sơ để xem bản đang lưu trước khi công bố/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lưu bản đang hiện trên màn hình' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dùng bản đang lưu' })).toBeNull();
    expect(post.mock.calls[0][1].decision_version).toBe(V1);
  });

  it('saving Speaking does not adopt the decision another tab saved, so the next band save still asks', async () => {
    await openReview();
    fireEvent.change(screen.getByRole('spinbutton', { name: /Listening/ }), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    fireEvent.change(await screen.findByLabelText('Nhận xét chung'), { target: { value: 'Intro mới' } });

    // Another tab saved Listening 7 and Reading 7 before this tab saves Speaking.
    currentDetail = makeDetail(V2, {
      final_bands: { listening: 7, reading: 7, writing: 6.5 },
      ai_draft: { speaking: { band: 6 } },
      per_skill_notes: {
        speaking: {
          intro: 'Intro mới',
          bands: { fc: 6, lr: 6, gra: 6, p: 6 },
          sections: [{ title: '1. Fluency & Coherence', body: 'FC ban đầu', advice: null }],
        },
      },
    });
    post.mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bài chấm Speaking' }));
    await screen.findByText(/Đã lưu bài chấm Speaking/);

    post.mockRejectedValueOnce(Object.assign(new Error('changed'), {
      status: 409,
      detail: { code: 'review_changed', message: 'changed' },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & chốt band' }));
    await screen.findByText(/Band đang lưu: Nghe 7, Đọc 7, Viết 6\.5\. Ô khác với màn này: Nghe, Nói\./);
    expect(post.mock.calls[1][1].decision_version).toBe(V1);
  });
});
