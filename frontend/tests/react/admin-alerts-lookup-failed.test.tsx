import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-alerts-1363', email: 'admin@local', role: 'admin' }),
}));

import { AdminAlerts } from '@/app/(authed-admin-system)/admin/system/alerts/admin-alerts';

const BANNER_TEXT = 'Không đọc được hồ sơ của một số học viên. Bấm "Làm mới" để thử lại.';
const LOOKUP_FAILED_TEXT = 'Không đọc được hồ sơ học viên';
const NO_EMAIL_TEXT = 'Không có email học viên';

function setApiGet(get: ReturnType<typeof vi.fn>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('ADMIN-ALERTS-LOOKUP-FAILED-1 (1363)', () => {
  it('shows one warning banner and accurate fallback labels when user lookup failed without email', async () => {
    const get = vi.fn().mockResolvedValue({
      session_errors: [
        {
          id: 'session-with-id',
          user_id: 'user-with-id',
          user_email: '',
          user_lookup_failed: true,
          error_code: 'grading_failed',
          error_message: 'Session with user_id',
        },
        {
          id: 'session-no-id',
          user_id: '',
          user_email: '',
          user_lookup_failed: true,
          error_code: 'stt_failed',
          error_message: 'Session without user_id',
        },
      ],
      grading_failures: [
        {
          id: 'response-no-email',
          session_id: 'session-g1',
          user_email: '',
          user_lookup_failed: true,
          grading_status: 'failed',
          stt_status: 'done',
        },
      ],
    });
    setApiGet(get);

    render(<AdminAlerts />);

    expect(await screen.findByText('Session with user_id')).toBeTruthy();
    const banners = screen.getAllByText(BANNER_TEXT);
    expect(banners).toHaveLength(1);
    expect(banners[0].getAttribute('role')).toBe('status');
    expect(screen.getByText('user-with-id')).toBeTruthy();
    expect(screen.getAllByText(LOOKUP_FAILED_TEXT)).toHaveLength(2);
    expect(screen.queryByText(NO_EMAIL_TEXT)).toBeNull();
  });

  it('hides banner and shows no-email copy when lookup succeeded without email', async () => {
    setApiGet(vi.fn().mockResolvedValue({
      session_errors: [
        {
          id: 'session-ok-no-email',
          user_id: '',
          user_email: '',
          user_lookup_failed: false,
          error_code: 'grading_failed',
          error_message: 'Session ok lookup',
        },
      ],
      grading_failures: [
        {
          id: 'response-ok-no-email',
          session_id: 'session-g2',
          user_email: '',
          user_lookup_failed: false,
          grading_status: 'failed',
          stt_status: 'done',
        },
      ],
    }));

    render(<AdminAlerts />);

    expect(await screen.findByText('Session ok lookup')).toBeTruthy();
    expect(screen.queryByText(BANNER_TEXT)).toBeNull();
    expect(screen.queryByText(LOOKUP_FAILED_TEXT)).toBeNull();
    expect(screen.getAllByText(NO_EMAIL_TEXT)).toHaveLength(2);
  });

  it('hides banner and displays emails when flag is true but all visible rows already have email', async () => {
    setApiGet(vi.fn().mockResolvedValue({
      session_errors: [
        {
          id: 'session-has-email',
          user_id: 'user-e1',
          user_email: 'session@example.com',
          user_lookup_failed: true,
          error_code: 'grading_failed',
          error_message: 'Session with email',
        },
      ],
      grading_failures: [
        {
          id: 'response-has-email',
          session_id: 'session-g3',
          user_email: 'grading@example.com',
          user_lookup_failed: true,
          grading_status: 'failed',
          stt_status: 'done',
        },
      ],
    }));

    render(<AdminAlerts />);

    expect(await screen.findByText('Session with email')).toBeTruthy();
    expect(screen.queryByText(BANNER_TEXT)).toBeNull();
    expect(screen.getByText('session@example.com')).toBeTruthy();
    expect(screen.getByText('grading@example.com')).toBeTruthy();
  });

  it('hides banner when filtering hides missing-email lookup-failed rows, and restores it when switching back', async () => {
    setApiGet(vi.fn().mockResolvedValue({
      session_errors: [
        {
          id: 'session-email-ok',
          user_id: 'user-ok',
          user_email: 'ok@example.com',
          user_lookup_failed: true,
          error_code: 'grading_failed',
          error_message: 'Session email ok',
        },
      ],
      grading_failures: [
        {
          id: 'response-missing-email',
          session_id: 'session-g4',
          user_email: '',
          user_lookup_failed: true,
          grading_status: 'failed',
          stt_status: 'done',
        },
      ],
    }));

    render(<AdminAlerts />);

    expect(await screen.findByText(BANNER_TEXT)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Phiên' }));
    expect(screen.queryByText(BANNER_TEXT)).toBeNull();
    expect(screen.getByText('ok@example.com')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Response' }));
    expect(screen.getByText(BANNER_TEXT)).toBeTruthy();
  });

  it('keeps banner alongside error on failed refresh, and clears it after successful refresh', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({
        session_errors: [],
        grading_failures: [
          {
            id: 'response-r1',
            session_id: 'session-r1',
            user_email: '',
            user_lookup_failed: true,
            grading_status: 'failed',
            stt_status: 'done',
          },
        ],
      })
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({
        session_errors: [],
        grading_failures: [
          {
            id: 'response-r1',
            session_id: 'session-r1',
            user_email: 'recovered@example.com',
            user_lookup_failed: false,
            grading_status: 'failed',
            stt_status: 'done',
          },
        ],
      });
    setApiGet(get);

    render(<AdminAlerts />);

    expect(await screen.findByText(BANNER_TEXT)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(BANNER_TEXT)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(screen.queryByText(BANNER_TEXT)).toBeNull();
    });
    expect(screen.getByText('recovered@example.com')).toBeTruthy();
  });
});
