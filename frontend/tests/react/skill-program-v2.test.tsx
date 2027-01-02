import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

const mocks = vi.hoisted(() => ({
  v2State: 'on' as 'pending' | 'on' | 'off',
  accountId: 'learner-1' as string | null,
  search: '',
  pathname: '/listening/ielts/80-days',
  searchParams: new URLSearchParams(),
  sourceState: { status: 'loading' } as any,
  retry: vi.fn(),
  getCurrentUser: vi.fn(async () => ({
    id: 'learner-1',
    email: 'a@example.test',
    display_name: 'Minh Anh',
    role: 'student',
    flags: { learner_v2: true },
  })),
  apiGetWith: vi.fn(async () => ({
    lessons: [],
    drills: [],
    items: [],
    total: 0,
    forms: [],
    title: 'Sample',
    passages: [],
    questions: [],
  })),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => mocks.searchParams,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({
    status: mocks.accountId ? 'signed-in' : 'signed-out',
    user: mocks.accountId ? { id: mocks.accountId, email: 'a@example.test' } : null,
  }),
}));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: mocks.getCurrentUser,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('@/lib/use-listening-source', () => ({
  useListeningSource: () => ({ state: mocks.sourceState, retry: mocks.retry }),
}));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: mocks.v2State, accountId: mocks.accountId }),
  useLocationSearch: () => mocks.search,
}));

import { SkillProgramSwitch } from '@/components/learner/skill-program/skill-program-switch';
import { SkillProgramV2 } from '@/components/learner/skill-program/skill-program-v2';

function make80DaysPayload() {
  const days = [];
  for (let d = 1; d <= 80; d += 1) {
    const group = d <= 50 ? 'short_practice' : d <= 60 ? 'teaching' : d <= 70 ? 'vocabulary' : 'mock';
    days.push({
      day: d,
      lesson_id: `lesson-${d}`,
      title: d === 54 ? 'Student services building' : d === 38 ? 'Lost property office' : `Day ${d} lesson`,
      group,
      form_count: group === 'vocabulary' ? 0 : 2,
      completed_form_count: d <= 53 && d !== 38 ? 2 : d === 38 ? 1 : 0,
      in_progress_form_count: d === 54 ? 1 : 0,
      source_position_count: 10,
      source_only_count: 0,
      href: `/listening/ielts/80-days/${d}`,
    });
  }
  return {
    groups: [
      { id: 'short_practice', title: 'Short', days: days.filter((x) => x.group === 'short_practice') },
      { id: 'teaching', title: 'Skill', days: days.filter((x) => x.group === 'teaching') },
      { id: 'vocabulary', title: 'Vocab', days: days.filter((x) => x.group === 'vocabulary') },
      { id: 'mock', title: 'Mock', days: days.filter((x) => x.group === 'mock') },
    ],
    partial_data: false,
  };
}

beforeEach(() => {
  mocks.v2State = 'on';
  mocks.accountId = 'learner-1';
  mocks.search = '';
  mocks.pathname = '/listening/ielts/80-days';
  mocks.searchParams = new URLSearchParams();
  mocks.sourceState = { status: 'loading' };
  mocks.retry.mockReset();
  mocks.getCurrentUser.mockClear();
  mocks.apiGetWith.mockClear();
  (window as any).api = { getWith: mocks.apiGetWith, get: mocks.apiGetWith };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
});

afterEach(() => {
  cleanup();
  delete (window as any).api;
});

