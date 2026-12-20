import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// D-359 (PRON-DRILLDOWN-NO-WORD-1): clicking a weak-word badge sends a
// `pronunciation_drilldown_view` event tied to the learner. The payload keeps
// the phoneme symbols but must not carry the word the learner said.

let post: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  await import('@/public/js/pronunciation-drilldown.js');
});

beforeEach(() => {
  post = vi.fn(async () => ({}));
  Object.defineProperty(window, 'api', { configurable: true, value: { post } });
  (window as any).__pronSessionId = 'sess-1';
  (window as any).__pronWeakWords = [
    {
      word: 'thirteen',
      word_index: 0,
      phonemes: [
        { symbol: 'θ', score: 41 },
        { symbol: 'ɜː', score: 88 },
      ],
    },
  ];
  document.body.innerHTML = `
    <details class="ds-accordion__item" data-drilldown-index="0" data-drilldown-word="thirteen"><summary>thirteen</summary></details>
    <button type="button" class="ds-pron-weak-word" data-pron-idx="0">thirteen</button>
  `;
  (HTMLElement.prototype as any).scrollIntoView = vi.fn();
});

afterEach(() => {
  document.body.innerHTML = '';
  delete (window as any).__pronWeakWords;
  delete (window as any).__pronSessionId;
});

describe('pronunciation_drilldown_view event', () => {
  it('sends phonemes and session but never the spoken word', () => {
    (document.querySelector('.ds-pron-weak-word') as HTMLButtonElement).click();

    expect((document.querySelector('details') as HTMLDetailsElement).open).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/api/analytics/events');
    expect(body).toEqual({
      event_name: 'pronunciation_drilldown_view',
      event_data: { phonemes: ['θ', 'ɜː'] },
      session_id: 'sess-1',
    });
    expect(body.event_data).not.toHaveProperty('word');
    expect(JSON.stringify(body)).not.toContain('thirteen');
  });

  it('sends nothing when the badge has no matching accordion item', () => {
    document.querySelector('details')?.remove();
    (document.querySelector('.ds-pron-weak-word') as HTMLButtonElement).click();
    expect(post).not.toHaveBeenCalled();
  });
});
