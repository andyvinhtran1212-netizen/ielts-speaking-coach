'use client';

// Việc cần làm (ADMINIA-0074 FR-090…093; sheet AdminViecCanLam; G09-T18 part B).
// Reads GET /admin/attention (G09-T06) and, best-effort, GET /admin/settings/thresholds
// for the configured inactive_days threshold. Each queue row has its own
// state: a failed source turns only that row into a warning with "chưa có"
// and its own reload; a count is never replaced by 0. Links appear only for
// pages that are live.
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  dayText,
  extractInactiveDays,
  hoursText,
  inactiveTileCopy,
  lessonText,
  liveHref,
  normalizeAttention,
  percentText,
  summaryText,
  timeText,
  visibleRows,
  waitedText,
  type Attention,
  type OpsWeek as OpsWeekData,
  type QueueKey,
  type QueueRowDef,
} from '@/lib/admin-todo-model.mjs';
import { INSTRUCTOR_ATTENTION_UPDATED_EVENT } from '@/lib/admin-frame-model.mjs';
import { getBrowserJson, getBrowserJsonAt } from '@/lib/browser-api';
import { instructorApiPath } from '@/lib/instructor-dashboard-model.mjs';

type Role = 'admin' | 'instructor';
type Load = { kind: 'loading' } | { kind: 'error'; at: Date } | { kind: 'ready'; data: Attention; inactiveDays: number | null; at: Date };

async function readAttentionRaw(endpoint: string, role: Role, signal: AbortSignal): Promise<{ raw: unknown; data: Attention | null }> {
  const raw = role === 'instructor'
    ? await getBrowserJsonAt('/instructor/attention', endpoint, signal)
    : await getBrowserJson('/admin/attention', undefined, signal);
  return { raw, data: normalizeAttention(raw, { role }) };
}

export function AdminTodo() {
  return <AttentionWorkspace role="admin" />;
}

export function InstructorTodo({
  asInstructor = null,
  onUnauthorized,
}: {
  asInstructor?: string | null;
  onUnauthorized?: (caught: unknown) => boolean;
}) {
  return <AttentionWorkspace role="instructor" asInstructor={asInstructor} onUnauthorized={onUnauthorized} />;
}

