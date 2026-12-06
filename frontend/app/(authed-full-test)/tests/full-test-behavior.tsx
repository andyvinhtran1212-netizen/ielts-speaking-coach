'use client';

import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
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
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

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

function PublishedResultsSection({
  items,
  error,
  loading,
  nextCursor,
  loadingMore,
  onRetry,
  onLoadMore,
}: {
  items: PublishedMockResultItem[] | null;
  error: string | null;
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
      ) : !items.length ? (
        <div className="ft-state">
          <div>
            <strong>Chưa có kết quả thi thử nào được công bố</strong>
            <p>Khi giám khảo công bố phiếu điểm, bạn sẽ mở lại được điểm tổng, từng kỹ năng và phần chữa bài tại đây.</p>
          </div>
        </div>
      ) : (
        <>
          <div className="ft-published__list">
            {items.map((item) => {
              const dateLabel = formatMockSubmittedAt(item.submittedAt);
              const scoreLabel = item.overall !== null
                ? `Overall ${item.overall.toFixed(1)}`
                : item.pendingSkills.length
                  ? `Còn thiếu band: ${item.pendingSkills.join(', ')}`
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
          {nextCursor ? (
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
}: {
  exam: MockExamSummary;
  decision: FullTestGateDecision;
  minViewportPx: number;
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
        <a className="av-button av-button-secondary" href="/practice">
          Luyện từng phần <span aria-hidden="true">→</span>
        </a>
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
}: {
  exam: MockExamSummary;
  decision: FullTestGateDecision;
  minViewportPx: number;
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
      <ExamAction exam={exam} decision={decision} minViewportPx={minViewportPx} />
    </article>
  );
}

function PhoneGateBanner({ minViewportPx }: { minViewportPx: number }) {
  return (
    <div className="ft-phone-notice" role="alert">
      <div>
        <strong>Cảnh báo: Không thể làm full test trên điện thoại</strong>
        <p>Cần màn hình rộng từ {minViewportPx}px (máy tính hoặc máy tính bảng xoay ngang). Mini test và luyện từng phần vẫn làm được trên điện thoại.</p>
      </div>
      <a className="av-button av-button-secondary" href="/practice">
        Luyện từng phần <span aria-hidden="true">→</span>
      </a>
    </div>
  );
}

export function FullTestBehavior() {
  const { status, user } = useAuth();
  const gate = useFullTestGate();
  useReportFullTestPhoneBlocked(gate.decision === 'blocked', '/tests', gate.width);
  const requestKey = status === 'signed-in' && user?.id ? user.id : null;
  const [examState, setExamState] = useState<KeyedState<MockExamSummary[]> | null>(null);
  const [errorState, setErrorState] = useState<KeyedState<string> | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [publishedState, setPublishedState] = useState<PublishedMockState | null>(null);
  const [publishedErrorState, setPublishedErrorState] = useState<KeyedState<string> | null>(null);
  const [publishedReloadVersion, setPublishedReloadVersion] = useState(0);
  const [loadingMorePublished, setLoadingMorePublished] = useState(false);

  const exams = examState?.key === requestKey ? examState.value : null;
  const error = errorState?.key === requestKey ? errorState.value : null;
  const published = publishedState?.key === requestKey ? publishedState.items : null;
  const publishedNextCursor = publishedState?.key === requestKey ? publishedState.nextCursor : null;
  const publishedError = publishedErrorState?.key === requestKey ? publishedErrorState.value : null;

  useEffect(() => {
    if (status === 'signed-out') {
      setExamState(null);
      setErrorState(null);
      setPublishedState(null);
      setPublishedErrorState(null);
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
    let disposed = false;
    setPublishedState(null);
    setPublishedErrorState(null);

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (student tests)',
      );
      if (!ready || disposed) {
        if (!disposed) {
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
        if (disposed) return;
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
        if (!disposed && !(caught instanceof DOMException && caught.name === 'AbortError')) {
          setPublishedErrorState({
            key: requestKey,
            value: 'Không tải được danh sách kết quả đã công bố. Vui lòng thử lại.',
          });
        }
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, publishedReloadVersion]);

  const handleLoadMorePublished = async () => {
    if (!requestKey || !publishedNextCursor || loadingMorePublished || !window.api?.getWith) return;
    setLoadingMorePublished(true);
    try {
      const payload = await window.api.getWith<unknown>(
        `/api/student/tests?cursor=${encodeURIComponent(publishedNextCursor)}`,
      );
      const normalized = normalizePublishedMockResults(payload);
      if (!normalized.ok) {
        setPublishedErrorState({
          key: requestKey,
          value: 'Không tải được thêm kết quả. Vui lòng thử lại.',
        });
        return;
      }
      setPublishedState((prev) => {
        const existing = prev?.key === requestKey ? prev.items : [];
        const seen = new Set(existing.map((item) => item.id));
        const merged = [...existing, ...normalized.items.filter((item) => !seen.has(item.id))];
        return { key: requestKey, items: merged, nextCursor: normalized.nextCursor };
      });
    } catch {
      setPublishedErrorState({
        key: requestKey,
        value: 'Không tải được thêm kết quả. Vui lòng thử lại.',
      });
    } finally {
      setLoadingMorePublished(false);
    }
  };

  const publishedSection = (
    <PublishedResultsSection
      items={published}
      error={publishedError}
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
          {gate.decision === 'blocked' ? <PhoneGateBanner minViewportPx={gate.minViewportPx} /> : null}
          <div className="ft-state">
            <div><strong>Hiện chưa có kỳ thi nào được mở</strong><p>Quay lại khi giám khảo công bố lịch thi mới.</p></div>
          </div>
        </div>
      ) : (
        <section className="ft-library" aria-labelledby="ft-library-title">
          {gate.decision === 'blocked' ? <PhoneGateBanner minViewportPx={gate.minViewportPx} /> : null}
          <div className="ft-library__head"><div><p className="ft-eyebrow">Kỳ thi của bạn</p><h2 id="ft-library-title">Chọn kỳ thi để tiếp tục</h2></div><span>{ordered.length} kỳ thi</span></div>
          <div className="ft-list">
            {ordered.map((exam) => (
              <ExamCard exam={exam} decision={gate.decision} minViewportPx={gate.minViewportPx} key={exam.id} />
            ))}
          </div>
        </section>
      )}
      {publishedSection}
    </>
  );
}
