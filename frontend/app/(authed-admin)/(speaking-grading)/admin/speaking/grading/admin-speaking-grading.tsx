'use client';

// Chấm bài › Speaking /admin/speaking/grading (item 432, ADMINIA-0074 G09-T38
// lát 1). Lists GET /admin/speaking/mock-queue: mock-exam Speaking waiting for
// a final band. Each row opens the existing mock review desk on that sitting;
// the dedicated Speaking grading screen (A–B player, four criteria, Ctrl Enter)
// is lát 2, so T38 and FR-060/FR-065 stay open.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  PageState,
  Select,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { getBrowserJson } from '@/lib/browser-api';
import { examOptions, normalizeMockQueue, queueRows, type MockQueue } from '@/lib/admin-speaking-queue-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';

import styles from './admin-speaking-grading.module.css';

type Load = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; queue: MockQueue };

export function AdminSpeakingGrading() {
  const profile = useAdminProfile();
  const canOpen = profile.role === 'admin';
  const [examId, setExamId] = useState('');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  // Filter choices come from the unfiltered queue, so picking an exam does not
  // shrink the list to that one exam.
  const [exams, setExams] = useState<{ id: string; title: string }[]>([]);
  const [attempt, setAttempt] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);

  const read = useCallback(async (exam: string) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoad({ kind: 'loading' });
    try {
      const query = exam ? new URLSearchParams({ exam_id: exam }) : undefined;
      const payload: unknown = await getBrowserJson('/admin/speaking/mock-queue', query, controller.signal);
      if (controller.signal.aborted) return;
      const queue = normalizeMockQueue(payload);
      if (!queue) { console.warn('[admin-speaking-grading] foreign shape'); setLoad({ kind: 'error', message: 'Hàng chờ trả về dữ liệu không đúng dạng.' }); return; }
      if (!exam) setExams(examOptions(queue.items));
      setLoad({ kind: 'ready', queue });
    } catch (caught) {
      if (controller.signal.aborted) return;
      console.warn('[admin-speaking-grading] load failed', caught);
      setLoad({ kind: 'error', message: learnerErrorMessage(caught) ?? 'Chưa tải được hàng chờ Speaking. Thử tải lại sau ít phút.' });
    }
  }, []);

  useEffect(() => { void read(examId); }, [read, examId, attempt]);
  useEffect(() => () => controllerRef.current?.abort(), []);

  const rows = useMemo(() => (load.kind === 'ready' ? queueRows(load.queue.items, { canOpen }) : []), [load, canOpen]);
  const choices = useMemo(() => (examId && !exams.some((e) => e.id === examId) ? [...exams, { id: examId, title: 'Kỳ thi đang lọc' }] : exams), [exams, examId]);

  return (
    <AdminV2Page>
      <AdminV2Header
        title="Speaking thi thử chờ chấm"
        subtitle="Màn chấm Speaking riêng đang làm; tạm thời chấm ở bàn duyệt thi thử."
      />

      <div className={styles.filterBar}>
        <Select
          className={styles.filterField}
          label="Kỳ thi"
          aria-label="Lọc theo kỳ thi"
          value={examId}
          onChange={(value) => setExamId(value)}
          options={[
            { value: '', label: 'Tất cả kỳ thi' },
            ...choices.map((exam) => ({ value: exam.id, label: exam.title })),
          ]}
        />
      </div>

      {load.kind === 'loading' ? (
        <PageState kind="loading" title="Đang tải hàng chờ…" />
      ) : null}
      {load.kind === 'error' ? (
        <Notice
          kind="error"
          action={<Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>Tải lại</Button>}
        >
          {load.message}
        </Notice>
      ) : null}
      {load.kind === 'ready' ? (
        <AdminV2Section id="sg-queue-heading" title="Hàng chờ Speaking thi thử">
          {load.queue.overdueHours == null ? (
            <Notice kind="info" live="none">
              Chưa đọc được ngưỡng quá hạn, nên không đánh dấu bài nào là quá hạn.
            </Notice>
          ) : null}
          {load.queue.dropped ? (
            <Notice kind="warning" live="none">
              {load.queue.dropped} dòng thiếu mã lượt thi hoặc kỳ thi đã bị bỏ qua; danh sách có thể chưa đủ.
            </Notice>
          ) : null}
          {rows.length ? (
            <div className={cx(adminV2Styles.tableWrap, styles.tableWrap)}>
              <table className={adminV2Styles.table} aria-label="Hàng chờ Speaking thi thử">
                <thead>
                  <tr>
                    <th scope="col">Học viên</th>
                    <th scope="col">Đề</th>
                    <th scope="col">Lớp</th>
                    <th scope="col">Nộp lúc</th>
                    <th scope="col">Đã chờ</th>
                    <th scope="col">Người nhận</th>
                    <th scope="col"><span className={styles.visuallyHidden}>Mở</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.key} data-sitting-id={row.key}>
                      <th scope="row">{row.name}</th>
                      <td>{row.exam}</td>
                      <td>{row.cohort}</td>
                      <td>{row.submitted}</td>
                      <td>{row.waited}{row.overdue ? <span className={styles.chipOverdue}>Quá hạn</span> : null}</td>
                      <td>{row.claimedBy}</td>
                      <td>
                        {row.href ? (
                          <a className={styles.actionLink} href={row.href} aria-label={`Mở bàn duyệt thi thử: ${row.name}`}>
                            Mở bàn duyệt thi thử
                          </a>
                        ) : (
                          <span className={styles.mutedText}>Chờ admin chấm</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <PageState kind="empty" title="Không có bài Speaking thi thử nào đang chờ" />
          )}
        </AdminV2Section>
      ) : null}
    </AdminV2Page>
  );
}
