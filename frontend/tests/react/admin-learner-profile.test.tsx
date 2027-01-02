// ADMINIA-0074 G09-T11a (FR-022…FR-024, FR-030, FR-031, FR-034): Hồ sơ học viên.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners/x',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

import { AdminLearnerProfile } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/admin-learner-profile';

const U = 'u-10000000-0000-0000-0000-000000000001';
const S = 's-20000000-0000-0000-0000-000000000002';
const summary = {
  name: 'Nguyễn Minh Anh', cohorts: [{ id: 'c1', name: 'Tue–Thu 19:30' }], courses: null,
  status: { level: 'ok', reasons: [] }, goal: { target_band: 6.5, exam_date: null, source: 'admin' },
  overdue: { count: 0, latest_title: null }, recent_bands: { writing: [6], speaking: [] },
  last_active_at: null, latest_note: null,
};
const detail = (ref = U, canonical = ref) => ({ ref, canonical_ref: canonical, summary, sources_failed: [] });
const goal = (conflict = true) => ({
  admin: { target_band: 6.5, target_date: '2027-03-20' }, learner: { target_band: conflict ? 7 : 6.5, exam_date: '2027-03-20' },
  conflict, estimated_band: null,
});
const overview = (extra: Record<string, unknown> = {}) => ({
  alerts: { open: [{ code: 'inactive', text: 'Không hoạt động 9 ngày', action: 'Gửi nhắc' }], checked_off: ['low_credits'], undecided: [] },
  goal: goal(),
  continuity: { weeks: Array.from({ length: 8 }, () => [true, false, true, false, true, false, false]), streak_days: 0, minutes_this_week: 10, minutes_last_week: 0 },
  assigned: { on_time: 3, late: 1, missing: 0, undecided: 0, open: [{ assignment_id: 'a1', title: 'Writing Task 2', due_at: '2026-11-19T16:59:00Z' }], overdue: [] },
  scores: { grammar: [], writing: [], speaking: [], mock: [], milestones: null },
  side: { due_notes: null, courses: null, credits_left: null, credits_carried: null },
  sources_failed: [], ...extra,
});
const api = { getWith: vi.fn(), post: vi.fn(), postWith: vi.fn(), patch: vi.fn(), deleteWith: vi.fn() };

beforeEach(() => {
  nav.search = '';
  nav.push.mockReset();
  nav.replace.mockReset();
  api.getWith.mockReset().mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/overview') ? overview() : detail()));
  api.post.mockReset().mockResolvedValue({ goal: goal(false) });
  api.postWith.mockReset().mockResolvedValue({ note: null });
  api.patch.mockReset().mockResolvedValue({ note: null });
  api.deleteWith.mockReset().mockResolvedValue(null);
  window.sessionStorage.clear();
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); });

