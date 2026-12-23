'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { useAuth } from '@/lib/auth/auth-provider';
import { GrammarLessonFeedback, GrammarText } from '@/components/grammar-lesson-feedback';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import styles from './grammar-lessons.module.css';

type Report = ApiGetJson<'/admin/grammar-lessons/attempts/{attempt_id}'>;

export function GrammarLessonReport() {
  const { status: authStatus, user } = useAuth();
  const attempt = useSearchParams()?.get('attempt') || '';
  const contextKey = user?.id ? `${user.id}:${attempt}` : '';
  const [loaded, setLoaded] = useState<{ key: string; value: Report } | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const report = loaded?.key === contextKey ? loaded.value : null;

  useEffect(() => {
    let active = true;
    setLoaded(null);
    setError('');
    if (authStatus !== 'signed-in' || !contextKey) return () => { active = false; };
    if (!attempt) {
      setError('Thiếu mã lượt làm Grammar.');
      return;
    }
    void (async () => {
      try {
        const value = await window.api.get<Report>(`/admin/grammar-lessons/attempts/${encodeURIComponent(attempt)}`);
        if (active) setLoaded({ key: contextKey, value });
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : String(caught));
      }
    })();
    return () => { active = false; };
  }, [attempt, authStatus, contextKey, reload]);

  if (authStatus === 'signed-out') {
    return (
      <AdminV2Page className={cx('agl-shell', styles.root)}>
        <PageState
          kind="locked"
          headingLevel={1}
          title="Đăng nhập để xem báo cáo Grammar."
          action={<a className={cx(adminV2Styles.actionLink, adminV2Styles.actionPrimary)} href="/login">Đăng nhập</a>}
        />
      </AdminV2Page>
    );
  }
  if (error) {
    return (
      <AdminV2Page className={cx('agl-shell', styles.root)}>
        <div role="alert">
          <PageState
            kind="error"
            headingLevel={1}
            title="Không tải được báo cáo"
            body={error}
            action={(
              <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>
                Thử lại
              </Button>
            )}
          />
        </div>
      </AdminV2Page>
    );
  }
  if (!report) {
    return (
      <AdminV2Page className={cx('agl-shell', styles.root)}>
        <PageState kind="loading" title="Đang tải báo cáo…" />
      </AdminV2Page>
    );
  }

  return (
    <AdminV2Page className={cx('agl-shell', styles.root)}>
      <AdminV2Header
        backHref="/admin/classes"
        backLabel="← Danh sách lớp"
        eyebrow="BÀI NGỮ PHÁP · BÁO CÁO GIÁO VIÊN"
        title={`${report.lesson_id} · ${report.assignment_title}`}
        subtitle={(
          <>
            <span>{report.focus}</span>
            <span className={styles.meta}>
              <span className={cx(adminV2Styles.pill, report.status === 'completed' && adminV2Styles.pillOk)}>
                {report.status === 'completed' ? 'Đã hoàn thành' : 'Đang làm'}
              </span>
              <span className={adminV2Styles.pill}>
                {report.correct_count}/{report.objective_count ?? report.question_count} câu
                {report.writing_count ? ' trắc nghiệm' : ''} đúng
              </span>
              {Boolean(report.writing_count) ? (
                <span className={cx(adminV2Styles.pill, adminV2Styles.pillWarn)}>
                  Đã lưu {report.writing_answered_count}/{report.writing_count} câu viết · Chưa chấm điểm
                </span>
              ) : null}
            </span>
          </>
        )}
      />

      <AdminV2Section id="agl-questions-heading" title="Chi tiết từng câu">
        <p className={styles.intro}>Những câu chưa làm chưa có đáp án của học viên.</p>
        <div className={styles.questions}>
          {report.questions.map((question, index) => (
            <article className={styles.question} key={question.id}>
              <h3 className={styles.questionTitle}>
                Câu {index + 1}{question.supplementary ? ' · Viết bổ sung' : ''}
              </h3>
              <GrammarText value={question.prompt} />
              {question.output_requirements ? (
                <>
                  <strong>Yêu cầu bài viết</strong>
                  <GrammarText value={question.output_requirements} />
                </>
              ) : null}
              {question.selected_index == null && question.answer_text == null ? (
                <p className={adminV2Styles.muted}>Chưa trả lời</p>
              ) : (
                <>
                  {question.selected_index != null ? (
                    <p><strong>Học viên chọn:</strong> {question.options[question.selected_index]}</p>
                  ) : null}
                  <GrammarLessonFeedback question={question} educator />
                </>
              )}
            </article>
          ))}
        </div>
      </AdminV2Section>
    </AdminV2Page>
  );
}
