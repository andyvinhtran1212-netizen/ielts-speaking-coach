import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { OnboardingBehavior, OnboardingHeader } from '@/app/(authed-onboarding)/onboarding/onboarding-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-ob-1' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function mockAuthMe(overrides: Record<string, unknown> = {}) {
  const get = vi.fn(async (path: string) => {
    if (path === '/auth/me') {
      return {
        id: 'learner-ob-1',
        email: 'ob@example.com',
        display_name: null,
        avatar_url: null,
        role: 'student',
        is_active: true,
        onboarding_completed: false,
        target_band: null,
        exam_date: null,
        self_level: null,
        preferred_topics: [],
        permissions: [],
        vocab_bank_enabled: false,
        d1_enabled: false,
        d3_enabled: false,
        flashcard_enabled: false,
        vocab_curated_enabled: false,
        ...overrides,
      };
    }
    return {};
  });
  Object.assign(window, {
    api: {
      get,
      getWith: get,
      patch: vi.fn(async () => ({})),
    },
  });
}

beforeEach(() => {
  mockAuthMe({ learner_v2_enabled: false });
});

afterEach(() => {
  cleanup();
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

it('D-103: renders truthful onboarding step 2 & 3 copy without unimplemented AI/topic promises', async () => {
  render(<OnboardingBehavior />);

  const bandSelect = await screen.findByLabelText(/Mục tiêu band score/i);
  fireEvent.change(bandSelect, { target: { value: '6.5' } });
  fireEvent.click(screen.getByRole('button', { name: /Tiếp theo/ }));

  await waitFor(() => expect(screen.getByRole('heading', { name: /Trình độ hiện tại của bạn/ })).toBeTruthy());
  expect(screen.getByText('Chọn mức gần đúng nhất. Bạn đổi được bất cứ lúc nào trong Hồ sơ.')).toBeTruthy();
  expect(screen.getByText('Chưa quen IELTS Speaking, mới làm quen dạng đề')).toBeTruthy();
  expect(screen.getByText('Dùng tiếng Anh thành thạo, đang nhắm band 7+')).toBeTruthy();
  expect(screen.queryByText(/AI sẽ điều chỉnh câu hỏi/)).toBeNull();
  expect(screen.queryByText(/cần câu hỏi đơn giản/)).toBeNull();
  expect(screen.queryByText(/cần câu hỏi chuyên sâu/)).toBeNull();

  fireEvent.click(screen.getByRole('radio', { name: /Mới bắt đầu/ }));
  fireEvent.click(screen.getByRole('button', { name: /Tiếp theo/ }));

  await waitFor(() => expect(screen.getByRole('heading', { name: /Chọn chủ đề đầu tiên/ })).toBeTruthy());
  expect(
    screen.getByText('Trang chủ sẽ nhắc bạn chủ đề này khi bắt đầu buổi Speaking đầu tiên. Có thể đổi chủ đề bất cứ lúc nào.'),
  ).toBeTruthy();
  expect(screen.queryByText(/Bạn sẽ luyện với chủ đề này ngay sau khi hoàn tất/)).toBeNull();
});

it('D-103: omits the Profile edit promise on step 2 when learner_v2_enabled is true and ?view=all keeps this page', async () => {
  window.history.replaceState(null, '', '/onboarding?view=all');
  mockAuthMe({ learner_v2_enabled: true });
  render(<OnboardingBehavior />);

  const bandSelect = await screen.findByLabelText(/Mục tiêu band score/i);
  fireEvent.change(bandSelect, { target: { value: '6.5' } });
  fireEvent.click(screen.getByRole('button', { name: /Tiếp theo/ }));

  await waitFor(() => expect(screen.getByRole('heading', { name: /Trình độ hiện tại của bạn/ })).toBeTruthy());
  expect(screen.getByText('Chọn mức gần đúng nhất.')).toBeTruthy();
  expect(screen.queryByText(/Bạn đổi được bất cứ lúc nào trong Hồ sơ/)).toBeNull();
});

it.each([[null, null], [{ message: 'offline' }, 'kept']])('signing out here removes grammar-lesson writing kept on the device only once it worked (error: %o)', async (error, left) => {
  localStorage.setItem('av-grammar-lesson-draft:learner-ob-1:item-1:w1', 'kept');
  const signOut = vi.fn(async () => ({ error }));
  Object.assign(window, { getSupabase: () => ({ auth: { signOut } }) });
  render(<OnboardingHeader />);
  fireEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
  await waitFor(() => expect(signOut).toHaveBeenCalled());
  await waitFor(() => expect(localStorage.getItem('av-grammar-lesson-draft:learner-ob-1:item-1:w1')).toBe(left));
  if (error) await screen.findByRole('alert');
  delete (window as any).getSupabase;
  localStorage.clear();
});
