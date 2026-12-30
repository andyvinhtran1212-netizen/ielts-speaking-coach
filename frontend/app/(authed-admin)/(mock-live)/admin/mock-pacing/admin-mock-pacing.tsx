'use client';

import { useEffect, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Header, AdminV2Page, AdminV2Section, Button, Notice, PageState, adminV2MessageOf, adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { gapBarHeight, normalizePacing } from '@/lib/admin-mock-live-model.mjs';
import { mockSittingStatusLabel } from '@/lib/admin-mock-tests-model.mjs';

import styles from './admin-mock-pacing.module.css';

type Timeline = { qNum: string; at: string; gapSeconds: number | null; isAnswered: boolean };
type QuestionSection = { kind: 'questions'; startedAt: string | null; endedAt: string | null; answered: number | null; total: number | null; timeline: Timeline[]; answersInFinalMinutes: number | null; idleTailSeconds: number | null; workedInPaperOrder: boolean | null; longGapCount: number };
type WritingSection = { kind: 'writing'; startedAt: string | null; endedAt: string | null; tasks: { task: string; wordCount: number | null; lastSavedAt: string | null }[] };
type Pacing = { sittingId: string; examId: string; studentName: string; examCode: string; status: string; sections: Record<string, QuestionSection | WritingSection>; writingLabels?: Record<string, string> | null };

const LABEL: Record<string, string> = { listening: 'Listening', reading: 'Reading', writing: 'Writing' };

function fmtTime(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

function mmss(value: number | null) {
  if (value == null) return '—';
  const seconds = Math.max(0, Math.round(value));
  return `${Math.floor(seconds / 60)}p${String(seconds % 60).padStart(2, '0')}s`;
}

function Kpi({ label, value, warning = false }: { label: string; value: string | number; warning?: boolean }) {
  return <div className={warning ? styles.warning : undefined}><span>{label}</span><strong>{value}</strong></div>;
}

function QuestionPacing({ section, data }: { section: string; data: QuestionSection }) {
  const cleared = data.timeline.filter((row) => !row.isAnswered).length;
  return (
    <AdminV2Section eyebrow="Dòng thời gian làm bài" title={LABEL[section]} aside={<span className={styles.time}>{fmtTime(data.startedAt)} → {fmtTime(data.endedAt)}</span>}>
      <div className={styles.kpis}>
        <Kpi label="Đã trả lời" value={`${data.answered ?? '—'}${data.total ? `/${data.total}` : ''}`} />
        <Kpi label="Theo thứ tự đề" value={data.workedInPaperOrder == null ? '—' : data.workedInPaperOrder ? 'Có' : 'Không'} />
        <Kpi label="Lần nghỉ dài" value={data.longGapCount} warning={data.longGapCount > 0} />
        <Kpi label="Đáp án 5 phút cuối" value={data.answersInFinalMinutes ?? '—'} warning={(data.answersInFinalMinutes || 0) > 5} />
        <Kpi label="Ngừng làm sớm" value={mmss(data.idleTailSeconds)} warning={(data.idleTailSeconds || 0) > 300} />
      </div>
      {data.timeline.length ? <>
        <div className={styles.strip} role="img" tabIndex={0} aria-label={`Dòng thời gian ${LABEL[section]} gồm ${data.timeline.length} lần lưu`}>
          {data.timeline.map((row, index) => (
            <div
              key={`${row.qNum}:${row.at}:${index}`}
              className={cx('mpn-bar', styles.bar, row.gapSeconds != null && row.gapSeconds >= 90 && styles.long, !row.isAnswered && `is-cleared ${styles.cleared}`)}
              style={{ height: `${gapBarHeight(row.gapSeconds)}px` }}
              title={`Câu ${row.qNum} — ${row.isAnswered ? 'lưu đáp án' : 'xóa ô'} lúc ${fmtTime(row.at)}, cách lần trước ${mmss(row.gapSeconds)}`}
            ><span>{row.qNum}</span></div>
          ))}
        </div>
        <p className={adminV2Styles.muted}>Mỗi cột là một lần lưu theo thứ tự về máy chủ. Cột cao hơn biểu thị khoảng cách tới lần lưu trước dài hơn; đỏ là từ 90 giây, gạch chéo là xóa ô{cleared ? ` (${cleared} lần)` : ''}.</p>
      </> : <p className={adminV2Styles.muted}>Không có lần lưu nào — dữ liệu không đủ để dựng nhịp làm bài.</p>}
    </AdminV2Section>
  );
}

function WritingPacing({ data, labels }: { data: WritingSection; labels?: Record<string, string> | null }) {
  const validLabels = labels && Object.keys(labels).length ? labels : null;
  const visibleTasks = validLabels
    ? data.tasks.filter((task) => task.task in validLabels || (task.wordCount != null && task.wordCount > 0) || Boolean(task.lastSavedAt))
    : data.tasks;
  return (
    <AdminV2Section eyebrow="Bản nháp tự lưu" title="Writing" aside={<span className={styles.time}>{fmtTime(data.startedAt)} → {fmtTime(data.endedAt)}</span>}>
      <div className={styles.kpis}>
        {visibleTasks.map((task) => {
          const label = validLabels?.[task.task] || (task.task === 'task1' ? 'Task 1' : 'Task 2');
          return <div key={task.task}><span>{label} · số từ</span><strong>{task.wordCount ?? '—'}</strong><small>Lưu cuối {fmtTime(task.lastSavedAt)}</small></div>;
        })}
      </div>
      <p className={adminV2Styles.muted}>Writing không có timestamp theo từng câu. Số từ và giờ lưu cuối đến từ bản nháp autosave trên máy chủ.</p>
    </AdminV2Section>
  );
}

export function AdminMockPacing({ sittingId }: { sittingId: string }) {
  const profile = useAdminProfile();
  const [data, setData] = useState<Pacing | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let dead = false;
    setData(null); setError('');
    if (!sittingId) {
      setError('Thiếu tham số sitting trong URL. Mở trang này từ một học viên trong phòng thi.');
      return () => { dead = true; };
    }
    (async () => {
      try {
        const normalized = normalizePacing(await window.api.get<unknown>(`/admin/mock-exams/sittings/${encodeURIComponent(sittingId)}/pacing`)) as Pacing | null;
        if (!normalized || normalized.sittingId !== sittingId) throw new Error('Dữ liệu nhịp làm bài sai contract hoặc không khớp lượt thi.');
        if (!dead) setData(normalized);
      } catch (caught) {
        if (!dead) setError(`Không tải được nhịp làm bài: ${adminV2MessageOf(caught)}`);
      }
    })();
    return () => { dead = true; };
  }, [attempt, profile.id, sittingId]);

  const roomHref = data ? `/admin/mock-live?exam_id=${encodeURIComponent(data.examId)}` : '/admin/mock-live';
  return (
    <AdminV2Page className="mpn-shell">
      <p className={styles.back}><a className={adminV2Styles.backLink} href={roomHref}>← Phòng thi trực tiếp</a></p>
      {!data && <AdminV2Header title="Nhịp làm bài" />}
      {error && <Notice kind="error" action={sittingId ? <Button size="sm" variant="secondary" onClick={() => setAttempt((now) => now + 1)}>Thử lại</Button> : undefined}>{error}</Notice>}
      {!data && !error && <PageState kind="loading" title="Đang dựng nhịp làm bài từ dữ liệu máy chủ…" />}
      {data && <>
        <AdminV2Header
          className="mpn-hero"
          eyebrow="Mock Test · Phục dựng nhịp làm bài"
          title={data.studentName}
          subtitle={<span className={styles.meta}><span className={adminV2Styles.code}>{data.examCode || data.examId}</span><span className={`mpn-pill ${adminV2Styles.pill}`}>{data.status ? mockSittingStatusLabel(data.status) : '—'}</span></span>}
          actions={<Button variant="secondary" href={roomHref}>Về đúng phòng thi</Button>}
        />
        <Notice live="none"><b>Cách đọc số liệu.</b> Timestamp là <b>lần sửa cuối cùng</b> của mỗi câu, không phải lịch sử mọi lần sửa. Khoảng cách giữa hai cột chỉ khoanh vùng thời gian từ lần lưu trước tới lần lưu sau, không phải thời gian suy nghĩ chính xác. Một câu cũ được sửa lại sẽ làm thứ tự thay đổi; không có timestamp cũng không chứng minh học viên không nỗ lực.</Notice>
        {['listening', 'reading', 'writing'].map((section) => {
          const value = data.sections[section];
          if (!value) return null;
          return value.kind === 'writing' ? <WritingPacing key={section} data={value} labels={data.writingLabels} /> : <QuestionPacing key={section} section={section} data={value} />;
        })}
      </>}
    </AdminV2Page>
  );
}
