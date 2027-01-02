'use client';

// Thẻ "Chương trình" trên /admin/courses/[id] (COURSELESSON-0064 FR-048 / mục 1449).
// No optimistic state mutations: every write is followed by a fresh server read.
// Unknown write outcomes lock all controls until a fresh server read succeeds.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import {
  AdminV2Dialog,
  AdminV2StatusBanner,
  Button,
  Notice,
  PageState,
  type AdminV2Banner,
} from '@/components/admin/v2';
import {
  bulkPublishAdminCourseLessons,
  getAdminCourseSellCheck,
  importAdminCourseLessons,
  listAdminCourseLessons,
  patchAdminCourseLesson,
  type AdminCourseLesson,
  type CourseLessonImportResponse,
  type SellCheckIssue,
  type SellCheckResponse,
} from '@/lib/admin-course-lessons-api';
import {
  adminLessonPreviewHref,
  apiErrorCodeOf,
  formatCurriculumSummary,
  groupLessonsByStage,
  isDefinitiveLessonWriteRefusal,
  lessonKindLabel,
  type LessonStageGroup,
} from '@/lib/admin-course-lessons-model';
import type { AdminCourseProduct } from '@/lib/admin-course-products-api';
import { stageHeading } from '@/lib/course-label.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';

import styles from './admin-course-curriculum.module.css';

type PendingAction =
  | { kind: 'publish_stage'; stage: LessonStageGroup; targets: AdminCourseLesson[]; totalDrafts: number }
  | { kind: 'publish_one'; lesson: AdminCourseLesson }
  | { kind: 'unpublish_one'; lesson: AdminCourseLesson; isLastOpenOnline: boolean }
  | { kind: 'toggle_preview'; lesson: AdminCourseLesson; nextPreview: boolean };

function messageOf(caught: unknown, fallback: string) {
  return learnerErrorMessage(caught, fallback) ?? fallback;
}

const STAGE_PUBLISH_BATCH_LIMIT = 200;
const SAVED_RELOAD_FAILED_TEXT = 'Đã lưu, nhưng chưa tải lại được.';
const UNKNOWN_WRITE_TEXT = 'Chưa rõ đã lưu chưa. Đang đọc lại trạng thái từ máy chủ trước khi cho thao tác tiếp.';
const UNKNOWN_WRITE_RETRY_TEXT = 'Chưa rõ đã lưu chưa. Bấm Tải lại để kiểm tra trạng thái trên máy chủ trước khi thao tác tiếp.';
const SELL_CHECK_FAILED_TEXT = 'Chưa kiểm được điều kiện mở bán. Vui lòng thử lại.';

