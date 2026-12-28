// Item 629: the file name the learner sees when downloading the Speaking PDF
// carries the Vietnam calendar day, not the UTC one. Runs the real practice.js.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

// @ts-expect-error -- classic browser script, it has no exports or types
import '../../public/js/practice.js';

type PracticeApp = {
  init: (bootstrap: unknown) => Promise<void>;
  destroy: () => void;
  downloadPDFs: (button: HTMLButtonElement | null) => Promise<void>;
};

const app = () => (window as unknown as { PracticeApp: PracticeApp }).PracticeApp;

describe('Speaking PDF download name', () => {
  let names: string[];

  beforeAll(() => {
    URL.createObjectURL = () => 'blob:pdf';
    URL.revokeObjectURL = () => {};
  });

  beforeEach(async () => {
    names = [];
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF', { status: 200 })));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      names.push(this.download);
    });
    // Marks the player active, then refuses the empty handoff before loading anything.
    await expect(app().init({})).rejects.toMatchObject({ code: 'invalid_handoff' });
  });

  afterEach(() => {
    app().destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each([
    ['2026-12-22T16:59:59Z', '2026-12-22'],
    ['2026-12-22T17:00:00Z', '2026-12-23'],
    ['2026-12-22T23:30:00Z', '2026-12-23'],
    ['2026-12-31T17:00:00Z', '2027-01-01'],
  ])('at %s the name says %s', async (now, day) => {
    vi.setSystemTime(new Date(now));
    await app().downloadPDFs(null);
    expect(names).toEqual([`IELTS_Report_Part1_${day}.pdf`]);
  });
});
