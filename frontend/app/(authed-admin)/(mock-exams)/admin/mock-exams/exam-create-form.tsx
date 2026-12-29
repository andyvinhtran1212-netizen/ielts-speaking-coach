'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { Button, adminV2Styles } from '@/components/admin/v2';
import { buildExamCreatePayload, customExamNotes, EXAM_MINUTES_ERROR, parseExamMinutes, pickerRowDetail, SHORT_PAPER_MINUTES_NOTE } from '@/lib/admin-mock-exams-model.mjs';

type Picker = { id: string; title?: string; test_id?: string; task_type?: string; name?: string; is_public?: boolean; test_type?: string | null; passage_count?: number | null; total_questions?: number | null };
type PickerKind = 'reading' | 'listening' | 'writing';
type PickerSlot = 'reading' | 'listening' | 'writing1' | 'writing2';
type Props = {
  cohorts: Picker[];
  disabled: boolean;
  onCreate: (payload: Record<string, unknown>) => Promise<boolean>;
  onError: (message: string) => void;
};

// PROPOSAL (q-13k): wording pending Content Manager review. Creating the
// private copy hides a public source (316 fn_copy_mock_draft_paper).
export const PUBLIC_SOURCE_HIDE_WARNING = 'Cảnh báo: Khi lưu đề nháp, hệ thống sẽ tạo bản riêng cho kỳ thi và ẨN đề nguồn này khỏi kho luyện tập công khai. Học viên sẽ không còn thấy đề nguồn trong thư viện.';

const INITIAL = {
  code: '', title: '', examMode: 'sequential', cohortId: '', listeningTestId: '', readingTestId: '',
  writingTask1PromptId: '', writingTask2PromptId: '', readingMinutes: '60', writingMinutes: '60', totalMinutes: '150',
  webExplanationMode: 'disabled', postTestCaptureRequired: true,
};

function SearchablePicker({ label, kind, slot, value, onChange, onStatus, optionLabel }: {
  label: string;
  kind: PickerKind;
  slot: PickerSlot;
  value: string;
  onChange: (value: string, selected?: Picker) => void;
  onStatus: (slot: PickerSlot, ready: boolean) => void;
  optionLabel: (row: Picker) => string;
}) {
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<Picker[]>([]);
  const [selected, setSelected] = useState<Picker | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ kind, q: query.trim(), limit: '25', offset: String(offset) });
        const page = await window.api.get<unknown>(`/admin/mock-exams/picker?${params}`);
        if (cancelled) return;
        if (!page || typeof page !== 'object' || !Array.isArray((page as { items?: unknown }).items) ||
            !Number.isInteger((page as { total?: unknown }).total) || (page as { total: number }).total < 0 ||
            !(page as { items: unknown[] }).items.every((row) => row && typeof row === 'object' && typeof (row as Picker).id === 'string')) {
          throw new Error('Kho đề trả về dữ liệu không hợp lệ.');
        }
        const result = page as { items: Picker[]; total: number };
        setRows(result.items);
        setTotal(result.total);
        setError('');
        onStatus(slot, true);
      } catch {
        if (cancelled) return;
        setRows([]);
        setError('Không tải được kho đề. Thử tìm lại hoặc tải lại trang.');
        onStatus(slot, false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, query ? 250 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [kind, slot, query, offset, onStatus]);
  const options = selected && value && !rows.some((row) => row.id === value) ? [selected, ...rows] : rows;
  return <div className="mex-picker-field">
    <label><span>{label} · tìm toàn bộ kho</span><input type="search" maxLength={100} value={query} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} placeholder={`Tìm ${label.toLocaleLowerCase('vi')}…`} /></label>
    <label><span>{label}</span><select value={value} onChange={(event) => { const row = options.find((item) => item.id === event.target.value); setSelected(row || null); onChange(event.target.value, row); }}><option value="">Không dùng</option>{options.map((row) => <option key={row.id} value={row.id}>{optionLabel(row)}</option>)}</select></label>
    {loading ? <small role="status">Đang tìm trong kho đề…</small> : error ? <small className="mex-blocked-copy" role="alert">{error}</small> : <div className="mex-picker-pages"><small>{total ? `${offset + 1}–${Math.min(offset + rows.length, total)} / ${total}` : 'Không có nội dung phù hợp.'}</small><Button variant="secondary" onClick={() => setOffset(Math.max(0, offset - 25))} disabled={offset === 0}>Trước</Button><Button variant="secondary" onClick={() => setOffset(offset + 25)} disabled={offset + rows.length >= total}>Tiếp</Button></div>}
    {value && selected?.is_public && (kind === 'reading' || kind === 'listening') && <p className="mex-hide-source-warning" role="alert">{PUBLIC_SOURCE_HIDE_WARNING}</p>}
    {value && selected?.is_public && (kind === 'reading' || kind === 'listening') && <small>Đề nguồn đang công khai; học viên có thể đã xem đề trước khi ẩn.</small>}
  </div>;
}

