// COURSELESSON-0064 FR-049 (sheet BaiHocThu): the preview lesson page for a guest. Cases: title, stage and
// safe Markdown text; the video plays only when the API says so and nothing is ever saved; a way on to the
// course page; a signed-in learner who already has the course is sent to the lesson page, and a failed or
// foreign link read keeps the preview.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PreviewPage } from '@/app/(public-commerce)/courses/[slug]/preview/[lessonCode]/preview-page';
import type { PreviewLesson } from '@/lib/commerce-types';

const auth = vi.hoisted(() => ({ current: { status: 'signed-out', user: null } as { status: string; user: { id: string } | null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.current }));
const href = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/lib/commerce-client', () => ({ fetchPreviewLearnerHref: href.read }));

const BODY = '## Mở đầu\nĐoạn một.\n\n<script>window.pwned=1</script>\n';
const LESSON: PreviewLesson = {
  title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' }, body_md: BODY,
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true },
};

const replace = vi.fn();
beforeEach(() => {
  auth.current = { status: 'signed-out', user: null };
  href.read.mockReset();
  replace.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, replace, origin: 'http://localhost' } });
  Object.defineProperty(window, 'api', { configurable: true, value: { patchWith: vi.fn(), patch: vi.fn(), getWith: vi.fn() } });
});
afterEach(() => cleanup());

const mount = (lesson: PreviewLesson = LESSON) => render(<PreviewPage slug="khoa-a" lessonCode="B02" lesson={lesson} />);

it('draws the preview: title, stage, safe text and one way on to the course page', () => {
  mount();
  expect(screen.getByRole('heading', { level: 1, name: 'Thì quá khứ' })).toBeTruthy();
  expect(screen.getByText('Chặng 2 · Câu đơn')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: 'Mở đầu' })).toBeTruthy();
  expect(document.querySelector('script')).toBeNull();
  const link = screen.getByRole('link', { name: 'Xem khoá học' });
  expect(link.getAttribute('href')).toMatch(/^\/courses(\/khoa-a)?$/);
  const frame = document.querySelector('iframe');
  expect(frame?.getAttribute('src')).toContain('youtube-nocookie.com/embed/dQw4w9WgXcQ');
  expect(frame?.getAttribute('src')).not.toContain('autoplay'); // never auto-plays
  expect((window as unknown as { api: { patchWith: ReturnType<typeof vi.fn> } }).api.patchWith).not.toHaveBeenCalled(); // nothing saved for a guest
});

it('a video the API does not release says "Video chưa sẵn sàng" and has no iframe or save', () => {
  mount({ ...LESSON, video: { source: 'private_host', ref: null, seconds: 60, available: false } });
  expect(screen.getByText('Video chưa sẵn sàng')).toBeTruthy();
  expect(document.querySelector('iframe')).toBeNull();
  expect((window as unknown as { api: { patchWith: ReturnType<typeof vi.fn> } }).api.patchWith).not.toHaveBeenCalled();
});

it('a lesson without video or text still draws (no empty box)', () => {
  mount({ ...LESSON, video: null, body_md: null });
  expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  expect(document.querySelector('article')).toBeNull();
});

it('a guest triggers no session read', () => {
  mount();
  expect(href.read).not.toHaveBeenCalled();
});

it('a signed-in learner who already has the course is sent to the lesson page', async () => {
  auth.current = { status: 'signed-in', user: { id: 'u1' } };
  href.read.mockResolvedValue('/course/learn/IELTS-6/B02');
  mount();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/course/learn/IELTS-6/B02'));
  expect(href.read).toHaveBeenCalledWith('khoa-a', 'B02');
});

it('a signed-in visitor without the course, or a failed read, keeps the preview', async () => {
  auth.current = { status: 'signed-in', user: { id: 'u1' } };
  href.read.mockResolvedValueOnce(null);
  const view = mount();
  await waitFor(() => expect(href.read).toHaveBeenCalledTimes(1));
  view.unmount();
  href.read.mockRejectedValueOnce(new Error('down'));
  mount();
  await waitFor(() => expect(href.read).toHaveBeenCalledTimes(2));
  expect(replace).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { level: 1, name: 'Thì quá khứ' })).toBeTruthy();
});
