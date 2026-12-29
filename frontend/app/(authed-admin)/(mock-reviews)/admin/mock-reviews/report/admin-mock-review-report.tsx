'use client';

import { useEffect, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Page, Button, Notice, PageState, adminV2MessageOf as messageOf, adminV2Styles } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { normalizeReviewDetail, reportSkills } from '@/lib/admin-mock-reviews-model.mjs';

import styles from './admin-mock-review-report.module.css';

type Detail = {
  review: { id: string; status: string; finalBands: Record<string, number>; retestFlags: Record<string, boolean>; examinerComment: string };
  sitting: { studentName: string };
  requiredSkills: string[];
  blankableReasons?: Record<string, string>;
};
const LABEL: Record<string, string> = { listening: 'Listening', reading: 'Reading', writing: 'Writing', speaking: 'Speaking' };
// Mục 1263 · D-1657: student-facing explanations on the printable slip (never copy the grader's "để trống" wording).
const BLANK_BAND_REASON: Record<string, string> = {
  short_paper: 'Đề ngắn, không quy đổi band.',
  below_table: 'Điểm thô không có trong bảng quy đổi band.',
  custom_writing: 'Kỳ này không tính band Writing.',
  incomplete_writing: 'Chưa đủ hai bài Writing đã chấm.',
};

export function AdminMockReviewReport({ reviewId, examId }: { reviewId: string; examId: string }) {
  const profile = useAdminProfile();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const accountRef = useRef(profile.id);
  accountRef.current = profile.id;

  useEffect(() => {
    let dead = false;
    const account = profile.id;
    setDetail(null); setError(''); setLoading(true);
    if (!reviewId.trim()) { setError('Thiếu mã hồ sơ duyệt; không thể xác định hồ sơ cần in.'); setLoading(false); return () => { dead = true; }; }
    (async () => {
      try {
        const normalized = normalizeReviewDetail(await window.api.get<unknown>(`/admin/mock-reviews/${encodeURIComponent(reviewId)}`)) as Detail | null;
        if (dead || accountRef.current !== account) return;
        if (!normalized || normalized.review.id !== reviewId) throw new Error('Dữ liệu hồ sơ không đúng định dạng hoặc không khớp mã hồ sơ.');
        setDetail(normalized);
      } catch (caught) {
        if (!dead && accountRef.current === account) setError(`Không tải được phiếu điểm: ${messageOf(caught)}`);
      } finally { if (!dead && accountRef.current === account) setLoading(false); }
    })();
    return () => { dead = true; };
  }, [profile.id, reviewId]);

  const back = examId ? `/admin/mock-reviews?mock_exam_id=${encodeURIComponent(examId)}` : '/admin/mock-tests?tab=review';
  const blocked = Boolean(detail && !['reviewed', 'released'].includes(detail.review.status));
  const retestSkills = detail ? Object.keys(LABEL).filter((skill) => detail.review.retestFlags[skill] === true) : [];
  const skills = reportSkills(detail) as string[];
  return <AdminV2Page className={cx('mrr-report-shell', styles.report)}>
    <div className="mrr-report-actions"><Button variant="secondary" href={back}>← Quay lại bàn duyệt</Button>{detail && !blocked && <Button onClick={() => window.print()}>In phiếu</Button>}</div>
    {loading && <PageState kind="loading" title="Đang tải phiếu báo điểm…" />}
    {error && <Notice kind="error">{error}</Notice>}
    {blocked && <Notice kind="warning">Chưa nhập band cuối — chưa thể tạo phiếu báo điểm.</Notice>}
    {detail && !blocked && <article className="mrr-report-card">
      <header><p className={adminV2Styles.eyebrow}>Aver Learning · Mock Test</p><h1>Phiếu báo điểm</h1><p>{detail.sitting.studentName}</p></header>
      {retestSkills.length > 0 && <aside className="mrr-report-retest" role="note"><span aria-hidden="true">↻</span><div><strong>Cần test lại: {retestSkills.map((skill) => LABEL[skill]).join(', ')}</strong><p>Kết quả trên phiếu vẫn là kết quả chính thức của lần mock test này.</p></div></aside>}
      <div className="mrr-report-grid">
        {skills.map((skill) => {
          const band = detail.review.finalBands[skill];
          const reason = band == null ? BLANK_BAND_REASON[detail.blankableReasons?.[skill] || ''] : undefined;
          return <div className="mrr-report-score" key={skill}><span>{LABEL[skill] || skill}</span><strong>{band == null ? '—' : band.toFixed(1)}</strong>{reason ? <small className="mrr-report-reason">{reason}</small> : null}</div>;
        })}
        {detail.review.finalBands.overall != null && <div className="mrr-report-score is-overall"><span>Overall</span><strong>{detail.review.finalBands.overall.toFixed(1)}</strong></div>}
      </div>
      {detail.review.examinerComment && <section className="mrr-report-comment"><h2>Nhận xét của giám khảo</h2><p>{detail.review.examinerComment}</p></section>}
      <footer>Điểm trên phiếu đọc trực tiếp từ hồ sơ đã chốt trên máy chủ.</footer>
    </article>}
  </AdminV2Page>;
}
