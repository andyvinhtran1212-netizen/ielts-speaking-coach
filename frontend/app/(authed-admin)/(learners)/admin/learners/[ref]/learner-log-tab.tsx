'use client';

// Nhật ký hệ thống tab (ADMINIA-0074 FR-027; mục 119 PR 1): merged read-only
// log from GET /admin/learners/{ref}/log?kind=&cursor=.
import { useCallback, useEffect, useRef, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';
import { getLearnerLog } from '@/lib/admin-learners-api';
import {
  LOG_SOURCES,
  logFailedText,
  logSourceLabel,
  logUnavailableText,
  normalizeLearnerLog,
} from '@/lib/admin-learner-profile-model.mjs';

type LogEntry = ReturnType<typeof normalizeLearnerLog>['items'][number];

function isBadCursor(caught: unknown): boolean {
  if (!caught || typeof caught !== 'object') return false;
  const err = caught as { status?: unknown; code?: unknown; detail?: unknown };
  if (Number(err.status) !== 422) return false;
  const detailCode = err.detail && typeof err.detail === 'object'
    ? (err.detail as { code?: unknown }).code
    : undefined;
  return err.code === 'bad_cursor' || detailCode === 'bad_cursor';
}

export function LearnerLogTab({ learnerRef }: { learnerRef: string }) {
  const [kind, setKind] = useState('');
  const [items, setItems] = useState<LogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [sourcesFailed, setSourcesFailed] = useState<string[]>([]);
  const [sourcesUnavailable, setSourcesUnavailable] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const seqRef = useRef(0);
  const refNow = useRef(learnerRef);
  refNow.current = learnerRef;

  const loadPage = useCallback(async ({
    source,
    cursor,
    append,
    controller,
    noticeText = null,
  }: {
    source: string;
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
      const raw = await getLearnerLog(
        learnerRef,
        { kind: source || undefined, cursor },
        controller?.signal,
      );
      if (seq !== seqRef.current || learnerRef !== refNow.current) return;
      const page = normalizeLearnerLog(raw);
      setItems((prev) => {
        if (!append) return page.items;
        const seen = new Set(prev.map((row) => row.key));
        return [...prev, ...page.items.filter((row: LogEntry) => !seen.has(row.key))];
      });
      setNextCursor(page.nextCursor);
      setSourcesFailed((prev) => (
        append ? Array.from(new Set([...prev, ...page.sourcesFailed])) : page.sourcesFailed
      ));
      setSourcesUnavailable((prev) => (
        append ? Array.from(new Set([...prev, ...page.sourcesUnavailable])) : page.sourcesUnavailable
      ));
      setError(null);
    } catch (caught) {
      if (controller?.signal.aborted || seq !== seqRef.current || learnerRef !== refNow.current) return;
      if (append && cursor && isBadCursor(caught)) {
        // Stale/invalid cursor: reset to the first page cleanly and keep notice visible.
        await loadPage({
          source,
          append: false,
          controller,
          noticeText: 'Trang nhật ký không còn hợp lệ, đã tải lại từ đầu.',
        });
        return;
      }
      setError(messageOf(caught));
      if (!append) {
        setItems([]);
        setNextCursor(null);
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
    setSourcesFailed([]);
    setSourcesUnavailable([]);
    void loadPage({ source: kind, append: false, controller });
    return () => {
      controller.abort();
    };
  }, [learnerRef, kind, loadPage]);

  const failedBanner = logFailedText(sourcesFailed);
  const unavailableNote = logUnavailableText(sourcesUnavailable);

  return (
    <section className="lp-block" aria-label="Nhật ký hệ thống">
      <div className="lp-log__head">
        <h2>Nhật ký hệ thống</h2>
        <label className="lp-log__filter">
          <span>Nguồn</span>
          <select
            aria-label="Lọc theo nguồn"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option value="">Tất cả</option>
            {LOG_SOURCES.map((source) => (
              <option key={source} value={source}>{logSourceLabel(source)}</option>
            ))}
          </select>
        </label>
      </div>

      {notice ? <p className="la-note" role="status">{notice}</p> : null}
      {failedBanner ? <p className="la-warning" role="status">{failedBanner}</p> : null}
      {unavailableNote ? <p className="la-note">{unavailableNote}</p> : null}

      {error ? (
        <p className="la-warning" role="alert">
          Chưa tải được nhật ký: {error}{' '}
          <button
            type="button"
            className="adm-btn-secondary"
            onClick={() => void loadPage({ source: kind, append: false })}
          >
            Tải lại
          </button>
        </p>
      ) : loading ? (
        <p className="la-empty" role="status">Đang tải…</p>
      ) : items.length === 0 ? (
        <p className="la-empty">
          {sourcesUnavailable.length > 0 || sourcesFailed.length > 0
            ? 'Không có dòng nào từ các nguồn đã đọc được.'
            : 'Chưa có dòng nhật ký nào.'}
        </p>
      ) : (
        <>
          <table className="lp-table lp-table--cards" aria-label="Danh sách nhật ký hệ thống">
            <thead>
              <tr>
                <th scope="col">Thời gian</th>
                <th scope="col">Người làm</th>
                <th scope="col">Nguồn</th>
                <th scope="col">Nội dung</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.key}>
                  <td data-label="Thời gian">{row.atLabel}</td>
                  <td data-label="Người làm">{row.actorName}</td>
                  <td data-label="Nguồn">{row.sourceLabel}</td>
                  <td data-label="Nội dung">{row.text}</td>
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
                onClick={() => void loadPage({ source: kind, cursor: nextCursor, append: true })}
              >
                {loadingMore ? 'Đang tải thêm…' : 'Tải thêm'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
