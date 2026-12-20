import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PROGRAM-80-COURSE-LINK-1 (D-327): a learner without the 80-day programme
// gets a secondary "Xem các khoá học online" link to /courses, only while
// /courses is public. COURSES_HREF is a module-level constant built from the
// AVER_PUBLIC_COMMERCE build flag, so each case stubs the env and imports the
// module afresh.
const mocks = vi.hoisted(() => ({
  sourceState: { status: 'loading' } as any,
  retry: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/listening/ielts/80-days',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/use-listening-source', () => ({
  useListeningSource: () => ({ state: mocks.sourceState, retry: mocks.retry }),
}));

const LINK = 'Xem các khoá học online';

async function load(flag: '1' | '0') {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', flag);
  vi.resetModules();
  return import('@/components/learner/skill-program/skill-program-80-days');
}

beforeEach(() => {
  mocks.sourceState = { status: 'loading' };
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('/courses is public', () => {
  it('shows the link after "Xem khoá trong Tài khoản" on the unowned preview', async () => {
    const { SkillProgram80Days } = await load('1');
    mocks.sourceState = { status: 'error', code: 403 };
    render(<SkillProgram80Days />);
    const link = screen.getByRole('link', { name: LINK });
    expect(link.getAttribute('href')).toBe('/courses');
    const account = screen.getByRole('link', { name: 'Xem khoá trong Tài khoản' });
    expect(account.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The class-learner advice stays.
    expect(screen.getByText(/hãy hỏi giáo viên/)).toBeTruthy();
  });

  it('shows the link after "Xem lịch xem trước 80 ngày" when a day answers 403', async () => {
    const { SkillProgram80Day } = await load('1');
    mocks.sourceState = { status: 'error', code: 403 };
    render(<SkillProgram80Day day={5} />);
    const preview = screen.getByRole('link', { name: 'Xem lịch xem trước 80 ngày' });
    const link = screen.getByRole('link', { name: LINK });
    expect(link.getAttribute('href')).toBe('/courses');
    expect(preview.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([404, 500])('shows no link for a day error %s', async (code) => {
    const { SkillProgram80Day } = await load('1');
    mocks.sourceState = { status: 'error', code };
    render(<SkillProgram80Day day={5} />);
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: LINK })).toBeNull();
  });

  it.each([404, 500])('shows no link when the programme itself fails with %s', async (code) => {
    const { SkillProgram80Days } = await load('1');
    mocks.sourceState = { status: 'error', code };
    render(<SkillProgram80Days />);
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: LINK })).toBeNull();
  });
});

describe('/courses is not public', () => {
  it('shows no link on the unowned preview or the day 403', async () => {
    const { SkillProgram80Days, SkillProgram80Day } = await load('0');
    mocks.sourceState = { status: 'error', code: 403 };
    render(<SkillProgram80Days />);
    expect(screen.getByRole('link', { name: 'Xem khoá trong Tài khoản' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: LINK })).toBeNull();
    cleanup();
    render(<SkillProgram80Day day={5} />);
    expect(screen.getByRole('link', { name: 'Xem lịch xem trước 80 ngày' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: LINK })).toBeNull();
  });
});