function AttentionWorkspace({
  role,
  asInstructor = null,
  onUnauthorized,
}: {
  role: Role;
  asInstructor?: string | null;
  onUnauthorized?: (caught: unknown) => boolean;
}) {
  const isInstructor = role === 'instructor';
  const endpoint = isInstructor ? instructorApiPath('/instructor/attention', asInstructor) : '/admin/attention';
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const loadKindRef = useRef<Load['kind']>('loading');
  const refreshEpochRef = useRef(0);
  const [rowTried, setRowTried] = useState<Partial<Record<QueueKey, Date>>>({});
  const [rowBusy, setRowBusy] = useState<Partial<Record<QueueKey, true>>>({});
  const fullRequest = useRef<AbortController | null>(null);
  const rowRequests = useRef<Partial<Record<QueueKey, AbortController>>>({});
  const rawQueuesRef = useRef<Record<string, unknown>>({});
  const endpointRef = useRef(endpoint);

  const cancelRequests = useCallback(() => {
    fullRequest.current?.abort();
    fullRequest.current = null;
    for (const request of Object.values(rowRequests.current)) request.abort();
    rowRequests.current = {};
  }, []);

  const refresh = useCallback(async () => {
    cancelRequests();
    refreshEpochRef.current += 1;
    const request = new AbortController();
    fullRequest.current = request;
    setRowBusy({});
    rawQueuesRef.current = {};
    try {
      const [rawAttention, rawThresholds] = await Promise.all([
        isInstructor
          ? getBrowserJsonAt('/instructor/attention', endpoint, request.signal)
          : getBrowserJson('/admin/attention', undefined, request.signal),
        isInstructor
          ? Promise.resolve(null)
          : getBrowserJson('/admin/settings/thresholds', undefined, request.signal).catch(() => null),
      ]);
      if (request.signal.aborted) return;
      const data = normalizeAttention(rawAttention, { role });
      if (data) {
        const rawQueues = (rawAttention as { queues?: Record<string, unknown> } | null)?.queues;
        rawQueuesRef.current = rawQueues && typeof rawQueues === 'object' ? { ...rawQueues } : {};
        if (isInstructor && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(INSTRUCTOR_ATTENTION_UPDATED_EVENT, {
            detail: { endpoint, body: rawAttention },
          }));
        }
        const inactiveDays = data.thresholdsFailed ? null : (data.ops?.inactiveDays ?? extractInactiveDays(rawThresholds));
        loadKindRef.current = 'ready';
        setLoad({ kind: 'ready', data, inactiveDays, at: new Date() });
      } else {
        console.warn('[admin-todo] foreign shape');
        if (isInstructor && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(INSTRUCTOR_ATTENTION_UPDATED_EVENT, {
            detail: { endpoint, failed: true, status: null },
          }));
        }
        loadKindRef.current = 'error';
        setLoad({ kind: 'error', at: new Date() });
      }
    } catch (caught) {
      if (request.signal.aborted) return;
      if (isInstructor && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(INSTRUCTOR_ATTENTION_UPDATED_EVENT, {
          detail: { endpoint, failed: true, status: (caught as { status?: number })?.status ?? null },
        }));
      }
      if (onUnauthorized?.(caught)) return;
      console.warn('[admin-todo] load failed', caught);
      loadKindRef.current = 'error';
      setLoad({ kind: 'error', at: new Date() });
    } finally {
      if (fullRequest.current === request) fullRequest.current = null;
    }
    setRowTried({});
  }, [cancelRequests, endpoint, isInstructor, onUnauthorized, role]);

  useEffect(() => {
    if (endpointRef.current !== endpoint) {
      endpointRef.current = endpoint;
      loadKindRef.current = 'loading';
      setLoad({ kind: 'loading' });
    }
    void refresh();
    // The account-keyed AdminAccessGate also unmounts this view on a session change.
    return cancelRequests;
  }, [cancelRequests, endpoint, refresh]);

  /**
   * "Tải lại dòng này": reads again and takes only that row from the answer.
   * A full read or a newer retry of the same row aborts the old retry.
   */
  const reloadRow = async (key: QueueKey) => {
    if (loadKindRef.current !== 'ready') return;
    rowRequests.current[key]?.abort();
    const capturedEpoch = refreshEpochRef.current;
    const request = new AbortController();
    rowRequests.current[key] = request;
    setRowBusy((prev) => ({ ...prev, [key]: true }));
    let fresh: Attention | null = null;
    let rawRow: unknown = undefined;
    try {
      const read = await readAttentionRaw(endpoint, role, request.signal);
      fresh = read.data;
      const rawQueues = (read.raw as { queues?: Record<string, unknown> } | null)?.queues;
      if (rawQueues && typeof rawQueues === 'object') rawRow = rawQueues[key];
    } catch (caught) {
      if (!request.signal.aborted && onUnauthorized?.(caught)) return;
      if (!request.signal.aborted) console.warn('[admin-todo] row reload failed', key, caught);
    }
    if (request.signal.aborted) return;
    if (rowRequests.current[key] === request) delete rowRequests.current[key];
    const stillReady = fullRequest.current === null
      && capturedEpoch === refreshEpochRef.current
      && loadKindRef.current === 'ready';
    if (fresh && stillReady) {
      const row = fresh.queues[key];
      if (rawRow !== undefined) {
        rawQueuesRef.current = { ...rawQueuesRef.current, [key]: rawRow };
        if (isInstructor && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(INSTRUCTOR_ATTENTION_UPDATED_EVENT, {
            detail: { endpoint, body: { queues: rawQueuesRef.current } },
          }));
        }
      }
      setLoad((prev) => (prev.kind === 'ready'
        ? { ...prev, data: { ...prev.data, queues: { ...prev.data.queues, [key]: row } } }
        : prev));
    }
    if (stillReady) setRowTried((prev) => ({ ...prev, [key]: new Date() }));
    setRowBusy((prev) => { const next = { ...prev }; delete next[key]; return next; });
  };

  const now = new Date();
  const title = isInstructor ? 'Việc của tôi' : 'Việc cần làm';
  const Shell = isInstructor ? 'section' : 'main';
  return (
    <Shell className="todo-shell" aria-label={isInstructor ? title : undefined}>
      <header className="todo-header">
        <div>
          <h1>{title}</h1>
          <p className="subtitle">
            {dayText(now)}
            {load.kind === 'ready' ? ` · cập nhật lúc ${timeText(load.at)} · ${summaryText(load.data, role)}` : null}
            {load.kind === 'ready' && !load.data.thresholdsFailed && !isInstructor
              ? '. Việc vượt ngưỡng ở Cài đặt › Ngưỡng vận hành được tô màu đánh dấu.'
              : null}
          </p>
        </div>
        <button type="button" className="btn-secondary" onClick={() => void refresh()}>Làm mới</button>
      </header>

      {load.kind === 'loading' ? <p className="todo-muted" role="status">Đang tải {isInstructor ? 'việc của tôi' : 'việc cần làm'}…</p> : null}
      {load.kind === 'error' ? (
        <div className="todo-error" role="alert">
          <h2>Chưa tải được {isInstructor ? 'việc của tôi' : 'việc cần làm'}</h2>
          <p>Lần thử cuối {timeText(load.at)}. Các trang hàng chờ vẫn mở được trực tiếp từ thanh bên.</p>
          <button type="button" className="btn-secondary" onClick={() => void refresh()}>Tải lại</button>
        </div>
      ) : null}
      {load.kind === 'ready' ? (
        <>
          {load.data.thresholdsFailed ? (
            <p className="todo-warning" role="note">Chưa đọc được ngưỡng vận hành, nên chưa tô các dòng quá hạn.</p>
          ) : null}
          <QueueTable data={load.data} role={role} asInstructor={asInstructor} at={load.at} tried={rowTried} busy={rowBusy} onReload={reloadRow} now={now} />
          <ClassesWeek data={load.data} role={role} asInstructor={asInstructor} now={now} />
          <AttentionLearners data={load.data} role={role} />
          {!isInstructor && load.data.ops ? <OpsWeek ops={load.data.ops} inactiveDays={load.inactiveDays} /> : null}
          {!isInstructor ? (
            <p className="todo-foot">
              Công tắc chọn model AI không nằm ở trang này
              {liveHref('/admin/ai-models') ? <>: vào <a href="/admin/ai-models">Hệ thống › AI và mô hình</a>.</> : '.'}
            </p>
          ) : null}
        </>
      ) : null}
    </Shell>
  );
}

