import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S016 PracticePageShell Full Test completion result CTA', () => {
  it('renders completion result CTA only when accepted Full Test sets resultUrl and clears it on sending', () => {
    const controller = new SpeakingPlayerController({ document });
    controller.currentState = 'completion';
    const { container } = render(<PracticePageShell player={controller as any} />);

    expect(container.querySelector('[data-completion-result-link]')).toBeNull();

    act(() => {
      controller.updateView('completion', {
        statusTone: 'success',
        infoVisible: true,
        ctasVisible: true,
        resultUrl: '/speaking/full-test/result?p1=s1&p2=s2&p3=s3',
      });
    });

    const resultLink = container.querySelector('[data-completion-result-link]') as HTMLAnchorElement | null;
    expect(resultLink).not.toBeNull();
    expect(resultLink!.getAttribute('href')).toBe('/speaking/full-test/result?p1=s1&p2=s2&p3=s3');
    expect(container.querySelector('#completion-ctas a[href="/speaking"]')).not.toBeNull();
    expect(container.querySelector('#completion-ctas a[href="/speaking#history"]')).not.toBeNull();

    act(() => {
      controller.updateView('completion', {
        statusTone: 'pending',
        infoVisible: false,
        ctasVisible: false,
        resultUrl: '',
      });
    });
    expect(container.querySelector('[data-completion-result-link]')).toBeNull();
  });
});
