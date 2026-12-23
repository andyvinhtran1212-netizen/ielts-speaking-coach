'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';

import styles from './admin-class-question-summary.module.css';

const MIN_SUBMISSIONS_FOR_VERDICT = 3;

const QUESTION_TYPE_LABELS: Record<string, string> = {
  form_completion: 'Form completion',
  notes_completion: 'Notes completion',
  table_completion: 'Table completion',
  flow_chart_completion: 'Flow chart completion',
  sentence_completion: 'Sentence completion',
  summary_completion: 'Summary completion',
  short_answer: 'Short answer',
  mcq_3option: 'MCQ',
  mcq_single: 'MCQ',
  mcq_multi: 'MCQ multi',
  matching: 'Matching',
  plan_label: 'Map/Plan label',
  gap_fill: 'Gap fill',
  true_false_not_given: 'True/False/Not Given',
  yes_no_not_given: 'Yes/No/Not Given',
};

type QuestionSummaryItem = {
  q_num: number;
  question_type: string | null;
  wrong: number;
  answered: number;
  wrong_rate: number;
  expected: string;
  common_wrong: string[];
};

type QuestionSummaryPayload = {
  supported: boolean;
  submitted: number;
  partial: boolean;
  questions: QuestionSummaryItem[];
};

function formatQuestionType(raw: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const key = raw.trim();
  if (QUESTION_TYPE_LABELS[key]) return QUESTION_TYPE_LABELS[key];
  const spaced = key.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function normalizeSummary(raw: unknown): QuestionSummaryPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.supported !== 'boolean') return null;
  if (!r.supported) {
    return { supported: false, submitted: 0, partial: false, questions: [] };
  }
  const submitted = typeof r.submitted === 'number' && Number.isFinite(r.submitted) && r.submitted >= 0
    ? r.submitted
    : null;
  if (submitted === null || typeof r.partial !== 'boolean' || !Array.isArray(r.questions)) {
    return null;
  }
  const questions: QuestionSummaryItem[] = [];
  for (const item of r.questions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const q = item as Record<string, unknown>;
    if (
      typeof q.q_num !== 'number'
      || typeof q.wrong !== 'number'
      || typeof q.answered !== 'number'
      || typeof q.wrong_rate !== 'number'
      || typeof q.expected !== 'string'
      || !Array.isArray(q.common_wrong)
    ) {
      continue;
    }
    questions.push({
      q_num: q.q_num,
      question_type: typeof q.question_type === 'string' && q.question_type.trim() ? q.question_type.trim() : null,
      wrong: q.wrong,
      answered: q.answered,
      wrong_rate: q.wrong_rate,
      expected: q.expected,
      common_wrong: q.common_wrong.filter((v): v is string => typeof v === 'string' && v.length > 0),
    });
  }
  return { supported: true, submitted, partial: r.partial, questions };
}

function formatSummaryLine(item: QuestionSummaryItem): string {
  const parts: string[] = [`Câu ${item.q_num}`];
  const typeLabel = formatQuestionType(item.question_type);
  if (typeLabel) parts.push(typeLabel);
  parts.push(`${item.wrong}/${item.answered} sai`);
  if (item.common_wrong.length > 0) {
    parts.push(`hay viết: ${item.common_wrong.map((ans) => `'${ans}'`).join(', ')}`);
  }
  if (item.expected) {
    parts.push(`đáp án: ${item.expected}`);
  }
  return parts.join(' · ');
}

export function AdminClassQuestionSummary({
  cohortId,
  assignmentId,
  skill,
}: {
  cohortId: string;
  assignmentId: string;
  skill: string;
}) {
  const eligible = skill === 'listening' || skill === 'reading';
  const [data, setData] = useState<QuestionSummaryPayload | null>(null);
  const [loading, setLoading] = useState(eligible);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    if (!eligible) return;
    const reqId = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const path = `/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignmentId)}/question-summary`;
      const normalized = normalizeSummary(await window.api.get<unknown>(path));
      if (reqId !== seqRef.current) return;
      if (!normalized) throw new Error('Dữ liệu thống kê câu sai không đúng định dạng.');
      setData(normalized);
    } catch (caught) {
      if (reqId !== seqRef.current) return;
      setError(messageOf(caught));
    } finally {
      if (reqId === seqRef.current) setLoading(false);
    }
  }, [assignmentId, cohortId, eligible]);

  useEffect(() => {
    setData(null);
    if (!eligible) {
      setLoading(false);
      setError(null);
      return;
    }
    void load();
    return () => { seqRef.current += 1; };
  }, [eligible, load]);

  if (!eligible) return null;
  if (data && !data.supported) return null;

  const heading = data
    ? `Câu cả lớp sai nhiều nhất (${data.submitted} bài đã nộp)`
    : 'Câu cả lớp sai nhiều nhất';

  return (
    <details className={styles.box} aria-label="Thống kê câu cả lớp sai nhiều nhất">
      <summary className={styles.summary}>{heading}</summary>
      <div className={styles.body}>
        {loading && !data && <p className={styles.note} role="status">Đang tổng hợp câu sai…</p>}
        {error && (
          <div className={styles.error} role="alert">
            <span>Không đọc được thống kê câu sai: {error}</span>
            <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void load()}>
              Thử lại
            </button>
          </div>
        )}
        {data && data.submitted < MIN_SUBMISSIONS_FOR_VERDICT && (
          <p className={styles.note}>
            Chưa đủ bài để kết luận ({data.submitted} bài đã nộp, cần ít nhất {MIN_SUBMISSIONS_FOR_VERDICT} bài).
          </p>
        )}
        {data && data.submitted >= MIN_SUBMISSIONS_FOR_VERDICT && (
          <>
            {data.partial && (
              <p className={styles.note} role="note">
                Một phần dữ liệu không đủ số câu nên chưa được tính vào thống kê này.
              </p>
            )}
            {data.questions.length === 0 ? (
              <p className={styles.note}>Chưa ghi nhận câu sai nào trong các bài đã nộp.</p>
            ) : (
              <ul className={styles.list}>
                {data.questions.map((item) => (
                  <li key={item.q_num} className={styles.row}>
                    {formatSummaryLine(item)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </details>
  );
}
