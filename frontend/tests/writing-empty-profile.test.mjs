import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WRITING_UNASSIGNED_PROFILE_TITLE,
  isWritingUnassignedProfileError,
  renderWritingUnassignedProfileHtml,
  writingActivationHref,
} from '../lib/writing-empty-profile.mjs';

describe('writing-empty-profile', () => {
  test('matches only the unassigned-profile 403 and preserves archived / permission 403s', () => {
    assert.equal(isWritingUnassignedProfileError({
      status: 403,
      message: WRITING_UNASSIGNED_PROFILE_TITLE,
    }), true);
    assert.equal(isWritingUnassignedProfileError({
      status: 403,
      code: 'student_archived',
      message: 'Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên.',
    }), false);
    assert.equal(isWritingUnassignedProfileError({
      status: 403,
      code: 'writing_permission_required',
      message: WRITING_UNASSIGNED_PROFILE_TITLE,
    }), false);
    assert.equal(isWritingUnassignedProfileError({
      status: 500,
      message: WRITING_UNASSIGNED_PROFILE_TITLE,
    }), false);
  });

  test('renders accessible empty state with activation and home exits', () => {
    const html = renderWritingUnassignedProfileHtml((v) => String(v));
    assert.match(html, /class="wd-empty" role="status"/);
    assert.match(html, /Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài/);
    assert.match(html, new RegExp(`href="${writingActivationHref()}".*Nhập mã kích hoạt`));
    assert.match(html, /href="\/home".*Về Hôm nay/);
  });
});
