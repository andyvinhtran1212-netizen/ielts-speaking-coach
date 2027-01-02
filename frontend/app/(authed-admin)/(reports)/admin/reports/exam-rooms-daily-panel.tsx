'use client';

// Mục 1267 · ROOM-SWITCH-DAILY-1 (D-1662): independent read-only daily table on /admin/reports.
import { useEffect, useState } from 'react';

import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';

export type ExamRoomsDailyResponse = ApiGetJson<'/admin/dashboard/exam-rooms'>;
export type ExamRoomItem = ExamRoomsDailyResponse['rooms'][number];
export type ExamRoomBucket = NonNullable<ExamRoomItem['last_7']>;

type PanelLoad =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; data: ExamRoomsDailyResponse };

function isExamRoomsResponse(raw: unknown): raw is ExamRoomsDailyResponse {
  return Boolean(
    raw
    && typeof raw === 'object'
    && Array.isArray((raw as { rooms?: unknown }).rooms)
    && typeof (raw as { disclaimer?: unknown }).disclaimer === 'string',
  );
}

function formatRate(bucket: ExamRoomBucket | null | undefined): string {
  if (!bucket) return '—';
  if (bucket.mature === 0) return '0 lượt đã qua 24 giờ';
  const pct = bucket.submit_rate != null ? `${Math.round(bucket.submit_rate * 100)}%` : '—';
  const base = `${pct} (${bucket.submitted_mature}/${bucket.mature})`;
  return bucket.low_volume ? `${base} · còn ít lượt` : base;
}

function formatMinutes(value: number | null | undefined, includesGrading: boolean): string {
  if (value == null) return '—';
  const formatted = `${value.toLocaleString('vi-VN')} phút`;
  return includesGrading ? `${formatted} (gồm thời gian chấm)` : formatted;
}

function statusLabel(status: ExamRoomItem['status']): string {
  if (status === 'not_open') return 'chưa mở';
  if (status === 'unavailable') return 'chưa đọc được';
  return '';
}

function extraMetrics(room: ExamRoomItem, bucket: ExamRoomBucket | null | undefined): string {
  if (!bucket) return '—';
  const parts: string[] = [];
  if (bucket.open > 0) parts.push(`đang mở: ${bucket.open}`);
  if (room.has_restarted && bucket.restarted != null) parts.push(`bắt đầu lại: ${bucket.restarted}`);
  if (room.has_speaking_split) {
    if (bucket.no_answer != null) parts.push(`chưa trả lời: ${bucket.no_answer}`);
    if (bucket.answered_incomplete != null) parts.push(`đã trả lời chưa xong: ${bucket.answered_incomplete}`);
  }
  return parts.length ? parts.join(' · ') : '—';
}

