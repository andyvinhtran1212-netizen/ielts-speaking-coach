import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));

let origShowModal: HTMLDialogElement['showModal'] | undefined;
let origClose: HTMLDialogElement['close'] | undefined;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void; close?: () => void };
  origShowModal = proto.showModal;
  origClose = proto.close;
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void; close?: () => void };
  if (origShowModal === undefined) delete proto.showModal;
  else proto.showModal = origShowModal;
  if (origClose === undefined) delete proto.close;
  else proto.close = origClose;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).PracticeApp;
});

function renderShell(state: string) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = state;
  const view = render(<PracticePageShell player={controller as any} />);
  return { controller, ...view };
}

describe('SPK-P2-MINLEN-1 — Part 2 UI rendering outside exam room', () => {
  it('renders plain inline tooShortMessage above visible start button without #p2a-submit-retry audio or retry button, and clears on update', () => {
    const { controller, container } = renderShell('p2a');
    const msg = 'Lần trước bạn nói 1 phút 08 giây, chưa đủ 1 phút 20 giây nên chưa chấm. Thử lại: bạn có thể ghi ý chính trong 1 phút chuẩn bị.';

    act(() => {
      controller.updateView('part2', {
        tooShortMessage: msg,
        retryVisible: false,
        startVisible: true,
      });
    });

    const p2a = container.querySelector('#state-p2a.active') as HTMLElement;
    const callout = p2a.querySelector('[data-p2a-too-short-msg]') as HTMLElement;
    expect(callout.getAttribute('role')).toBe('alert');
    expect(callout.style.display).not.toBe('none');
    expect(callout.textContent).toContain(msg);

    const retryBox = p2a.querySelector('#p2a-submit-retry') as HTMLElement;
    expect(retryBox.style.display).toBe('none');
    const startBtn = p2a.querySelector('#p2a-start-btn') as HTMLElement;
    expect(startBtn.style.display).not.toBe('none');
    expect(container.querySelector('.av2-root')).toBeNull();

    act(() => {
      controller.updateView('part2', { tooShortMessage: '' });
    });
    expect(callout.style.display).toBe('none');
    expect(callout.getAttribute('role')).toBeNull();
  });

  it('shows speakMinHint below #p2c-timer during practice speaking and hides it when empty', () => {
    const { controller, container } = renderShell('p2c');
    const hintEl = container.querySelector('#state-p2c [data-p2c-min-hint]') as HTMLElement;
    expect(hintEl.style.display).toBe('none');

    act(() => {
      controller.updateView('part2', {
        speakTimer: '0:52',
        speakMinHint: 'Nói ít nhất 1 phút 20 giây để được chấm. Còn 12 giây nữa là đủ.',
      });
    });
    expect(hintEl.style.display).not.toBe('none');
    expect(hintEl.getAttribute('role')).toBe('status');
    expect(hintEl.textContent).toBe('Nói ít nhất 1 phút 20 giây để được chấm. Còn 12 giây nữa là đủ.');

    act(() => {
      controller.updateView('part2', {
        speakTimer: '0:40',
        speakMinHint: 'Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp tới 2 phút.',
      });
    });
    expect(hintEl.textContent).toBe('Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp tới 2 phút.');

    act(() => {
      controller.updateView('part2', { speakMinHint: '' });
    });
    expect(hintEl.style.display).toBe('none');
  });

  it('opens in-page early-stop alertdialog with "Nói tiếp" and "Dừng và làm lại", focuses safe action, and forwards Escape/clicks', async () => {
    const confirmP2EarlyStop = vi.fn();
    (window as any).PracticeApp = { confirmP2EarlyStop };

    const { controller, container } = renderShell('p2c');
    expect(screen.queryByRole('alertdialog')).toBeNull();

    act(() => {
      controller.updateView('part2', {
        earlyStopDialogVisible: true,
        earlyStopSpokenText: '1 phút 08 giây',
        earlyStopMinText: '1 phút 20 giây',
      });
    });

    const box = screen.getByRole('alertdialog');
    expect(within(box).getByRole('heading', { name: 'Bạn mới nói 1 phút 08 giây' })).toBeTruthy();
    expect(within(box).getByText(/Part 2 cần ít nhất 1 phút 20 giây mới chấm được/)).toBeTruthy();
    expect(container.querySelector('.av2-root')).toBeNull();

    const continueBtn = within(box).getByRole('button', { name: 'Nói tiếp' });
    const stopBtn = within(box).getByRole('button', { name: 'Dừng và làm lại' });
    await waitFor(() => expect(document.activeElement).toBe(continueBtn));

    fireEvent.click(continueBtn);
    fireEvent.click(stopBtn);
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(confirmP2EarlyStop.mock.calls).toEqual([
      [false],
      [true],
      [false],
    ]);
  });

  it('uses existing Aver surface, border, and overlay tokens on .practice-p2-dialog styles across light and dark themes', () => {
    const cssRoot = path.resolve(process.cwd(), 'public/css');
    const practiceCss = fs.readFileSync(path.join(cssRoot, 'practice.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(cssRoot, 'aver-design/tokens.css'), 'utf8');

    const dialogStart = practiceCss.indexOf('.practice-p2-dialog');
    expect(dialogStart).toBeGreaterThan(-1);
    const dialogBlock = practiceCss.slice(dialogStart);
    expect(dialogBlock).toContain('var(--av-surface-overlay)');
    expect(dialogBlock).toContain('var(--av-surface-card)');
    expect(dialogBlock).toContain('var(--av-border-default)');

    for (const token of ['--av-surface-overlay:', '--av-surface-card:', '--av-border-default:']) {
      const occurrences = tokensCss.split(token).length - 1;
      expect(occurrences).toBeGreaterThanOrEqual(2);
    }
  });
});
