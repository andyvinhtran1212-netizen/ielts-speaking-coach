'use client';

import { useCallback, useEffect, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';
import {
  normalizeCorrectionContentHealth,
  normalizeCorrectionPerformance,
  normalizeCorrectionTimeline,
} from '@/lib/admin-mock-corrections-model.mjs';

type Performance = ReturnType<typeof normalizeCorrectionPerformance>;
type Health = ReturnType<typeof normalizeCorrectionContentHealth>;
type Timeline = ReturnType<typeof normalizeCorrectionTimeline>;

const STATE_LABEL: Record<string, string> = {
  RESULT_ONLY: 'Mới xem kết quả',
  EVIDENCE_ATTEMPTED: 'Đã tự tìm bằng chứng',
  LOCATION_HINT_SEEN: 'Đã xem vị trí',
  DECISIVE_HINT_SEEN: 'Đã xem gợi ý quyết định',
  FULL_EXPLANATION_SEEN: 'Đã mở lời giải',
  CORRECTION_OUTPUT_SUBMITTED: 'Đã nộp bài sửa',
  CORRECTION_VERIFIED: 'Đã qua bài sửa cùng nguồn',
  TRANSFER_PASSED: 'Đã qua bài áp dụng',
  RETEST_SCHEDULED: 'Đã hẹn làm lại',
  MASTERED: 'Đã vững',
  REOPENED: 'Mở lại',
};

const FUNNEL_STEP_LABEL: Record<string, string> = {
  result_seen: 'Đã xem kết quả',
  evidence_attempted: 'Đã tự tìm bằng chứng',
  location_hint_seen: 'Đã xem vị trí',
  decisive_hint_seen: 'Đã xem gợi ý quyết định',
  full_explanation_seen: 'Đã mở lời giải',
  correction_output_submitted: 'Đã nộp bài sửa',
  correction_verified: 'Đã qua bài sửa cùng nguồn',
  transfer_passed: 'Đã qua bài áp dụng',
};

const EVENT_NAME_LABEL: Record<string, string> = {
  correction_result_seen: 'Đã xem kết quả',
  evidence_attempt_submitted: 'Đã gửi bằng chứng tự tìm',
  hint_revealed: 'Đã mở gợi ý',
  full_explanation_opened: 'Đã mở lời giải đầy đủ',
  correction_output_submitted: 'Đã nộp bài sửa',
};

const RIGHTS_STATUS_LABEL: Record<string, string> = {
  APPROVED: 'Bản quyền đã duyệt',
  RIGHTS_APPROVED: 'Bản quyền đã duyệt',
  BLOCKED_PENDING_RIGHTS_REVIEW: 'Chờ duyệt bản quyền',
  PENDING: 'Chờ duyệt bản quyền',
  BLOCKED: 'Khoá bản quyền',
  REJECTED: 'Từ chối bản quyền',
};

const EDITORIAL_STATUS_LABEL: Record<string, string> = {
  APPROVED: 'Nội dung đã duyệt',
  EDITORIAL_APPROVED: 'Nội dung đã duyệt',
  GENERATED_REQUIRES_EDITORIAL_REVIEW: 'Chờ duyệt biên tập',
  DRAFT: 'Bản nháp biên tập',
  PENDING: 'Chờ duyệt biên tập',
  BLOCKED: 'Khoá biên tập',
  REJECTED: 'Từ chối biên tập',
};

const SELF_ATTRIBUTION_LABEL: Record<string, string> = {
  SA_GUESSED: 'Đoán',
  SA_DID_NOT_KNOW_WORD: 'Không biết từ vựng',
  SA_COULD_NOT_LOCATE: 'Không tìm thấy vị trí thông tin',
  SA_DID_NOT_PARSE_SENTENCE: 'Không hiểu cấu trúc câu',
  SA_MISSED_PARAPHRASE: 'Bỏ sót cách diễn đạt tương đương',
  SA_CHOSE_MENTIONED_DISTRACTOR: 'Chọn nhầm bẫy được nhắc trong bài',
  SA_LOST_AUDIO_POSITION: 'Bị lạc mạch khi nghe',
  SA_COULD_NOT_HEAR_CHUNK: 'Không nghe rõ cụm từ',
  SA_FORGOT_BEFORE_ANSWERING: 'Quên trước khi điền đáp án',
  SA_ANSWER_FORM_OR_SPELLING: 'Sai dạng từ hoặc chính tả',
  SA_RAN_OUT_OF_TIME: 'Thiếu thời gian',
  SA_CHANGED_FROM_RIGHT_TO_WRONG: 'Đổi từ đáp án đúng sang sai',
  SA_TECHNICAL_PROBLEM: 'Lỗi kỹ thuật',
  SA_OTHER: 'Chưa rõ lý do',
};

const SKILL_LABEL: Record<string, string> = {
  reading: 'Reading',
  listening: 'Listening',
};

function unknownRawTitle(map: Record<string, string>, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && !Object.hasOwn(map, trimmed) ? trimmed : undefined;
}

function mapLabel(map: Record<string, string>, value: unknown, emptyFallback: string, unknownFallback = 'Đang cập nhật'): string {
  if (typeof value !== 'string' || !value.trim()) return emptyFallback;
  const trimmed = value.trim();
  return Object.hasOwn(map, trimmed) ? map[trimmed] : unknownFallback;
}

function percent(value: unknown) {
  return value == null ? '—' : `${Math.round(Number(value) * 100)}%`;
}

export function AdminMockCorrections() {
  const [learnerId, setLearnerId] = useState('');
  const [skill, setSkill] = useState('');
  const [classAssignmentId, setClassAssignmentId] = useState('');
  const [mockExamId, setMockExamId] = useState('');
  const [performance, setPerformance] = useState<Performance>(null);
  const [health, setHealth] = useState<Health>(null);
  const [timeline, setTimeline] = useState<Timeline>(null);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError(''); setTimeline(null); setSelectedId('');
    const params = new URLSearchParams();
    if (learnerId.trim()) params.set('learner_id', learnerId.trim());
    if (skill) params.set('skill', skill);
    if (classAssignmentId.trim()) params.set('class_assignment_id', classAssignmentId.trim());
    if (mockExamId.trim()) params.set('mock_exam_id', mockExamId.trim());
    try {
      const [rawPerformance, rawHealth] = await Promise.all([
        window.api.get<unknown>(`/admin/mock-corrections/performance${params.size ? `?${params}` : ''}`),
        window.api.get<unknown>('/admin/mock-corrections/content-health'),
      ]);
      const nextPerformance = normalizeCorrectionPerformance(rawPerformance);
      const nextHealth = normalizeCorrectionContentHealth(rawHealth);
      if (!nextPerformance || !nextHealth) throw new Error('Dữ liệu tổng hợp sửa lỗi sai định dạng hệ thống.');
      setPerformance(nextPerformance); setHealth(nextHealth);
    } catch (caught) {
      setError(messageOf(caught));
    } finally { setLoading(false); }
  }, [classAssignmentId, learnerId, mockExamId, skill]);

  // Filters are submitted explicitly; do not refetch on every keystroke.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, []);

  const openTimeline = async (itemId: string) => {
    setSelectedId(itemId); setTimeline(null); setError('');
    try {
      const value = normalizeCorrectionTimeline(await window.api.get<unknown>(`/admin/mock-corrections/items/${encodeURIComponent(itemId)}/timeline`));
      if (!value) throw new Error('Nhật ký sửa lỗi sai định dạng hệ thống.');
      setTimeline(value);
    } catch (caught) { setError(messageOf(caught)); }
  };

  const summary = performance?.summary || {};
  const funnel = summary.correction_funnel || {};
  const versions = health ? Object.entries(health.versions) : [];

  return <main className="mcd-shell">
    <header className="mcd-hero"><div><p className="mex-kicker">Chữa bài thi thử · Kiểm tra nội dung</p><h1>Hiệu quả làm bài và luồng sửa lỗi</h1><p>Dữ liệu chuẩn hoá từ các lượt làm câu, phiên sửa lỗi và nhật ký thao tác.</p></div><a className="adm-btn-secondary" href="/admin/mock-exams">Về kho đề</a></header>

    <section className="mcd-health" aria-label="Trạng thái nội dung kiểm tra">
      <div><strong>{health?.object_count ?? '—'}</strong><span>mục nội dung đã nhập</span></div>
      {versions.map(([version, raw]) => { const row = raw as any; return <div key={version}><strong>{row.current_count || 0}/{row.object_count || 0}</strong><span>{version}</span><small>{row.unbound_internal_qa || 0} chưa gắn đề · {row.rights_blocked || 0} khoá bản quyền · {row.editorial_blocked || 0} khoá biên tập · {row.serving_blocked || 0} tạm ẩn hiển thị</small></div>; })}
    </section>

    <form className="mcd-filters" onSubmit={(event) => { event.preventDefault(); void load(); }}>
      <label>Mã học viên<input value={learnerId} onChange={(event) => setLearnerId(event.target.value)} placeholder="UUID hoặc để trống" /></label>
      <label>Kỹ năng<select value={skill} onChange={(event) => setSkill(event.target.value)}><option value="">Tất cả</option><option value="reading">Reading</option><option value="listening">Listening</option></select></label>
      <label>Mã bài giao lớp<input value={classAssignmentId} onChange={(event) => { setClassAssignmentId(event.target.value); if (event.target.value) setMockExamId(''); }} placeholder="Một phạm vi mỗi lần" /></label>
      <label>Mã đề thi thử<input value={mockExamId} onChange={(event) => { setMockExamId(event.target.value); if (event.target.value) setClassAssignmentId(''); }} placeholder="Một phạm vi mỗi lần" /></label>
      <button className="adm-btn-primary" type="submit" disabled={loading}>{loading ? 'Đang tải…' : 'Áp dụng'}</button>
    </form>

    {error ? <div className="mex-alert is-error" role="alert">{error}</div> : null}
    {performance?.malformedCount ? <div className="mex-alert is-warning" role="alert">{performance.malformedCount} mục sai định dạng đã bị loại khỏi bảng.</div> : null}

    <section className="mcd-cards" aria-label="Tổng quan kết quả">
      <div><span>Độ chính xác</span><strong>{percent(summary.accuracy)}</strong><small>{summary.correct_items || 0}/{summary.scored_items || 0} câu</small></div>
      <div><span>Độ tự tin TB</span><strong>{summary.average_confidence ?? '—'}</strong><small>thang 1–5</small></div>
      <div className="is-attention"><span>Tự tin cao nhưng sai</span><strong>{summary.high_confidence_errors || 0}</strong><small>ưu tiên giáo viên xem</small></div>
      <div><span>Tỉ lệ đổi đáp án</span><strong>{percent(summary.revision_rate)}</strong><small>{summary.revised_items || 0} câu đổi đáp án</small></div>
      <div><span>Hoàn thành sửa lỗi</span><strong>{percent(summary.correction_completion_rate)}</strong><small>{summary.correction_output_items || 0}/{summary.wrong_items || 0} câu sai</small></div>
    </section>

    <section className="mcd-funnel"><h2>Phễu sửa lỗi</h2><div>{Object.entries(funnel).map(([key, value]) => <span key={key}><small>{mapLabel(FUNNEL_STEP_LABEL, key, 'Bước khác', 'Bước khác')}</small><strong>{String(value)}</strong></span>)}</div><p>Mở lời giải đầy đủ chưa được tính là hoàn thành; mốc hoàn thành hiện tại là đã nộp bài sửa.</p></section>

    <section className="mcd-workspace">
      <div className="mcd-table-wrap"><table><thead><tr><th>Câu hỏi</th><th>Kết quả</th><th>Độ tự tin</th><th>Đổi đáp án</th><th>Lý do tự chọn</th><th>Trạng thái sửa lỗi</th></tr></thead><tbody>
        {(performance?.items || []).slice(0, 500).map((item: any) => <tr key={item.id} className={selectedId === item.id ? 'is-selected' : ''}>
          <td><button className="mcd-item-link" type="button" onClick={() => void openTimeline(item.id)}><strong>{mapLabel(SKILL_LABEL, item.skill, 'Kỹ năng', 'Kỹ năng')} · Câu {item.question_number}</strong><small>{item.object_id || 'Chưa gắn mã nội dung'}</small></button></td>
          <td>{item.is_correct == null ? '—' : item.is_correct ? 'Đúng' : 'Sai'}</td><td>{item.post_test_confidence ?? '—'}</td><td>{item.revision_count || 0}</td>
          <td>{(item.pre_reveal_self_attribution || []).map((code: unknown) => mapLabel(SELF_ATTRIBUTION_LABEL, code, 'Khác', 'Lý do khác')).join(', ') || '—'}</td><td title={unknownRawTitle(STATE_LABEL, item.correction_state)}>{mapLabel(STATE_LABEL, item.correction_state, 'Chưa mở sửa lỗi')}</td>
        </tr>)}
      </tbody></table>{(performance?.items || []).length > 500 ? <p className="mcd-empty">Đang hiển thị 500 câu mới nhất; tổng hợp vẫn tính toàn bộ dữ liệu.</p> : null}{!loading && !(performance?.items || []).length ? <p className="mcd-empty">Chưa có lượt làm câu nào trong phạm vi này.</p> : null}</div>

      <aside className="mcd-timeline"><h2>Diễn biến từng câu</h2>{selectedId && !timeline ? <p>Đang tải diễn biến…</p> : !timeline ? <p>Chọn một câu để xem thứ tự thao tác và chi tiết kiểm tra.</p> : <>
        <div className="mcd-timeline__state"><strong title={unknownRawTitle(STATE_LABEL, (timeline.correction as any)?.state)}>{mapLabel(STATE_LABEL, (timeline.correction as any)?.state, 'Chưa có phiên sửa')}</strong><span>{mapLabel(RIGHTS_STATUS_LABEL, (timeline.content as any)?.rights_status, 'Chưa có nội dung', 'Chưa duyệt bản quyền')} · {mapLabel(EDITORIAL_STATUS_LABEL, (timeline.content as any)?.editorial_status, 'Chưa có trạng thái biên tập', 'Chưa duyệt biên tập')}</span></div>
        <ol>{timeline.events.map((event: any) => <li key={event.event_id}><div><strong>{event.sequence_no ?? '—'}. {mapLabel(EVENT_NAME_LABEL, event.event_name, 'Thao tác khác', 'Thao tác khác')}</strong><time>{event.server_received_at ? new Date(event.server_received_at).toLocaleString('vi-VN') : '—'}</time></div><pre>{JSON.stringify(event.payload || {}, null, 2)}</pre></li>)}</ol>
        {timeline.events_truncated ? <p className="mex-alert is-warning">Nhật ký đã giới hạn ở 500 sự kiện.</p> : null}
      </>}</aside>
    </section>
  </main>;
}
