import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.fn((target: string) => {
  throw new Error(`NEXT_REDIRECT:${target}`);
});
const isAdminFrameV2Mock = vi.fn(() => true);

vi.mock('next/navigation', () => ({
  redirect: (target: string) => redirectMock(target),
}));

vi.mock('@/lib/admin-frame-redirect', () => ({
  isAdminFrameV2: () => isAdminFrameV2Mock(),
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-list', () => ({
  MockExamList: () => <div data-testid="mock-exam-list">list</div>,
}));

vi.mock('@/app/(authed-admin)/(mock-tests)/admin/mock-tests/admin-mock-tests', () => ({
  AdminMockTests: () => <div data-testid="admin-mock-tests">legacy-console</div>,
}));

import AdminMockTestsPage from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/page';

async function renderPage(params: Record<string, string | string[] | undefined>) {
  const tree = AdminMockTestsPage({ searchParams: Promise.resolve(params) });
  // Unwrap the Suspense fallback -> async AdminMockTestsBody component directly.
  const bodyEl = tree.props.children as React.ReactElement<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>;
  const BodyFn = bodyEl.type as (props: { searchParams: Promise<Record<string, string | string[] | undefined>> }) => Promise<React.ReactElement>;
  const resolved = await BodyFn(bodyEl.props);
  render(resolved);
}

beforeEach(() => {
  redirectMock.mockClear();
  isAdminFrameV2Mock.mockReset();
  isAdminFrameV2Mock.mockReturnValue(true);
});

afterEach(() => {
  cleanup();
});

describe('AdminMockTestsPage legacy tab/exam_id redirect (1379 part B)', () => {
  it.each([
    ['live', '/admin/mock-tests/ex-1?tab=theo-doi'],
    ['review', '/admin/mock-tests/ex-1?tab=cham'],
    ['writing', '/admin/mock-tests/ex-1?tab=cham'],
    ['unknown', '/admin/mock-tests/ex-1?tab=de'],
    [undefined, '/admin/mock-tests/ex-1?tab=de'],
  ])('redirects tab=%s with exam_id to the matching exam detail tab', async (tab, expected) => {
    const params: Record<string, string | string[] | undefined> = { exam_id: 'ex-1' };
    if (tab !== undefined) params.tab = tab;

    await expect(renderPage(params)).rejects.toThrow(`NEXT_REDIRECT:${expected}`);
    expect(redirectMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith(expected);
    expect(expected).not.toBe('/admin/mock-tests');
  });

  it('URL-encodes special characters in exam_id', async () => {
    await expect(
      renderPage({ tab: 'live', exam_id: 'ex/1 a?b&c' }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/mock-tests/ex%2F1%20a%3Fb%26c?tab=theo-doi');
    expect(redirectMock).toHaveBeenCalledWith('/admin/mock-tests/ex%2F1%20a%3Fb%26c?tab=theo-doi');
  });

  it('does not redirect when view=console is set alongside exam_id', async () => {
    await renderPage({ view: 'console', tab: 'review', exam_id: 'ex-1' });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('admin-mock-tests')).toBeTruthy();
  });

  it('does not redirect when ADMIN_FRAME_V2 is disabled', async () => {
    isAdminFrameV2Mock.mockReturnValue(false);
    await renderPage({ tab: 'live', exam_id: 'ex-1' });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('admin-mock-tests')).toBeTruthy();
  });

  it('renders the exam list when exam_id is absent or blank', async () => {
    await renderPage({ tab: 'review' });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-exam-list')).toBeTruthy();

    cleanup();
    await renderPage({ tab: 'live', exam_id: '   ' });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-exam-list')).toBeTruthy();
  });

  it('keeps exam list open when embed=1 skips redirect', async () => {
    await renderPage({ tab: 'review', exam_id: 'ex-1', embed: '1' });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-exam-list')).toBeTruthy();
  });
});