export function ExamRoomsDailyPanel({ days = 28 }: { days?: number }) {
  const [load, setLoad] = useState<PanelLoad>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const controller = new AbortController();
    setLoad({ kind: 'loading' });
    (async () => {
      try {
        const raw = await getBrowserJson('/admin/dashboard/exam-rooms', new URLSearchParams({ days: String(days) }), controller.signal);
        if (controller.signal.aborted) return;
        if (!isExamRoomsResponse(raw)) {
          setLoad({ kind: 'error' });
          return;
        }
        setLoad({ kind: 'ready', data: raw });
      } catch (caught) {
        if (controller.signal.aborted) return;
        console.warn('[admin-reports] exam-rooms load failed', caught);
        setLoad({ kind: 'error' });
      }
    })();
    return () => controller.abort();
  }, [days, attempt]);

  return (
    <section className="rep-figure" aria-labelledby="rep-exam-rooms">
      <h2 id="rep-exam-rooms">Phòng thi theo ngày ({days} ngày gần nhất)</h2>
      {load.kind === 'loading' ? <p className="rep-muted" role="status">Đang tải số liệu phòng thi…</p> : null}
      {load.kind === 'error' ? (
        <div className="rep-error" role="alert">
          <p>Chưa đọc được bảng phòng thi theo ngày.</p>
          <div className="rep-actions">
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>Tải lại</button>
          </div>
        </div>
      ) : null}
      {load.kind === 'ready' ? (
        <>
          <p className="rep-warning" role="note">{load.data.disclaimer}</p>
          {load.data.excluded_accounts_failed ? (
            <p className="rep-warning" role="note">
              Chưa đọc được danh sách nhân viên và tài khoản thử, nên số dưới đây có thể gồm cả lượt của họ.
            </p>
          ) : null}
          <div className="rep-table-wrap">
            <table className="rep-table">
              <thead>
                <tr>
                  <th scope="col">Phòng</th>
                  <th scope="col">7 ngày gần nhất</th>
                  <th scope="col">7 ngày trước</th>
                  <th scope="col">Trung vị nộp (7 ngày gần nhất)</th>
                  <th scope="col">Chi tiết 7 ngày gần nhất</th>
                  <th scope="col">Theo ngày</th>
                </tr>
              </thead>
              <tbody>
                {load.data.rooms.map((room) => {
                  const open = Boolean(expanded[room.key]);
                  if (room.status !== 'ok') {
                    return (
                      <tr key={room.key}>
                        <th scope="row">{room.label}</th>
                        <td colSpan={5}>{statusLabel(room.status)}{room.note ? ` · ${room.note}` : ''}</td>
                      </tr>
                    );
                  }
                  return (
                    <RoomRows
                      key={room.key}
                      room={room}
                      open={open}
                      onToggle={() => setExpanded((prev) => ({ ...prev, [room.key]: !prev[room.key] }))}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="rep-source">
            Tỉ lệ chỉ tính trên lượt bắt đầu đã quá 24 giờ; lượt chưa đủ 24 giờ chưa nộp ghi “đang mở”. Dưới 20 lượt ghi “còn ít lượt” (không tô màu).
          </p>
        </>
      ) : null}
    </section>
  );
}

function RoomRows({
  room,
  open,
  onToggle,
}: {
  room: ExamRoomItem;
  open: boolean;
  onToggle: () => void;
}) {
  const detailsId = `rep-exam-room-days-${room.key}`;
  return (
    <>
      <tr>
        <th scope="row">
          {room.label}
          {room.note ? <div className="rep-muted">{room.note}</div> : null}
        </th>
        <td>{formatRate(room.last_7)}</td>
        <td>{formatRate(room.prev_7)}</td>
        <td>{formatMinutes(room.last_7?.median_minutes, Boolean(room.median_includes_grading))}</td>
        <td>{extraMetrics(room, room.last_7)}</td>
        <td>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={onToggle}
          >
            {open ? 'Thu gọn' : 'Xem từng ngày'}
          </button>
        </td>
      </tr>
      {open ? (
        <tr id={detailsId}>
          <td colSpan={6}>
            <div className="rep-table-wrap">
              <table className="rep-table">
                <thead>
                  <tr>
                    <th scope="col">Ngày (VN)</th>
                    <th scope="col">Bắt đầu</th>
                    <th scope="col">Đã nộp</th>
                    <th scope="col">{room.unsubmitted_label || 'Chưa nộp sau 24 giờ'}</th>
                    <th scope="col">Đang mở</th>
                    {room.has_restarted ? <th scope="col">Bắt đầu lại</th> : null}
                    {room.has_speaking_split ? <th scope="col">Chưa trả lời</th> : null}
                    {room.has_speaking_split ? <th scope="col">Đã trả lời chưa xong</th> : null}
                    <th scope="col">Trung vị (phút)</th>
                  </tr>
                </thead>
                <tbody>
                  {[...(room.days ?? [])].reverse().map((day) => (
                    <tr key={day.date}>
                      <th scope="row">{day.date}</th>
                      <td>{day.started}</td>
                      <td>{day.submitted}</td>
                      <td>{day.unsubmitted_after_24h}</td>
                      <td>{day.open}</td>
                      {room.has_restarted ? <td>{day.restarted ?? 0}</td> : null}
                      {room.has_speaking_split ? <td>{day.no_answer ?? 0}</td> : null}
                      {room.has_speaking_split ? <td>{day.answered_incomplete ?? 0}</td> : null}
                      <td>{formatMinutes(day.median_minutes, Boolean(room.median_includes_grading))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