export function AdminCourseCurriculum({ product }: { product: AdminCourseProduct }) {
  const courseId = product.course_id;
  const productId = product.id;
  const dialogId = useId();

  const [lessons, setLessons] = useState<AdminCourseLesson[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sellCheck, setSellCheck] = useState<SellCheckResponse | null>(null);
  const [sellCheckError, setSellCheckError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [unknownWrite, setUnknownWrite] = useState(false);
  const [banner, setBanner] = useState<AdminV2Banner | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPlan, setImportPlan] = useState<CourseLessonImportResponse | null>(null);
  const [importAck, setImportAck] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const reloadSeqRef = useRef(0);
  const sellCheckSeqRef = useRef(0);

  const reloadAll = useCallback(async (): Promise<{ lessonsOk: boolean; sellCheckOk: boolean; stale?: boolean }> => {
    const seq = ++reloadSeqRef.current;
    const scSeq = ++sellCheckSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setSellCheckError(null);
    const [lessonsRes, sellCheckRes] = await Promise.allSettled([
      listAdminCourseLessons(courseId),
      getAdminCourseSellCheck(courseId),
    ]);
    if (seq !== reloadSeqRef.current) {
      return { lessonsOk: false, sellCheckOk: false, stale: true };
    }
    let lessonsOk = false;
    let sellCheckOk = false;
    if (lessonsRes.status === 'fulfilled') {
      setLessons(lessonsRes.value.lessons ?? []);
      setUnknownWrite(false);
      lessonsOk = true;
    } else {
      console.warn('[admin-course-curriculum] lessons read failed', lessonsRes.reason);
      setLoadError(messageOf(lessonsRes.reason, 'Chưa tải được danh sách bài học.'));
    }
    if (scSeq === sellCheckSeqRef.current) {
      if (sellCheckRes.status === 'fulfilled') {
        setSellCheck(sellCheckRes.value);
        sellCheckOk = true;
      } else {
        console.warn('[admin-course-curriculum] sell-check read failed', sellCheckRes.reason);
        setSellCheck(null);
        setSellCheckError(SELL_CHECK_FAILED_TEXT);
      }
    }
    setLoading(false);
    return { lessonsOk, sellCheckOk };
  }, [courseId]);

  const handleManualReload = useCallback(async () => {
    const wasUnknown = unknownWrite;
    const { lessonsOk, stale } = await reloadAll();
    if (stale) return;
    if (lessonsOk) {
      setBanner(wasUnknown ? { kind: 'info', text: 'Đã tải lại trạng thái mới nhất từ máy chủ.' } : null);
    }
  }, [reloadAll, unknownWrite]);

  const reloadSellCheckOnly = useCallback(async () => {
    const scSeq = ++sellCheckSeqRef.current;
    setSellCheckError(null);
    try {
      const fresh = await getAdminCourseSellCheck(courseId);
      if (scSeq !== sellCheckSeqRef.current) return;
      setSellCheck(fresh);
    } catch (caught) {
      if (scSeq !== sellCheckSeqRef.current) return;
      console.warn('[admin-course-curriculum] sell-check retry failed', caught);
      setSellCheck(null);
      setSellCheckError(SELL_CHECK_FAILED_TEXT);
    }
  }, [courseId]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  const stages = useMemo(() => groupLessonsByStage(lessons ?? []), [lessons]);
  const publishedCount = useMemo(
    () => (lessons ?? []).filter((l) => l.is_published).length,
    [lessons],
  );
  const summaryLine = useMemo(() => formatCurriculumSummary(lessons ?? []), [lessons]);
  const controlsLocked = busy || loading || unknownWrite || Boolean(loadError);

  const jumpToLesson = (lessonId: string) => {
    setHighlightedId(lessonId);
    const el = document.getElementById(`lesson-${lessonId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const focusTarget = el?.querySelector('button:not(:disabled), input:not(:disabled), a[href]') as HTMLElement | null;
    if (focusTarget) {
      focusTarget.focus();
    } else {
      el?.focus();
    }
  };

  const openPublishStage = (stage: LessonStageGroup) => {
    const allDrafts = stage.lessons.filter((l) => !l.is_published);
    if (!allDrafts.length) return;
    const targets = allDrafts.slice(0, STAGE_PUBLISH_BATCH_LIMIT);
    setConfirmError(null);
    setPending({ kind: 'publish_stage', stage, targets, totalDrafts: allDrafts.length });
  };

  const openTogglePublish = (lesson: AdminCourseLesson) => {
    setConfirmError(null);
    if (!lesson.is_published) {
      setPending({ kind: 'publish_one', lesson });
      return;
    }
    const isLastOpenOnline = !product.archived_at
      && product.kind === 'online'
      && product.status === 'open'
      && publishedCount === 1;
    setPending({ kind: 'unpublish_one', lesson, isLastOpenOnline });
  };

  const openTogglePreview = (lesson: AdminCourseLesson, nextPreview: boolean) => {
    if (!lesson.is_published) return;
    setConfirmError(null);
    setPending({ kind: 'toggle_preview', lesson, nextPreview });
  };

  const executePending = async () => {
    if (!pending || busy || unknownWrite || loadError) return;
    setBusy(true);
    setConfirmError(null);
    setBanner(null);

    try {
      let successText = 'Đã cập nhật bài học.';
      if (pending.kind === 'publish_stage') {
        await bulkPublishAdminCourseLessons(courseId, {
          is_published: true,
          items: pending.targets.map((l) => ({
            lesson_id: l.id,
            expected_is_published: l.is_published,
            expected_is_preview: l.is_preview,
          })),
        });
        successText = pending.totalDrafts > pending.targets.length
          ? `Đã xuất bản ${pending.targets.length} trên ${pending.totalDrafts} bài trong chương ${pending.stage.stage_no}.`
          : `Đã xuất bản ${pending.targets.length} bài trong chương ${pending.stage.stage_no}.`;
      } else if (pending.kind === 'publish_one') {
        await bulkPublishAdminCourseLessons(courseId, {
          is_published: true,
          items: [{
            lesson_id: pending.lesson.id,
            expected_is_published: pending.lesson.is_published,
            expected_is_preview: pending.lesson.is_preview,
          }],
        });
        successText = `Đã xuất bản bài "${pending.lesson.title}".`;
      } else if (pending.kind === 'unpublish_one') {
        await bulkPublishAdminCourseLessons(courseId, {
          is_published: false,
          items: [{
            lesson_id: pending.lesson.id,
            expected_is_published: pending.lesson.is_published,
            expected_is_preview: pending.lesson.is_preview,
          }],
        });
        successText = `Đã gỡ xuất bản bài "${pending.lesson.title}".`;
      } else {
        await patchAdminCourseLesson(pending.lesson.id, { is_preview: pending.nextPreview });
        successText = pending.nextPreview
          ? `Đã bật bài học thử cho "${pending.lesson.title}".`
          : `Đã tắt bài học thử cho "${pending.lesson.title}".`;
      }

      setPending(null);
      const { lessonsOk } = await reloadAll();
      if (!lessonsOk) {
        setBanner({ kind: 'warning', text: SAVED_RELOAD_FAILED_TEXT });
      } else {
        setBanner({ kind: 'success', text: successText });
      }
    } catch (caught) {
      const code = apiErrorCodeOf(caught);
      const status = (caught as { status?: unknown })?.status;
      if (isDefinitiveLessonWriteRefusal(caught)) {
        const msg = messageOf(caught, 'Chưa cập nhật được bài học.');
        if (status === 409 || code === 'lesson_changed' || code === 'lesson_not_in_course' || code === 'preview_requires_published') {
          setPending(null);
          setBanner({ kind: 'error', text: msg });
          const { lessonsOk } = await reloadAll();
          if (!lessonsOk) {
            setBanner({ kind: 'error', text: `${msg} Chưa tải lại được danh sách mới nhất.` });
          }
        } else {
          setConfirmError(msg);
        }
        return;
      }

      console.warn('[admin-course-curriculum] write outcome unknown', caught);
      setPending(null);
      setUnknownWrite(true);
      setBanner({ kind: 'error', text: UNKNOWN_WRITE_TEXT });
      const { lessonsOk } = await reloadAll();
      if (lessonsOk) {
        setBanner({
          kind: 'warning',
          text: 'Chưa rõ đã lưu chưa lúc gửi yêu cầu. Đã đọc lại trạng thái mới nhất từ máy chủ; kiểm tra trước khi thao tác tiếp.',
        });
      } else {
        setBanner({ kind: 'error', text: UNKNOWN_WRITE_RETRY_TEXT });
      }
    } finally {
      setBusy(false);
    }
  };

  const openImportDialog = () => {
    setImportFile(null);
    setImportPlan(null);
    setImportAck(false);
    setImportError(null);
    setImportOpen(true);
  };

  const closeImportDialog = () => {
    if (importBusy) return;
    setImportOpen(false);
  };

  const onSelectImportFile = (file: File | null) => {
    setImportFile(file);
    setImportPlan(null);
    setImportAck(false);
    setImportError(null);
  };

  const runImportCheck = async () => {
    if (!importFile || importBusy) return;
    setImportBusy(true);
    setImportError(null);
    setImportAck(false);
    try {
      const plan = await importAdminCourseLessons(courseId, importFile);
      setImportPlan(plan);
    } catch (caught) {
      setImportPlan(null);
      setImportError(messageOf(caught, 'Chưa kiểm được tệp nạp.'));
    } finally {
      setImportBusy(false);
    }
  };

  const runImportCommit = async () => {
    if (!importFile || !importPlan?.plan_hash || importBusy) return;
    const writeCount = importPlan.insert_count + importPlan.update_count;
    if (writeCount <= 0 || importPlan.problems.length > 0) return;
    if (importPlan.published_updates.length > 0 && !importAck) return;

    setImportBusy(true);
    setImportError(null);
    try {
      const result = await importAdminCourseLessons(courseId, importFile, importPlan.plan_hash);
      setImportOpen(false);
      setImportPlan(null);
      setImportFile(null);
      setImportAck(false);
      const { lessonsOk } = await reloadAll();
      if (lessonsOk) {
        setBanner({
          kind: 'success',
          text: `Đã nạp bài học: thêm ${result.insert_count}, sửa ${result.update_count}, không đổi ${result.unchanged_count}.`,
        });
      } else {
        setUnknownWrite(true);
        setBanner({ kind: 'warning', text: UNKNOWN_WRITE_RETRY_TEXT });
      }
    } catch (caught) {
      const status = (caught as { status?: unknown })?.status;
      const msg = messageOf(caught, 'Chưa ghi được bài học.');
      if (isDefinitiveLessonWriteRefusal(caught)) {
        if (status === 409) {
          setImportPlan((cur) => (cur ? { ...cur, plan_hash: null } : null));
          setImportAck(false);
        }
        setImportError(msg);
      } else {
        console.warn('[admin-course-curriculum] import commit outcome unknown', caught);
        setImportOpen(false);
        setImportPlan((cur) => (cur ? { ...cur, plan_hash: null } : null));
        setImportAck(false);
        setUnknownWrite(true);
        setBanner({ kind: 'error', text: UNKNOWN_WRITE_TEXT });
        const { lessonsOk } = await reloadAll();
        if (lessonsOk) {
          setBanner({
            kind: 'warning',
            text: 'Chưa rõ đã lưu chưa lúc nạp tệp. Đã đọc lại trạng thái mới nhất từ máy chủ; kiểm tra trước khi thao tác tiếp.',
          });
        } else {
          setBanner({ kind: 'error', text: UNKNOWN_WRITE_RETRY_TEXT });
        }
      }
    } finally {
      setImportBusy(false);
    }
  };

  const importWriteCount = importPlan ? importPlan.insert_count + importPlan.update_count : 0;
  const canCommitImport = Boolean(
    importPlan
    && importPlan.plan_hash
    && importPlan.problems.length === 0
    && importWriteCount > 0
    && (importPlan.published_updates.length === 0 || importAck)
    && !importBusy
    && !unknownWrite,
  );

  const renderIssue = (issue: SellCheckIssue, idx: number) => {
    const codePrefix = issue.lesson_code && !issue.message.includes(issue.lesson_code)
      ? `${issue.lesson_code}: `
      : '';
    return (
      <li key={`${issue.code}-${issue.lesson_id ?? 'course'}-${idx}`} className={styles.issueItem}>
        {issue.lesson_id ? (
          <button
            type="button"
            className={styles.issueJump}
            onClick={() => jumpToLesson(issue.lesson_id as string)}
          >
            {codePrefix}{issue.message}
          </button>
        ) : (
          <span>{issue.message}</span>
        )}
      </li>
    );
  };

  if (loading && lessons === null) {
    return <PageState kind="loading" title="Đang tải chương trình…" />;
  }

  if (loadError && lessons === null) {
    return (
      <Notice kind="error" action={<Button variant="secondary" onClick={() => void reloadAll()}>Tải lại</Button>}>
        Chưa tải được chương trình: {loadError}
      </Notice>
    );
  }

  const allLessons = lessons ?? [];

  return (
    <div className={styles.root}>
      <AdminV2StatusBanner
        banner={banner}
        action={unknownWrite ? (
          <Button variant="secondary" disabled={busy || loading} onClick={() => void handleManualReload()}>Tải lại</Button>
        ) : undefined}
      />

      <section className={styles.sellCheck} aria-labelledby="sell-check-heading">
        <div className={styles.sellCheckHeader}>
          <h2 id="sell-check-heading" className={styles.sellCheckTitle}>Kiểm trước khi mở bán</h2>
          <Button variant="secondary" disabled={busy || loading} onClick={() => void handleManualReload()}>
            Tải lại
          </Button>
        </div>

        {sellCheckError ? (
          <Notice
            kind="error"
            action={<Button variant="secondary" disabled={busy || loading} onClick={() => void reloadSellCheckOnly()}>Kiểm tra lại</Button>}
          >
            {sellCheckError}
          </Notice>
        ) : sellCheck ? (
          sellCheck.can_sell && sellCheck.blockers.length === 0 && sellCheck.warnings.length === 0 ? (
            <Notice kind="success" live="none">Đã kiểm xong: chưa thấy vấn đề nào cần lưu ý.</Notice>
          ) : (
            <>
              {sellCheck.blockers.length > 0 ? (
                <div className={styles.issueGroup}>
                  <h3 className={styles.issueGroupTitle}>Chặn mở bán</h3>
                  <ul className={styles.issueList}>
                    {sellCheck.blockers.map(renderIssue)}
                  </ul>
                </div>
              ) : null}
              {sellCheck.warnings.length > 0 ? (
                <div className={styles.issueGroup}>
                  <h3 className={styles.issueGroupTitle}>Nên xem</h3>
                  <ul className={styles.issueList}>
                    {sellCheck.warnings.map(renderIssue)}
                  </ul>
                </div>
              ) : null}
            </>
          )
        ) : (
          <p className={styles.lessonCode}>Đang kiểm trước khi mở bán…</p>
        )}
      </section>

      <div className={styles.summaryRow}>
        <p className={styles.summaryText}>{summaryLine}</p>
        <Button variant="secondary" disabled={controlsLocked || importBusy} onClick={openImportDialog}>
          Nạp tệp .zip
        </Button>
      </div>

      {loadError ? (
        <Notice
          kind="error"
          action={<Button variant="secondary" disabled={busy || loading} onClick={() => void handleManualReload()}>Tải lại</Button>}
        >
          Chưa tải lại được danh sách bài học: {loadError}
        </Notice>
      ) : null}

      {allLessons.length === 0 ? (
        <Notice
          kind="info"
          live="none"
          action={(
            <Button variant="secondary" disabled={controlsLocked || importBusy} onClick={openImportDialog}>
              Nạp bài học
            </Button>
          )}
        >
          Khoá chưa có bài học nào.
        </Notice>
      ) : (
        stages.map((stage) => {
          const unpublishedCount = stage.lessons.filter((l) => !l.is_published).length;
          return (
            <section key={stage.stage_no} className={styles.stageCard} aria-label={stageHeading(stage.stage_no, stage.stage_title)}>
              <div className={styles.stageHeader}>
                <h2 className={styles.stageTitle}>{stageHeading(stage.stage_no, stage.stage_title)}</h2>
                <Button
                  variant="secondary"
                  disabled={controlsLocked || unpublishedCount === 0}
                  onClick={() => openPublishStage(stage)}
                >
                  Xuất bản cả chương
                </Button>
              </div>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Số</th>
                      <th scope="col">Tên bài</th>
                      <th scope="col">Loại</th>
                      <th scope="col">Trạng thái</th>
                      <th scope="col">Bài học thử</th>
                      <th scope="col">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stage.lessons.map((lesson) => (
                      <tr
                        key={lesson.id}
                        id={`lesson-${lesson.id}`}
                        tabIndex={-1}
                        className={highlightedId === lesson.id ? styles.highlighted : undefined}
                      >
                        <td data-label="Số" className={styles.num}>{lesson.lesson_no}</td>
                        <td data-label="Tên bài">
                          <span className={styles.lessonTitle}>{lesson.title}</span>
                          <span className={styles.lessonCode}>{lesson.lesson_code}</span>
                        </td>
                        <td data-label="Loại">{lessonKindLabel(lesson)}</td>
                        <td data-label="Trạng thái">
                          <span className={`${styles.statusPill} ${lesson.is_published ? styles.statusPublished : styles.statusDraft}`}>
                            {lesson.is_published ? 'Đã xuất bản' : 'Bản nháp'}
                          </span>
                        </td>
                        <td data-label="Bài học thử">
                          <label className={styles.previewToggle}>
                            <input
                              type="checkbox"
                              checked={lesson.is_preview}
                              disabled={!lesson.is_published || controlsLocked}
                              aria-label={`Bài học thử: ${lesson.title}`}
                              onChange={(e) => openTogglePreview(lesson, e.target.checked)}
                            />
                            <span>{lesson.is_preview ? 'Đang mở thử' : 'Tắt'}</span>
                          </label>
                        </td>
                        <td data-label="Thao tác">
                          <div className={styles.rowActions}>
                            <Button
                              variant="secondary"
                              disabled={controlsLocked}
                              onClick={() => openTogglePublish(lesson)}
                            >
                              {lesson.is_published ? 'Gỡ xuất bản' : 'Xuất bản'}
                            </Button>
                            <Button
                              variant="text"
                              href={adminLessonPreviewHref(productId, lesson.id)}
                            >
                              Xem trước
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })
      )}

      <AdminV2Dialog
        open={Boolean(pending)}
        size="md"
        busy={busy}
        title={
          pending?.kind === 'publish_stage'
            ? (pending.totalDrafts > pending.targets.length
              ? `Xuất bản ${pending.targets.length} trên ${pending.totalDrafts} bài trong chương?`
              : `Xuất bản ${pending.targets.length} bài trong chương?`)
            : pending?.kind === 'publish_one'
              ? 'Xuất bản 1 bài học?'
              : pending?.kind === 'unpublish_one'
                ? 'Gỡ xuất bản bài học?'
                : pending?.nextPreview
                  ? 'Bật bài học thử?'
                  : 'Tắt bài học thử?'
        }
        describedBy={`${dialogId}-body`}
        onClose={() => { if (!busy) setPending(null); }}
        actions={(
          <>
            <Button variant="secondary" disabled={busy} onClick={() => setPending(null)}>Quay lại</Button>
            <Button disabled={busy || unknownWrite || Boolean(loadError)} onClick={() => void executePending()}>
              {busy ? 'Đang lưu…' : pending?.kind === 'unpublish_one' ? 'Gỡ xuất bản' : 'Xác nhận'}
            </Button>
          </>
        )}
      >
        <div id={`${dialogId}-body`}>
          {pending?.kind === 'publish_stage' ? (
            <p>
              Xuất bản{' '}
              <strong>
                {pending.totalDrafts > pending.targets.length
                  ? `${pending.targets.length} trên ${pending.totalDrafts} bài`
                  : `${pending.targets.length} bài`}
              </strong>{' '}
              trong &ldquo;{pending.stage.stage_title}&rdquo;
              {pending.totalDrafts > pending.targets.length ? ` (mỗi lượt tối đa ${STAGE_PUBLISH_BATCH_LIMIT} bài)` : ''}.
              {' '}Học viên đang có khoá sẽ thấy ngay.
            </p>
          ) : null}
          {pending?.kind === 'publish_one' ? (
            <p>
              Xuất bản <strong>1 bài</strong> (&ldquo;{pending.lesson.title}&rdquo;). Học viên đang có khoá sẽ thấy ngay.
            </p>
          ) : null}
          {pending?.kind === 'unpublish_one' ? (
            <>
              <p>Học viên sẽ không mở được bài này. Tiến độ đã học vẫn giữ.</p>
              {pending.isLastOpenOnline ? (
                <Notice kind="warning" live="none" className={styles.dialogNote}>
                  Khoá đang mở đăng ký sẽ không còn bài nào.
                </Notice>
              ) : null}
            </>
          ) : null}
          {pending?.kind === 'toggle_preview' ? (
            <p>
              {pending.nextPreview
                ? 'Ai cũng xem được bài này, không cần tài khoản.'
                : 'Bài học này sẽ không còn mở học thử cho khách chưa có tài khoản.'}
            </p>
          ) : null}
          {confirmError ? (
            <Notice kind="error" className={styles.dialogNote}>{confirmError}</Notice>
          ) : null}
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={importOpen}
        size="md"
        busy={importBusy}
        title="Nạp bài học từ tệp .zip"
        describedBy={`${dialogId}-import`}
        onClose={closeImportDialog}
        actions={(
          <>
            <Button variant="secondary" disabled={importBusy} onClick={closeImportDialog}>Đóng</Button>
            {importPlan && importPlan.problems.length === 0 && importWriteCount > 0 ? (
              <Button disabled={!canCommitImport} onClick={() => void runImportCommit()}>
                {importBusy ? 'Đang ghi…' : `Ghi ${importWriteCount} bài`}
              </Button>
            ) : null}
          </>
        )}
      >
        <div id={`${dialogId}-import`} className={styles.importBody}>
          <div className={styles.importFileRow}>
            <input
              type="file"
              accept=".zip"
              aria-label="Chọn tệp .zip bài học"
              className={styles.importFileInput}
              disabled={importBusy}
              onChange={(e) => onSelectImportFile(e.target.files?.[0] ?? null)}
            />
            <Button
              variant="secondary"
              disabled={!importFile || importBusy}
              onClick={() => void runImportCheck()}
            >
              {importBusy ? 'Đang kiểm…' : 'Kiểm tệp'}
            </Button>
          </div>

          {importError ? <Notice kind="error">{importError}</Notice> : null}

          {importPlan ? (
            <>
              <p className={styles.importSummary}>
                Thêm {importPlan.insert_count} · Sửa {importPlan.update_count} · Không đổi {importPlan.unchanged_count}
              </p>

              {importPlan.problems.length > 0 ? (
                <div>
                  <Notice kind="error" live="none">
                    Có {importPlan.problems.length} lỗi cần sửa trước khi ghi:
                  </Notice>
                  <ul className={styles.importList}>
                    {importPlan.problems.map((p, idx) => (
                      <li key={`${p.path}-${p.line ?? 0}-${idx}`}>
                        <strong>{p.path}{p.line ? `:${p.line}` : ''}:</strong> {p.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {importPlan.warnings.length > 0 ? (
                <div>
                  <Notice kind="warning" live="none">Lưu ý:</Notice>
                  <ul className={styles.importList}>
                    {importPlan.warnings.map((w, idx) => <li key={`${idx}-${w.slice(0, 24)}`}>{w}</li>)}
                  </ul>
                </div>
              ) : null}

              {importPlan.problems.length === 0 && importPlan.published_updates.length > 0 ? (
                <div>
                  <Notice kind="warning" live="none">
                    Có {importPlan.published_updates.length} bài đã xuất bản sẽ thay đổi ngay cho học viên:
                  </Notice>
                  <ul className={styles.importList}>
                    {importPlan.published_updates.map((u) => (
                      <li key={u.id}>{u.lesson_code} — {u.title}</li>
                    ))}
                  </ul>
                  <label className={styles.importAck}>
                    <input
                      type="checkbox"
                      checked={importAck}
                      disabled={importBusy}
                      onChange={(e) => setImportAck(e.target.checked)}
                    />
                    <span>Tôi hiểu học viên sẽ thấy {importPlan.published_updates.length} bài này đổi ngay</span>
                  </label>
                </div>
              ) : null}

              {importPlan.problems.length === 0 && importWriteCount === 0 ? (
                <Notice kind="info" live="none">Không có bài học nào thay đổi so với khoá hiện tại.</Notice>
              ) : null}
            </>
          ) : null}
        </div>
      </AdminV2Dialog>
    </div>
  );
}
