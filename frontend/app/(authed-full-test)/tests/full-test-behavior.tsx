'use client';

import { useEffect, useRef, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { useLearnerV2 } from '@/components/learner/skill-hub/use-learner-v2';
import {
  useFullTestGate,
  useReportFullTestPhoneBlocked,
  type FullTestGateDecision,
} from '@/lib/use-full-test-gate';
import {
  formatMockSubmittedAt,
  normalizePublishedMockResults,
  type PublishedMockResultItem,
} from '@/lib/student-tests-model.mjs';
import {
  pendingMockSittings,
  type PendingMockSitting,
} from '@/lib/mock-pending-sittings-model.mjs';
import { SKILL_LABELS } from '@/lib/skill-hub-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

// D-431: learner copy shows the skill name ("Listening"), never the code; an
// unknown code is shown as it came.
// Own-key check without Object.hasOwn, which Safari 15.0–15.3 lacks.
const skillLabel = (code: string): string =>
  Object.prototype.hasOwnProperty.call(SKILL_LABELS, code)
    ? (SKILL_LABELS as Record<string, string>)[code]
    : code;

interface MockExamSummary {
  id: string;
  code: string;
  title?: string | null;
  review_sla_days?: number | null;
  exam_mode?: string | null;
  blocked_by_sitting_id?: string | null;
  my_sitting_id?: string | null;
}

interface MockExamListPayload {
  exams?: MockExamSummary[];
}

interface PublishedMockState {
  key: string;
  items: PublishedMockResultItem[];
  nextCursor: string | null;
}

interface KeyedState<T> {
  key: string;
  value: T;
}

function PendingSittingsSection({
  items,
  error,
  loading,
  onRetry,
}: {
  items: PendingMockSitting[] | null;
  error: string | null;
  loading: boolean;
  onRetry: () => void;
}) {
  if (!error && !loading && !items?.length) return null;
  return (
    <section className="ft-published" aria-labelledby="ft-pending-title">
      <div className="ft-library__head">
        <div>
          <p className="ft-eyebrow">Chưa công bố</p>
          <h2 id="ft-pending-title">Lượt thi thử chưa có kết quả</h2>
        </div>
        {!error && !loading && items?.length ? <span>{items.length} lượt</span> : null}
      </div>
      {error ? (
        <div className="ft-state is-error" role="status">
          <div>
            <strong>Chưa tải được lượt thi chưa công bố</strong>
            <p>{error}</p>
          </div>
          <button type="button" onClick={onRetry}>Thử lại</button>
        </div>
      ) : loading || !items ? (
        <div className="ft-state" role="status">
          <div>
            <strong>Đang tải lại lượt thi chưa công bố</strong>
            <p>Đang kiểm tra các lượt thi thử đang chờ kết quả…</p>
          </div>
        </div>
      ) : (
        <div className="ft-published__list">
          {items.map((item) => (
            <article className="ft-card ft-published__card" key={item.sittingId}>
              <div className="ft-published__info">
                <div className="ft-card__head">
                  <span className={`ft-kind${item.needsSpeaking ? ' is-retake' : ''}`}>{item.statusLabel}</span>
                </div>
                <h3 className="ft-published__title">{item.title}</h3>
              </div>
              <div className="ft-published__action">
                <a
                  className={`av-button ${item.canStartSpeaking ? 'av-button-primary' : 'av-button-secondary'}`}
                  href={item.href}
                >
                  {item.actionLabel}
                </a>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function PublishedResultsSection({
  items,
  error,
  loadMoreError,
  loading,
  nextCursor,
  loadingMore,
  onRetry,
  onLoadMore,
}: {
  items: PublishedMockResultItem[] | null;
  error: string | null;
  loadMoreError: string | null;
  loading: boolean;
  nextCursor: string | null;
  loadingMore: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}) {
  return (
    <section className="ft-published" aria-labelledby="ft-published-title">
      <div className="ft-library__head">
        <div>
          <p className="ft-eyebrow">Lịch sử kết quả</p>
          <h2 id="ft-published-title">Kết quả thi thử đã công bố</h2>
        </div>
        {items?.length ? <span>{items.length} kết quả</span> : null}
      </div>

      {error ? (
        <div className="ft-state is-error" role="status">
          <div>
            <strong>Chưa tải được kết quả đã công bố</strong>
            <p>{error}</p>
          </div>
          <button type="button" onClick={onRetry}>Thử lại</button>
        </div>
      ) : loading || !items ? (
        <div className="ft-state" role="status">
          <div>
            <strong>Đang tải kết quả đã công bố</strong>
            <p>Đang kiểm tra các phiếu kết quả đã được giám khảo công bố…</p>
          </div>
        </div>
      ) : (
        <>
          {!items.length && !nextCursor && !loadMoreError ? (
            <div className="ft-state">
              <div>
                <strong>Chưa có kết quả thi thử nào được công bố</strong>
                <p>Khi giám khảo công bố phiếu điểm, bạn sẽ mở lại được điểm tổng, từng kỹ năng và phần chữa bài tại đây.</p>
              </div>
            </div>
          ) : !items.length ? (
            <div className="ft-state">
              <div>
                <strong>Các lượt gần đây chưa phải kỳ thi thử đã công bố</strong>
                <p>Bấm xem thêm để kiểm tra các trang kết quả cũ hơn.</p>
              </div>
            </div>
          ) : (
            <div className="ft-published__list">
              {items.map((item) => {
                const dateLabel = formatMockSubmittedAt(item.submittedAt);
                const scoreLabel = item.overall !== null
                  ? `Overall ${item.overall.toFixed(1)}`
                  : item.pendingSkills.length
                    ? `Chưa có band: ${item.pendingSkills.map(skillLabel).join(', ')}`
                    : 'Đã có kết quả từng kỹ năng';
                return (
                  <article className="ft-card ft-published__card" key={item.id}>
                    <div className="ft-published__info">
                      <div className="ft-card__head">
                        <span className="ft-kind is-released">Đã công bố</span>
                        {dateLabel ? <span className="ft-code">Nộp ngày {dateLabel}</span> : null}
                      </div>
                      <h3 className="ft-published__title">{item.title}</h3>
                      <p className="ft-published__meta">{scoreLabel}</p>
                    </div>
                    <div className="ft-published__action">
                      <a className="av-button av-button-secondary" href={item.href}>
                        Xem kết quả <span aria-hidden="true">→</span>
                      </a>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {loadMoreError ? (
            <div className="ft-state is-error" role="status">
              <div>
                <strong>Chưa tải được thêm kết quả</strong>
                <p>{loadMoreError}</p>
              </div>
              <button type="button" onClick={onLoadMore}>Thử lại</button>
            </div>
          ) : nextCursor ? (
            <div className="ft-published__more">
              <button
                type="button"
                className="av-button av-button-secondary"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore ? 'Đang tải thêm…' : 'Xem thêm kết quả'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function ExamAction({
  exam,
  decision,
  minViewportPx,
  showPracticeLink,
}: {
  exam: MockExamSummary;
  decision: FullTestGateDecision;
  minViewportPx: number;
  showPracticeLink: boolean;
}) {
  if (exam.blocked_by_sitting_id) {
    return (
      <div className="ft-action is-blocked">
        <p><strong>Đang có một lượt thi khác.</strong><span>Hoàn thành lượt đó trước khi mở kỳ thi này.</span></p>
        <a
          className="av-button av-button-secondary"
          href={`/mock-exam?sitting=${encodeURIComponent(exam.blocked_by_sitting_id)}`}
        >
          Quay lại bài đang thi <span aria-hidden="true">→</span>
        </a>
      </div>
    );
  }

  if (exam.my_sitting_id) {
    return (
      <div className="ft-action">
        <a
          className="av-button av-button-primary"
          href={`/mock-exam?sitting=${encodeURIComponent(exam.my_sitting_id)}`}
        >
          Tiếp tục bài đang làm <span aria-hidden="true">→</span>
        </a>
      </div>
    );
  }

  if (decision === 'measuring') {
    return <div className="ft-action ft-action--measuring" aria-hidden="true" />;
  }

  if (decision === 'blocked') {
    return (
      <div className="ft-action is-phone-blocked">
        <p>
          <strong>Cảnh báo: Không thể làm full test trên điện thoại</strong>
          <span>Cần màn hình rộng từ {minViewportPx}px (máy tính hoặc máy tính bảng xoay ngang). Mini test và luyện từng phần vẫn làm được trên điện thoại.</span>
        </p>
        {showPracticeLink ? (
          <a className="av-button av-button-secondary" href="/practice">
            Luyện từng phần <span aria-hidden="true">→</span>
          </a>
        ) : null}
      </div>
    );
  }

  return (
    <div className="ft-action">
      <a className="av-button av-button-primary" href={`/mock-exam?code=${encodeURIComponent(exam.code)}`}>
        Bắt đầu kỳ thi <span aria-hidden="true">→</span>
      </a>
    </div>
  );
}

function ExamCard({
  exam,
  decision,
  minViewportPx,
  showPracticeLink,
}: {
  exam: MockExamSummary;
  decision: FullTestGateDecision;
  minViewportPx: number;
  showPracticeLink: boolean;
}) {
  const retake = exam.exam_mode === 'retake';
  // Preserve the legacy `review_sla_days || 3` display contract. A falsy zero
  // is not a meaningful review window and must keep showing the default.
  const sla = exam.review_sla_days || 3;

  return (
    <article className={`ft-card${exam.my_sitting_id ? ' is-active' : ''}${exam.blocked_by_sitting_id ? ' is-blocked' : ''}`}>
      <div className="ft-card__head">
        <span className={`ft-kind${retake ? ' is-retake' : ''}`}>{retake ? 'Bài thi lại' : 'Full test'}</span>
      </div>
      <h2 className="ft-title">{exam.title || 'Bài thi thử'}</h2>
      <p className="ft-description">
        {retake
          ? 'Chỉ làm kỹ năng được giao. Đồng hồ vẫn chạy độc lập và hệ thống tự thu bài khi hết giờ.'
          : 'Ba phần thi viết được mở lần lượt; Speaking được giáo viên tổ chức và chấm riêng.'}
      </p>
      {!retake ? (
        <ol className="ft-timeline" aria-label="Trình tự kỳ thi">
          <li><span>L</span><div><strong>Listening</strong><small>Nghe và nộp bài</small></div></li>
          <li><span>R</span><div><strong>Reading</strong><small>Đọc hiểu</small></div></li>
          <li><span>W</span><div><strong>Writing</strong><small>Viết học thuật</small></div></li>
          <li><span>S</span><div><strong>Speaking</strong><small>Thi với giáo viên</small></div></li>
        </ol>
      ) : null}
      <div className="ft-review-note"><span>Thời gian trả kết quả</span><strong>Khoảng {sla} ngày</strong></div>
      <ExamAction exam={exam} decision={decision} minViewportPx={minViewportPx} showPracticeLink={showPracticeLink} />
    </article>
  );
}

function EmptyOpenExamsState({
  gateBlocked,
  showPracticeLink,
}: {
  gateBlocked: boolean;
  showPracticeLink: boolean;
}) {
  const speakingHref = gateBlocked ? '/speaking' : '/speaking?tab=fulltest';
  const speakingLabel = gateBlocked ? 'Luyện Speaking' : 'Thi thử Speaking 3 Part (AI chấm)';
  const practiceHref = showPracticeLink ? '/practice' : '/listening';
  return (
    <div className="ft-state">
      <div>
        <strong>Hiện chưa có kỳ thi nào được mở</strong>
        <p>Quay lại khi giám khảo công bố lịch thi mới.</p>
      </div>
      <div className="ft-state__actions">
        <a className="av-button av-button-primary" href={speakingHref}>
          {speakingLabel} <span aria-hidden="true">→</span>
        </a>
        <a className="av-button av-button-secondary" href={practiceHref}>
          Luyện tập <span aria-hidden="true">→</span>
        </a>
      </div>
    </div>
  );
}

function PhoneGateBanner({
  minViewportPx,
  showPracticeLink,
}: {
  minViewportPx: number;
  showPracticeLink: boolean;
}) {
  return (
    <div className="ft-phone-notice" role="alert">
      <div>
        <strong>Cảnh báo: Không thể làm full test trên điện thoại</strong>
        <p>Cần màn hình rộng từ {minViewportPx}px (máy tính hoặc máy tính bảng xoay ngang). Mini test và luyện từng phần vẫn làm được trên điện thoại.</p>
      </div>
      {showPracticeLink ? (
        <a className="av-button av-button-secondary" href="/practice">
          Luyện từng phần <span aria-hidden="true">→</span>
        </a>
      ) : null}
    </div>
  );
}

export function FullTestBehavior() {
  const { status, user } = useAuth();
  const { state: learnerV2State } = useLearnerV2();
  const showPracticeLink = learnerV2State === 'on';
  const gate = useFullTestGate();
  useReportFullTestPhoneBlocked(gate.decision === 'blocked', '/tests', gate.width);
  const requestKey = status === 'signed-in' && user?.id ? user.id : null;
  const [examState, setExamState] = useState<KeyedState<MockExamSummary[]> | null>(null);
  const [errorState, setErrorState] = useState<KeyedState<string> | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [pendingState, setPendingState] = useState<KeyedState<PendingMockSitting[]> | null>(null);
  const [pendingErrorState, setPendingErrorState] = useState<KeyedState<string> | null>(null);
  const [pendingReloadVersion, setPendingReloadVersion] = useState(0);
  const [publishedState, setPublishedState] = useState<PublishedMockState | null>(null);
  const [publishedErrorState, setPublishedErrorState] = useState<KeyedState<string> | null>(null);
  const [loadMoreErrorState, setLoadMoreErrorState] = useState<KeyedState<string> | null>(null);
  const [publishedReloadVersion, setPublishedReloadVersion] = useState(0);
  const [loadingMorePublished, setLoadingMorePublished] = useState(false);
  const publishedGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const requestKeyRef = useRef<string | null>(requestKey);
  requestKeyRef.current = requestKey;

  const exams = examState?.key === requestKey ? examState.value : null;
  const error = errorState?.key === requestKey ? errorState.value : null;
  const pendingSittings = pendingState?.key === requestKey ? pendingState.value : null;
  const pendingError = pendingErrorState?.key === requestKey ? pendingErrorState.value : null;
  const published = publishedState?.key === requestKey ? publishedState.items : null;
  const publishedNextCursor = publishedState?.key === requestKey ? publishedState.nextCursor : null;
  const publishedError = publishedErrorState?.key === requestKey ? publishedErrorState.value : null;
  const loadMoreError = loadMoreErrorState?.key === requestKey ? loadMoreErrorState.value : null;

  useEffect(() => {
    if (status === 'signed-out') {
      publishedGenRef.current += 1;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      setLoadingMorePublished(false);
      setExamState(null);
      setErrorState(null);
      setPendingState(null);
      setPendingErrorState(null);
      setPublishedState(null);
      setPublishedErrorState(null);
      setLoadMoreErrorState(null);
      window.location.replace('/login');
    }
  }, [status]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    let disposed = false;
    setExamState(null);
    setErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (full test)',
      );
      if (!ready || disposed) {
        if (!disposed) setErrorState({
          key: requestKey,
          value: 'Không tải được thành phần kết nối. Hãy tải lại trang.',
        });
        return;
      }

      try {
        const payload = await window.api.getWith<MockExamListPayload>(
          '/api/mock-exams',
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) {
          setExamState({
            key: requestKey,
            value: Array.isArray(payload?.exams) ? payload.exams : [],
          });
        }
      } catch (caught: unknown) {
        if (!disposed && !(caught instanceof DOMException && caught.name === 'AbortError')) {
          setErrorState({
            key: requestKey,
            value: 'Không tải được danh sách kỳ thi. Vui lòng thử lại.',
          });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, reloadVersion]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    const generation = ++publishedGenRef.current;
    let disposed = false;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setLoadingMorePublished(false);
    setPublishedState(null);
    setPublishedErrorState(null);
    setLoadMoreErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (student tests)',
      );
      if (!ready || disposed || publishedGenRef.current !== generation) {
        if (!disposed && publishedGenRef.current === generation) {
          setPublishedErrorState({
            key: requestKey,
            value: 'Không tải được thành phần kết nối. Hãy thử lại.',
          });
        }
        return;
      }

      try {
        const payload = await window.api.getWith<unknown>(
          '/api/student/tests',
          undefined,
          { signal: controller.signal },
        );
        if (disposed || publishedGenRef.current !== generation) return;
        const normalized = normalizePublishedMockResults(payload);
        if (!normalized.ok) {
          setPublishedErrorState({
            key: requestKey,
            value: 'Không tải được danh sách kết quả đã công bố. Vui lòng thử lại.',
          });
          return;
        }
        setPublishedState({
          key: requestKey,
          items: normalized.items,
          nextCursor: normalized.nextCursor,
        });
      } catch (caught: unknown) {
        if (
          !disposed
          && publishedGenRef.current === generation
          && !(caught instanceof DOMException && caught.name === 'AbortError')
        ) {
          setPublishedErrorState({
            key: requestKey,
            value: 'Không tải được danh sách kết quả đã công bố. Vui lòng thử lại.',
          });
        }
      }
    })();

    return () => {
      disposed = true;
      publishedGenRef.current += 1;
      controller.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      setLoadingMorePublished(false);
    };
  }, [requestKey, publishedReloadVersion]);

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();
    let disposed = false;
    setPendingState(null);
    setPendingErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (pending mock sittings)',
      );
      if (!ready || disposed || controller.signal.aborted) {
        if (!disposed && !controller.signal.aborted) {
          setPendingErrorState({
            key: requestKey,
            value: 'Không tải được thành phần kết nối. Hãy thử lại.',
          });
        }
        return;
      }

      try {
        const payload = await window.api.getWith<{ sittings?: unknown[] }>(
          '/api/mock-exams/my-sittings',
          undefined,
          { signal: controller.signal, noRedirect: true },
        );
        if (!disposed && !controller.signal.aborted) {
          setPendingState({
            key: requestKey,
            value: pendingMockSittings(payload?.sittings),
          });
        }
      } catch (caught: unknown) {
        if (
          !disposed
          && !controller.signal.aborted
          && !(caught instanceof DOMException && caught.name === 'AbortError')
        ) {
          setPendingErrorState({
            key: requestKey,
            value: 'Không tải được danh sách lượt thi chưa công bố. Vui lòng thử lại.',
          });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, pendingReloadVersion]);

  const handleLoadMorePublished = async () => {
    if (!requestKey || !publishedNextCursor || loadingMorePublished || !window.api?.getWith) return;
    const expectedKey = requestKey;
    const cursorUsed = publishedNextCursor;
    const generation = publishedGenRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadMoreErrorState(null);
    setLoadingMorePublished(true);
    try {
      const payload = await window.api.getWith<unknown>(
        `/api/student/tests?cursor=${encodeURIComponent(cursorUsed)}`,
        undefined,
        { signal: controller.signal },
      );
      if (
        controller.signal.aborted
        || publishedGenRef.current !== generation
        || requestKeyRef.current !== expectedKey
      ) {
        return;
      }
      const normalized = normalizePublishedMockResults(payload);
      if (!normalized.ok) {
        setLoadMoreErrorState({
          key: expectedKey,
          value: 'Không tải được thêm kết quả. Vui lòng thử lại.',
        });
        return;
      }
      setPublishedState((prev) => {
        if (!prev || prev.key !== expectedKey || prev.nextCursor !== cursorUsed) return prev;
        const seen = new Set(prev.items.map((item) => item.id));
        const merged = [...prev.items, ...normalized.items.filter((item) => !seen.has(item.id))];
        return { key: expectedKey, items: merged, nextCursor: normalized.nextCursor };
      });
    } catch (caught: unknown) {
      if (
        !controller.signal.aborted
        && publishedGenRef.current === generation
        && requestKeyRef.current === expectedKey
        && !(caught instanceof DOMException && caught.name === 'AbortError')
      ) {
        setLoadMoreErrorState({
          key: expectedKey,
          value: 'Không tải được thêm kết quả. Vui lòng thử lại.',
        });
      }
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
        if (publishedGenRef.current === generation) {
          setLoadingMorePublished(false);
        }
      }
    }
  };

  const publishedSection = (
    <PublishedResultsSection
      items={published}
      error={publishedError}
      loadMoreError={loadMoreError}
      loading={Boolean(requestKey) && published === null && publishedError === null}
      nextCursor={publishedNextCursor}
      loadingMore={loadingMorePublished}
      onRetry={() => setPublishedReloadVersion((value) => value + 1)}
      onLoadMore={() => { void handleLoadMorePublished(); }}
    />
  );

  const ordered = exams
    ? [...exams].sort((first, second) => Number(Boolean(second.my_sitting_id)) - Number(Boolean(first.my_sitting_id)))
    : [];

  return (
    <>
      {error ? (
        <div className="ft-state is-error" role="alert">
          <div><strong>Chưa tải được kỳ thi</strong><p>{error}</p></div>
          <button type="button" onClick={() => setReloadVersion((value) => value + 1)}>Thử lại</button>
        </div>
      ) : !exams ? (
        <div className="ft-state" role="status"><div><strong>Đang chuẩn bị danh sách kỳ thi</strong><p>Đang kiểm tra lượt thi và quyền truy cập của bạn…</p></div></div>
      ) : !ordered.length ? (
        <div className="ft-open-empty">
          {gate.decision === 'blocked' ? <PhoneGateBanner minViewportPx={gate.minViewportPx} showPracticeLink={showPracticeLink} /> : null}
          <EmptyOpenExamsState gateBlocked={gate.decision === 'blocked'} showPracticeLink={showPracticeLink} />
        </div>
      ) : (
        <section className="ft-library" aria-labelledby="ft-library-title">
          {gate.decision === 'blocked' ? <PhoneGateBanner minViewportPx={gate.minViewportPx} showPracticeLink={showPracticeLink} /> : null}
          <div className="ft-library__head"><div><p className="ft-eyebrow">Kỳ thi của bạn</p><h2 id="ft-library-title">Chọn kỳ thi để tiếp tục</h2></div><span>{ordered.length} kỳ thi</span></div>
          <div className="ft-list">
            {ordered.map((exam) => (
              <ExamCard exam={exam} decision={gate.decision} minViewportPx={gate.minViewportPx} showPracticeLink={showPracticeLink} key={exam.id} />
            ))}
          </div>
        </section>
      )}
      <PendingSittingsSection
        items={pendingSittings}
        error={pendingError}
        loading={pendingReloadVersion > 0 && Boolean(requestKey) && pendingSittings === null && pendingError === null}
        onRetry={() => setPendingReloadVersion((value) => value + 1)}
      />
      {publishedSection}
    </>
  );
}
