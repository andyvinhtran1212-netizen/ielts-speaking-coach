// ADMIN-SEARCH-FOLD-1 (#147 · D-472): shared Vietnamese accent-insensitive folding across 17 admin search filters.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { foldVietnamese } from '../lib/vi-fold.mjs';
import { selectCohorts, foldVietnamese as classesFold } from '../lib/admin-classes-model.mjs';
import { filterHelp, foldVietnamese as helpFold } from '../lib/help-search-model.mjs';
import { selectAssignments } from '../lib/admin-class-homework-model.mjs';
import { selectRoster } from '../lib/admin-class-detail-model.mjs';
import { filterInstructors } from '../lib/admin-instructors-model.mjs';
import { filterListeningAuditRows } from '../lib/admin-listening-audit-model.mjs';
import { legacyExamContentPage } from '../lib/admin-mock-exams-model.mjs';
import { filterMockTestsByQuery } from '../lib/admin-mock-tests-model.mjs';
import { topicMatches } from '../lib/admin-speaking-topics-model.mjs';
import { filterUsageRows } from '../lib/admin-usage-model.mjs';
import { selectCodes, selectUsers } from '../lib/admin-users-model.mjs';
import { assignmentMatches, filterAssignmentPrompts, filterAssignmentStudents } from '../lib/admin-writing-assignments-model.mjs';
import { cohortMatches } from '../lib/admin-writing-cohorts-model.mjs';
import { legacyWritingQueuePage } from '../lib/admin-writing-queue-model.mjs';

describe('foldVietnamese (#147)', () => {
  it('folds diacritics, đ/Đ, ơ/ư, NFC vs NFD, null/numbers, and collapses whitespace', () => {
    assert.equal(foldVietnamese('Nguyễn'), 'nguyen');
    assert.equal(foldVietnamese('Đặng'), 'dang');
    assert.equal(foldVietnamese('đường ở hư'), 'duong o hu');
    const nfc = 'Nguyễn Đặng Phương'.normalize('NFC');
    const nfd = 'Nguyễn Đặng Phương'.normalize('NFD');
    assert.equal(foldVietnamese(nfc), foldVietnamese(nfd));
    assert.equal(foldVietnamese(null), '');
    assert.equal(foldVietnamese(undefined), '');
    assert.equal(foldVietnamese(12345), '12345');
    assert.equal(foldVietnamese('  Học   PHÍ   '), 'hoc phi');
    assert.equal(classesFold, foldVietnamese);
    assert.equal(helpFold, foldVietnamese);
  });
});

describe('every modified admin model matches "nguyen" to "Nguyễn" (#147)', () => {
  it('admin-classes, help-search, homework, class-detail', () => {
    assert.equal(selectCohorts([{ id: '1', name: 'Lớp Cô Nguyễn', code_prefix: 'LN', is_active: true }], { search: 'nguyen' }).length, 1);
    assert.equal(filterHelp([{ items: [{ q: 'Học phí Nguyễn', a: 'Đáp án' }] }], 'nguyen').hits, 1);
    assert.equal(selectAssignments([{ id: '1', title: 'Bài Nguyễn', skill: 'reading', status: 'open', content_config: {} }], { search: 'nguyen' }).length, 1);
    assert.equal(selectRoster([{ name: 'Nguyễn Minh Anh', student_code: 'HV1', user_id: 'u1' }], { search: 'nguyen' }).length, 1);
  });

  it('instructors, listening-audit, mock-exams, mock-tests', () => {
    assert.equal(filterInstructors([{ displayName: 'Nguyễn Lan', email: 'a@b.c', instructorId: 'i1' }], 'nguyen').length, 1);
    const auditRow = { test: { testId: 'T1', title: 'Đề nghe Nguyễn', type: 'full' }, audit: { phase: 'loading' } };
    assert.equal(filterListeningAuditRows([auditRow], { search: 'nguyen' }).length, 1);
    const page = legacyExamContentPage({ items: [{ id: 'e1', code: 'M1', title: 'Đề Nguyễn', status: 'published', publish_ready: true, kind: 'reading', cohort_ids: ['c1'], mock_exams: [] }] }, new URLSearchParams('q=nguyen'));
    assert.equal(page.items.length, 1);
    assert.equal(filterMockTestsByQuery([{ id: '1', code: 'MK1', title: 'Thi thử Nguyễn' }], 'nguyen').length, 1);
  });

  it('speaking-topics, usage, users, codes', () => {
    assert.equal(topicMatches({ part: 1, title: 'Chủ đề Nguyễn', category: 'Đời sống' }, 1, 'nguyen'), true);
    assert.equal(filterUsageRows([{ name: 'Nguyễn An', email: 'an@x.y', userId: 'u1' }], 'nguyen').length, 1);
    assert.equal(selectUsers([{ id: '1', email: 'x@y.z', display_name: 'Nguyễn Bình', role: 'student', created_at: '' }], { search: 'nguyen' }, { field: 'created_at', order: 'desc' }).length, 1);
    assert.equal(selectCodes([{ id: '1', code: 'ĐẶNG-01', code_type: 'direct', is_active: true, is_revoked: false, cohort_id: 'c1', assigned_users: [{ email: 'a@b.c' }], created_at: '' }], { search: 'dang' }, { field: 'created_at', order: 'desc' }).length, 1);
  });

  it('writing-assignments (row/prompts/students) and writing-cohorts', () => {
    assert.equal(assignmentMatches({ name: 'Giao bài', promptTitle: 'Biểu đồ', studentName: 'Nguyễn Chi', studentCode: 'HV2' }, 'nguyen'), true);
    assert.equal(filterAssignmentPrompts([{ id: 'p1', title: 'Biểu đồ Nguyễn', taskType: 'task1_academic', courses: ['ielts'] }], '', 'nguyen').length, 1);
    assert.equal(filterAssignmentStudents([{ id: 's1', name: 'Nguyễn Dương', code: 'HV3' }], 'nguyen').length, 1);
    assert.equal(cohortMatches({ name: 'Lớp Nguyễn', description: 'Đầu vào', activeAssignments: 1 }, { q: 'nguyen' }), true);
  });

  it('writing-queue folds names/codes while preserving exact case-insensitive UUID match (including UPPERCASE)', () => {
    const uid = '11111111-2222-3333-4444-aaaaaaaaaaaa';
    const rows = [{ id: 'e1', student_id: uid, student_full_name: 'Nguyễn Em', student_code: 'HV-01', status: 'pending', created_at: '2026-12-01T00:00:00Z' }];
    assert.equal(legacyWritingQueuePage(rows, new URLSearchParams('q=nguyen')).items.length, 1);
    assert.equal(legacyWritingQueuePage(rows, new URLSearchParams(`q=${uid}`)).items.length, 1);
    assert.equal(legacyWritingQueuePage(rows, new URLSearchParams(`q=${uid.toUpperCase()}`)).items.length, 1);
    // UUID with altered internal whitespace must NOT match (needleRaw preserves exact spacing).
    assert.equal(legacyWritingQueuePage(rows, new URLSearchParams(`q=${encodeURIComponent('11111111-2222  3333-4444-aaaaaaaaaaaa')}`)).items.length, 0);
    // Partial UUID prefix must NOT match student_id either.
    assert.equal(legacyWritingQueuePage(rows, new URLSearchParams('q=11111111-2222')).items.length, 0);
  });
});
