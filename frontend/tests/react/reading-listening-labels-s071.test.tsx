import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'learner-s071' } }));
const nav = vi.hoisted(() => ({ search: '' }));

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.search) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ListeningProgrammeLibrary } from '@/app/(authed-listening)/listening/programme-library';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { metadata as listeningSkillsMetadata } from '@/app/(authed-listening)/listening/skills/page';
import { listeningReviewBackTarget } from '@/lib/listening-review-model.mjs';
import { metadata as readingSkillMetadata } from '@/app/(authed-reading)/reading/skill/page';
import { metadata as readingTestMetadata } from '@/app/(authed-reading)/reading/test/page';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';

beforeEach(() => {
  nav.search = '';
  Object.assign(window, {
    api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn(), post: vi.fn() },
    renderMarkdown: (md: string) => `<p>${md}</p>`,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S071 unified Vietnamese labels across Listening and Reading', () => {
  it('uses "kỹ năng" consistently in Listening programme library, skills page metadata, shell, behavior, and review back link', async () => {
    expect(listeningSkillsMetadata.title).toBe('Listening — Luyện kỹ năng — Aver Learning');
    expect(listeningReviewBackTarget({ from: 'drill' })).toEqual({
      href: '/listening/skills',
      label: '← Luyện kỹ năng',
    });

    window.api.getWith = vi.fn(async (path: string) => {
      if (path === '/api/listening/overview') return { tests: { drill: 5, mini: 2, full: 1, practice: 0 }, programmes: [] };
      if (path.startsWith('/api/listening/tests?test_type=drill')) {
        return {
          items: [{ id: 'drill-1', title: 'Form Completion 1', drill_type: 'form_completion', skill_tag: 'K1', question_count: 10 }],
        };
      }
      if (path.startsWith('/api/listening/tests')) return { items: [], total: 0 };
      return { items: [], partial_data: false };
    });

    const libView = render(
      <ListeningProgrammeLibrary
        programmeId="ielts-listening-practice"
        title="IELTS Listening"
        description="Thư viện"
        showIeltsModes
      />,
    );
    expect(await screen.findByRole('link', { name: /Luyện kỹ năng/ })).toBeTruthy();
    expect(libView.container.textContent).not.toMatch(/kĩ năng/i);
    libView.unmount();

    const skillsView = render(<ListeningSkillsBehavior />);
    expect(await screen.findByText('LỘ TRÌNH KỸ NĂNG')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Chọn đúng kỹ năng');
    expect(screen.getByText('Dạng kỹ năng')).toBeTruthy();
    expect(skillsView.container.textContent).not.toMatch(/kĩ năng/i);
  });

  it('uses unified Vietnamese library titles ("Đề đầy đủ", "Luyện theo dạng") in Reading pages and ReadingDetail', async () => {
    expect(readingTestMetadata.title).toBe('Đề đầy đủ — Aver Learning');
    expect(readingSkillMetadata.title).toBe('Luyện theo dạng — Aver Learning');

    window.api.getWith = vi.fn(async () => ({
      slug: 's071-skill-item',
      title: 'Inference Practice',
      body_markdown: 'Paragraph one.',
      skill_focus: 'inference',
      questions: [],
      topics: [],
    }));

    const detailView = render(<ReadingDetail library="skill" slug="s071-skill-item" />);
    const back = await screen.findByRole('link', { name: /Luyện theo dạng/ });
    expect(back.getAttribute('href')).toBe('/reading/skill');
    expect(detailView.container.textContent).not.toContain('Skill Practice');
    detailView.unmount();

    window.api.getWith = vi.fn(async () => {
      throw Object.assign(new Error('Not found'), { status: 404 });
    });
    render(<ReadingDetail library="skill" slug="missing-s071" />);
    const errBack = await screen.findByRole('link', { name: 'Trở về thư viện Luyện theo dạng' });
    expect(errBack.getAttribute('href')).toBe('/reading/skill');
  });
});
