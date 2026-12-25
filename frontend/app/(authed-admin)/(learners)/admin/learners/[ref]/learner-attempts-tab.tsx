'use client';

// Học tập tab (ADMINIA-0074 FR-025; mục 119 PR 2): attempts across all skills
// plus writing repeated errors and 30-day weak grammar groups from
// GET /admin/learners/{ref}/attempts?skill=&state=&cursor=.
import { useCallback, useEffect, useRef, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';
import {
  SpeakingProgress4wView,
  type Progress4wPayload,
} from '@/components/learner/speaking-progress-4w-card';
import {
  getLearnerAttempts,
  getLearnerSpeakingProgress4w,
} from '@/lib/admin-learners-api';
import {
  ATTEMPT_SKILLS,
  ATTEMPT_STATES,
  attemptSkillLabel,
  attemptStateLabel,
  attemptsFailedText,
  normalizeLearnerAttempts,
} from '@/lib/admin-learner-profile-model.mjs';

type NormalizedAttempts = ReturnType<typeof normalizeLearnerAttempts>;
type AttemptRow = NormalizedAttempts['items'][number];
type RepeatedError = NonNullable<NormalizedAttempts['writingRepeatedErrors']>[number];
type WeakGrammarGroup = NonNullable<NormalizedAttempts['weakGrammarGroups']>[number];

function isBadCursor(caught: unknown): boolean {
  if (!caught || typeof caught !== 'object') return false;
  const err = caught as { status?: unknown; code?: unknown; detail?: unknown };
  if (Number(err.status) !== 422) return false;
  const detailCode = err.detail && typeof err.detail === 'object'
    ? (err.detail as { code?: unknown }).code
    : undefined;
  return err.code === 'bad_cursor' || detailCode === 'bad_cursor';
}

type Progress4wState =
  | { kind: 'loading'; ref: string }
  | { kind: 'ready'; ref: string; payload: Progress4wPayload }
  | { kind: 'error'; ref: string; message: string };

function isAbortError(caught: unknown): boolean {
  if (caught instanceof DOMException && caught.name === 'AbortError') return true;
  return Boolean(
    caught
    && typeof caught === 'object'
    && 'name' in caught
    && (caught as { name?: unknown }).name === 'AbortError',
  );
}

function LearnerSpeakingProgress4wBlock({ learnerRef }: { learnerRef: string }) {
  const [state, setState] = useState<Progress4wState>({ kind: 'loading', ref: learnerRef });
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setState({ kind: 'loading', ref: learnerRef });

    void (async () => {
      try {
        const payload = await getLearnerSpeakingProgress4w(learnerRef, controller.signal);
        if (disposed || controller.signal.aborted) return;
        setState({ kind: 'ready', ref: learnerRef, payload });
      } catch (caught) {
        if (disposed || controller.signal.aborted || isAbortError(caught)) return;
        setState({ kind: 'error', ref: learnerRef, message: messageOf(caught) });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [learnerRef, retryCount]);

  if (state.ref !== learnerRef || state.kind === 'loading') {
    return (
      <section className="lp-block" aria-label="Speaking 4 tuần qua">
        <h2>Speaking 4 tuần qua</h2>
        <p className="la-empty" role="status">Đang tải…</p>
      </section>
    );
  }

  if (state.kind === 'error') {
    return (
      <section className="lp-block" aria-label="Speaking 4 tuần qua" role="alert">
        <h2>Speaking 4 tuần qua</h2>
        <p className="la-warning">
          Chưa tải được tiến bộ Speaking: {state.message}{' '}
          <button
            type="button"
            className="adm-btn-secondary"
            onClick={() => setRetryCount((n) => n + 1)}
          >
            Tải lại
          </button>
        </p>
      </section>
    );
  }

  return <SpeakingProgress4wView payload={state.payload} audience="staff" />;
}

export function LearnerAttemptsTab({
  learnerRef,
  showSpeakingProgress4w = true,
}: {
  learnerRef: string;
  showSpeakingProgress4w?: boolean;
}) {
  const [skill, setSkill] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [items, setItems] = useState<AttemptRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [writingErrors, setWritingErrors] = useState<RepeatedError[] | null>(null);
  const [weakGrammar, setWeakGrammar] = useState<WeakGrammarGroup[] | null>(null);
  const [sourcesFailed, setSourcesFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const seqRef = useRef(0);
  const refNow = useRef(learnerRef);
  refNow.current = learnerRef;

  const loadPage = useCallback(async ({
    skillValue,
    stateValue,
    cursor,
    append,
    controller,
    noticeText = null,
  }: {
    skillValue: string;
    stateValue: string;
    cursor?: string;
    append: boolean;
    controller?: AbortController;
    noticeText?: string | null;
  }) => {
    const seq = ++seqRef.current;
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setError(null);
      setNotice(noticeText);
    }
    try {
      const raw = await getLearnerAttempts(
        learnerRef,
        {
          skill: skillValue || undefined,
          state: stateValue || undefined,
          cursor,
        },
        controller?.signal,
      );
      if (seq !== seqRef.current || learnerRef !== refNow.current) return;
      const page = normalizeLearnerAttempts(raw);
      setItems((prev) => {
        if (!append) return page.items;
        const seen = new Set(prev.map((row) => row.key));
        return [...prev, ...page.items.filter((row: AttemptRow) => !seen.has(row.key))];
      });
      setNextCursor(page.nextCursor);
      if (!append) {
        setWritingErrors(page.writingRepeatedErrors);
        setWeakGrammar(page.weakGrammarGroups);
      }
      setSourcesFailed((prev) => (
        append ? Array.from(new Set([...prev, ...page.sourcesFailed])) : page.sourcesFailed
      ));
      setError(null);
    } catch (caught) {
      if (controller?.signal.aborted || seq !== seqRef.current || learnerRef !== refNow.current) return;
      if (append && cursor && isBadCursor(caught)) {
        await loadPage({
          skillValue,
          stateValue,
          append: false,
          controller,
          noticeText: 'Trang bài làm không còn hợp lệ, đã tải lại từ đầu.',
        });
        return;
      }
      setError(messageOf(caught));
      if (!append) {
        setItems([]);
        setNextCursor(null);
        setWritingErrors(null);
        setWeakGrammar(null);
      }
    } finally {
      if (seq === seqRef.current && learnerRef === refNow.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [learnerRef]);

  useEffect(() => {
    const controller = new AbortController();
    setItems([]);
    setNextCursor(null);
    setWritingErrors(null);
    setWeakGrammar(null);
    setSourcesFailed([]);
    void loadPage({ skillValue: skill, stateValue: stateFilter, append: false, controller });
    return () => {
      controller.abort();
    };
  }, [learnerRef, skill, stateFilter, loadPage]);

  const failedBanner = attemptsFailedText(sourcesFailed);
  const failedSkillSource = sourcesFailed.some((s) => ATTEMPT_SKILLS.includes(s));
  const writingInsightFailed = sourcesFailed.includes('writing_repeated_errors');
  const grammarInsightFailed = sourcesFailed.includes('weak_grammar_groups');

  return (
    <div className="lp-overview" aria-label="Học tập">
      <div className="lp-main">
        {showSpeakingProgress4w ? (
          <LearnerSpeakingProgress4wBlock learnerRef={learnerRef} />
        ) : null}
        <section className="lp-block" aria-label="Bài làm mọi kỹ năng">
          <div className="lp-log__head">
            <h2>Bài làm mọi kỹ năng</h2>
            <div className="lp-log__filters">
              <label className="lp-log__filter">
                <span>Kỹ năng</span>
                <select
                  aria-label="Lọc theo kỹ năng"
                  value={skill}
                  onChange={(event) => setSkill(event.target.value)}
                >
                  <option value="">Tất cả</option>
                  {ATTEMPT_SKILLS.map((code) => (
                    <option key={code} value={code}>{attemptSkillLabel(code)}</option>
                  ))}
                </select>
              </label>
              <label className="lp-log__filter">
                <span>Trạng thái</span>
                <select
                  aria-label="Lọc theo trạng thái"
                  value={stateFilter}
                  onChange={(event) => setStateFilter(event.target.value)}
                >
                  <option value="">Tất cả</option>
                  {ATTEMPT_STATES.map((code) => (
                    <option key={code} value={code}>{attemptStateLabel(code)}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {notice ? <p className="la-note" role="status">{notice}</p> : null}
          {failedBanner ? <p className="la-warning" role="status">{failedBanner}</p> : null}

          {error ? (
            <p className="la-warning" role="alert">
              Chưa tải được bài làm: {error}{' '}
              <button
                type="button"
                className="adm-btn-secondary"
                onClick={() => void loadPage({ skillValue: skill, stateValue: stateFilter, append: false })}
              >
                Tải lại
              </button>
            </p>
          ) : loading ? (
            <p className="la-empty" role="status">Đang tải…</p>
          ) : items.length === 0 ? (
            <p className="la-empty">
              {failedSkillSource
                ? 'Không có bài nào từ các nguồn đã đọc được.'
                : 'Chưa có bài làm nào.'}
            </p>
          ) : (
            <>
              <table className="lp-table lp-table--cards" aria-label="Danh sách bài làm">
                <thead>
                  <tr>
                    <th scope="col">Kỹ năng</th>
                    <th scope="col">Bài</th>
                    <th scope="col">Trạng thái</th>
                    <th scope="col">Kết quả</th>
                    <th scope="col">Ngày nộp</th>
                    <th scope="col">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <tr key={row.key}>
                      <td data-label="Kỹ năng">{row.skillLabel}</td>
                      <td data-label="Bài">{row.title}</td>
                      <td data-label="Trạng thái">{row.stateLabel}</td>
                      <td data-label="Kết quả">{row.resultText}</td>
                      <td data-label="Ngày nộp">{row.submittedLabel}</td>
                      <td data-label="Thao tác">
                        {row.openHref ? (
                          <a className="adm-btn-secondary" href={row.openHref}>
                            {row.actionLabel}
                          </a>
                        ) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {nextCursor ? (
                <div className="lp-log__more">
                  <button
                    type="button"
                    className="adm-btn-secondary"
                    disabled={loadingMore}
                    onClick={() => void loadPage({
                      skillValue: skill,
                      stateValue: stateFilter,
                      cursor: nextCursor,
                      append: true,
                    })}
                  >
                    {loadingMore ? 'Đang tải thêm…' : 'Tải thêm'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>

      <aside className="lp-side" aria-label="Nhận xét học tập">
        <section className="lp-block" aria-label="Lỗi lặp lại ở Writing">
          <h2>Lỗi lặp lại ở Writing</h2>
          {writingInsightFailed ? (
            <p className="la-warning" role="status">Chưa đọc được.</p>
          ) : loading ? (
            <p className="la-empty" role="status">Đang tải…</p>
          ) : error ? (
            <p className="la-empty">—</p>
          ) : writingErrors === null ? (
            <p className="la-empty">Chưa đủ 5 bài đã chấm.</p>
          ) : writingErrors.length === 0 ? (
            <p className="la-empty">Chưa thấy lỗi lặp lại.</p>
          ) : (
            <ul>
              {writingErrors.map((item) => (
                <li key={`${item.criterion ?? ''}:${item.mistakeType}`}>
                  {item.mistakeType} · {item.count} lần{item.criterion ? ` (${item.criterion})` : ''}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="lp-block" aria-label="Nhóm ngữ pháp yếu 30 ngày">
          <h2>Nhóm ngữ pháp yếu 30 ngày</h2>
          {grammarInsightFailed ? (
            <p className="la-warning" role="status">Chưa đọc được.</p>
          ) : loading ? (
            <p className="la-empty" role="status">Đang tải…</p>
          ) : error ? (
            <p className="la-empty">—</p>
          ) : weakGrammar === null ? (
            <p className="la-empty">Chưa có.</p>
          ) : weakGrammar.length === 0 ? (
            <p className="la-empty">Chưa có nhóm ngữ pháp yếu trong 30 ngày qua.</p>
          ) : (
            <ul>
              {weakGrammar.map((item) => (
                <li key={item.tag}>
                  {item.labelVi} · {item.occurrenceCount} lần
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
    </div>
  );
}