export function ExamCreateForm({ cohorts, disabled, onCreate, onError }: Props) {
  const [form, setForm] = useState(INITIAL);
  const [pickerReady, setPickerReady] = useState<Record<PickerSlot, boolean | null>>({ reading: null, listening: null, writing1: null, writing2: null });
  const [picked, setPicked] = useState<Partial<Record<PickerSlot, Picker | null>>>({});
  const pick = (slot: PickerSlot, row?: Picker) => setPicked((current) => ({ ...current, [slot]: row || null }));
  const notes = customExamNotes(picked);
  const onPickerStatus = useCallback((slot: PickerSlot, ready: boolean) => setPickerReady((current) => current[slot] === ready ? current : { ...current, [slot]: ready }), []);
  const allPickersReady = Object.values(pickerReady).every((ready) => ready === true);
  const set = <K extends keyof typeof INITIAL>(key: K, value: (typeof INITIAL)[K]) => setForm((current) => ({ ...current, [key]: value }));
  const paperCount = [form.listeningTestId, form.readingTestId, form.writingTask1PromptId, form.writingTask2PromptId].filter(Boolean).length;

  const readingMinutesParsed = parseExamMinutes(form.readingMinutes);
  const writingMinutesParsed = parseExamMinutes(form.writingMinutes);
  const totalMinutesParsed = parseExamMinutes(form.totalMinutes);
  const readingMinutesInvalid = readingMinutesParsed === null;
  const writingMinutesInvalid = writingMinutesParsed === null;
  const totalMinutesInvalid = totalMinutesParsed === null;
  const showShortReadingNote = picked.reading?.test_type === 'mini' && readingMinutesParsed === 60;
  const showShortWritingNote = Boolean(form.writingTask1PromptId) !== Boolean(form.writingTask2PromptId) && writingMinutesParsed === 60;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const result = buildExamCreatePayload(form);
    if (!result.ok || !result.value) return onError(result.error || 'Dữ liệu tạo đề không hợp lệ.');
    if (await onCreate(result.value as Record<string, unknown>)) {
      setForm((current) => ({ ...INITIAL, examMode: current.examMode }));
      setPicked({});
    }
  };

  const option = (row: Picker) => row.title || row.name || row.test_id || row.id;
  const paperOption = (row: Picker) => [option(row), row.test_id, pickerRowDetail(row)].filter((part, index, parts) => part && parts.indexOf(part) === index).join(' · ');
  return (
    <form className="mex-card mex-create" onSubmit={submit} noValidate>
      <div className="mex-section-head">
        <div><p className={adminV2Styles.eyebrow}>01 · Soạn đề</p><h2>Tạo đề nháp</h2><p className="mex-section-copy">Hoàn tất lần lượt thông tin, nội dung và thời lượng trước khi phát hành.</p></div>
        <div className="mex-create-summary"><strong>{paperCount}/4</strong><span>nội dung đã chọn</span></div>
      </div>
      <div className="mex-create-layout">
        <div className="mex-create-steps">
          <fieldset className="mex-form-step"><legend><b>1</b><span><strong>Thông tin & đối tượng</strong><small>Định danh và cách giao đề</small></span></legend><div className="mex-form-grid is-two">
            <label><span>Mã đề *</span><input value={form.code} onChange={(event) => set('code', event.target.value)} placeholder="MOCK-2026-08A" required /></label>
            <label><span>Tiêu đề *</span><input value={form.title} onChange={(event) => set('title', event.target.value)} placeholder="IELTS Mock 2026-08A" required /></label>
            <label><span>Hình thức giao</span><select value={form.examMode} onChange={(event) => set('examMode', event.target.value)}><option value="sequential">Cả lớp · theo thứ tự phần thi</option><option value="retake">Test lại · theo từng học viên</option></select></label>
            <label><span>Lớp {form.examMode === 'sequential' ? '*' : ''}</span><select value={form.cohortId} onChange={(event) => set('cohortId', event.target.value)} disabled={form.examMode === 'retake'}><option value="">{form.examMode === 'retake' ? 'Gán theo học viên sau khi phát hành' : 'Chọn lớp tham gia'}</option>{cohorts.map((row) => <option key={row.id} value={row.id}>{option(row)}</option>)}</select></label>
          </div></fieldset>
          <fieldset className="mex-form-step"><legend><b>2</b><span><strong>Chọn nội dung thi</strong><small>Listening/Reading được lưu thành bản riêng cho kỳ thi và ẩn đề nguồn khỏi kho công khai. Bài luyện tập đang làm vẫn tiếp tục được.</small></span></legend><div className="mex-form-grid is-two">
            <SearchablePicker label="Listening" kind="listening" slot="listening" value={form.listeningTestId} onChange={(value, row) => { set('listeningTestId', value); pick('listening', row); }} onStatus={onPickerStatus} optionLabel={paperOption} />
            <SearchablePicker label="Reading" kind="reading" slot="reading" value={form.readingTestId} onChange={(value, row) => { set('readingTestId', value); pick('reading', row); }} onStatus={onPickerStatus} optionLabel={paperOption} />
            <SearchablePicker label="Bài Writing 1" kind="writing" slot="writing1" value={form.writingTask1PromptId} onChange={(value, row) => { set('writingTask1PromptId', value); pick('writing1', row); }} onStatus={onPickerStatus} optionLabel={paperOption} />
            <SearchablePicker label="Bài Writing 2" kind="writing" slot="writing2" value={form.writingTask2PromptId} onChange={(value, row) => { set('writingTask2PromptId', value); pick('writing2', row); }} onStatus={onPickerStatus} optionLabel={paperOption} />
          </div>
          <p className="mex-help">Chọn tổ hợp nào cũng được: đề ngắn, bỏ bớt kỹ năng, hai bài Task 1 hoặc chỉ một bài Task 2.</p>
          {notes.length > 0 && <div className="mex-help" role="status"><strong>Kỳ thi này khác format IELTS đầy đủ, vẫn lưu và phát hành được:</strong><ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul></div>}
          </fieldset>
          <fieldset className="mex-form-step"><legend><b>3</b><span><strong>Thời lượng & rà soát</strong><small>Listening = audio + 2 phút</small></span></legend><div className="mex-form-grid is-three">
            <label><span>Reading · phút</span><input type="number" inputMode="numeric" value={form.readingMinutes} aria-invalid={readingMinutesInvalid} onChange={(event) => set('readingMinutes', event.target.value)} />{readingMinutesInvalid && <small className="mex-blocked-copy" role="alert">{EXAM_MINUTES_ERROR}</small>}{!readingMinutesInvalid && showShortReadingNote && <small className="mex-help" role="status">{SHORT_PAPER_MINUTES_NOTE}</small>}</label>
            <label><span>Writing · phút</span><input type="number" inputMode="numeric" value={form.writingMinutes} aria-invalid={writingMinutesInvalid} onChange={(event) => set('writingMinutes', event.target.value)} />{writingMinutesInvalid && <small className="mex-blocked-copy" role="alert">{EXAM_MINUTES_ERROR}</small>}{!writingMinutesInvalid && showShortWritingNote && <small className="mex-help" role="status">{SHORT_PAPER_MINUTES_NOTE}</small>}</label>
            <label><span>Tổng thời gian ước tính</span><input type="number" inputMode="numeric" value={form.totalMinutes} aria-invalid={totalMinutesInvalid} onChange={(event) => set('totalMinutes', event.target.value)} />{totalMinutesInvalid && <small className="mex-blocked-copy" role="alert">{EXAM_MINUTES_ERROR}</small>}</label>
            <label><span>Web explanation</span><select value={form.webExplanationMode} onChange={(event) => set('webExplanationMode', event.target.value)}><option value="with_result">Theo lúc admin trả kết quả</option><option value="admin_release">Admin mở sau</option><option value="disabled">Không hiện</option></select><small>Bật lời giải đồng thời xác nhận duyệt 40 lời giải của từng đề Reading/Listening đã chọn.</small></label>
            <label className="mex-check"><input type="checkbox" checked={form.postTestCaptureRequired} onChange={(event) => set('postTestCaptureRequired', event.target.checked)} /> Thu mức chắc chắn trước khi trả kết quả</label>
          </div></fieldset>
        </div>
        <aside className="mex-create-aside"><p className={adminV2Styles.eyebrow}>Bước tiếp theo</p><h3>Lưu thành bản nháp</h3><p>Đề chưa hiển thị cho học viên. Sau khi rà soát, phát hành để giao đề và mở phòng thi.</p><dl><div><dt>Hình thức</dt><dd>{form.examMode === 'retake' ? 'Test lại cá nhân' : 'Thi theo lớp'}</dd></div><div><dt>Nội dung</dt><dd>{paperCount ? `${paperCount} mục đã chọn` : 'Chưa chọn'}</dd></div><div><dt>Ước tính</dt><dd>{form.totalMinutes || '—'} phút</dd></div></dl><Button type="submit" disabled={disabled || !allPickersReady}>{disabled ? 'Đang tạo…' : Object.values(pickerReady).some((ready) => ready === false) ? 'Kho đề chưa sẵn sàng' : !allPickersReady ? 'Đang xác nhận kho đề…' : 'Lưu đề nháp'}</Button><p className="mex-help">Bạn vẫn có thể rà soát trước khi phát hành.</p></aside>
      </div>
    </form>
  );
}
