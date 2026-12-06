import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractReviewContextSentence,
  hasAnyReviewVocab,
  parseReviewVocabEntry,
  splitReviewVocabRows,
} from '../lib/review-vocab-save.mjs';

describe('review-vocab-save model', () => {
  test('splits Reading arrays, Listening bullets with semicolons, and Cambridge semicolon lists cleanly', () => {
    assert.deepEqual(
      splitReviewVocabRows(['elevated (adj.) = tăng cao', '  sea temperature (n.) = nhiệt độ nước biển  ']),
      ['elevated (adj.) = tăng cao', 'sea temperature (n.) = nhiệt độ nước biển'],
    );

    // Listening bullet keeps semicolon between English gloss and Vietnamese gloss on the same word.
    assert.deepEqual(
      splitReviewVocabRows(
        '- **light pollution** /laɪt pəˈluː.ʃən/ — excessive artificial light in the night sky; ô nhiễm ánh sáng\n- **disoriented** /dɪsˈɔː.ri.en.tɪd/ — confused about direction; mất phương hướng',
      ),
      [
        '**light pollution** /laɪt pəˈluː.ʃən/ — excessive artificial light in the night sky; ô nhiễm ánh sáng',
        '**disoriented** /dɪsˈɔː.ri.en.tɪd/ — confused about direction; mất phương hướng',
      ],
    );

    // Cambridge Reading vocabulary separates distinct backtick/equals pairs on `; `.
    assert.deepEqual(
      splitReviewVocabRows('`mind of its own` = ý chí/suy nghĩ riêng; `welfare (n)` = phúc lợi; `dependent on` = phụ thuộc vào.'),
      [
        '`mind of its own` = ý chí/suy nghĩ riêng',
        '`welfare (n)` = phúc lợi',
        '`dependent on` = phụ thuộc vào.',
      ],
    );

    // Simple semicolon-separated list keeps splitting unchanged.
    assert.deepEqual(
      splitReviewVocabRows('first term; second term'),
      ['first term', 'second term'],
    );
    assert.equal(hasAnyReviewVocab([{ solution: {} }]), false);
    assert.equal(hasAnyReviewVocab([{ solution: { vocab: ['term = nghĩa'] } }]), true);
    assert.equal(hasAnyReviewVocab([{ solution: { vocab_focus: '', vocab: ['term = nghĩa'] } }]), true);
    assert.equal(hasAnyReviewVocab([{ solution: { vocab_focus: '', vocab: '' } }]), false);
  });

  test('extracts clean English headwords without IPA, POS tags, or markdown, and skips Vietnamese prose notes', () => {
    assert.deepEqual(parseReviewVocabEntry('elevated (adj.) = tăng cao'), {
      raw: 'elevated (adj.) = tăng cao',
      headword: 'elevated',
      definitionVi: 'tăng cao',
    });

    assert.deepEqual(parseReviewVocabEntry('**stop serving** /stɒp ˈsɜː.vɪŋ/ (phr) — ngừng phục vụ'), {
      raw: '**stop serving** /stɒp ˈsɜː.vɪŋ/ (phr) — ngừng phục vụ',
      headword: 'stop serving',
      definitionVi: 'ngừng phục vụ',
    });

    // Preserves legitimate non-IPA slash alternatives like `solid / sound evidence`.
    assert.deepEqual(parseReviewVocabEntry('- **solid / sound evidence** /ˈsɒl.ɪd ˈev.ɪ.dəns/ (phr) — bằng chứng vững chắc'), {
      raw: '**solid / sound evidence** /ˈsɒl.ɪd ˈev.ɪ.dəns/ (phr) — bằng chứng vững chắc',
      headword: 'solid / sound evidence',
      definitionVi: 'bằng chứng vững chắc',
    });

    assert.deepEqual(parseReviewVocabEntry('`welfare (n)` = phúc lợi'), {
      raw: '`welfare (n)` = phúc lợi',
      headword: 'welfare',
      definitionVi: 'phúc lợi',
    });

    // Pure Vietnamese prose note yields empty headword so no save button renders.
    assert.equal(parseReviewVocabEntry('Lưu ý: không nhầm từ này với từ đồng âm.').headword, '');
    assert.equal(parseReviewVocabEntry(`${'word '.repeat(25)}= too long`).headword, '');
  });

  test('extracts per-headword verbatim context_sentence and returns null when source has no match or only prompt exists', () => {
    assert.equal(
      extractReviewContextSentence('mind of its own', {
        evidenceQuote: '"these could behave like a single \'brain\' with a mind of its own, and with goals that may be contrary to human welfare."',
        sourceExcerpt: 'Fallback excerpt',
      }),
      "these could behave like a single 'brain' with a mind of its own, and with goals that may be contrary to human welfare.",
    );

    // Multi-sentence script selects only the sentence containing the headword.
    const twoSentenceScript = '```\n[M1]\nAt the [stress:weekend], most stores (Q12) stop serving lunch. Light pollution also affects migratory birds.\n```';
    assert.equal(
      extractReviewContextSentence('stop serving', { script: twoSentenceScript }),
      'At the weekend, most stores stop serving lunch.',
    );
    assert.equal(
      extractReviewContextSentence('light pollution', { script: twoSentenceScript }),
      'Light pollution also affects migratory birds.',
    );

    // Unmatched word must NOT inherit another word's excerpt; prompt-only has no source sentence.
    assert.equal(
      extractReviewContextSentence('stressor', {
        sourceExcerpt: 'Bleaching is the cumulative result of stress, of which elevated sea temperature is by far the most important.',
      }),
      null,
    );
    assert.equal(
      extractReviewContextSentence('elevated', {}),
      null,
    );

    // Hyphenated compound boundary: `well` must not match inside `well-known`,
    // while `well-known` and single-quoted `'brain'` still match cleanly.
    assert.equal(
      extractReviewContextSentence('well', {
        sourceExcerpt: 'It is a well-known phenomenon in coastal ecosystems.',
      }),
      null,
    );
    assert.equal(
      extractReviewContextSentence('well-known', {
        sourceExcerpt: 'It is a well-known phenomenon in coastal ecosystems.',
      }),
      'It is a well-known phenomenon in coastal ecosystems.',
    );

    // Unbroken >500-char transcript with target word after the 500-char mark
    // keeps a centered window containing the word within <= 500 chars.
    const longPrefix = `${'word '.repeat(110)}`.trim(); // >550 chars
    const longTranscript = `${longPrefix} and the team decided to mitigate coastal erosion right away after the storm`;
    const windowed = extractReviewContextSentence('mitigate', { script: longTranscript });
    assert.ok(windowed && windowed.length <= 500);
    assert.match(windowed, /\bmitigate coastal erosion\b/);
  });
});
