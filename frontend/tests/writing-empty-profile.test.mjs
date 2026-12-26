import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WRITING_EMPTY_PROFILE_HINT,
  WRITING_EMPTY_PROFILE_TITLE,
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

  // Written out here on purpose: this is the sentence `writing_student.py` sends.
  test('recognises the exact sentence the server sends', () => {
    assert.equal(isWritingUnassignedProfileError({
      status: 403,
      message: 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài',
    }), true);
    assert.equal(isWritingUnassignedProfileError({ status: 403, message: WRITING_EMPTY_PROFILE_TITLE }), false);
  });

  test('renders accessible empty state with live home and account exits instead of dead /login activation link', () => {
    assert.equal(writingActivationHref(), null);
    const html = renderWritingUnassignedProfileHtml((v) => String(v));
    assert.match(html, /class="wd-empty" role="status"/);
    assert.equal(WRITING_EMPTY_PROFILE_TITLE, 'Bạn chưa có bài Writing nào');
    assert.ok(html.includes(`<p class="wd-empty__title">${WRITING_EMPTY_PROFILE_TITLE}</p>`));
    assert.ok(html.includes(`<p class="wd-empty__hint">${WRITING_EMPTY_PROFILE_HINT}</p>`));
    assert.doesNotMatch(html, /chưa được xếp lớp|sẽ mở khi/);
    assert.doesNotMatch(html, /href="\/login"/);
    assert.doesNotMatch(html, /Nhập mã kích hoạt/);
    assert.match(html, /href="\/home".*Về Hôm nay/);
    assert.match(html, /href="\/account".*Khoá học và lượt AI/);
  });
});
