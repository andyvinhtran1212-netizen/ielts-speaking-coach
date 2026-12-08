import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  search: '',
  replace: vi.fn((href: string) => {
    const [, qs = ''] = href.split('?');
    navState.search = qs;
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navState.replace, push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(navState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminSpeakingTopics } from '@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/admin-speaking-topics';

let prevApiDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  navState.search = '';
  navState.replace.mockClear();
  prevApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/admin/topics') {
          return [
            {
              id: 't1',
              title: 'Travel and tourism',
              category: 'Lifestyle',
              part: 1,
              is_active: true,
              question_count: 1,
              question_metadata_lookup_failed: false,
              updated_at: '2026-12-08T01:00:00Z',
              last_updated_at: '2026-12-08T01:00:00Z',
            },
          ];
        }
        if (path === '/admin/topics/t1/questions') {
          return [
            {
              id: 'q1',
              topic_id: 't1',
              part: 1,
              order_num: 1,
              question_text: 'Where do you usually go on holiday?',
              question_type: 'personal',
              cue_card_bullets: null,
              cue_card_reflection: null,
              audio_path: 'questions/q1.mp3',
            },
          ];
        }
        return [];
      }),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (prevApiDescriptor) {
    Object.defineProperty(window, 'api', prevApiDescriptor);
  } else {
    delete (window as { api?: unknown }).api;
  }
});

describe('AdminSpeakingTopics S-076 localized labels', () => {
  it('localizes header eyebrow and workspace back-link while keeping pinned heading', async () => {
    render(<AdminSpeakingTopics />);

    expect(await screen.findByText('Travel and tourism')).toBeTruthy();
    expect(screen.getByText('Speaking · Vận hành nội dung')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Topics & questions', level: 1 })).toBeTruthy();

    const backLink = screen.getByRole('link', { name: '← Khu vực Speaking' });
    expect(backLink.getAttribute('href')).toBe('/admin/speaking');

    expect(screen.queryByText('Speaking · Content operations')).toBeNull();
    expect(screen.queryByRole('link', { name: '← Speaking workspace' })).toBeNull();
  });

  it('localizes the detail panel eyebrow without leaving Question library behind', async () => {
    navState.search = 'part=1&topic=t1';
    render(<AdminSpeakingTopics />);

    expect(await screen.findByText('Part 1 · Kho câu hỏi')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Travel and tourism', level: 2 })).toBeTruthy();
    expect(screen.queryByText(/Question library/)).toBeNull();
  });
});
