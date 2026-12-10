import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatGrammarLessonList,
  grammarLessonLabel,
  grammarLessonSourcesText,
  grammarQuestionFormatLabel,
  SRS_RATING_LABELS,
  SRS_RATINGS,
  srsRatingLabel,
  vocabDimensionLabel,
  vocabDimensionReviewReason,
  vocabMasteryStateLabel,
} from '../lib/learning-labels.mjs';

describe('K-D52-S076 learning-labels Vietnamese mappings', () => {
  test('maps vocab mastery dimensions and review reasons without leaking snake_case keys', () => {
    assert.equal(vocabDimensionLabel('meaning_recall'), 'Nhớ nghĩa');
    assert.equal(vocabDimensionLabel('usage_control'), 'Dùng đúng ngữ cảnh');
    assert.equal(vocabDimensionLabel('productive_transfer'), 'Vận dụng tự đặt câu');
    assert.equal(vocabDimensionLabel('unknown_dim'), 'Luyện tập');

    assert.equal(vocabDimensionReviewReason('meaning_recall'), 'Ôn lại phần nhớ nghĩa để tránh quên.');
    assert.equal(vocabDimensionReviewReason('usage_control'), 'Ôn lại cách dùng đúng ngữ cảnh để tránh quên.');
    assert.equal(vocabDimensionReviewReason('productive_transfer'), 'Ôn lại phần vận dụng đặt câu để tránh quên.');
    assert.equal(vocabDimensionReviewReason('unexpected_code'), 'Ôn lại kiến thức để tránh quên.');
  });

  test('maps all vocab mastery states to Vietnamese labels', () => {
    assert.equal(vocabMasteryStateLabel('not_started'), 'Chưa bắt đầu');
    assert.equal(vocabMasteryStateLabel('acquiring'), 'Đang làm quen');
    assert.equal(vocabMasteryStateLabel('controlled'), 'Đã hiểu cách dùng');
    assert.equal(vocabMasteryStateLabel('transfer_ready'), 'Sẵn sàng vận dụng');
    assert.equal(vocabMasteryStateLabel('retained'), 'Đã nhớ vững');
    assert.equal(vocabMasteryStateLabel('needs_refresh'), 'Cần ôn lại');
    assert.equal(vocabMasteryStateLabel('weird_state'), 'Đang ghi nhận');
  });

  test('formats MASTER30 / B-prefixed grammar lesson sources and question formats cleanly', () => {
    assert.equal(grammarLessonLabel('B3'), 'Bài 3');
    assert.equal(grammarLessonLabel('M30-B04'), 'Bài 4');
    assert.equal(grammarLessonLabel('CUSTOM-CODE'), 'Bài học ngữ pháp');
    assert.deepEqual(formatGrammarLessonList('B3, B12, M30-B05'), ['Bài 3', 'Bài 12', 'Bài 5']);
    assert.equal(grammarLessonSourcesText('B3, B5'), 'Bài học gợi ý: Bài 3, Bài 5');
    assert.equal(grammarLessonSourcesText(''), '');

    assert.equal(grammarQuestionFormatLabel({ type: 'mcq', format_code: 'A1' }), 'Trắc nghiệm');
    assert.equal(grammarQuestionFormatLabel({ type: 'writing', format_code: 'E1' }), 'Viết câu');
    assert.equal(
      grammarQuestionFormatLabel({ type: 'writing', format_code: 'E2', supplementary: true }),
      'Viết câu bổ sung',
    );
  });

  test('unifies the 4-level Vietnamese SRS self-rating scale and avoids raw key leaks', () => {
    assert.deepEqual(SRS_RATINGS, ['again', 'hard', 'good', 'easy']);
    assert.deepEqual(SRS_RATING_LABELS, {
      again: 'Chưa nhớ',
      hard: 'Khó nhớ',
      good: 'Nhớ',
      easy: 'Rất dễ',
    });
    assert.equal(srsRatingLabel('again'), 'Chưa nhớ');
    assert.equal(srsRatingLabel('hard'), 'Khó nhớ');
    assert.equal(srsRatingLabel('good'), 'Nhớ');
    assert.equal(srsRatingLabel('easy'), 'Rất dễ');
    assert.equal(srsRatingLabel('unknown_level'), 'Chưa đánh giá');
  });
});