describe('AdminLearnerProfile', () => {
  it('shows the shared learner block, five tabs and the Tổng quan blocks', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Không hoạt động 9 ngày');
    expect(api.getWith).toHaveBeenCalledWith(`/admin/learners/${U}`, undefined, undefined);
    expect(api.getWith).toHaveBeenCalledWith(`/admin/learners/${U}/overview`, undefined, undefined);
    expect(screen.getByRole('region', { name: 'Tóm tắt học viên Nguyễn Minh Anh' })).toBeTruthy();
    const tabs = within(screen.getByRole('navigation', { name: 'Thẻ hồ sơ' })).getAllByRole('link');
    expect(tabs.map((t) => t.textContent)).toEqual(['Tổng quan', 'Học tập', 'Ghi chú chăm sóc', 'Khoá và quyền', 'Nhật ký hệ thống']);
    expect(tabs[0].getAttribute('aria-current')).toBe('page');
    expect(tabs[4].getAttribute('href')).toBe(`/admin/learners/${U}?tab=nhat-ky`);
    expect(screen.getByText(/Không bật: sắp hết lượt chấm\./)).toBeTruthy();
    expect(screen.getByText(/Writing Task 2 · Hạn 19\/11\/2026/)).toBeTruthy();
    expect(screen.getByText(/Chưa có band ước tính/)).toBeTruthy();
    expect(screen.getByText('Việc đã hẹn: chưa có.')).toBeTruthy();
    expect(screen.getAllByText('Chưa có bài đã trả').length).toBe(4);
    expect(screen.queryByText(/Vùng nguy hiểm|Thu hồi quyền học|Khoá tài khoản/)).toBeNull();
    // /admin/notifications is not live yet: no "Gửi nhắc" link to a 404.
    expect(screen.queryByRole('link', { name: 'Gửi nhắc' })).toBeNull();
  });

  it('moves an s- ref of a person with an account to the u- ref, keeping the tab (FR-022)', async () => {
    nav.search = 'tab=hoc-tap';
    api.getWith.mockResolvedValue(detail(S, U));
    render(<AdminLearnerProfile learnerRef={S} />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith(`/admin/learners/${U}?tab=hoc-tap`));
  });

  it('opens Ghi chú chăm sóc by URL without loading overview, and navigates between tabs', async () => {
    nav.search = 'tab=ghi-chu';
    api.getWith.mockImplementation((path: string) =>
      Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText('Chưa có ghi chú chăm sóc nào.');
    expect(api.getWith).not.toHaveBeenCalledWith(`/admin/learners/${U}/overview`, undefined, undefined);
    fireEvent.click(screen.getByRole('link', { name: 'Nhật ký hệ thống' }));
    expect(nav.push).toHaveBeenCalledWith(`/admin/learners/${U}?tab=nhat-ky`);
  });

  it('"Dùng giá trị này" asks again, sends the goals as shown, then shows the goal read back (FR-030)', async () => {
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Hai nguồn đang lệch/);
    const buttons = screen.getAllByRole('button', { name: 'Dùng giá trị này' });
    expect(buttons.length).toBe(2);
    fireEvent.click(buttons[1]);
    expect(screen.getByRole('alertdialog').textContent).toMatch(/band 7\.0.*học viên khai/);
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await screen.findByText(/Đã ghi mục tiêu vào cả hồ sơ lớp và trang Tài khoản/);
    expect(api.post).toHaveBeenCalledWith(`/admin/learners/${U}/goal/resolve`, {
      use: 'learner',
      seen: { admin: { target_band: 6.5, target_date: '2027-03-20' }, learner: { target_band: 7, exam_date: '2027-03-20' } },
    });
    expect(screen.queryAllByRole('button', { name: 'Dùng giá trị này' }).length).toBe(0);
  });

  it('a refused goal write says why, writes nothing on screen and reloads the canonical goal', async () => {
    api.post.mockRejectedValue(Object.assign(new Error('Mục tiêu vừa được sửa sau khi trang mở. Chưa ghi gì; tải lại trang rồi chọn lại.'), { status: 409, code: 'goal_changed' }));
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Hai nguồn đang lệch/);
    fireEvent.click(screen.getAllByRole('button', { name: 'Dùng giá trị này' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await screen.findByText(/Mục tiêu vừa được sửa sau khi trang mở/);
    expect(screen.queryByText(/Đã ghi mục tiêu/)).toBeNull();
    await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => String(p).endsWith('/overview')).length).toBe(2));
  });

  it('a 5xx goal write says the outcome is unknown and reloads overview and header', async () => {
    api.post.mockRejectedValue(Object.assign(new Error('Lỗi máy chủ.'), { status: 503, code: 'internal_error' }));
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Hai nguồn đang lệch/);
    const detailCalls = () => api.getWith.mock.calls.filter(([p]) => String(p) === `/admin/learners/${U}`).length;
    const before = detailCalls();
    fireEvent.click(screen.getAllByRole('button', { name: 'Dùng giá trị này' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await screen.findByText(/Chưa chắc mục tiêu đã được lưu/);
    expect(screen.queryByText(/Không có gì được ghi|Đã ghi mục tiêu/)).toBeNull();
    await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => String(p).endsWith('/overview')).length).toBe(2));
    await waitFor(() => expect(detailCalls()).toBe(before + 1));
  });

  it('a failed block reports itself with Tải lại; the other blocks still show', async () => {
    api.getWith.mockImplementation((path: string) =>
      Promise.resolve(path.endsWith('/overview') ? overview({ scores: null, sources_failed: ['scores'] }) : detail()));
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Chưa đọc được: Điểm theo thời gian\./);
    const block = screen.getByRole('region', { name: 'Điểm theo thời gian' });
    expect(within(block).getByRole('alert').textContent).toMatch(/Chưa đọc được khối này/);
    expect(screen.getByText('Không hoạt động 9 ngày')).toBeTruthy();
    fireEvent.click(within(block).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => String(p).endsWith('/overview')).length).toBe(2));
  });

  it('an unknown learner says so plainly', async () => {
    api.getWith.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    render(<AdminLearnerProfile learnerRef={U} />);
    await screen.findByText(/Không tìm thấy học viên này\./);
  });

  describe('the goal confirm and its reloads belong to the profile they were made on', () => {
    const U2 = 'u-10000000-0000-0000-0000-0000000000b2';
    const detail2 = () => ({ ...detail(U2), summary: { ...summary, name: 'Trần Bảo Ngọc' } });

    it('a goal confirm open on A is not shown on B, even when B has a conflict too', async () => {
      api.getWith.mockImplementation((path: string) => Promise.resolve(
        path.endsWith('/overview') ? overview() : (path.includes(U2) ? detail2() : detail())));
      const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
      await screen.findByText(/Hai nguồn đang lệch/);
      fireEvent.click(screen.getAllByRole('button', { name: 'Dùng giá trị này' })[1]);
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      rerender(<AdminLearnerProfile learnerRef={U2} />);
      await screen.findByText(/Trần Bảo Ngọc/, { selector: '.lp-crumb' });
      await screen.findByText(/Hai nguồn đang lệch/);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(api.post).not.toHaveBeenCalled();
    });

    it('a goal write that ends after the switch does not leave B stuck on Đang tải…', async () => {
      let answerB: (v: unknown) => void = () => undefined;
      let answerPost: (v: unknown) => void = () => undefined;
      api.getWith.mockImplementation((path: string) => {
        if (path.includes(U2)) return path.endsWith('/overview') ? Promise.resolve(overview()) : new Promise((r) => { answerB = r; });
        return Promise.resolve(path.endsWith('/overview') ? overview() : detail());
      });
      api.post.mockImplementation(() => new Promise((r) => { answerPost = r; }));
      const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
      await screen.findByText(/Hai nguồn đang lệch/);
      fireEvent.click(screen.getAllByRole('button', { name: 'Dùng giá trị này' })[1]);
      fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
      rerender(<AdminLearnerProfile learnerRef={U2} />);
      expect(screen.getByText('Đang tải…')).toBeTruthy();
      answerPost({ goal: goal(false) });
      await new Promise((r) => setTimeout(r, 20));
      answerB(detail2());
      await screen.findByText(/Trần Bảo Ngọc/, { selector: '.lp-crumb' });
      expect(screen.queryByText(/Đã ghi mục tiêu/)).toBeNull();
    });
  });

  // LEARNER-BOUGHT-NOT-STARTED-1 (D-333)
  it('shows the "Mua khoá, chưa học" alert with a "Xem khoá và quyền" link to the Khoá và quyền tab', async () => {
    api.getWith.mockImplementation((path: string) => Promise.resolve(path.endsWith('/overview')
      ? overview({ alerts: {
        open: [{ code: 'bought_not_started', text: 'Mua khoá, chưa học: IELTS 6.5 online · 4 ngày', action: 'Xem khoá và quyền' }],
        checked_off: ['inactive'], undecided: [],
      } })
      : detail()));
    render(<AdminLearnerProfile learnerRef={U} />);
    const alert = await screen.findByText('Mua khoá, chưa học: IELTS 6.5 online · 4 ngày');
    const link = within(alert.closest('li') as HTMLElement).getByRole('link', { name: 'Xem khoá và quyền' });
    expect(link.getAttribute('href')).toBe(`/admin/learners/${U}?tab=khoa-va-quyen`);
    fireEvent.click(link);
    expect(nav.push).toHaveBeenCalledWith(`/admin/learners/${U}?tab=khoa-va-quyen`);
    // Other alerts keep their action as text.
    expect(screen.queryByRole('link', { name: 'Gửi nhắc' })).toBeNull();
  });

  it('names "mua khoá, chưa học" when the purchase reason is off or undecided', async () => {
    api.getWith.mockImplementation((path: string) => Promise.resolve(path.endsWith('/overview')
      ? overview({ alerts: { open: [], checked_off: ['bought_not_started'], undecided: [] } })
      : detail()));
    render(<AdminLearnerProfile learnerRef={U} />);
    expect(await screen.findByText(/Không bật: mua khoá, chưa học\./)).toBeTruthy();
    cleanup();
    api.getWith.mockImplementation((path: string) => Promise.resolve(path.endsWith('/overview')
      ? overview({ alerts: { open: [], checked_off: [], undecided: ['bought_not_started'] }, sources_failed: ['course_access'] })
      : detail()));
    render(<AdminLearnerProfile learnerRef={U} />);
    expect(await screen.findByText(/Chưa xác định được: mua khoá, chưa học\./)).toBeTruthy();
    expect(screen.getByText(/Khoá và quyền \(mua khoá online\)/)).toBeTruthy();
  });

  describe('Nhật ký hệ thống tab (#119 PR 1)', () => {
    const logPage1 = (extra: Record<string, unknown> = {}) => ({
      items: [
        { id: '1', at: '2026-11-23T18:30:00.000000Z', actor_name: null, source: 'role', text: 'Đổi vai trò sang học viên' },
        { id: '2', at: '2026-11-23T04:00:00.000000Z', actor_name: 'Cô Lan', source: 'class', text: 'Gán vào lớp T2-T4' },
      ],
      next_cursor: 'cursor-p2',
      sources_failed: ['security'],
      sources_unavailable: ['entitlement', 'credit', 'order'],
      ...extra,
    });

    it('loads log entries, shows VN time, "Không rõ" actor, failed warning, unavailable note, filter, and Tải thêm', async () => {
      nav.search = 'tab=nhat-ky';
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/log`) return Promise.resolve(logPage1());
        if (path === `/admin/learners/${U}/log?cursor=cursor-p2`) {
          return Promise.resolve({
            items: [{ id: '3', at: '2026-11-22T02:00:00.000000Z', actor_name: 'Admin B', source: 'goal', text: 'Cập nhật mục tiêu' }],
            next_cursor: null,
            sources_failed: [],
            sources_unavailable: ['entitlement', 'credit', 'order'],
          });
        }
        if (path === `/admin/learners/${U}/log?kind=class`) {
          return Promise.resolve({
            items: [{ id: '2', at: '2026-11-23T04:00:00.000000Z', actor_name: 'Cô Lan', source: 'class', text: 'Gán vào lớp T2-T4' }],
            next_cursor: null,
            sources_failed: [],
            sources_unavailable: [],
          });
        }
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const region = await screen.findByRole('region', { name: 'Nhật ký hệ thống' });
      expect(await within(region).findByText('Đổi vai trò sang học viên')).toBeTruthy();
      expect(within(region).getByText('Không rõ')).toBeTruthy();
      expect(within(region).getByText(/24\/11\/2026/)).toBeTruthy();
      expect(within(region).getByText('Chưa đọc được: Bảo mật.')).toBeTruthy();
      expect(within(region).getByText('Chưa có dữ liệu cho: Quyền học, Lượt chấm AI, Đơn đăng ký.')).toBeTruthy();
      expect(api.getWith).not.toHaveBeenCalledWith(`/admin/learners/${U}/overview`, undefined, undefined);

      // Pagination via Tải thêm: keeps page 1's sources_failed warning even if page 2 returns []
      fireEvent.click(within(region).getByRole('button', { name: 'Tải thêm' }));
      expect(await within(region).findByText('Cập nhật mục tiêu')).toBeTruthy();
      expect(within(region).getByText('Chưa đọc được: Bảo mật.')).toBeTruthy();
      expect(within(region).queryByRole('button', { name: 'Tải thêm' })).toBeNull();

      // Filter by source
      fireEvent.change(within(region).getByLabelText('Lọc theo nguồn'), { target: { value: 'class' } });
      await waitFor(() => expect(within(region).queryByText('Đổi vai trò sang học viên')).toBeNull());
      expect(within(region).getByText('Gán vào lớp T2-T4')).toBeTruthy();
    });

    it('shows alert with Tải lại on 503 instead of an empty table, and recovers when clicked', async () => {
      nav.search = 'tab=nhat-ky';
      let calls = 0;
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/log`) {
          calls += 1;
          if (calls === 1) return Promise.reject(Object.assign(new Error('Dịch vụ tạm ngưng'), { status: 503 }));
          return Promise.resolve(logPage1({ sources_failed: [], sources_unavailable: [], next_cursor: null }));
        }
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const region = await screen.findByRole('region', { name: 'Nhật ký hệ thống' });
      const alert = await within(region).findByRole('alert');
      expect(alert.textContent).toMatch(/Chưa tải được nhật ký/);
      expect(within(region).queryByRole('table')).toBeNull();
      fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
      expect(await within(region).findByText('Đổi vai trò sang học viên')).toBeTruthy();
    });

    it('resets to the first page when Tải thêm receives 422 bad_cursor', async () => {
      nav.search = 'tab=nhat-ky';
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/log?cursor=cursor-p2`) {
          // Matches the Error thrown by frontend/public/js/api.js for FastAPI
          // HTTPException(422, {"code": "bad_cursor", "message": "..."}).
          const detail = { code: 'bad_cursor', message: 'Trang nhật ký không hợp lệ. Tải lại từ đầu.' };
          return Promise.reject(Object.assign(new Error(detail.message), {
            status: 422,
            detail,
            code: 'bad_cursor',
            reason: null,
          }));
        }
        if (path === `/admin/learners/${U}/log`) return Promise.resolve(logPage1());
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const region = await screen.findByRole('region', { name: 'Nhật ký hệ thống' });
      fireEvent.click(await within(region).findByRole('button', { name: 'Tải thêm' }));
      expect(await within(region).findByText('Trang nhật ký không còn hợp lệ, đã tải lại từ đầu.')).toBeTruthy();
      expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/log`).length).toBe(2);
    });
  });

  describe('Học tập tab (#119 PR 2)', () => {
    const attemptsPage1 = (extra: Record<string, unknown> = {}) => ({
      items: [
        {
          skill: 'speaking', kind: 'practice', id: 'x1', title: 'Speaking Part 2 · A trip', state: 'done',
          result_text: 'Band 6.5', submitted_at: '2026-11-23T18:30:00.000000Z',
          open_href: '/admin/speaking/sessions?session=x1',
        },
        {
          skill: 'mock', kind: 'sitting', id: 'm1', title: 'Thi thử tháng 11', state: 'submitted',
          result_text: null, submitted_at: null,
          open_href: '/admin/mock-reviews?mock_exam_id=ex1',
        },
        {
          skill: 'writing', kind: 'essay', id: 'w1', title: 'Writing Task 2', state: 'done',
          result_text: 'Band 6.0', submitted_at: '2026-11-22T02:00:00.000000Z',
          open_href: '//evil.com/bad',
        },
      ],
      next_cursor: 'att-p2',
      writing_repeated_errors: null,
      weak_grammar_groups: [{ tag: 'tenses', label_vi: 'Các thì', category: 'verb', occurrence_count: 3, last_seen_at: null }],
      sources_failed: ['reading'],
      ...extra,
    });

    it('loads attempts, renders "Mở" vs "Mở danh sách chấm", drops unsafe href, filters, paginates, and keeps failed warning', async () => {
      nav.search = 'tab=hoc-tap';
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/attempts`) return Promise.resolve(attemptsPage1());
        if (path === `/admin/learners/${U}/attempts?cursor=att-p2`) {
          return Promise.resolve({
            items: [
              {
                skill: 'listening', kind: 'test', id: 'l1', title: 'Full Listening 3', state: 'done',
                result_text: 'Band 7.0 · 30/40', submitted_at: '2026-11-20T05:00:00.000000Z',
                open_href: '/listening/review?attempt_id=l1&from=admin',
              },
            ],
            next_cursor: null,
            writing_repeated_errors: [],
            weak_grammar_groups: [],
            sources_failed: [],
          });
        }
        if (path === `/admin/learners/${U}/attempts?skill=speaking`) {
          return Promise.resolve({
            items: [
              {
                skill: 'speaking', kind: 'practice', id: 'x1', title: 'Speaking Part 2 · A trip', state: 'done',
                result_text: 'Band 6.5', submitted_at: '2026-11-23T18:30:00.000000Z',
                open_href: '/admin/speaking/sessions?session=x1',
              },
            ],
            next_cursor: null,
            writing_repeated_errors: [{ mistake_type: 'Article', count: 2, criterion: 'GRA' }],
            weak_grammar_groups: null,
            sources_failed: [],
          });
        }
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Học tập');
      expect(await within(tab).findByText('Speaking Part 2 · A trip')).toBeTruthy();
      expect(within(tab).getByRole('link', { name: 'Mở' }).getAttribute('href')).toBe('/admin/speaking/sessions?session=x1');
      expect(within(tab).getByRole('link', { name: 'Mở danh sách chấm' }).getAttribute('href')).toBe('/admin/mock-reviews?mock_exam_id=ex1');
      // Unsafe //evil.com href renders no link button.
      expect(within(tab).queryAllByRole('link').map((a) => a.getAttribute('href'))).not.toContain('//evil.com/bad');
      expect(within(tab).getByText('Chưa đọc được: Reading.')).toBeTruthy();
      expect(within(tab).getByText('Chưa đủ 5 bài đã chấm.')).toBeTruthy();
      expect(within(tab).getByText('Các thì · 3 lần')).toBeTruthy();
      expect(api.getWith).not.toHaveBeenCalledWith(`/admin/learners/${U}/overview`, undefined, undefined);

      // Pagination via Tải thêm keeps page 1 warnings & insights
      fireEvent.click(within(tab).getByRole('button', { name: 'Tải thêm' }));
      expect(await within(tab).findByText('Full Listening 3')).toBeTruthy();
      expect(within(tab).getByText('Chưa đọc được: Reading.')).toBeTruthy();
      expect(within(tab).getByText('Chưa đủ 5 bài đã chấm.')).toBeTruthy();
      expect(within(tab).queryByRole('button', { name: 'Tải thêm' })).toBeNull();

      // Filter by skill updates table and side insights
      fireEvent.change(within(tab).getByLabelText('Lọc theo kỹ năng'), { target: { value: 'speaking' } });
      await waitFor(() => expect(within(tab).queryByText('Full Listening 3')).toBeNull());
      expect(within(tab).getByText('Article · 2 lần (GRA)')).toBeTruthy();
      expect(within(tab).getByText('Chưa có.')).toBeTruthy();
    });

    it('shows alert with Tải lại on 503 instead of an empty table, and recovers when clicked', async () => {
      nav.search = 'tab=hoc-tap';
      let calls = 0;
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/attempts`) {
          calls += 1;
          if (calls === 1) return Promise.reject(Object.assign(new Error('Dịch vụ tạm ngưng'), { status: 503 }));
          return Promise.resolve(attemptsPage1({ sources_failed: [], next_cursor: null }));
        }
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Học tập');
      const alert = await within(tab).findByRole('alert');
      expect(alert.textContent).toMatch(/Chưa tải được bài làm/);
      expect(within(tab).queryByRole('table')).toBeNull();
      fireEvent.click(within(alert).getByRole('button', { name: 'Tải lại' }));
      expect(await within(tab).findByText('Speaking Part 2 · A trip')).toBeTruthy();
    });

    it('resets to the first page when Tải thêm receives 422 bad_cursor', async () => {
      nav.search = 'tab=hoc-tap';
      api.getWith.mockImplementation((path: string) => {
        if (path === `/admin/learners/${U}/attempts?cursor=att-p2`) {
          const detailBody = { code: 'bad_cursor', message: 'Trang bài làm không hợp lệ. Tải lại từ đầu.' };
          return Promise.reject(Object.assign(new Error(detailBody.message), {
            status: 422,
            detail: detailBody,
            code: 'bad_cursor',
            reason: null,
          }));
        }
        if (path === `/admin/learners/${U}/attempts`) return Promise.resolve(attemptsPage1());
        return Promise.resolve(detail());
      });

      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Học tập');
      fireEvent.click(await within(tab).findByRole('button', { name: 'Tải thêm' }));
      expect(await within(tab).findByText('Trang bài làm không còn hợp lệ, đã tải lại từ đầu.')).toBeTruthy();
      expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/attempts`).length).toBe(2);
    });
  });

  describe('Ghi chú chăm sóc tab (#425)', () => {
    const careNotesSample = () => ({
      items: [
        {
          id: 'n-edit', author_name: 'Cô Lan', created_at: '2026-11-23T18:00:00Z',
          body: 'Học viên cần nhắc lịch nộp', next_action: 'Gọi điện', due_on: '2020-01-01',
          done_at: null, is_initial: false, editable: true,
        },
        {
          id: 'n-locked', author_name: 'Admin B', created_at: '2026-11-20T01:00:00Z',
          body: 'Ghi chú cũ hơn 24 giờ', next_action: 'Hỏi tiến độ', due_on: '2099-11-25',
          done_at: null, is_initial: false, editable: false,
        },
        {
          id: 'n-done', author_name: 'Cô Lan', created_at: '2026-11-19T01:00:00Z',
          body: 'Đã trao đổi xong', next_action: 'Kiểm tra lại', due_on: null,
          done_at: '2026-11-19T03:00:00Z', is_initial: false, editable: false,
        },
        {
          id: null, author_name: null, created_at: '2026-10-01T00:00:00Z',
          body: 'Hồ sơ ban đầu của học viên', next_action: null, due_on: null,
          done_at: null, is_initial: true, editable: true,
        },
      ],
    });

    it('renders empty state honestly', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      expect(await within(tab).findByText('Chưa có ghi chú chăm sóc nào.')).toBeTruthy();
    });

    it('shows initial note without buttons, hides Sửa/Xoá when editable=false, shows Đến hạn, and creates/completes/reopens/deletes with GET reload', async () => {
      nav.search = 'tab=ghi-chu';
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        api.getWith.mockImplementation((path: string) =>
          Promise.resolve(path.endsWith('/care-notes') ? careNotesSample() : detail()));

        render(<AdminLearnerProfile learnerRef={U} />);
        const tab = await screen.findByLabelText('Ghi chú chăm sóc');
        expect(await within(tab).findByText('Học viên cần nhắc lịch nộp')).toBeTruthy();
        expect(within(tab).getByText('Đến hạn')).toBeTruthy();
        expect(within(tab).getByText('Ghi chú ban đầu')).toBeTruthy();

        // Initial note has no buttons.
        const initialLi = within(tab).getByText('Hồ sơ ban đầu của học viên').closest('li')!;
        expect(within(initialLi).queryAllByRole('button').length).toBe(0);

        // Locked note hides Sửa/Xoá but keeps Đánh dấu xong.
        const lockedLi = within(tab).getByText('Ghi chú cũ hơn 24 giờ').closest('li')!;
        expect(within(lockedLi).queryByRole('button', { name: 'Sửa' })).toBeNull();
        expect(within(lockedLi).queryByRole('button', { name: 'Xoá' })).toBeNull();
        expect(within(lockedLi).getByRole('button', { name: 'Đánh dấu xong' })).toBeTruthy();

        // Done note shows "Đã xong lúc …" + "Mở lại".
        const doneLi = within(tab).getByText('Đã trao đổi xong').closest('li')!;
        expect(within(doneLi).getByText(/Đã xong lúc/)).toBeTruthy();
        fireEvent.click(within(doneLi).getByRole('button', { name: 'Mở lại' }));
        await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/admin/care-notes/n-done', { done: false }));
        await waitFor(() => expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(false));

        // Mark done on editable note.
        const editLi = within(tab).getByText('Học viên cần nhắc lịch nộp').closest('li')!;
        fireEvent.click(within(editLi).getByRole('button', { name: 'Đánh dấu xong' }));
        await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/admin/care-notes/n-edit', { done: true }));
        await waitFor(() => expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(false));

        // Inline delete confirm (no window.confirm).
        fireEvent.click(within(editLi).getByRole('button', { name: 'Xoá' }));
        const dialog = within(editLi).getByRole('alertdialog');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận xoá' }));
        await waitFor(() => expect(api.deleteWith).toHaveBeenCalledWith(
          '/admin/care-notes/n-edit',
          undefined,
          undefined,
          { signal: undefined, noRedirect: false, rejectUnauthorized: true },
        ));
        await waitFor(() => expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(false));

        // Create note + PII not logged.
        const secretBody = 'Nội dung riêng tư tuyệt mật 999';
        fireEvent.change(within(tab).getByLabelText('Nội dung ghi chú'), { target: { value: secretBody } });
        fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
        await waitFor(() => expect(api.postWith).toHaveBeenCalledWith(
          `/admin/learners/${U}/care-notes`,
          { body: secretBody, next_action: null, due_on: null },
          undefined,
          undefined,
        ));
        expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBeGreaterThanOrEqual(4);
        const logged = JSON.stringify([warnSpy.mock.calls, logSpy.mock.calls, errSpy.mock.calls]);
        expect(logged).not.toContain(secretBody);
      } finally {
        warnSpy.mockRestore();
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it('focuses the body textarea when clicking top "Thêm ghi chú"', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      render(<AdminLearnerProfile learnerRef={U} />);
      await screen.findByText('Chưa có ghi chú chăm sóc nào.');
      fireEvent.click(screen.getByRole('link', { name: 'Thêm ghi chú' }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Nội dung ghi chú')));
    });

    it('shows "Chưa mở được" on GET 503 instead of empty state', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) => {
        if (path.endsWith('/care-notes')) {
          return Promise.reject(Object.assign(new Error('unavailable'), { status: 503, code: 'care_notes_unavailable' }));
        }
        return Promise.resolve(detail());
      });
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      expect(await within(tab).findByText(/Chưa mở được ghi chú chăm sóc trên môi trường này\./)).toBeTruthy();
      expect(within(tab).queryByText('Chưa có ghi chú chăm sóc nào.')).toBeNull();
    });

    it('locks resend and triggers GET reload on PATCH 503 care_note_saved_unreadable', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? careNotesSample() : detail()));
      const serverMsg = 'Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.';
      api.patch.mockRejectedValue(Object.assign(new Error(serverMsg), {
        status: 503,
        code: 'care_note_saved_unreadable',
        detail: { code: 'care_note_saved_unreadable', message: serverMsg },
      }));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      const editLi = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(editLi).getByRole('button', { name: 'Đánh dấu xong' }));
      expect(await within(tab).findByText(serverMsg)).toBeTruthy();
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(2));
      expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('clears form, locks resend, and reloads GET on POST 503 care_note_saved_unreadable', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      const serverMsg = 'Đã lưu thay đổi nhưng chưa đọc lại được. Tải lại trang, đừng gửi lại.';
      api.postWith.mockRejectedValueOnce(Object.assign(new Error(serverMsg), {
        status: 503,
        code: 'care_note_saved_unreadable',
        detail: { code: 'care_note_saved_unreadable', message: serverMsg },
      }));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tab).findByText('Chưa có ghi chú chăm sóc nào.');
      const textarea = within(tab).getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'Nội dung test gửi một lần' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      expect(await within(tab).findByText(serverMsg)).toBeTruthy();
      expect(textarea.value).toBe('');
      expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(true);
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(2));
    });

    it('shows exact server message and reloads on 409 note_locked and 404 note_not_found', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? careNotesSample() : detail()));
      const lockedMsg = 'Ghi chú chỉ sửa được trong 12 giờ đầu.';
      api.patch.mockRejectedValueOnce(Object.assign(new Error(lockedMsg), {
        status: 409,
        code: 'note_locked',
        detail: { code: 'note_locked', message: lockedMsg },
      }));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      const editLi = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(editLi).getByRole('button', { name: 'Sửa' }));
      // An unchanged note is not sent (1260), so the refusal needs a real edit.
      fireEvent.change(within(editLi).getByDisplayValue('Học viên cần nhắc lịch nộp'), { target: { value: 'Đã nhắc lịch nộp' } });
      fireEvent.click(within(editLi).getByRole('button', { name: 'Lưu thay đổi' }));
      const alert = await within(tab).findByRole('alert');
      expect(alert.textContent).toBe(lockedMsg);
      expect(alert.textContent).not.toMatch(/24 giờ/);
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(2));

      const missingMsg = 'Không tìm thấy ghi chú này.';
      api.deleteWith.mockRejectedValueOnce(Object.assign(new Error(missingMsg), {
        status: 404,
        code: 'note_not_found',
        detail: { code: 'note_not_found', message: missingMsg },
      }));
      const editLi2 = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(editLi2).getByRole('button', { name: 'Xoá' }));
      fireEvent.click(within(editLi2).getByRole('button', { name: 'Xác nhận xoá' }));
      expect(await within(tab).findByText(missingMsg)).toBeTruthy();
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(3));
    });

    it('shows inline validation error on 422', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      api.postWith.mockRejectedValueOnce(Object.assign(new Error('HTTP 422'), {
        status: 422,
        detail: [{ loc: ['body', 'body'], type: 'string_too_long' }],
      }));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tab).findByText('Chưa có ghi chú chăm sóc nào.');
      fireEvent.change(within(tab).getByLabelText('Nội dung ghi chú'), { target: { value: 'abc' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      expect(await within(tab).findByText('Nội dung ghi chú không hợp lệ (1–4.000 ký tự).')).toBeTruthy();
    });

    it('resets draft inputs when switching learnerRef so notes cannot be saved to the wrong profile', async () => {
      const U2 = 'u-10000000-0000-0000-0000-0000000000b2';
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) => {
        if (path.endsWith('/care-notes')) return Promise.resolve({ items: [] });
        if (path.includes(U2)) return Promise.resolve({ ...detail(U2), summary: { ...summary, name: 'Trần Bảo Ngọc' } });
        return Promise.resolve(detail());
      });
      const { rerender } = render(<AdminLearnerProfile learnerRef={U} />);
      const tabA = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tabA).findByText('Chưa có ghi chú chăm sóc nào.');
      fireEvent.change(within(tabA).getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú nháp của A' } });
      fireEvent.change(within(tabA).getByLabelText('Việc tiếp theo (tuỳ chọn)'), { target: { value: 'Gọi A' } });
      fireEvent.change(within(tabA).getByLabelText('Ngày hẹn (tuỳ chọn)'), { target: { value: '2026-12-30' } });

      rerender(<AdminLearnerProfile learnerRef={U2} />);
      await screen.findByText(/Trần Bảo Ngọc/, { selector: '.lp-crumb' });
      const tabB = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tabB).findByText('Chưa có ghi chú chăm sóc nào.');
      expect((within(tabB).getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('');
      expect((within(tabB).getByLabelText('Việc tiếp theo (tuỳ chọn)') as HTMLInputElement).value).toBe('');
      expect((within(tabB).getByLabelText('Ngày hẹn (tuỳ chọn)') as HTMLInputElement).value).toBe('');
    });

    it('reloads the notes list when "Lưu" hits a network error without an HTTP status', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      api.postWith.mockRejectedValueOnce(new Error('Failed to fetch'));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tab).findByText('Chưa có ghi chú chăm sóc nào.');
      fireEvent.change(within(tab).getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú bị timeout' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      expect(await within(tab).findByText(/Kiểm tra danh sách ghi chú trước khi gửi lại\./)).toBeTruthy();
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(2));
    });

    it('keeps draft text, keeps edit form open, does not lock resend, and never says "Đã lưu" on unknown 503 internal_error', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail()));
      api.postWith.mockRejectedValueOnce(Object.assign(new Error('Internal error'), {
        status: 503,
        error_code: 'internal_error',
        detail: { error_code: 'internal_error', message: 'Internal error' },
      }));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tab).findByText('Chưa có ghi chú chăm sóc nào.');
      const textarea = within(tab).getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
      const actionInput = within(tab).getByLabelText('Việc tiếp theo (tuỳ chọn)') as HTMLInputElement;
      const dueInput = within(tab).getByLabelText('Ngày hẹn (tuỳ chọn)') as HTMLInputElement;
      fireEvent.change(textarea, { target: { value: 'Nháp quan trọng cần giữ' } });
      fireEvent.change(actionInput, { target: { value: 'Gọi lại' } });
      fireEvent.change(dueInput, { target: { value: '2026-12-28' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));

      const alert = await within(tab).findByRole('alert');
      expect(alert.textContent).toBe('Chưa chắc đã lưu, xem danh sách trước khi gửi lại.');
      expect(alert.textContent).not.toMatch(/Đã lưu/);
      expect(textarea.value).toBe('Nháp quan trọng cần giữ');
      expect(actionInput.value).toBe('Gọi lại');
      expect(dueInput.value).toBe('2026-12-28');
      expect((within(tab).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(false);
      await waitFor(() => expect(api.getWith.mock.calls.filter(([p]) => p === `/admin/learners/${U}/care-notes`).length).toBe(2));

      // Edit PATCH 503 internal_error must also keep the edit form open with typed text intact.
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? careNotesSample() : detail()));
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      const editLi = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(editLi).getByRole('button', { name: 'Sửa' }));
      const editBox = within(editLi).getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement;
      fireEvent.change(editBox, { target: { value: 'Bản sửa chưa chắc đã lưu' } });
      api.patch.mockRejectedValueOnce(Object.assign(new Error('Internal error'), {
        status: 503,
        error_code: 'internal_error',
        detail: { error_code: 'internal_error', message: 'Internal error' },
      }));
      fireEvent.click(within(editLi).getByRole('button', { name: 'Lưu thay đổi' }));
      await waitFor(() => expect(within(tab).getByRole('alert').textContent).toBe('Chưa chắc đã lưu, xem danh sách trước khi gửi lại.'));
      expect((within(editLi).getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Bản sửa chưa chắc đã lưu');
      expect((within(editLi).getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('keeps the typed note on screen when the database is down for the write and the reloads', async () => {
      nav.search = 'tab=ghi-chu';
      let down = false;
      const err = () => Object.assign(new Error('Internal error'), { status: 503, error_code: 'internal_error' });
      api.getWith.mockImplementation((path: string) => (down
        ? Promise.reject(err())
        : Promise.resolve(path.endsWith('/care-notes') ? { items: [] } : detail())));
      api.postWith.mockImplementation(() => { down = true; return Promise.reject(err()); });
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      await within(tab).findByText('Chưa có ghi chú chăm sóc nào.');
      fireEvent.change(within(tab).getByLabelText('Nội dung ghi chú'), { target: { value: 'Nháp quan trọng cần giữ' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      expect(await screen.findByText(/Chưa đọc lại được phần tóm tắt/)).toBeTruthy();
      // Read from the page again: a detached textarea would still hold its value.
      expect((screen.getByLabelText('Nội dung ghi chú') as HTMLTextAreaElement).value).toBe('Nháp quan trọng cần giữ');
      expect(screen.getByText('Chưa chắc đã lưu, xem danh sách trước khi gửi lại.')).toBeTruthy();
    });

    it('shows "Đánh dấu xong" on a note with only a due date (no next_action)', async () => {
      nav.search = 'tab=ghi-chu';
      api.getWith.mockImplementation((path: string) => Promise.resolve(path.endsWith('/care-notes')
        ? {
          items: [{
            id: 'n-due-only',
            author_name: 'Quản trị',
            created_at: '2026-10-20T03:00:00Z',
            body: 'Ghi chú chỉ có ngày hẹn',
            next_action: null,
            due_on: '2026-12-01',
            done_at: null,
            is_initial: false,
            editable: false,
          }],
        }
        : detail()));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      const li = (await within(tab).findByText('Ghi chú chỉ có ngày hẹn')).closest('li')!;
      fireEvent.click(within(li).getByRole('button', { name: 'Đánh dấu xong' }));
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/admin/care-notes/n-due-only', { done: true }));
    });

    it('refreshes the top "Ghi chú mới nhất" summary after creating, editing, and deleting a note', async () => {
      nav.search = 'tab=ghi-chu';
      let latest = 'Ghi chú tóm tắt ban đầu';
      const detailWithNote = () => ({
        ...detail(),
        summary: {
          ...summary,
          latest_note: { author: 'Quản trị', at: '2026-11-17T03:00:00Z', text: latest },
        },
      });
      api.getWith.mockImplementation((path: string) =>
        Promise.resolve(path.endsWith('/care-notes') ? careNotesSample() : detailWithNote()));
      render(<AdminLearnerProfile learnerRef={U} />);
      const tab = await screen.findByLabelText('Ghi chú chăm sóc');
      expect(await screen.findByText(/Ghi chú tóm tắt ban đầu/)).toBeTruthy();

      // Create refreshes summary.
      latest = 'Ghi chú vừa thêm';
      fireEvent.change(within(tab).getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú vừa thêm' } });
      fireEvent.click(within(tab).getByRole('button', { name: 'Lưu' }));
      expect(await screen.findByText(/Ghi chú vừa thêm/)).toBeTruthy();

      // Edit refreshes summary.
      latest = 'Ghi chú vừa sửa';
      const editLi = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(editLi).getByRole('button', { name: 'Sửa' }));
      fireEvent.change(within(editLi).getByLabelText('Nội dung ghi chú'), { target: { value: 'Ghi chú vừa sửa' } });
      fireEvent.click(within(editLi).getByRole('button', { name: 'Lưu thay đổi' }));
      expect(await screen.findByText(/Ghi chú vừa sửa/)).toBeTruthy();

      // Delete refreshes summary.
      latest = 'Sau khi xoá';
      const delLi = (await within(tab).findByText('Học viên cần nhắc lịch nộp')).closest('li')!;
      fireEvent.click(within(delLi).getByRole('button', { name: 'Xoá' }));
      fireEvent.click(within(delLi).getByRole('button', { name: 'Xác nhận xoá' }));
      expect(await screen.findByText(/Sau khi xoá/)).toBeTruthy();
    });
  });
});
