import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { ListeningAnalyticsShell } from '@/app/(authed-listening)/listening/analytics/page-shell';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S050-ANALYTICS-HERO — /listening/analytics hero link', () => {
  it('routes both the header back link and hero CTA to /listening', () => {
    const { container } = render(
      <ListeningAnalyticsShell>
        <div>analytics content</div>
      </ListeningAnalyticsShell>,
    );

    const headerBack = screen.getByRole('link', { name: /Listening/i });
    expect(headerBack.getAttribute('href')).toBe('/listening');

    const hero = container.querySelector('.analytics-hero') as HTMLElement;
    expect(hero).toBeTruthy();
    const heroCta = within(hero).getByRole('link', { name: /Luyện ngay/i });
    expect(heroCta.getAttribute('href')).toBe('/listening');
    expect(within(hero).getByRole('heading', { level: 1 }).textContent).toBe('Biết điểm yếu để luyện đúng bài');
  });
});
