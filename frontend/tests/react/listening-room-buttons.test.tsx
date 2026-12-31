// Mục 1433: the buttons of the new Listening room are the shared ones, with one main button per screen.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ListeningTestRoom, type ListeningRoomLease, type ListeningTestRoomProps,
} from '@/app/(authed-listening-player)/listening/test/session/listening-test-room';

afterEach(cleanup);

function props(overrides: Partial<ListeningTestRoomProps> = {}): ListeningTestRoomProps {
  return {
    phase: 'inprogress', error: '', title: 'Invented test', practice: false, isFullTest: true, adminPreview: false, embedded: false,
    attemptId: 'att-1', ownerKey: 'user-1', backHref: '/listening', sectionNums: [1], activeSection: 1,
    questionsBySection: new Map([[1, [1, 2]]]), answers: new Map(), saveStates: new Map(), lastSavedAt: null, currentQuestion: 1,
    reviewQuestions: new Set(), flagsReady: true, resumeAvailable: false, admissionRequired: false, savedAnswerCount: 0,
    submitBlocked: '', session: 'active',
    audio: {
      policy: 'test', playing: true, started: true, ended: false, current: 5, duration: 60, error: '', retrying: false, needsGesture: false,
      element: null, onPlay: vi.fn(), onPause: vi.fn(), onSeek: vi.fn(), onRetry: vi.fn(), volume: 1, onVolume: vi.fn(),
    },
    submit: { outcome: 'idle', message: null, onSubmit: vi.fn(() => Promise.resolve()), onRetry: vi.fn() },
    renderSection: () => <p>Paper</p>,
    onStartFresh: vi.fn(), onResume: vi.fn(), onReload: vi.fn(), onJump: vi.fn(), onToggleFlag: vi.fn(), onRetrySaves: vi.fn(),
    flush: vi.fn(() => Promise.resolve({ unsaved: 0 })), saveLocalCopy: vi.fn(() => true),
    reloadFromServer: vi.fn(() => Promise.resolve()), onWriteRightChange: vi.fn(),
    ...overrides,
  };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const link = (name: string) => screen.getByRole<HTMLAnchorElement>('link', { name });
const role = (element: HTMLElement) => (/primary/.test(element.className) ? 'primary' : /secondary/.test(element.className) ? 'secondary' : 'none');

describe('the screen before the test', () => {
  it.each([false, true])('no attempt yet (admission asked first: %s): "Start test" is the main button', (admissionRequired) => {
    const onStartFresh = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'prestart', admissionRequired, onStartFresh })} />);
    expect(role(button('Start test'))).toBe('primary');
    expect(role(link('← Back'))).toBe('secondary');
    expect(link('← Back').getAttribute('href')).toBe('/listening');
    fireEvent.click(button('Start test'));
    expect(onStartFresh).toHaveBeenCalledTimes(1);
  });

  it('an unfinished attempt: "Resume test" is the main button', () => {
    const onResume = vi.fn(); const onStartFresh = vi.fn();
    render(<ListeningTestRoom {...props({ phase: 'prestart', resumeAvailable: true, savedAnswerCount: 1, onResume, onStartFresh })} />);
    expect(role(button('Resume test'))).toBe('primary');
    expect(role(button('Start a new attempt'))).toBe('secondary');
    fireEvent.click(button('Resume test'));
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onStartFresh).not.toHaveBeenCalled();
  });
});

describe('the attempt was closed elsewhere', () => {
  it('with results: "View results" is the main button', () => {
    render(<ListeningTestRoom {...props({ closedElsewhere: { message: 'Closed.', resultsHref: '/results/1' } })} />);
    expect(role(link('View results'))).toBe('primary');
    expect(link('View results').getAttribute('href')).toBe('/results/1');
    expect(role(link('Back'))).toBe('secondary');
    expect(link('Back').getAttribute('href')).toBe('/listening');
  });

  it('without results: "Back" is the main button', () => {
    render(<ListeningTestRoom {...props({ closedElsewhere: { message: 'Closed.', resultsHref: null } })} />);
    expect(role(link('Back'))).toBe('primary');
  });
});

describe('an answer changed in another tab', () => {
  const lease = (lost: boolean, onResolve = vi.fn()): ListeningRoomLease => ({
    lost, taking: false, divergences: [{ q: 1, stored: 'there', pending: 'here' }], onTakeOver: vi.fn(), onResolve,
  });

  it('neither choice is the main one, and each sends its own', () => {
    const onResolve = vi.fn();
    render(<ListeningTestRoom {...props({ lease: lease(false, onResolve) })} />);
    expect([role(button('Keep mine')), role(button('Use saved answer'))]).toEqual(['secondary', 'secondary']);
    fireEvent.click(button('Keep mine'));
    fireEvent.click(button('Use saved answer'));
    expect(onResolve.mock.calls).toEqual([[1, 'mine'], [1, 'stored']]);
  });

  it('a tab without the write right cannot choose', () => {
    const onResolve = vi.fn();
    render(<ListeningTestRoom {...props({ lease: lease(true, onResolve) })} />);
    for (const name of ['Keep mine', 'Use saved answer']) {
      expect(button(name).disabled).toBe(true);
      fireEvent.click(button(name));
    }
    expect(onResolve).not.toHaveBeenCalled();
  });
});
