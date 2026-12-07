import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  CAMBRIDGE_COHORT_DENIED_MESSAGE,
  CambridgeCohortNotice,
  isCambridgeCohortDeniedError,
} from '@/components/cambridge-cohort-notice';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

function cambridge403Error() {
  const err = new Error(CAMBRIDGE_COHORT_DENIED_MESSAGE) as Error & { status?: number; detail?: unknown };
  err.status = 403;
  err.detail = CAMBRIDGE_COHORT_DENIED_MESSAGE;
  return err;
}

function password403Error() {
  const err = new Error('Bài thi đang khoá — cần nhập đúng mật khẩu để truy cập.') as Error & { status?: number; detail?: unknown };
  err.status = 403;
  err.detail = 'Bài thi đang khoá — cần nhập đúng mật khẩu để truy cập.';
  return err;
}

let promptSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  promptSpy = vi.spyOn(window, 'prompt').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

it('detects only Cambridge cohort 403 errors and preserves password-lock 403s', () => {
  expect(isCambridgeCohortDeniedError(cambridge403Error())).toBe(true);
  expect(isCambridgeCohortDeniedError({ status: 403, detail: { message: CAMBRIDGE_COHORT_DENIED_MESSAGE } })).toBe(true);
  expect(isCambridgeCohortDeniedError({ status: 403, detail: 'Bạn cần đang thuộc lớp khác mới được thao tác.' })).toBe(false);
  expect(isCambridgeCohortDeniedError(password403Error())).toBe(false);
  expect(isCambridgeCohortDeniedError({ status: 404, detail: CAMBRIDGE_COHORT_DENIED_MESSAGE })).toBe(false);
  expect(isCambridgeCohortDeniedError(null)).toBe(false);
});

it('renders CambridgeCohortNotice with expected Vietnamese copy and skill links', () => {
  render(<CambridgeCohortNotice skill="reading" backHref="/reading/test" />);
  expect(screen.getByRole('heading', { name: 'Đề này chưa mở cho bạn' })).toBeTruthy();
  expect(screen.getByText(
    'Đề Cambridge chỉ dành cho học viên đang thuộc lớp. Bạn vẫn xem lại được các bài đã làm.',
  )).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Làm đề tự soạn của Aver' }).getAttribute('href')).toBe('/reading');
  expect(screen.getByRole('link', { name: 'Xem bài đã làm' }).getAttribute('href')).toBe('/reading/test');
  expect(screen.getByRole('link', { name: '← Về danh sách đề' }).getAttribute('href')).toBe('/reading/test');
});

it.each([true, false])('ReadingExamSession (roomOn=%s) shows Cambridge notice on Cambridge 403 without prompting for password', async (roomOn) => {
  (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: roomOn ? ['reading'] : [],
  };
  window.history.replaceState(null, '', '/reading/exam/session?test_id=ILR-RDG-CAM-B19-T1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => { throw cambridge403Error(); }),
      getWith: vi.fn(async () => { throw cambridge403Error(); }),
      postWith: vi.fn(),
    },
  });

  render(<ReadingExamSession />);
  await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' });
  expect(screen.getByRole('link', { name: 'Làm đề tự soạn của Aver' }).getAttribute('href')).toBe('/reading');
  expect(screen.getByRole('link', { name: 'Xem bài đã làm' }).getAttribute('href')).toBe('/reading/test');
  expect(promptSpy).not.toHaveBeenCalled();
  expect(screen.queryByPlaceholderText(/mật khẩu/i)).toBeNull();
});

it('ReadingExamSession still requests password on password-lock 403', async () => {
  (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: ['reading'],
  };
  window.history.replaceState(null, '', '/reading/exam/session?test_id=LOCKED-TEST-1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => { throw password403Error(); }),
      postWith: vi.fn(),
      patchWith: vi.fn(),
    },
  });

  render(<ReadingExamSession />);
  await screen.findByRole('button', { name: /Mở bài thi|Unlock|Mở khoá/i });
  expect(screen.queryByRole('heading', { name: 'Đề này chưa mở cho bạn' })).toBeNull();
});

it.each([true, false])('ListeningTestSession (examRoom=%s) shows Cambridge notice on Cambridge 403', async (examRoom) => {
  (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__ = {
    environment: 'staging',
    examRoomSurfaces: examRoom ? ['listening'] : [],
  };
  window.history.replaceState(null, '', '/listening/test/session?id=cam-l-1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => { throw cambridge403Error(); }),
      getWith: vi.fn(async () => { throw cambridge403Error(); }),
      postWith: vi.fn(),
    },
  });

  render(<ListeningTestSession />);
  await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' });
  expect(screen.getByRole('link', { name: 'Làm đề tự soạn của Aver' }).getAttribute('href')).toBe('/listening');
  expect(screen.getByRole('link', { name: 'Xem bài đã làm' }).getAttribute('href')).toBe('/listening/analytics');
});

it('ListeningPracticeRun shows Cambridge notice on Cambridge 403 and preserves 404 copy', async () => {
  window.history.replaceState(null, '', '/listening/practice-run?id=cam-l-pr-1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => { throw cambridge403Error(); }),
      postWith: vi.fn(),
    },
  });

  const view = render(<ListeningPracticeRun />);
  await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' });
  expect(screen.getByRole('link', { name: 'Làm đề tự soạn của Aver' }).getAttribute('href')).toBe('/listening');
  expect(screen.getByRole('link', { name: 'Xem bài đã làm' }).getAttribute('href')).toBe('/listening/analytics');
  expect(screen.getByRole('link', { name: '← Quay lại Luyện nhanh' }).getAttribute('href')).toBe('/listening/practice');
  view.unmount();

  const err404 = new Error('Not found') as Error & { status?: number };
  err404.status = 404;
  window.history.replaceState(null, '', '/listening/practice-run?id=missing-l-pr-1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => { throw err404; }),
      postWith: vi.fn(),
    },
  });
  render(<ListeningPracticeRun />);
  await screen.findByText('Bài luyện không tồn tại hoặc chưa được xuất bản.');
  expect(screen.queryByRole('heading', { name: 'Đề này chưa mở cho bạn' })).toBeNull();
});

it('ReadingDetail shows Cambridge notice on Cambridge 403 instead of raw permission error', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async () => { throw cambridge403Error(); }),
      postWith: vi.fn(),
    },
  });

  render(<ReadingDetail library="skill" slug="cambridge-19-test-1-p1" />);
  await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' });
  expect(screen.queryByText('Bạn không có quyền mở bài đọc này.')).toBeNull();
  expect(screen.getByRole('link', { name: 'Làm đề tự soạn của Aver' }).getAttribute('href')).toBe('/reading');
  expect(screen.getByRole('link', { name: 'Xem bài đã làm' }).getAttribute('href')).toBe('/reading/test');
});
