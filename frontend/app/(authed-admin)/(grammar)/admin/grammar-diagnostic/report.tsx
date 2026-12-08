'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ApiGetJson } from '@/lib/openapi-contract';

type Report = ApiGetJson<'/admin/grammar-diagnostic/sessions/{session_id}/report'>;

const EDUCATOR_CALIBRATION_NOTE = 'Bài này giúp giáo viên xếp lớp, không phải điểm IELTS.';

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
      <a className="agdr-back" href="/admin/grammar">← Khu vực Grammar</a>
      <header className="agdr-hero">
        <div>
          <p>Chẩn đoán ngữ pháp · Góc nhìn giáo viên</p>
          <h1>Hồ sơ sẵn sàng ngữ pháp</h1>
          <span>{report.test_length} · {report.mode} · {report.module}</span>
        </div>
        <div className="agdr-count">
          <strong>{report.objective_items}</strong>
          <span>câu trắc nghiệm</span>
        </div>
      </header>
      <div className="agdr-warning">{calibrationNote}</div>
      <section aria-labelledby="agdr-priorities-heading">
        <h2 id="agdr-priorities-heading">Ưu tiên đã phát hiện</h2>
        {report.priorities.length ? (
          <div className="agdr-cards">
            {report.priorities.map((row) => (
              <article key={row.attribute_id}>
                <span>{row.attribute_id} · {row.state}</span>
                <h3>{row.title}</h3>
                <p>{row.observed_pattern}</p>
                <p><strong>Can thiệp:</strong> {row.next_action}</p>
                {row.route_id && <code>{row.route_id}</code>}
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
                  {row.attribute_id} · {row.state === 'CONFIRMED_STRENGTH' ? 'Đã xác nhận' : 'Tạm thời'}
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
                  <td>{value.state}</td>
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
