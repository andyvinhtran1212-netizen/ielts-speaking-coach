'use client';

// MOCKORG-0086 FR-140 (G09-T32): "Kỳ thi" list. Reads GET /admin/mock-exams
// only; state, count and next step are what the API says.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AdminV2Header, AdminV2Page, Button, Notice, PageState, adminV2MessageOf, adminV2Styles } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  LIST_FILTERS,
  MODE_LABELS,
  audienceCopy,
  examHref,
  filterCounts,
  filterOrgExams,
  nextStepCopy,
  normalizeOrgExamList,
  skillLetters,
  stateLabel,
  whenCopy,
} from '@/lib/mock-exam-org-model.mjs';

import { DuplicateExamDialog } from './mock-exam-duplicate';
import styles from './mock-exam-org.module.css';

type OrgExam = import('@/lib/mock-exam-org-model.mjs').OrgExam;

export function MockExamList() {
  const [rows, setRows] = useState<OrgExam[] | null>(null);
  const [malformed, setMalformed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('all');
  // The rows as the API sent them: "Nhân bản" copies settings the list does not show.
  const [rawById, setRawById] = useState<Map<string, Record<string, unknown>>>(() => new Map());
  const [duplicating, setDuplicating] = useState<Record<string, unknown> | null>(null);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const mine = ++request.current;
    setError(null);
    try {
      const response = await window.api.get<unknown>('/admin/mock-exams');
      const list = normalizeOrgExamList(response);
      if (mine !== request.current) return;
      if (!list) throw new Error('Danh sách kỳ thi sai định dạng.');
      setRows(list.rows);
      setMalformed(list.malformed);
      const exams = (response as { exams: unknown[] }).exams;
      setRawById(new Map(exams.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string')
        .map((e) => [e.id as string, e])));
    } catch (caught) {
      if (mine === request.current) setError(adminV2MessageOf(caught));
    }
  }, []);

  const onCreated = useCallback(async (id: string) => {
    const title = typeof duplicating?.title === 'string' ? duplicating.title : '';
    setDuplicating(null);
    setCreated({ id, title });
    await load();
  }, [duplicating, load]);

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [load]);

  const counts = useMemo(() => filterCounts(rows || []), [rows]);
  const shown = useMemo(() => filterOrgExams(rows || [], filter), [rows, filter]);
  const unknown = (rows || []).some((row) => row.state === null);

  return (
    <AdminV2Page className={styles.v2}>
      <AdminV2Header
        title="Kỳ thi"
        subtitle="Thi thử cho một hay nhiều lớp và học viên lẻ, theo Phòng thi cùng giờ hoặc Làm trong khoảng thời gian."
        actions={(
          <>
            <Button variant="secondary" href="/admin/mock-exams#test-library">Kho đề</Button>
            <Button href="/admin/mock-tests/new">Tổ chức kỳ thi</Button>
          </>
        )}
      />

      {error && rows === null && (
        <PageState
          kind="error"
          title="Chưa tải được danh sách kỳ thi"
          body={`Kỳ thi đang diễn ra vẫn chạy bình thường; thử lại sau ít phút. (${error})`}
          action={<Button variant="secondary" onClick={() => void load()}>Thử lại</Button>}
        />
      )}
      {error && rows !== null && <Notice kind="error" title="Không làm mới được danh sách">Đang giữ danh sách cũ. {error}</Notice>}
      {created && (() => {
        const copy = rows?.find((row) => row.id === created.id);
        return (
          <Notice kind="success" title="Đã tạo bản sao ở Nháp">
            Bản sao của &quot;{created.title}&quot; chưa có đề và người thi. {copy ? <a href={examHref(copy)}>Tổ chức bản sao</a> : 'Bản sao sẽ hiện trong danh sách khi tải lại.'}
          </Notice>
        );
      })()}
      {rows === null && !error && <PageState kind="loading" title="Đang tải kỳ thi…" />}

      {rows !== null && rows.length === 0 && (
        <PageState
          kind="empty"
          title="Chưa có kỳ thi nào"
          body="Tổ chức kỳ thi: chọn kỹ năng và đề, thêm lớp hoặc học viên, rồi chọn Phòng thi cùng giờ hay Làm trong khoảng thời gian. Kỳ thi ở Nháp tới khi bạn lên lịch."
          action={<Button href="/admin/mock-tests/new">Tổ chức kỳ thi</Button>}
        />
      )}

      {rows !== null && rows.length > 0 && (
        <>
          {malformed > 0 && <Notice kind="warning">{malformed} kỳ thi sai định dạng đã bị bỏ khỏi danh sách; danh sách có thể chưa đủ.</Notice>}
          {unknown && <Notice kind="warning">Chưa đọc được trạng thái của một số kỳ thi đã kết thúc. Tải lại sau ít phút.</Notice>}
          <div className={styles.filters} role="group" aria-label="Lọc theo trạng thái">
            {LIST_FILTERS.map((f) => (
              <button key={f.id} type="button" className={styles.chip} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}<span>{counts[f.id]}</span>
              </button>
            ))}
          </div>
          {shown.length === 0 ? (
            <p className={styles.legend}>Không có kỳ thi nào ở trạng thái này.</p>
          ) : (
            <div className={cx(adminV2Styles.tableWrap, styles.tableBox)}><table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Kỳ thi</th>
                  <th scope="col">Người thi</th>
                  <th scope="col">Cách thi</th>
                  <th scope="col">Ngày giờ</th>
                  <th scope="col">Trạng thái</th>
                  <th scope="col" className={styles.hideNarrow}>Kỹ năng</th>
                  <th scope="col">Việc tiếp theo</th>
                  <th scope="col">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((exam) => (
                  <tr key={exam.id}>
                    <td><a href={examHref(exam)}>{exam.title}</a></td>
                    <td>{audienceCopy(exam)}</td>
                    <td>{MODE_LABELS[exam.mode as keyof typeof MODE_LABELS]}</td>
                    <td>{whenCopy(exam)}</td>
                    <td className={styles.state}>{stateLabel(exam.state)}</td>
                    <td className={styles.hideNarrow}><span aria-label={exam.skills.join(', ')}>{skillLetters(exam.skills)}</span></td>
                    <td>{nextStepCopy(exam)}</td>
                    <td className={styles.actionCell}>
                      {rawById.has(exam.id) && (
                        <Button size="sm" variant="secondary" aria-label={`Nhân bản ${exam.title}`} onClick={() => { setCreated(null); setDuplicating(rawById.get(exam.id) || null); }}>Nhân bản</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          {/* Closing re-reads the list: an unconfirmed create may have added a row. */}
          <DuplicateExamDialog source={duplicating} onClose={() => { setDuplicating(null); void load(); }} onCreated={onCreated} />
          <p className={styles.legend}>Kỹ năng: L Listening · R Reading · W Writing · S Speaking. Thi bù của một người nằm trong kỳ thi gốc, không thành kỳ thi riêng.</p>
        </>
      )}
    </AdminV2Page>
  );
}
