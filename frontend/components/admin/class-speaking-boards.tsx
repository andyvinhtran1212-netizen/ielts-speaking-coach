'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';

import { messageOf } from '@/components/admin-directory-ui';
import { getBrowserJsonAt } from '@/lib/browser-api';
import {
  SPEAKING_DAILY_DAYS_OPTIONS,
  defaultSpeakingDailyDays,
  formatTaskTooltip,
  groupTasksByDay,
  normalizeSpeakingDailyPayload,
  normalizeSpeakingPerformancePayload,
  speakingSessionHref,
  type SpeakingDailyCell,
  type SpeakingDailyPayload,
  type SpeakingFlag,
  type SpeakingPerformancePayload,
} from '@/lib/admin-class-speaking-boards-model.mjs';

type Props = {
  cohortId: string;
  activeMemberIds: Set<string> | null;
};

function isAbortError(caught: unknown): boolean {
  return (caught as { name?: unknown } | null)?.name === 'AbortError';
}

function formatBand(value: number | null): string {
  return value == null ? '—' : value.toLocaleString('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
}

function CellMark({ cell, stale }: { cell: SpeakingDailyCell; stale: boolean }) {
  const label = cell.state === 'done'
    ? '✓'
    : cell.state === 'late'
      ? 'trễ'
      : cell.state === 'missing'
        ? 'thiếu'
        : cell.state === 'pending'
          ? 'đang chờ'
          : '—';
  const aria = cell.state === 'done'
    ? `Đúng hạn${cell.score != null ? ` (band ${cell.score})` : ''}`
    : cell.state === 'late'
      ? `Nộp trễ${cell.score != null ? ` (band ${cell.score})` : ''}`
      : cell.state === 'missing'
        ? 'Quá hạn chưa nộp'
        : cell.state === 'pending'
          ? 'Chưa tới hạn'
          : cell.reason === 'left'
            ? 'Đã rời lớp'
            : cell.reason === 'no-account'
              ? 'Chưa có tài khoản'
              : 'Không được giao bài này';
  const className = `acx-spk-cell is-${cell.state}${cell.state === 'missing' && stale ? ' is-stale' : ''}`;
  const href = speakingSessionHref(cell.session_id);
  const content = href
    ? <Link href={href} className="acx-spk-cell-link" aria-label={aria} title={aria}>{label}</Link>
    : <span aria-label={aria} title={aria}>{label}</span>;
  return <td className={className}>{content}</td>;
}

function FlagGroup({ title, flags }: { title: string; flags: SpeakingFlag[] }) {
  if (!flags.length) return null;
  return (
    <div className="acx-spk-flag-group">
      <span className="acx-spk-flag-heading">{title}</span>
      <ul>
        {flags.map((flag, idx) => (
          <li key={`${flag.code}-${idx}`} className={`acx-spk-flag is-${flag.severity}`}>
            <strong>{flag.label}</strong>
            <span>{flag.why}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ClassSpeakingBoards({ cohortId, activeMemberIds }: Props) {
  const [dailyOpen, setDailyOpen] = useState(false);
  const [perfOpen, setPerfOpen] = useState(false);
  const [days, setDays] = useState<number>(() => (typeof window === 'undefined' ? 21 : defaultSpeakingDailyDays(window.innerWidth)));
  const [showLeft, setShowLeft] = useState(false);

  const [daily, setDaily] = useState<SpeakingDailyPayload | null>(null);
  const [dailyLoading, setDailyLoading] = useState(false);
  const [dailyError, setDailyError] = useState<string | null>(null);
  const [dailyReconciled, setDailyReconciled] = useState(false);

  const [perf, setPerf] = useState<SpeakingPerformancePayload | null>(null);
  const [perfLoading, setPerfLoading] = useState(false);
  const [perfError, setPerfError] = useState<string | null>(null);
  const [perfOpenedWithoutDaily, setPerfOpenedWithoutDaily] = useState(false);

  const dailySeqRef = useRef(0);
  const dailyAbortRef = useRef<AbortController | null>(null);
  const perfSeqRef = useRef(0);
  const perfAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const dailyInFlightRef = useRef(false);
  const pendingPerfAfterDailyRef = useRef(false);
  const perfNeedsRereadRef = useRef(false);

  perfNeedsRereadRef.current = perfOpen && perfOpenedWithoutDaily;

  const cancelDaily = useCallback(() => {
    dailySeqRef.current += 1;
    dailyAbortRef.current?.abort();
    dailyAbortRef.current = null;
    dailyInFlightRef.current = false;
  }, []);

  const cancelPerf = useCallback(() => {
    perfSeqRef.current += 1;
    perfAbortRef.current?.abort();
    perfAbortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelDaily();
      cancelPerf();
    };
  }, [cancelDaily, cancelPerf]);

  const loadPerf = useCallback(async (withoutDaily: boolean) => {
    cancelPerf();
    const seq = perfSeqRef.current;
    const controller = new AbortController();
    perfAbortRef.current = controller;
    setPerfLoading(true);
    setPerfError(null);
    setPerfOpenedWithoutDaily(withoutDaily);
    try {
      const value = await getBrowserJsonAt(
        '/admin/cohorts/{cohort_id}/speaking-performance',
        `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-performance`,
        controller.signal,
      );
      if (!mountedRef.current || seq !== perfSeqRef.current || controller.signal.aborted) return;
      const normalized = normalizeSpeakingPerformancePayload(value);
      if (!normalized) {
        setPerf(null);
        setPerfError('Dữ liệu hiệu suất Speaking không đúng định dạng.');
        return;
      }
      setPerf(normalized);
    } catch (caught) {
      if (!mountedRef.current || seq !== perfSeqRef.current || controller.signal.aborted || isAbortError(caught)) return;
      setPerfError(messageOf(caught));
    } finally {
      if (perfAbortRef.current === controller) perfAbortRef.current = null;
      if (mountedRef.current && seq === perfSeqRef.current) setPerfLoading(false);
    }
  }, [cancelPerf, cohortId]);

  const loadDaily = useCallback(async (wantedDays: number) => {
    cancelDaily();
    const seq = dailySeqRef.current;
    const controller = new AbortController();
    dailyAbortRef.current = controller;
    dailyInFlightRef.current = true;
    setDailyLoading(true);
    setDailyError(null);
    setDailyReconciled(false);
    let succeeded = false;
    try {
      const value = await getBrowserJsonAt(
        '/admin/cohorts/{cohort_id}/speaking-daily',
        `/admin/cohorts/${encodeURIComponent(cohortId)}/speaking-daily?days=${encodeURIComponent(String(wantedDays))}`,
        controller.signal,
      );
      if (!mountedRef.current || seq !== dailySeqRef.current || controller.signal.aborted) return;
      const normalized = normalizeSpeakingDailyPayload(value);
      if (!normalized) {
        setDaily(null);
        setDailyError('Dữ liệu bài Speaking hằng ngày không đúng định dạng.');
        return;
      }
      setDaily(normalized);
      const reconciled = normalized.stale === false;
      setDailyReconciled(reconciled);
      if (reconciled && perfNeedsRereadRef.current) pendingPerfAfterDailyRef.current = true;
      succeeded = reconciled;
    } catch (caught) {
      if (!mountedRef.current || seq !== dailySeqRef.current || controller.signal.aborted || isAbortError(caught)) return;
      setDailyError(messageOf(caught));
    } finally {
      if (dailyAbortRef.current === controller) {
        dailyAbortRef.current = null;
        dailyInFlightRef.current = false;
      }
      if (mountedRef.current && seq === dailySeqRef.current) {
        setDailyLoading(false);
        if (pendingPerfAfterDailyRef.current) {
          pendingPerfAfterDailyRef.current = false;
          void loadPerf(!succeeded);
        }
      }
    }
  }, [cancelDaily, cohortId, loadPerf]);

  // Reset all state & abort pending fetches when switching cohorts.
  useEffect(() => {
    cancelDaily();
    cancelPerf();
    pendingPerfAfterDailyRef.current = false;
    setDailyOpen(false);
    setPerfOpen(false);
    setDaily(null);
    setDailyError(null);
    setDailyLoading(false);
    setDailyReconciled(false);
    setPerf(null);
    setPerfError(null);
    setPerfLoading(false);
    setPerfOpenedWithoutDaily(false);
    setShowLeft(false);
    setDays(typeof window === 'undefined' ? 21 : defaultSpeakingDailyDays(window.innerWidth));
  }, [cohortId, cancelDaily, cancelPerf]);

  const toggleDaily = () => {
    const next = !dailyOpen;
    setDailyOpen(next);
    if (next) {
      void loadDaily(days);
    } else {
      cancelDaily();
      setDailyLoading(false);
      if (pendingPerfAfterDailyRef.current) {
        pendingPerfAfterDailyRef.current = false;
        void loadPerf(true);
      }
    }
  };

  const togglePerf = () => {
    const next = !perfOpen;
    setPerfOpen(next);
    if (next) {
      // B2: when daily is open & still reconciling, queue performance right after daily finishes.
      if (dailyInFlightRef.current) {
        pendingPerfAfterDailyRef.current = true;
        setPerfLoading(true);
        setPerfOpenedWithoutDaily(false);
      } else {
        void loadPerf(!dailyReconciled);
      }
    } else {
      pendingPerfAfterDailyRef.current = false;
      cancelPerf();
      setPerfLoading(false);
    }
  };

  const changeDays = (nextDays: number) => {
    setDays(nextDays);
    // Do NOT trigger a reconcile request while the block is collapsed.
    if (dailyOpen) {
      void loadDaily(nextDays);
    }
  };

  const dayGroups = useMemo(() => (daily ? groupTasksByDay(daily.tasks) : []), [daily]);

  const visibleDailyStudents = useMemo(() => {
    if (!daily) return [];
    if (showLeft || activeMemberIds === null) return daily.students;
    return daily.students.filter((row) => activeMemberIds.has(row.student_id));
  }, [daily, showLeft, activeMemberIds]);

  const visiblePerfItems = useMemo(() => {
    if (!perf) return [];
    if (showLeft || activeMemberIds === null) return perf.items;
    return perf.items.filter((row) => activeMemberIds.has(row.student_id));
  }, [perf, showLeft, activeMemberIds]);

  const dailyStale = Boolean(daily && (daily.stale || dailyError));
  const hasHiddenLeftDaily = Boolean(
    daily && activeMemberIds !== null && daily.students.some((row) => !activeMemberIds.has(row.student_id)),
  );
  const dailyCheckboxVisible = Boolean(dailyOpen && daily && daily.tasks.length > 0 && hasHiddenLeftDaily);
  const hasHiddenLeftPerf = Boolean(
    perf && activeMemberIds !== null && perf.items.some((row) => !activeMemberIds.has(row.student_id)),
  );

  return (
    <div className="acx-spk-boards">
      <section className="acx-spk-card" aria-labelledby="acx-spk-daily-title">
        <div className="acx-spk-head">
          <button
            type="button"
            className="acx-spk-toggle"
            aria-expanded={dailyOpen}
            aria-controls="acx-spk-daily-panel"
            onClick={toggleDaily}
          >
            <span className="acx-spk-chevron" aria-hidden="true">{dailyOpen ? '▾' : '▸'}</span>
            <span>
              <strong id="acx-spk-daily-title">Bài Speaking hằng ngày</strong>
              <small>Lưới bài giao theo ngày hạn nộp giờ Việt Nam</small>
            </span>
          </button>
          <div className="acx-spk-controls">
            <label className="acx-spk-days-label">
              <span>Ngày có bài gần nhất</span>
              <select
                value={days}
                onChange={(event) => changeDays(Number(event.target.value))}
                disabled={dailyLoading}
              >
                {SPEAKING_DAILY_DAYS_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>{opt} ngày có bài gần nhất</option>
                ))}
              </select>
            </label>
            {dailyOpen && (
              <button
                type="button"
                className="adm-btn-secondary adm-btn-sm"
                onClick={() => void loadDaily(days)}
                disabled={dailyLoading}
              >
                Tải lại
              </button>
            )}
          </div>
        </div>

        {dailyOpen && (
          <div id="acx-spk-daily-panel" className="acx-spk-body">
            {daily?.stale && (
              <div className="acd-warning" role="alert">
                Số có thể còn thiếu, tải lại sau.
              </div>
            )}
            {dailyError && (
              <div className="acd-state is-error" role="alert">
                <strong>Không đọc được bảng bài Speaking hằng ngày</strong>
                <span>{dailyError}</span>
                {daily && <span>Đang giữ số của lần tải trước — chưa đối chiếu lại được.</span>}
                <button type="button" className="adm-btn-secondary adm-btn-sm" onClick={() => void loadDaily(days)}>Thử lại</button>
              </div>
            )}
            {dailyLoading && !daily && (
              <div className="acd-state" role="status">Đang tải bài Speaking hằng ngày…</div>
            )}
            {!dailyLoading && !dailyError && daily && daily.tasks.length === 0 && (
              <div className="acd-state">Lớp chưa có bài Speaking hằng ngày.</div>
            )}
            {daily && daily.tasks.length > 0 && (
              <>
                {hasHiddenLeftDaily && (
                  <label className="acx-spk-left-toggle">
                    <input
                      type="checkbox"
                      checked={showLeft}
                      onChange={(event) => setShowLeft(event.target.checked)}
                    />
                    <span>Hiện học viên đã rời lớp</span>
                  </label>
                )}
                <div
                  className="acx-spk-scroll"
                  tabIndex={0}
                  role="region"
                  aria-label="Lưới bài Speaking hằng ngày, có thể cuộn ngang"
                >
                  <table className="acx-spk-table acx-spk-daily-table">
                    <thead>
                      <tr className="acx-spk-day-row">
                        <th className="acx-spk-sticky-col" rowSpan={2}>Học viên</th>
                        {dayGroups.map((group) => (
                          <th key={group.day} colSpan={group.tasks.length} className="acx-spk-day-group">
                            {group.label}
                          </th>
                        ))}
                        <th rowSpan={2}>Đã nộp</th>
                        <th rowSpan={2}>Thiếu</th>
                        <th rowSpan={2}>Chuỗi thiếu</th>
                        <th rowSpan={2}>TB band</th>
                      </tr>
                      <tr>
                        {dayGroups.flatMap((group) => group.tasks.map((task, taskIdx) => (
                          <th key={task.id} className="acx-spk-task-col" title={formatTaskTooltip(task)}>
                            {group.tasks.length > 1 ? `B${taskIdx + 1}` : '·'}
                          </th>
                        )))}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleDailyStudents.length === 0 ? (
                        <tr>
                          <td colSpan={daily.tasks.length + 5} className="acd-muted">
                            Chưa có học viên nào được giao bài trong khoảng này.
                          </td>
                        </tr>
                      ) : visibleDailyStudents.map((row) => {
                        const isLeft = activeMemberIds !== null && !activeMemberIds.has(row.student_id);
                        return (
                          <tr key={row.student_id} className={isLeft ? 'is-left-member' : ''}>
                            <th scope="row" className="acx-spk-sticky-col acx-spk-name-cell">
                              <strong>{row.name || 'Chưa có tên'}</strong>
                              <span className="acx-spk-badges">
                                {!row.activated && <span className="acx-spk-badge is-warning">chưa kích hoạt</span>}
                                {isLeft && <span className="acx-spk-badge is-left">đã rời lớp</span>}
                                {row.activated && row.student_code && <small>{row.student_code}</small>}
                              </span>
                            </th>
                            {row.cells.map((cell, cellIdx) => (
                              <CellMark key={`${row.student_id}-${daily.tasks[cellIdx]?.id ?? cellIdx}`} cell={cell} stale={dailyStale} />
                            ))}
                            <td className="acx-spk-num">{row.done}</td>
                            <td className="acx-spk-num">{row.missing}</td>
                            <td className="acx-spk-num">{row.streak}</td>
                            <td className="acx-spk-num">{formatBand(row.avg_band)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="acx-spk-legend">
                  ✓ = đúng hạn · trễ = nộp sau hạn · thiếu = quá hạn chưa nộp · đang chờ = chưa tới hạn · — = không được giao bài này (vào lớp sau hạn).
                </p>
                <p className="acx-spk-note">
                  Cột là từng bài giao (một ngày có thể có nhiều bài), xếp theo ngày hạn nộp giờ Việt Nam. Học viên mới vào lớp không bị tính thiếu các bài trước khi vào lớp.
                </p>
              </>
            )}
          </div>
        )}
      </section>

      <section className="acx-spk-card" aria-labelledby="acx-spk-perf-title">
        <div className="acx-spk-head">
          <button
            type="button"
            className="acx-spk-toggle"
            aria-expanded={perfOpen}
            aria-controls="acx-spk-perf-panel"
            onClick={togglePerf}
          >
            <span className="acx-spk-chevron" aria-hidden="true">{perfOpen ? '▾' : '▸'}</span>
            <span>
              <strong id="acx-spk-perf-title">Hiệu suất Speaking</strong>
              <small>Tổng hợp toàn bộ bài Speaking (hằng ngày và sau buổi học, gồm bài đã lưu trữ có điểm), không theo bộ chọn ngày.</small>
            </span>
          </button>
          {perfOpen && (
            <div className="acx-spk-controls">
              <button
                type="button"
                className="adm-btn-secondary adm-btn-sm"
                onClick={() => void loadPerf(!dailyReconciled)}
                disabled={perfLoading}
              >
                Tải lại
              </button>
            </div>
          )}
        </div>

        {perfOpen && (
          <div id="acx-spk-perf-panel" className="acx-spk-body">
            {perf?.stale && (
              <div className="acd-warning" role="alert">
                Số có thể còn thiếu, tải lại sau.
              </div>
            )}
            {perfOpenedWithoutDaily && (
              <p className="acx-spk-note">Số bài nộp có thể trễ vài phút so với bảng hằng ngày.</p>
            )}
            {perfError && (
              <div className="acd-state is-error" role="alert">
                <strong>Không đọc được hiệu suất Speaking</strong>
                <span>{perfError}</span>
                <button type="button" className="adm-btn-secondary adm-btn-sm" onClick={() => void loadPerf(!dailyReconciled)}>Thử lại</button>
              </div>
            )}
            {perfLoading && !perf && (
              <div className="acd-state" role="status">Đang tải hiệu suất Speaking…</div>
            )}
            {!perfLoading && !perfError && perf && perf.items.length === 0 && (
              <div className="acd-state">Lớp chưa có bài Speaking nào được nộp.</div>
            )}
            {perf && perf.items.length > 0 && (
              <>
                {(hasHiddenLeftPerf && !dailyCheckboxVisible) && (
                  <label className="acx-spk-left-toggle">
                    <input
                      type="checkbox"
                      checked={showLeft}
                      onChange={(event) => setShowLeft(event.target.checked)}
                    />
                    <span>Hiện học viên đã rời lớp</span>
                  </label>
                )}
                <div
                  className="acx-spk-scroll"
                  tabIndex={0}
                  role="region"
                  aria-label="Bảng hiệu suất Speaking, có thể cuộn ngang"
                >
                  <table className="acx-spk-table acx-spk-perf-table">
                    <thead>
                      <tr>
                        <th className="acx-spk-sticky-col">Học viên</th>
                        <th>Mức độ</th>
                        <th>Band mới nhất</th>
                        <th>TB band</th>
                        <th>Nộp / Giao</th>
                        <th>Trễ</th>
                        <th>Thiếu</th>
                        <th>Cờ lưu ý</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visiblePerfItems.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="acd-muted">Không có học viên nào khớp bộ lọc hiện tại.</td>
                        </tr>
                      ) : visiblePerfItems.map((row) => {
                        const isLeft = activeMemberIds !== null && !activeMemberIds.has(row.student_id);
                        return (
                          <tr key={row.student_id} className={isLeft ? 'is-left-member' : ''}>
                            <th scope="row" className="acx-spk-sticky-col acx-spk-name-cell">
                              <strong>{row.name || 'Chưa có tên'}</strong>
                              <span className="acx-spk-badges">
                                {!row.activated && <span className="acx-spk-badge is-warning">chưa kích hoạt</span>}
                                {isLeft && <span className="acx-spk-badge is-left">đã rời lớp</span>}
                                {row.activated && row.student_code && <small>{row.student_code}</small>}
                              </span>
                            </th>
                            <td>
                              {row.flag_level === 'high' ? (
                                <span className="acx-spk-level is-high">Cần chú ý</span>
                              ) : row.flag_level === 'medium' ? (
                                <span className="acx-spk-level is-medium">Theo dõi</span>
                              ) : (
                                <span className="acd-muted">—</span>
                              )}
                            </td>
                            <td className="acx-spk-num">{formatBand(row.latest_band)}</td>
                            <td className="acx-spk-num">{formatBand(row.avg_band)}</td>
                            <td className="acx-spk-num">{row.submitted}/{row.assigned}</td>
                            <td className="acx-spk-num">{row.late}</td>
                            <td className="acx-spk-num">{row.missing}</td>
                            <td className="acx-spk-flags-cell">
                              {!row.activated ? (
                                <span className="acx-spk-badge is-warning">chưa kích hoạt</span>
                              ) : (row.student_flags.length > 0 || row.work_flags.length > 0) ? (
                                <>
                                  <FlagGroup title="Học viên" flags={row.student_flags} />
                                  <FlagGroup title="Kỹ thuật" flags={row.work_flags} />
                                </>
                              ) : (
                                <span className="acd-muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
