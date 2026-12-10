import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  STUDENT_SEARCH_LIMIT,
  STUDENT_SEARCH_MAX_LENGTH,
  adminStudentsSearchPath,
  mergeSelectedStudentOption,
} from '../lib/admin-student-search.mjs';

describe('admin student search helpers (K-D52-S056)', () => {
  test('builds canonical /admin/students query paths with trimmed encoded search', () => {
    assert.equal(adminStudentsSearchPath(''), `/admin/students?limit=${STUDENT_SEARCH_LIMIT}`);
    assert.equal(adminStudentsSearchPath('   '), `/admin/students?limit=${STUDENT_SEARCH_LIMIT}`);
    assert.equal(
      adminStudentsSearchPath('  Nguyễn Minh Anh  '),
      `/admin/students?limit=${STUDENT_SEARCH_LIMIT}&search=${encodeURIComponent('Nguyễn Minh Anh')}`,
    );
    const overlong = 'a'.repeat(STUDENT_SEARCH_MAX_LENGTH + 25);
    assert.equal(
      adminStudentsSearchPath(overlong),
      `/admin/students?limit=${STUDENT_SEARCH_LIMIT}&search=${'a'.repeat(STUDENT_SEARCH_MAX_LENGTH)}`,
    );
    assert.equal(adminStudentsSearchPath('HV999', 50), '/admin/students?limit=50&search=HV999');
    assert.equal(adminStudentsSearchPath('HV999', 999), `/admin/students?limit=${STUDENT_SEARCH_LIMIT}&search=HV999`);
  });

  test('preserves the currently selected option once when search results narrow', () => {
    const selected = { id: 'st-205', name: 'Trần Bảo' };
    assert.deepEqual(
      mergeSelectedStudentOption([{ id: 'st-1', name: 'An' }], selected),
      [selected, { id: 'st-1', name: 'An' }],
    );
    assert.deepEqual(
      mergeSelectedStudentOption([{ id: 'st-205', name: 'Trần Bảo (mới)' }], selected),
      [{ id: 'st-205', name: 'Trần Bảo (mới)' }],
    );
    assert.deepEqual(mergeSelectedStudentOption([{ id: 'st-1', name: 'An' }], null), [{ id: 'st-1', name: 'An' }]);
  });
});
