import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildUnsubmittedReminder,
  isProgressHomeworkComplete,
  normalizeProgressPayload,
  reminderText,
} from '../lib/admin-class-detail-model.mjs';

const FIXED_DATE = new Date('2026-12-11T09:00:00Z');

describe('admin-class-detail-model reminderText', () => {
  test('formats header with class name, avoids double Lop prefix, and formats dd/mm', () => {
    const rows = [
      {
        student_id: 's1',
        name: 'An',
        student_code: 'HV01',
        activated: true,
        homework: { assigned: 4, submitted: 1, missing: 1 },
      },
    ];
    assert.equal(
      reminderText('IELTS Foundation', rows, FIXED_DATE),
      'Lớp IELTS Foundation — nhắc nộp bài (11/12)\n• An: 3 bài chưa nộp (1 quá hạn)',
    );
    assert.equal(
      reminderText('Lớp P8', rows, FIXED_DATE),
      'Lớp P8 — nhắc nộp bài (11/12)\n• An: 3 bài chưa nộp (1 quá hạn)',
    );
    assert.equal(
      reminderText(rows, { now: FIXED_DATE }),
      'Nhắc nộp bài (11/12)\n• An: 3 bài chưa nộp (1 quá hạn)',
    );
  });

  test('falls back name -> student_code -> (chưa có tên) for both raw and normalized rows', () => {
    const rawPayload = normalizeProgressPayload({
      degraded: [],
      students: [
        {
          student_id: 's1',
          name: '   ',
          student_code: '  HV09  ',
          activated: true,
          homework: { assigned: 2, submitted: 0, missing: 0 },
        },
        {
          student_id: 's2',
          name: null,
          student_code: '   ',
          activated: true,
          homework: { assigned: 3, submitted: 2, missing: 1 },
        },
      ],
    });
    const output = reminderText('IELTS 6.0', rawPayload.students, FIXED_DATE);
    assert.equal(
      output,
      'Lớp IELTS 6.0 — nhắc nộp bài (11/12)\n• HV09: 2 bài chưa nộp\n• (chưa có tên): 1 bài chưa nộp (1 quá hạn)',
    );
    assert.doesNotMatch(output.split('\n')[1], /quá hạn/);
  });

  test('omits overdue suffix when missing is 0 even if assigned > submitted', () => {
    const output = reminderText(
      'IELTS 7.0',
      [
        {
          student_id: 's1',
          name: 'Bình',
          activated: true,
          homework: { assigned: 3, submitted: 1, missing: 0 },
        },
      ],
      FIXED_DATE,
    );
    assert.equal(output, 'Lớp IELTS 7.0 — nhắc nộp bài (11/12)\n• Bình: 2 bài chưa nộp');
    assert.ok(!output.includes('quá hạn'));
  });

  test('excludes unactivated students, fully submitted students, null homework, and PII fields', () => {
    const rows = [
      {
        student_id: 'secret-uuid-1',
        name: 'Cúc',
        student_code: 'HV03',
        email: 'cuc@example.com',
        phone: '0909123456',
        activated: false,
        homework: { assigned: 5, submitted: 0, missing: 3 },
      },
      {
        student_id: 'secret-uuid-2',
        name: 'Dũng',
        student_code: 'HV04',
        email: 'dung@example.com',
        phone: '0912345678',
        activated: true,
        homework: { assigned: 3, submitted: 3, missing: 0 },
      },
      {
        student_id: 'secret-uuid-3',
        name: 'Em',
        student_code: 'HV05',
        activated: true,
        homework: null,
      },
      {
        student_id: 'secret-uuid-4',
        name: 'Giang',
        student_code: 'HV06',
        email: 'giang@example.com',
        phone: '0987654321',
        target_band: 7.5,
        activated: true,
        homework: { assigned: 4, submitted: 2, missing: 1, on_time_pct: 50 },
      },
    ];
    const result = buildUnsubmittedReminder('IELTS 6.5', rows, FIXED_DATE);
    assert.equal(result.count, 1);
    assert.equal(
      result.text,
      'Lớp IELTS 6.5 — nhắc nộp bài (11/12)\n• Giang: 2 bài chưa nộp (1 quá hạn)',
    );
    for (const forbidden of ['Cúc', 'Dũng', 'Em', 'HV06', 'secret-uuid', 'example.com', '0987654321', '7.5']) {
      assert.ok(!result.text.includes(forbidden), `unexpected token in reminder: ${forbidden}`);
    }
  });

  test('returns empty string when 0 eligible rows exist', () => {
    assert.equal(reminderText('IELTS 6.0', [], FIXED_DATE), '');
    assert.equal(
      reminderText('IELTS 6.0', [
        { student_id: 's1', name: 'An', activated: false, homework: { assigned: 2, submitted: 0, missing: 1 } },
        { student_id: 's2', name: 'Bình', activated: true, homework: { assigned: 2, submitted: 2, missing: 0 } },
        { student_id: 's3', name: 'Chi', activated: true, homework: null },
      ], FIXED_DATE),
      '',
    );
  });

  test('isProgressHomeworkComplete rejects errored, degraded, empty, or all-null homework payloads', () => {
    const completeRow = { student_id: 's1', homework: { assigned: 1, submitted: 0, missing: 1 } };
    assert.equal(isProgressHomeworkComplete({ degraded: [], students: [completeRow] }, null), true);
    assert.equal(isProgressHomeworkComplete({ degraded: ['skills'], students: [completeRow] }, null), true);
    assert.equal(isProgressHomeworkComplete(null, null), false);
    assert.equal(isProgressHomeworkComplete({ degraded: [], students: [completeRow] }, 'Mất kết nối'), false);
    assert.equal(isProgressHomeworkComplete({ degraded: ['homework'], students: [completeRow] }, null), false);
    assert.equal(isProgressHomeworkComplete({ degraded: ['homework_stale'], students: [completeRow] }, null), false);
    assert.equal(isProgressHomeworkComplete({ degraded: [], students: [] }, null), false);
    assert.equal(isProgressHomeworkComplete({ degraded: [], students: [{ student_id: 's1', homework: null }] }, null), false);
  });
});
