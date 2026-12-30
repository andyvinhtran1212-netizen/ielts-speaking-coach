'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ApiGetJson } from '@/lib/openapi-contract';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import styles from './grammar-diagnostic.module.css';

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
  PROVISIONAL_REVIEW_NEED: 'Có khả năng',
  UNSTABLE: 'Có khả năng',
};

const STRENGTH_STATE_LABELS: Record<string, string> = {
  CONFIRMED_STRENGTH: 'Đã xác nhận',
  PROVISIONAL_STRENGTH: 'Tạm thời',
};

const EVIDENCE_STATE_LABELS: Record<string, string> = {
  CONFIRMED_REVIEW_NEED: 'Cần ôn (đã xác nhận)',
  PROVISIONAL_REVIEW_NEED: 'Cần ôn (chưa đủ câu để xác nhận)',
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
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!session) {
      setError('Thiếu mã phiên Grammar Diagnostic.');
      return;
    }
    let active = true;
    setError('');
    setReport(null);
    void window.api.get<Report>(`/admin/grammar-diagnostic/sessions/${encodeURIComponent(session)}/report`)
      .then((value) => { if (active) setReport(value); })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { active = false; };
  }, [session, reload]);

  if (error) {
    return (
      <AdminV2Page className="agdr-shell">
        <div role="alert">
          <PageState
            kind="error"
            headingLevel={1}
            title="Không tải được báo cáo"
            body={error}
            action={session ? (
              <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>
                Thử lại
              </Button>
            ) : undefined}
          />
        </div>
      </AdminV2Page>
    );
  }
  if (!report) {
    return (
      <AdminV2Page className="agdr-shell">
        <PageState kind="loading" title="Đang tải báo cáo…" />
      </AdminV2Page>
    );
  }

  const calibrationNote =
    report.calibration_note && !/\bband\b/i.test(report.calibration_note)
      ? report.calibration_note
      : EDUCATOR_CALIBRATION_NOTE;
  const strengths = report.strengths || [];

  return (
    <AdminV2Page className="agdr-shell">
      <AdminV2Header
        backHref="/admin/grammar"
        backLabel="← Khu vực Grammar"
        eyebrow="CHẨN ĐOÁN NGỮ PHÁP · BÁO CÁO GIÁO VIÊN"
        title="Hồ sơ sẵn sàng ngữ pháp"
        subtitle={(
          <span className={styles.meta}>
            {labelOf(TEST_LENGTH_LABELS, report.test_length, 'Kiểm tra ngữ pháp')}
            {' · '}
            {labelOf(MODE_LABELS, report.mode, 'Theo lộ trình')}
            {' · '}
            {labelOf(MODULE_LABELS, report.module, 'Khác')}
          </span>
        )}
        actions={(
          <div className={styles.countCard}>
            <strong className={styles.countValue}>{report.objective_items}</strong>
            <span className={styles.countLabel}>câu trắc nghiệm</span>
          </div>
        )}
      />

      <Notice kind="info" live="none">{calibrationNote}</Notice>

      <AdminV2Section id="agdr-priorities-heading" title="Ưu tiên đã phát hiện">
        {report.priorities.length ? (
          <div className={styles.cards}>
            {report.priorities.map((row) => (
              <article key={row.attribute_id} className={styles.card}>
                <span className={styles.cardTag}>
                  {row.attribute_id} · {labelOf(PRIORITY_STATE_LABELS, row.state, 'Đang theo dõi')}
                </span>
                <h3 className={styles.cardTitle}>{row.title}</h3>
                <p>{row.observed_pattern}</p>
                <p><strong>Can thiệp:</strong> {row.next_action}</p>
              </article>
            ))}
          </div>
        ) : (
          <div className={styles.note}>Chưa phát hiện nhóm ưu tiên cần can thiệp.</div>
        )}
      </AdminV2Section>

      <AdminV2Section id="agdr-strengths-heading" title="Điểm mạnh">
        {strengths.length ? (
          <div className={styles.cards}>
            {strengths.map((row) => (
              <article key={row.attribute_id} className={cx(styles.card, styles.cardStrength)}>
                <span className={styles.cardTag}>
                  {row.attribute_id} · {labelOf(STRENGTH_STATE_LABELS, row.state, 'Tạm thời')}
                </span>
                <h3 className={styles.cardTitle}>{row.title}</h3>
                <p>{row.independent_items} mẫu độc lập</p>
              </article>
            ))}
          </div>
        ) : (
          <div className={styles.note}>Chưa có vùng đủ bằng chứng để gọi là điểm mạnh.</div>
        )}
      </AdminV2Section>

      <AdminV2Section id="agdr-evidence-heading" title="Bằng chứng theo 14 năng lực">
        <div className={adminV2Styles.tableWrap} tabIndex={0}>
          <table className={adminV2Styles.table}>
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
      </AdminV2Section>
    </AdminV2Page>
  );
}
