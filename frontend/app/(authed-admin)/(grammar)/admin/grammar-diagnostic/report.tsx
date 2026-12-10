'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Report = ApiGetJson<'/admin/grammar-diagnostic/sessions/{session_id}/report'>;

const EDUCATOR_CALIBRATION_NOTE = 'Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.';

const TEST_LENGTH_LABELS: Record<Report['test_length'], string> = {
  QUICK: 'Kiểm tra nhanh',
  FULL: 'Chẩn đoán đầy đủ',
};

const MODE_LABELS: Record<Report['mode'], string> = {
  ENTRY: 'Nền tảng phổ thông',
  REVIEW: 'Ôn tập ngữ pháp',
};

const MODULE_LABELS: Record<Report['module'], string> = {
  GENERAL: 'Tiếng Anh tổng quát',
  ACADEMIC: 'IELTS Academic',
};

const PRIORITY_STATE_LABELS: Record<string, string> = {
  CONFIRMED_REVIEW_NEED: 'Đã xác nhận',
  UNSTABLE: 'Có khả năng',
};

const STRENGTH_STATE_LABELS: Record<string, string> = {
  CONFIRMED_STRENGTH: 'Đã xác nhận',
  PROVISIONAL_STRENGTH: 'Tạm thời',
};

const EVIDENCE_STATE_LABELS: Record<string, string> = {
  CONFIRMED_REVIEW_NEED: 'Cần ôn (đã xác nhận)',
  UNSTABLE: 'Chưa ổn định',
  CONFIRMED_STRENGTH: 'Điểm mạnh (đã xác nhận)',
  PROVISIONAL_STRENGTH: 'Điểm mạnh (tạm thời)',
  INSUFFICIENT_EVIDENCE: 'Chưa đủ bằng chứng',
};

function labelOf(map: Record<string, string>, value: unknown, fallback: string): string {
  return typeof value === 'string' && Object.hasOwn(map, value) ? map[value] : fallback;
}

export function GrammarDiagnosticReport() {
  const session = useSearchParams()?.get('session') || '';
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!session) { setError('Thiếu mã phiên Grammar Diagnostic.'); return; }
    let active = true;
    void window.api.get<Report>(`/admin/grammar-diagnostic/sessions/${encodeURIComponent(session)}/report`)
      .then((value) => { if (active) setReport(value); })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { active = false; };
  }, [session]);
  if (error) return <main className="agdr-shell"><div className="agdr-empty" role="alert">{error}</div></main>;
  if (!report) return <main className="agdr-shell"><div className="agdr-empty">Đang tải báo cáo…</div></main>;
  const calibrationNote =
    report.calibration_note && !/\bband\b/i.test(report.calibration_note)
      ? report.calibration_note
      : EDUCATOR_CALIBRATION_NOTE;
  const strengths = report.strengths || [];
  return (
    <main className="agdr-shell">
      <a className="agdr-back" href="/admin/grammar">← Grammar workspace</a>
      <header className="agdr-hero">
        <div>
          <p>CHẨN ĐOÁN NGỮ PHÁP · BÁO CÁO GIÁO VIÊN</p>
          <h1>Hồ sơ sẵn sàng ngữ pháp</h1>
          <span>
            {labelOf(TEST_LENGTH_LABELS, report.test_length, 'Kiểm tra ngữ pháp')}
            {' · '}
            {labelOf(MODE_LABELS, report.mode, 'Theo lộ trình')}
            {' · '}
            {labelOf(MODULE_LABELS, report.module, 'Khác')}
          </span>
        </div>
        <div className="agdr-count">
          <strong>{report.objective_items}</strong>
          <span>câu objective</span>
        </div>
      </header>
      <div className="agdr-warning">{calibrationNote}</div>
      <section aria-labelledby="agdr-priorities-heading">
        <h2 id="agdr-priorities-heading">Ưu tiên đã phát hiện</h2>
        {report.priorities.length ? (
          <div className="agdr-cards">
            {report.priorities.map((row) => (
              <article key={row.attribute_id}>
                <span>{row.attribute_id} · {labelOf(PRIORITY_STATE_LABELS, row.state, 'Đang theo dõi')}</span>
                <h3>{row.title}</h3>
                <p>{row.observed_pattern}</p>
                <p><strong>Can thiệp:</strong> {row.next_action}</p>
              </article>
            ))}
          </div>
        ) : (
          <div className="agdr-note">Chưa phát hiện nhóm ưu tiên cần can thiệp.</div>
        )}
      </section>
      <section aria-labelledby="agdr-strengths-heading">
        <h2 id="agdr-strengths-heading">Điểm mạnh</h2>
        {strengths.length ? (
          <div className="agdr-cards agdr-strengths">
            {strengths.map((row) => (
              <article key={row.attribute_id}>
                <span>
                  {row.attribute_id} · {labelOf(STRENGTH_STATE_LABELS, row.state, 'Tạm thời')}
                </span>
                <h3>{row.title}</h3>
                <p>{row.independent_items} mẫu độc lập</p>
              </article>
            ))}
          </div>
        ) : (
          <div className="agdr-note">Chưa có vùng đủ bằng chứng để gọi là điểm mạnh.</div>
        )}
      </section>
      <section aria-labelledby="agdr-evidence-heading">
        <h2 id="agdr-evidence-heading">Bằng chứng theo 14 năng lực</h2>
        <div className="agdr-table-wrap" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Năng lực</th>
                <th>Trạng thái</th>
                <th>Mẫu độc lập</th>
                <th>Đúng</th>
                <th>Sai</th>
                <th>Loại do hỗ trợ</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(report.attribute_evidence).map(([attribute, value]) => (
                <tr key={attribute}>
                  <td><strong>{attribute}</strong></td>
                  <td>{labelOf(EVIDENCE_STATE_LABELS, value.state, 'Chưa xác định')}</td>
                  <td>{value.independent_items}</td>
                  <td>{value.correct}</td>
                  <td>{value.incorrect}</td>
                  <td>{value.assisted_evidence_excluded}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
