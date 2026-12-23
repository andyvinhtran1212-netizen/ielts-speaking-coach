import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

const nav = vi.hoisted(() => ({
  search: 'status=draft',
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-ex-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminVocabExercises } from '@/app/(authed-admin)/(vocab)/admin/vocab/exercises/admin-vocab-exercises';
import { metadata as exercisesMetadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/exercises/page';

beforeEach(() => {
  nav.search = 'status=draft';
  nav.replace.mockReset();
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.includes('status=draft')) {
          return [
            {
              id: '11111111-1111-4111-8111-111111111111',
              exercise_type: 'D1',
              status: 'draft',
              content_payload: {
                sentence: 'We must ___ emissions.',
                answer: 'mitigate',
                distractors: ['ignore', 'delay'],
              },
              created_at: '2026-12-08T00:00:00Z',
              reviewed_at: null,
            },
            {
              id: '22222222-2222-4222-8222-222222222222',
              exercise_type: 'D1',
              status: 'draft',
              content_payload: {},
              created_at: '2026-12-08T01:00:00Z',
              reviewed_at: null,
            },
          ];
        }
        return [];
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('localizes pool eyebrow, missing-payload fallbacks, and distractors label while preserving flow-pinned controls', async () => {
  const { container } = render(<AdminVocabExercises />);
  expect(await screen.findByText('We must ___ emissions.')).toBeTruthy();

  // Localized labels
  expect(exercisesMetadata.title).toBe('Kho bài tập Từ vựng · Quản trị');
  expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');
  expect(screen.getByText('Kho bài tập chung · D1')).toBeTruthy();
  expect(screen.getByText('Phương án nhiễu: ignore, delay')).toBeTruthy();
  expect(screen.getByText('(thiếu câu hỏi)')).toBeTruthy();
  expect(screen.getByText('(thiếu đáp án/từ vựng)')).toBeTruthy();
  expect(screen.getByText('dữ liệu câu hỏi chưa đầy đủ')).toBeTruthy();
  expect(screen.getByText('Thiếu phương án nhiễu')).toBeTruthy();

  // Pinned controls for verify-admin-vocab-flow.mjs
  expect(screen.getByRole('heading', { level: 1, name: 'Kho bài tập Từ vựng' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '↻ Làm mới' })).toBeTruthy();
  const generateBtn = screen.getByRole('button', { name: '+ Generate batch' });
  expect(generateBtn).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Phát hành bài' }).length).toBeGreaterThanOrEqual(1);
  expect(screen.getAllByRole('button', { name: 'Từ chối bài' }).length).toBeGreaterThanOrEqual(1);

  fireEvent.click(generateBtn);
  expect(screen.getByRole('dialog', { name: 'Generate D1 drafts' })).toBeTruthy();
  expect(screen.getByLabelText('Target words')).toBeTruthy();

  const text = container.textContent || '';
  for (const forbidden of [
    'Admin pool · D1',
    'Vocab Exercises',
    'Distractors:',
    'Thiếu distractors',
    '(thiếu sentence)',
    '(thiếu answer/word)',
    'payload chưa đầy đủ',
  ]) {
    expect(text).not.toContain(forbidden);
  }
});
