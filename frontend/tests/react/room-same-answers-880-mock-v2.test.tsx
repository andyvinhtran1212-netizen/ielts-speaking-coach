// Mục 880 (D-1118) — Mock Writing (`MockWritingRoom` vs legacy `chooseWritingDraft`).
// Real component seeded parity (< 20s CI): task1/task2 verbatim \n text, clear "",
// and exact saveWriting payload matching legacy model.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MockWritingRoom, type MockWritingBridge } from '@/app/(authed-mock-exam)/mock-exam/mock-writing-room';
import type { MockState } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { chooseWritingDraft } from '@/lib/mock-exam-model.mjs';

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number) { return Array.from(this.map.keys())[i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}

function makeState(t1: string, t2: string): MockState {
  return {
    sitting: {
      id: 'mock-880',
      userId: 'learner-880-mk',
      status: 'lrw_in_progress',
      listeningAttemptId: 'la',
      readingAttemptId: 'ra',
      listeningSubmittedAt: '2026-11-23T03:00:00Z',
      readingSubmittedAt: '2026-11-23T03:30:00Z',
      writingSubmittedAt: null,
      writingSubmission: {
        task1: { text: t1, submittedAt: null },
        task2: { text: t2, submittedAt: null },
      },
    },
    exam: {
      listeningTestId: 'lt',
      readingTestCode: 'rt',
      readingTitle: 'Mock 880',
      writingTask1: { prompt: 'Describe the chart.' },
      writingTask2: { prompt: 'Discuss both views.' },
      speakingTopicSet: {},
      writingMinutes: 60,
      reviewSlaDays: 3,
    },
    examMode: 'sequential',
    assignedSkills: null,
    activeSection: 'writing',
    collectedSection: null,
    sectionTimeLeftSeconds: 1800,
    sectionDurationSeconds: 3600,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Mục 880 (D-1118) — Mock Writing (MockWritingRoom real component seeded parity)', () => {
  it('Seeded task1/task2 verbatim multiline text & clear "" match legacy chooseWritingDraft', async () => {
    for (const seed of [885001, 885002, 885003]) {
      const rng = mulberry32(seed);
      const storage = new MemoryStorage();
      const saved: Array<{ task1_text: string; task2_text: string }> = [];
      const bridgeRef = createRef<MockWritingBridge | null>();

      const saveWriting = vi.fn(async (body: { task1_text: string; task2_text: string }) => {
        saved.push({ task1_text: body.task1_text, task2_text: body.task2_text });
      });
      render(
        <MockWritingRoom
          state={makeState('', '')}
          ownerKey="learner-880-mk"
          storage={storage}
          canWrite
          connection={null}
          onWriteRightChange={vi.fn()}
          saveWriting={saveWriting}
          onSaveStatus={vi.fn()}
          onConflict={vi.fn()}
          register={(b) => { (bridgeRef as { current: MockWritingBridge | null }).current = b; }}
          onSaved={vi.fn()}
        />,
      );

      const t1 = `Task 1 seed ${seed}\nLine two.`;
      const t2 = rng() > 0.35 ? `Task 2 seed ${seed}\n<alpha>` : '';
      fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: t1 } });
      fireEvent.click(screen.getByRole('tab', { name: /Task 2/i }));
      fireEvent.change(screen.getByLabelText('Answer for Task 2'), { target: { value: 'temp' } });
      fireEvent.change(screen.getByLabelText('Answer for Task 2'), { target: { value: t2 } });

      expect(bridgeRef.current?.saveLocalCopy()).toBe(true);
      await bridgeRef.current?.flush();
      await waitFor(() => expect(saved.length).toBeGreaterThanOrEqual(1));
      const last = saved[saved.length - 1];
      expect(last).toEqual({ task1_text: t1, task2_text: t2 });
      expect(chooseWritingDraft({ text: last.task1_text, submittedAt: null }, null).text).toBe(t1);
      expect(chooseWritingDraft({ text: last.task2_text, submittedAt: null }, null).text).toBe(t2);
      cleanup();
    }
  });
});
