import assert from 'node:assert/strict';
import test from 'node:test';

import { canRetryProgrammeForm, programmeResultNotice } from '../lib/listening-programme-result-model.mjs';

const CHECKED_ASSISTED_NOTICE =
  'Bạn đã xem đối chiếu trong lúc làm. Số câu đúng dưới đây là bản cuối sau khi sửa, không phải kết quả làm độc lập.';
const SELF_REVIEW_ASSISTED_NOTICE =
  'Bạn đã xem đối chiếu trong lúc làm. Bài này chỉ có câu tự đối chiếu, nên không có số câu đúng.';
const DEFAULT_INDEPENDENT_NOTICE =
  'Câu lựa chọn/bản đồ được kiểm tra chính xác; câu viết được giữ nguyên để bạn tự so với gợi ý.';
const EIGHTY_DAYS_INDEPENDENT_NOTICE =
  'Chỉ câu đã được kiểm duyệt và đủ điều kiện chấm mới có kết quả đúng/sai. Các câu còn lại được giữ ở chế độ tự đối chiếu.';

test('programmeResultNotice picks the truthful notice across all 5 assisted/checked/programme cases', () => {
  // (1) Assisted with checked items keeps existing notice mentioning checked count.
  assert.equal(
    programmeResultNotice({
      assisted: true,
      checkedCount: 3,
      programmeId: 'general-listening-practice',
    }),
    CHECKED_ASSISTED_NOTICE,
  );

  // (2) Assisted with zero checked items in an all-self-review lesson uses the new notice.
  assert.equal(
    programmeResultNotice({
      assisted: true,
      checkedCount: 0,
      programmeId: 'general-listening-practice',
    }),
    SELF_REVIEW_ASSISTED_NOTICE,
  );

  // (3) Assisted with zero checked items even when not allSelfReview (e.g. all blank) uses the new notice.
  assert.equal(
    programmeResultNotice({
      assisted: true,
      checkedCount: 0,
      programmeId: 'ielts-listening-practice',
    }),
    SELF_REVIEW_ASSISTED_NOTICE,
  );

  // (4) Non-assisted non-80-days keeps the standard independent notice.
  assert.equal(
    programmeResultNotice({
      assisted: false,
      checkedCount: 2,
      programmeId: 'general-listening-practice',
    }),
    DEFAULT_INDEPENDENT_NOTICE,
  );

  // (5) Non-assisted 80-days keeps the 80-days independent notice.
  assert.equal(
    programmeResultNotice({
      assisted: false,
      checkedCount: 2,
      programmeId: 'ielts-80-days-listening',
    }),
    EIGHTY_DAYS_INDEPENDENT_NOTICE,
  );
});

test('canRetryProgrammeForm only allows assisted standalone programmes with formId (never 80-days or Black Eye)', () => {
  assert.equal(
    canRetryProgrammeForm({ assisted: true, programmeId: 'general-listening-practice', formId: 'form-uuid-1' }),
    true,
  );
  assert.equal(
    canRetryProgrammeForm({ assisted: true, programmeId: 'ielts-listening-practice', formId: 'form-uuid-2' }),
    true,
  );
  assert.equal(
    canRetryProgrammeForm({ assisted: false, programmeId: 'general-listening-practice', formId: 'form-uuid-1' }),
    false,
  );
  assert.equal(
    canRetryProgrammeForm({ assisted: true, programmeId: 'ielts-80-days-listening', formId: 'form-uuid-1' }),
    false,
  );
  assert.equal(
    canRetryProgrammeForm({ assisted: true, programmeId: 'blackeye-v5-upper-listening', formId: 'form-uuid-1' }),
    false,
  );
  for (const blankFormId of ['', '   ', null, undefined]) {
    assert.equal(
      canRetryProgrammeForm({ assisted: true, programmeId: 'general-listening-practice', formId: blankFormId }),
      false,
    );
  }
});