function QueueTable({ data, role, asInstructor, at, tried, busy, onReload, now }: {
  data: Attention; role: Role; asInstructor: string | null; at: Date; tried: Partial<Record<QueueKey, Date>>; busy: Partial<Record<QueueKey, true>>;
  onReload: (key: QueueKey) => void; now: Date;
}) {
  const rows = visibleRows(data, role);
  const empty = rows.every((r) => data.queues[r.key].state === 'ok' && data.queues[r.key].count === 0);
  return (
    <section className="todo-block" aria-labelledby="todo-queues">
      <h2 id="todo-queues" className="todo-visually-hidden">Hàng chờ</h2>
      {empty ? (
        <div className="todo-calm">
          <p className="todo-calm-title">Không còn việc nào đang chờ</p>
          <p>Việc mới sẽ hiện ở đây ngay khi có.</p>
        </div>
      ) : null}
      <div className="todo-table-wrap">
        <table className="todo-table">
          <thead>
            <tr><th scope="col">Việc</th><th scope="col">Đang chờ</th><th scope="col">Việc cũ nhất đã chờ</th><th scope="col">Lối vào</th></tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <QueueRow key={row.key} row={row} data={data} asInstructor={asInstructor} at={tried[row.key] ?? at} busy={busy[row.key] === true} onReload={onReload} now={now} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function QueueRow({ row, data, asInstructor, at, busy, onReload, now }: {
  row: QueueRowDef; data: Attention; asInstructor: string | null; at: Date; busy: boolean; onReload: (key: QueueKey) => void; now: Date;
}) {
  const q = data.queues[row.key];
  const href = liveHref(row.href, asInstructor);
  const entry = href ? <a href={href}>Mở {row.label}</a> : null;
  if (q.state === 'error') {
    return (
      <tr className="is-warning">
        <th scope="row">
          <span className="todo-flag">Cảnh báo</span> {row.label}
          <span className="todo-row-note">Chưa tải được số này. Các dòng khác vẫn đúng.</span>
        </th>
        <td>chưa có</td>
        <td>Lần thử cuối {timeText(at)}</td>
        <td className="todo-entry">
          <button type="button" className="todo-link-button" disabled={busy} onClick={() => onReload(row.key)}>
            {busy ? 'Đang tải lại…' : 'Tải lại dòng này'}
          </button>
          {entry}
        </td>
      </tr>
    );
  }
  if (q.state === 'unavailable') {
    return (
      <tr className="is-muted">
        <th scope="row">{row.label}</th>
        <td>chưa có</td>
        <td>chưa có trên hệ thống</td>
        <td className="todo-entry">{entry}</td>
      </tr>
    );
  }
  const none = q.count === 0;
  const waited = waitedText(q.oldestAt, now);
  let shown: string = none ? 'Không có' : (q.count ?? 0).toLocaleString('vi-VN');
  if (row.key === 'writing_review' && !none) {
    shown = `Writing ${shown} · AI lỗi cần chấm tay ${q.aiFailed == null ? 'chưa có' : q.aiFailed.toLocaleString('vi-VN')}`;
  }
  const overdue = q.overdue && !data.thresholdsFailed;
  return (
    <tr className={none ? 'is-muted' : overdue ? 'is-overdue' : undefined}>
      <th scope="row">{row.label}</th>
      <td>{shown}</td>
      <td>{none ? 'không có việc chờ' : waited ? `${waited}${overdue ? ' · quá hạn' : ''}` : 'chưa có'}</td>
      <td className="todo-entry">{entry}</td>
    </tr>
  );
}

function Missing({ title, onAgainLabel }: { title: string; onAgainLabel?: string }) {
  return (
    <p className="todo-missing"><strong>chưa có</strong> · {title}{onAgainLabel ? ` ${onAgainLabel}` : ''}</p>
  );
}

function ClassesWeek({ data, role, asInstructor, now }: { data: Attention; role: Role; asInstructor: string | null; now: Date }) {
  const isInstructor = role === 'instructor';
  const classesHref = isInstructor ? liveHref('/instructor?tab=classes', asInstructor) : liveHref('/admin/classes');
  const assignHref = isInstructor ? liveHref('/instructor?tab=assign', asInstructor) : null;
  const list = data.classes;
  return (
    <section className="todo-block" aria-labelledby="todo-classes">
      <div className="todo-block-head">
        <h2 id="todo-classes">Lớp hôm nay và tuần này{list ? ` · buổi sắp tới của ${list.length} lớp` : ''}</h2>
        {classesHref ? <a href={classesHref}>Mở danh sách lớp</a> : null}
      </div>
      {list == null ? <Missing title="chưa đọc được buổi học của các lớp. Bấm Làm mới để thử lại." /> : null}
      {list && !list.length ? <p className="todo-muted">Không lớp nào có buổi học trong 7 ngày tới.</p> : null}
      {list && list.length ? (
        <div className="todo-table-wrap">
          <table className="todo-table">
            <thead>
              <tr><th scope="col">Lớp</th><th scope="col">Buổi</th><th scope="col">Bài giao buổi này</th><th scope="col">Chờ duyệt, cần xong trước buổi</th><th scope="col">Lối vào</th></tr>
            </thead>
            <tbody>
              {list.map((c) => {
                const classHref = isInstructor ? classesHref : liveHref(`/admin/classes/${encodeURIComponent(c.id)}`);
                const homeworkHref = isInstructor ? assignHref : (classHref ? `${classHref}?tab=homework` : null);
                const resultHref = !isInstructor && classHref && c.lastAssignmentId
                  ? `${classHref}?tab=homework&assignment_id=${encodeURIComponent(c.lastAssignmentId)}`
                  : null;
                return (
                  <tr key={c.id}>
                    <th scope="row">{c.name ? `Lớp ${c.name}` : 'Lớp chưa đặt tên'}</th>
                    <td>
                      {lessonText(c.next, now)}
                      {c.following ? <span className="todo-row-note">Sau đó: {lessonText(c.following, now)}</span> : null}
                    </td>
                    <td className={c.hasAssignment ? undefined : 'is-flag'}>{c.hasAssignment ? 'Đã giao' : 'Chưa có bài giao'}</td>
                    <td className={c.pendingReview ? 'is-flag' : undefined}>{c.pendingReview ? `${c.pendingReview} bài` : 'Không có'}</td>
                    <td className="todo-entry">
                      {classHref ? <a href={classHref}>Mở lớp</a> : null}
                      {/* FR-091: "Giao bài…" lives in the class's Bài tập tab ("Giao bài lớp"). */}
                      {homeworkHref ? <a href={homeworkHref}>Giao bài…</a> : null}
                      {resultHref ? <a href={resultHref}>Xem kết quả bài giao</a> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function AttentionLearners({ data, role }: { data: Attention; role: Role }) {
  const isInstructor = role === 'instructor';
  const list = data.learners;
  const partial = data.attentionPartial;
  return (
    <section className="todo-block" aria-labelledby="todo-attention">
      <div className="todo-block-head">
        <h2 id="todo-attention">Cần chú ý tuần này{list ? ` · ${list.length} học viên` : ''}</h2>
      </div>
      <p className="todo-muted">Một học viên nhiều lý do thì hiện một dòng, ghi đủ lý do. Tối đa 8 người, xếp theo số lý do rồi theo tên.</p>
      {list == null ? <Missing title="chưa đọc được danh sách cần chú ý. Bấm Làm mới để thử lại." /> : null}
      {list != null && partial ? (
        <p className="todo-warning" role="note">Chưa đọc được đủ nguồn cần chú ý. Danh sách dưới đây có thể chưa đầy đủ. Bấm Làm mới để thử lại.</p>
      ) : null}
      {list && !list.length && !partial ? <p className="todo-muted">Tuần này không có học viên nào cần chú ý.</p> : null}
      {list && list.length ? (
        <div className="todo-table-wrap">
          <table className="todo-table">
            <thead><tr><th scope="col">Học viên</th><th scope="col">Lý do</th><th scope="col">Lối vào</th></tr></thead>
            <tbody>
              {list.map((l) => {
                const profile = isInstructor ? null : liveHref(`/admin/learners/${encodeURIComponent(l.ref)}`);
                return (
                  <tr key={l.ref}>
                    <th scope="row">
                      {l.name}
                      {l.cohort?.name ? <span className="todo-row-note">Lớp {l.cohort.name}</span> : null}
                    </th>
                    <td>{l.reasons.length ? l.reasons.join(' · ') : 'chưa có'}</td>
                    <td className="todo-entry">{profile ? <a href={profile}>Mở hồ sơ</a> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function OpsWeek({ ops, inactiveDays }: { ops: OpsWeekData; inactiveDays: number | null }) {
  const inactiveCopy = inactiveTileCopy(inactiveDays);
  const lowest = ops.lowestCohortId ? liveHref(`/admin/classes/${encodeURIComponent(ops.lowestCohortId)}`) : null;
  const queue = liveHref('/admin/writing/queue');
  const reports = liveHref('/admin/reports?tab=hoat-dong');
  return (
    <section className="todo-block" aria-labelledby="todo-ops">
      <div className="todo-block-head">
        <h2 id="todo-ops">Vận hành tuần này · 7 ngày qua</h2>
        {reports ? <a href={reports}>Xem đầy đủ trong Báo cáo › Hoạt động học viên</a> : null}
      </div>
      <div className="todo-tiles">
        <div className="todo-tile">
          <p className="todo-tile-label">Nộp đúng hạn</p>
          <p className={ops.onTimeRate == null ? 'todo-tile-value is-missing' : 'todo-tile-value'}>{ops.onTimeRate == null ? 'chưa có' : percentText(ops.onTimeRate)}</p>
          <p className="todo-tile-note">bài giao có hạn trong tuần, nộp trước hạn</p>
          {lowest ? <a href={lowest}>Mở lớp có tỉ lệ thấp nhất ›</a> : null}
        </div>
        <div className="todo-tile">
          <p className="todo-tile-label">{inactiveCopy.label}</p>
          <p className={ops.inactiveLearners == null ? 'todo-tile-value is-missing' : 'todo-tile-value'}>{ops.inactiveLearners == null ? 'chưa có' : `${ops.inactiveLearners.toLocaleString('vi-VN')} học viên`}</p>
          <p className="todo-tile-note">{inactiveCopy.note}</p>
        </div>
        <div className="todo-tile">
          <p className="todo-tile-label">Trung vị thời gian chờ duyệt</p>
          <p className={ops.reviewWaitHours == null ? 'todo-tile-value is-missing' : 'todo-tile-value'}>{ops.reviewWaitHours == null ? 'chưa có' : `${hoursText(ops.reviewWaitHours)} giờ`}</p>
          <p className="todo-tile-note">Writing của lớp offline, từ lúc AI chấm xong tới lúc trả</p>
          {queue ? <a href={queue}>Mở hàng chờ duyệt ›</a> : null}
        </div>
      </div>
    </section>
  );
}
