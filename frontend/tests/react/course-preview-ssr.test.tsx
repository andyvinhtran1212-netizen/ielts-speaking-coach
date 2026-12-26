// @vitest-environment node
// COURSELESSON-0064 FR-049: a guest who opens the preview URL directly gets the page rendered on the server,
// where there is no DOM. That render must not throw (DOMPurify has no `sanitize` without a DOM), must not put
// the unsanitised text into the HTML, and the text arrives after hydration.
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { PreviewPage } from '@/app/(public-commerce)/courses/[slug]/preview/[lessonCode]/preview-page';
import type { CourseDetail, PreviewLesson } from '@/lib/commerce-types';
import openCourse from '../fixtures/commerce/course-detail-open.json';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-out', user: null }) }));
vi.mock('@/lib/commerce-client', () => ({ fetchPreviewLearnerHref: vi.fn() }));

const OPEN_COURSE = openCourse as unknown as CourseDetail;
const LESSON: PreviewLesson = {
  title: 'Thì quá khứ', stage: { stage_no: 2, title: 'Câu đơn' },
  body_md: '## Mở đầu\nĐoạn một.\n\n<script>window.pwned=1</script>\n',
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true },
};

it('renders on the server without a DOM, with the title and no raw text body', () => {
  expect(typeof document).toBe('undefined');
  const html = renderToString(<PreviewPage slug="khoa-a" lessonCode="B02" lesson={LESSON} course={OPEN_COURSE} />);
  expect(html).toContain('Thì quá khứ');
  expect(html).toContain(OPEN_COURSE.title);
  expect(html).toContain('Đăng ký khoá này · 1.200.000 đ');
  expect(html).not.toContain('<script');
  expect(html).not.toContain('Đoạn một.');
});