describe('ChuongTrinhKyNang v2 (G08-T26 PR 1)', () => {
  it('SkillProgramSwitch keeps legacy children unchanged when learner_v2 is off or ?view=all is set', () => {
    mocks.v2State = 'off';
    render(
      <SkillProgramSwitch kind="80-days">
        <div data-testid="legacy-marker">legacy</div>
      </SkillProgramSwitch>,
    );
    expect(screen.getByTestId('legacy-marker')).toBeTruthy();

    cleanup();
    mocks.v2State = 'on';
    mocks.search = '?view=all';
    render(
      <SkillProgramSwitch kind="80-days">
        <div data-testid="legacy-marker">legacy</div>
      </SkillProgramSwitch>,
    );
    expect(screen.getByTestId('legacy-marker')).toBeTruthy();
  });

  it('80-days renders loading, 403 unowned preview, and error retry states cleanly', async () => {
    mocks.sourceState = { status: 'loading' };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    expect(screen.getByRole('status').textContent).toContain('Đang tải lịch 80 ngày');
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);

    cleanup();
    mocks.sourceState = { status: 'error', code: 403 };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    expect(screen.getByText('Chương trình 80 ngày có trong Khoá Listening for IELTS.')).toBeTruthy();
    expect(screen.getByText('Day 1')).toBeTruthy();
    expect(document.body.textContent).not.toContain('XXX');

    cleanup();
    mocks.sourceState = { status: 'error', code: 500 };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);
  });

  it('80-days renders Today card, 80-strip, incomplete bar, collapsible weeks, and stage filter without percentages', async () => {
    mocks.sourceState = { status: 'ready', data: make80DaysPayload() };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    expect(screen.getByText('Hôm nay: Day 54')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Làm tiếp Day 54' }).getAttribute('href')).toBe('/listening/ielts/80-days/54');
    expect(screen.getAllByRole('link', { name: /Day 38 · Lost property office/ }).length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toContain('%');

    // Week 1 is completed and collapsed by default; expand and fold it cleanly.
    const expandBtn = screen.getAllByRole('button', { name: /Mở tuần/ })[0];
    fireEvent.click(expandBtn);
    expect(screen.getByRole('button', { name: /Gập tuần/ })).toBeTruthy();

    // Filter to Vocabulary stage (Day 61-70)
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(screen.getByRole('button', { name: 'Từ vựng · 61–70' }));
    expect(screen.getByRole('button', { name: 'Từ vựng · 61–70' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Tuần 9')).toBeTruthy();
    expect(replaceSpy).toHaveBeenLastCalledWith(null, '', '/listening/ielts/80-days?group=vocabulary');
    expect(screen.getByRole('link', { name: /Day 61/ }).getAttribute('href')).toBe('/listening/ielts/80-days/61?group=vocabulary');
    replaceSpy.mockRestore();
  });

  it('preserves ?group= stage filter from URL on initial render and across day <-> calendar round-trips', async () => {
    mocks.sourceState = { status: 'ready', data: make80DaysPayload() };
    mocks.searchParams = new URLSearchParams('group=vocabulary');
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    expect(screen.getByRole('button', { name: 'Từ vựng · 61–70' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Tuần 9')).toBeTruthy();
    expect(screen.queryByText('Tuần 1')).toBeNull();
    expect(screen.getByRole('link', { name: /Day 61/ }).getAttribute('href')).toBe('/listening/ielts/80-days/61?group=vocabulary');

    // Switch stage -> URL & day links update to ?group=teaching; entering Day keeps return href with ?group=teaching.
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(screen.getByRole('button', { name: 'Luyện kỹ năng · 51–60' }));
    expect(replaceSpy).toHaveBeenLastCalledWith(null, '', '/listening/ielts/80-days?group=teaching');
    expect(screen.getByRole('link', { name: 'Làm tiếp Day 54' }).getAttribute('href')).toBe('/listening/ielts/80-days/54?group=teaching');
    replaceSpy.mockRestore();

    cleanup();
    mocks.pathname = '/listening/ielts/80-days/54';
    mocks.searchParams = new URLSearchParams('group=teaching');
    mocks.sourceState = {
      status: 'ready',
      data: {
        day_number: 54,
        title: 'Student services building',
        group: 'teaching',
        audio_status: 'available',
        manifest_sha256: 'sha-54',
        lesson_id: 'lesson-54',
        sources: [],
        blocks: [],
        parts: [],
        forms: [],
      },
    };
    await act(async () => {
      render(<SkillProgramV2 kind="80-day" day={54} />);
    });
    expect(screen.getByRole('link', { name: '← Về lịch 80 ngày' }).getAttribute('href')).toBe('/listening/ielts/80-days?group=teaching');
  });

  it('renders unowned preview with live account and library links without dead /account#activate fragment on 403', async () => {
    mocks.sourceState = { status: 'error', code: 403 };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    const primaryLink = screen.getByRole('link', { name: 'Xem khoá trong Tài khoản' });
    const secondaryLink = screen.getByRole('link', { name: 'Đọc thư viện miễn phí' });
    expect(primaryLink.getAttribute('href')).toBe('/account');
    expect(secondaryLink.getAttribute('href')).toBe('/library');
    expect(screen.getByRole('link', { name: 'Nhập mã kích hoạt' }).getAttribute('href')).toBe('/activate');
    expect(primaryLink.className).toBeTruthy();
  });

  it.each([
    { kind: 'listening-general' as const, path: '/listening/general' },
    { kind: 'listening-ielts' as const, path: '/listening/ielts' },
    { kind: 'listening-lesson' as const, lessonId: 'lesson-1', origin: 'general' as const, path: '/listening/general/lesson-1' },
    { kind: 'listening-skills' as const, path: '/listening/skills' },
  ])('$kind mounts exactly one <main> and zero <aver-chrome> inside LearnerFrame', async (cfg) => {
    mocks.pathname = cfg.path;
    await act(async () => {
      render(
        <SkillProgramV2
          kind={cfg.kind}
          lessonId={cfg.lessonId}
          origin={cfg.origin}
        />,
      );
    });
    expect(document.querySelectorAll('main').length).toBe(1);
    expect(document.querySelectorAll('aver-chrome').length).toBe(0);
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toContain('?view=all');
  });

  it('wraps LearnerShell inside .av2-root font root and preserves link to legacy view', async () => {
    mocks.sourceState = { status: 'ready', data: make80DaysPayload() };
    await act(async () => {
      render(<SkillProgramV2 kind="80-days" />);
    });
    const av2Root = document.querySelector('.av2-root');
    const header = document.querySelector('header');
    const main = document.querySelector('main');
    expect(av2Root).toBeTruthy();
    expect(av2Root?.className).toContain('font-sans');
    expect(av2Root?.className).toContain('font-serif');
    expect(header && av2Root?.contains(header)).toBe(true);
    expect(main && av2Root?.contains(main)).toBe(true);
    const dayLink = screen.getByRole('link', { name: /^Day 54/ });
    expect(dayLink.getAttribute('href')).toContain('/listening/ielts/80-days/54');
    expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toContain('?view=all');
  });

  it('listening skills: the dictation link names this list as the way back', async () => {
    mocks.pathname = '/listening/skills';
    // The frame asks for its own data first, so the answer goes by path, not by order.
    (window as any).api.getWith = async (path: string) => (path.startsWith('/api/listening/tests?')
      ? { items: [{ id: 'dr-1', test_id: 'L1-T1', title: 'Bài luyện 1', test_type: 'drill', drill_type: 'form', level: 'L1', task: 'T1', user_attempt_count: 0, user_submitted_attempt_count: 0 }] }
      : mocks.apiGetWith());
    render(<SkillProgramV2 kind="listening-skills" />);
    const link = await screen.findByRole('link', { name: 'Chép chính tả: Bài luyện 1' });
    expect(link.getAttribute('href')).toBe('/core-player/launch?surface=listening_dictation&test_id=dr-1&from=drill');
  });
});
