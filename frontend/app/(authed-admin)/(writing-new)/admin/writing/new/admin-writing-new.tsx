'use client';
import{useEffect,useMemo,useRef,useState}from'react';import{useSearchParams}from'next/navigation';import{useAdminProfile}from'@/components/admin-access-gate';import{STUDENT_SEARCH_DEBOUNCE_MS,STUDENT_SEARCH_LIMIT,adminStudentsSearchPath,mergeSelectedStudentOption}from'@/lib/admin-student-search.mjs';import{normalizeEssayCreateAck,normalizeExtractAck,normalizeImageAck,normalizeWritingStudent,normalizeWritingStudents,pendingEssaySubmit,validateWritingEssayDraft,wordCount,writingNewQuery}from'@/lib/admin-writing-new-model.mjs';
import { AdminV2Header, AdminV2Page, Button, Notice, adminV2MessageOf as messageOf, adminV2Styles } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import styles from './admin-writing-new.module.css';

type Draft={studentId:string;taskType:string;analysisLevel:number;selectedModel:string;formOfAddress:string;gradingTier:string;promptText:string;essayText:string;promptImageUrl:string};const EMPTY:Draft={studentId:'',taskType:'task2',analysisLevel:3,selectedModel:'gemini-2.5-pro',formOfAddress:'em',gradingTier:'standard',promptText:'',essayText:'',promptImageUrl:''};const TASK_TYPE_LABELS:Record<string,string>={task2:'Task 2',task1_academic:'Task 1 Academic',task1_general:'Task 1 General'};const GRADING_TIER_LABELS:Record<string,string>={standard:'Chuẩn',deep:'Chuyên sâu',instructor:'Giảng viên duyệt'};const labelOf=(map:Record<string,string>,value:string,fallback:string)=>Object.hasOwn(map,value)?map[value]:fallback;const key=(id:string)=>`awn-pending:${id}`;const statusOf=(caught:unknown)=>typeof caught==='object'&&caught!==null&&'status'in caught?Number((caught as{status?:unknown}).status):0;const definitive=(status:number)=>status>=400&&status<500&&![408,425,429].includes(status);
export function AdminWritingNew(){const profile=useAdminProfile(),params=useSearchParams(),query=useMemo(()=>writingNewQuery({student_id:params?.get('student_id')}),[params]);const[draft,setDraft]=useState(EMPTY),[students,setStudents]=useState<{id:string;code:string;name:string}[]>([]),[loading,setLoading]=useState(true),[studentSearch,setStudentSearch]=useState(''),[studentsSearching,setStudentsSearching]=useState(false),[studentSearchError,setStudentSearchError]=useState<string|null>(null),[studentsMatchCount,setStudentsMatchCount]=useState<number|null>(null),[studentsCapped,setStudentsCapped]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null),[busy,setBusy]=useState(false),[warnings,setWarnings]=useState<string[]>([]),[imageName,setImageName]=useState(''),[pending,setPending]=useState<{account:string;studentId:string;startedAt:string}|null>(null);const account=useRef(profile.id),studentSearchSeq=useRef(0),studentSearchTimer=useRef<ReturnType<typeof setTimeout>|null>(null),selectedStudentRef=useRef<{id:string;code:string;name:string}|null>(null);account.current=profile.id;
useEffect(()=>{const current=students.find(x=>x.id===draft.studentId)||null;if(current)selectedStudentRef.current=current;else if(!draft.studentId)selectedStudentRef.current=null},[draft.studentId,students]);
useEffect(()=>{let dead=false;if(studentSearchTimer.current){clearTimeout(studentSearchTimer.current);studentSearchTimer.current=null}studentSearchSeq.current+=1;setStudents([]);setDraft({...EMPTY});setLoading(true);setStudentSearch('');setStudentsSearching(false);setStudentSearchError(null);setStudentsMatchCount(null);setStudentsCapped(false);selectedStudentRef.current=null;setError(null);setNotice(null);setWarnings([]);setImageName('');setBusy(false);const stored=(()=>{try{return pendingEssaySubmit(JSON.parse(sessionStorage.getItem(key(profile.id))||'null'),profile.id)}catch{return null}})();setPending(stored);Promise.all([window.api.get<unknown>('/admin/students?limit=200'),query.studentId?window.api.get<unknown>(`/admin/students/${encodeURIComponent(query.studentId)}`).catch(e=>{if(statusOf(e)===404)return null;throw e}):Promise.resolve(null)]).then(([raw,presetRaw])=>{if(dead)return;const data=normalizeWritingStudents(raw),preset=normalizeWritingStudent(presetRaw);if(!data)throw new Error('Danh sách học viên sai contract.');const rows=preset&&!data.rows.some((x:{id:string})=>x.id===preset.id)?[preset,...data.rows]:data.rows;setStudents(rows);setStudentsMatchCount(data.rows.length);setStudentsCapped(data.capped);setDraft(old=>({...old,studentId:rows.some((x:{id:string})=>x.id===query.studentId)?query.studentId:old.studentId}));if(data.malformedCount)setNotice(`${data.malformedCount} học viên sai contract đã bị loại.`)}).catch(e=>{if(!dead)setError(messageOf(e))}).finally(()=>{if(!dead)setLoading(false)});return()=>{dead=true;if(studentSearchTimer.current){clearTimeout(studentSearchTimer.current);studentSearchTimer.current=null}studentSearchSeq.current+=1}},[profile.id,query.studentId]);
const runStudentSearchFetch=async(value:string,seq:number,owner:string)=>{setStudentsSearching(true);try{const raw=await window.api.get<unknown>(adminStudentsSearchPath(value));if(account.current!==owner||seq!==studentSearchSeq.current)return;const data=normalizeWritingStudents(raw);if(!data)throw new Error('Danh sách học viên sai contract.');setStudentsMatchCount(data.rows.length);setStudentsCapped(data.capped);setStudents(mergeSelectedStudentOption(data.rows,selectedStudentRef.current));if(data.malformedCount)setNotice(`${data.malformedCount} học viên sai contract đã bị loại.`)}catch(e){if(account.current===owner&&seq===studentSearchSeq.current)setStudentSearchError(messageOf(e))}finally{if(account.current===owner&&seq===studentSearchSeq.current)setStudentsSearching(false)}};
const searchStudents=(value:string)=>{setStudentSearch(value);setStudentSearchError(null);setStudentsMatchCount(null);setStudentsCapped(false);if(studentSearchTimer.current){clearTimeout(studentSearchTimer.current);studentSearchTimer.current=null}const seq=++studentSearchSeq.current;const owner=profile.id;setStudentsSearching(true);setStudents(selectedStudentRef.current?[selectedStudentRef.current]:[]);studentSearchTimer.current=setTimeout(()=>{studentSearchTimer.current=null;void runStudentSearchFetch(value,seq,owner)},STUDENT_SEARCH_DEBOUNCE_MS)};
const patch=(value:Partial<Draft>)=>setDraft(old=>({...old,...value}));const extract=async(file:File)=>{if(busy)return;if(!/\.(docx|txt)$/i.test(file.name))return setError('Chỉ chấp nhận file .docx hoặc .txt.');const owner=profile.id;setBusy(true);setError(null);try{const fd=new FormData();fd.append('file',file);const data=normalizeExtractAck(await window.api.upload<unknown>('/admin/writing/extract-text',fd));if(account.current!==owner)return;if(!data)throw new Error('Kết quả trích xuất sai contract.');patch({essayText:data.text});setWarnings(data.warnings);setNotice(`Đã trích xuất ${data.wordCount} từ trong ${data.filename||file.name}; hãy rà lại trước khi gửi.`)}catch(e){if(account.current===owner)setError(messageOf(e))}finally{if(account.current===owner)setBusy(false)}};
const uploadImage=async(file:File)=>{if(!file.type.startsWith('image/'))return setError('Chỉ chấp nhận file ảnh.');if(file.size>5*1024*1024)return setError('Ảnh quá lớn (tối đa 5MB).');const owner=profile.id;setBusy(true);setError(null);try{const fd=new FormData();fd.append('file',file);const ack=normalizeImageAck(await window.api.upload<unknown>('/admin/writing/prompts/upload-image',fd));if(account.current!==owner)return;if(!ack)throw new Error('ACK upload ảnh sai contract.');patch({promptImageUrl:ack.url});setImageName(file.name)}catch(e){if(account.current===owner)setError(messageOf(e))}finally{if(account.current===owner)setBusy(false)}};
const submit=async()=>{if(busy||pending)return;const valid=validateWritingEssayDraft(draft);if(!valid.ok)return setError(valid.error||'Dữ liệu bài chấm chưa hợp lệ.');const receipt={account:profile.id,studentId:draft.studentId,startedAt:new Date().toISOString()};sessionStorage.setItem(key(profile.id),JSON.stringify(receipt));setPending(receipt);setBusy(true);setError(null);try{const ack=normalizeEssayCreateAck(await window.api.postWith<unknown>('/admin/writing/essays',valid.payload,{}, {noRedirect:true}));if(!ack)throw new Error('ACK tạo bài chấm sai contract.');if(account.current!==receipt.account)return;sessionStorage.removeItem(key(receipt.account));setPending(null);window.location.assign(`/admin/writing/status?essay_id=${encodeURIComponent(ack.essayId)}`)}catch(e){if(account.current!==receipt.account)return;const status=statusOf(e);if(definitive(status)){sessionStorage.removeItem(key(receipt.account));setPending(null);setError(`${messageOf(e)} Yêu cầu đã bị từ chối; bạn có thể sửa dữ liệu và gửi lại.`);if(status===401)window.location.assign('/login')}else setError(`${messageOf(e)} Không tự gửi lại vì endpoint chưa có idempotency key; kiểm tra Hàng chờ trước.`)}finally{if(account.current===receipt.account)setBusy(false)}};const clearPending=()=>{sessionStorage.removeItem(key(profile.id));setPending(null);setError(null);setNotice('Đã mở lại biểu mẫu sau khi bạn xác nhận lượt trước không có trong Hàng chờ.')};

  // The `awn-*` classes carry no styles; tooling/verify-admin-writing-new-flow.mjs finds blocks by them.
  return <AdminV2Page className="awn-shell">
    <AdminV2Header
      eyebrow="Writing · Independent grading"
      title="Gửi bài chấm"
      subtitle="Nhập bài thay học viên, kiểm tra cấu hình AI và theo dõi job ở trạng thái canonical."
      actions={<Button variant="secondary" href="/admin/writing">Writing workspace</Button>}
    />
    {pending && <Notice
      kind="warning"
      title="Có một lần gửi chưa xác minh được"
      action={<span className={styles.alertActions}>
        <Button variant="secondary" size="sm" href="/admin/writing/queue">Mở hàng chờ kiểm tra</Button>
        <Button variant="secondary" size="sm" onClick={clearPending} disabled={busy}>Đã kiểm tra · mở lượt mới</Button>
      </span>}
    >Đã bắt đầu lúc {new Date(pending.startedAt).toLocaleString('vi-VN')}. Không gửi lại tự động để tránh tạo hai bài.</Notice>}
    {error && <Notice kind="error">{error}</Notice>}
    {notice && <Notice>{notice}</Notice>}
    <div className={styles.layout}>
      <form className={cx('awn-form', styles.form)} inert={busy||pending?true:undefined} aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <section className={adminV2Styles.section}>
          <header className={styles.stepHead}><span>01</span><div><h2 className={adminV2Styles.sectionTitle}>Người học & cấu hình</h2><p className={adminV2Styles.muted}>Xác định chủ bài và độ sâu feedback.</p></div></header>
          <label className={styles.field}>Tìm theo tên hoặc mã<input className={styles.control} type="search" value={studentSearch} onChange={(event) => searchStudents(event.target.value)} onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (studentSearchTimer.current) {
              clearTimeout(studentSearchTimer.current);
              studentSearchTimer.current = null;
              void runStudentSearchFetch(studentSearch, ++studentSearchSeq.current, profile.id);
            }
          }} placeholder="Nhập tên hoặc mã học viên…" disabled={loading || Boolean(pending)} /></label>
          {studentSearchError ? <p className={styles.searchError} role="alert">{studentSearchError}</p>
            : studentsSearching ? <p className={adminV2Styles.muted} role="status">Đang tìm học viên…</p>
              : studentSearch.trim() && studentsMatchCount === 0 ? <p className={adminV2Styles.muted} role="status">Không tìm thấy học viên khớp từ khóa.</p>
                : studentsCapped ? <p className={adminV2Styles.muted}>Hiển thị tối đa {STUDENT_SEARCH_LIMIT} kết quả; nhập tên hoặc mã ở trên để tìm thêm.</p> : null}
          <label className={styles.field}>Học viên<select className={styles.control} value={draft.studentId} onChange={(event) => patch({ studentId: event.target.value })} disabled={loading || studentsSearching || Boolean(pending)}>
            <option value="">{loading ? 'Đang tải…' : studentsSearching ? 'Đang tìm…' : '— Chọn học viên —'}</option>
            {students.map((student) => <option key={student.id} value={student.id}>{student.code || '—'} — {student.name || 'Chưa có tên'}</option>)}
          </select></label>
          <div className={styles.grid}>
            <label className={styles.field}>Task<select className={styles.control} value={draft.taskType} onChange={(event) => patch({ taskType: event.target.value, promptImageUrl: event.target.value === 'task1_academic' ? draft.promptImageUrl : '' })}>
              <option value="task2">Task 2</option><option value="task1_academic">Task 1 Academic</option><option value="task1_general">Task 1 General</option>
            </select></label>
            <label className={styles.field}>Mức phân tích<select className={styles.control} value={draft.analysisLevel} onChange={(event) => patch({ analysisLevel: Number(event.target.value) })}>{[1, 2, 3, 4, 5].map((level) => <option key={level} value={level}>Mức {level}</option>)}</select></label>
            <label className={styles.field}>Model<select className={styles.control} value={draft.selectedModel} onChange={(event) => patch({ selectedModel: event.target.value })}>
              <option value="gemini-2.5-pro">Gemini 2.5 Pro</option><option value="gemini-2.5-flash">Gemini 2.5 Flash</option><option value="gemini-3.5-flash">Gemini 3.5 Flash</option><option value="gemini-3.8-flash">Gemini 3.8 Flash</option>
            </select></label>
          </div>
          <fieldset className={styles.choices}><legend>Cách xưng hô</legend><div className={styles.pills}>{['bạn', 'em', 'anh', 'chị'].map((address) => <label key={address}><input type="radio" name="foa" checked={draft.formOfAddress === address} onChange={() => patch({ formOfAddress: address })} />{address}</label>)}</div></fieldset>
        </section>

        <section className={adminV2Styles.section}>
          <header className={styles.stepHead}><span>02</span><div><h2 className={adminV2Styles.sectionTitle}>Chế độ chấm</h2><p className={adminV2Styles.muted}>Chuẩn cho vận hành nhanh; Chuyên sâu và Giảng viên duyệt có luồng xử lý dài hơn.</p></div></header>
          <div className={styles.tiers}>{[['standard', '~30–60 giây · AI đầy đủ'], ['deep', '~3–5 phút · phân tích nhiều lượt'], ['instructor', 'AI chấm + giảng viên duyệt']].map(([id, copy]) => <label key={id}><input type="radio" name="tier" checked={draft.gradingTier === id} onChange={() => patch({ gradingTier: id })} /><strong>{labelOf(GRADING_TIER_LABELS, id, id)}</strong><span>{copy}</span></label>)}</div>
        </section>

        <section className={adminV2Styles.section}>
          <header className={styles.stepHead}><span>03</span><div><h2 className={adminV2Styles.sectionTitle}>Đề bài & bài viết</h2><p className={adminV2Styles.muted}>Textarea là nguồn sự thật sau khi trích xuất file.</p></div></header>
          <label className={styles.field}>Đề bài<textarea className={cx(styles.control, styles.textarea)} rows={5} maxLength={5000} value={draft.promptText} onChange={(event) => patch({ promptText: event.target.value })} /></label>
          {draft.taskType === 'task1_academic' && <label className={styles.upload}>Hình đề Task 1 Academic<input type="file" accept="image/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadImage(file); }} disabled={busy} /><span>{draft.promptImageUrl ? `Đã upload ${imageName || 'ảnh đề'}` : 'PNG/JPG/WebP, tối đa 5MB'}</span>{draft.promptImageUrl && <Button variant="secondary" size="sm" onClick={() => patch({ promptImageUrl: '' })}>Gỡ ảnh khỏi bài gửi</Button>}</label>}
          <label className={styles.upload}>Nhập từ file<input type="file" accept=".docx,.txt" onChange={(event) => { const file = event.target.files?.[0]; if (file) void extract(file); }} disabled={busy} /><span>.docx hoặc .txt · chỉ trích xuất, chưa gửi chấm</span></label>
          {warnings.length > 0 && <ul className={styles.warnings}>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
          <label className={styles.field}><span>Bài viết <small>{wordCount(draft.essayText)} từ</small></span><textarea className={cx(styles.control, styles.textarea)} rows={18} maxLength={10000} value={draft.essayText} onChange={(event) => patch({ essayText: event.target.value })} /></label>
        </section>

        <footer className={styles.footer}><Button variant="secondary" href="/admin/writing">Hủy</Button><Button type="submit" disabled={busy || Boolean(pending) || loading}>{busy ? 'Đang xử lý…' : 'Gửi vào hàng chờ chấm'}</Button></footer>
      </form>

      <aside className={cx('awn-review', adminV2Styles.section, styles.review)}>
        <div><p className={adminV2Styles.eyebrow}>Trước khi gửi</p><h2 className={adminV2Styles.sectionTitle}>Xem lại trước khi gửi</h2></div>
        <dl>
          <div><dt>Dạng bài</dt><dd>{labelOf(TASK_TYPE_LABELS, draft.taskType, 'Khác')}</dd></div>
          <div><dt>Học viên</dt><dd>{students.find((student) => student.id === draft.studentId)?.name || 'Chưa chọn'}</dd></div>
          <div><dt>Chế độ · Mức độ</dt><dd>{labelOf(GRADING_TIER_LABELS, draft.gradingTier, 'Chưa xác định')} · Mức {draft.analysisLevel}</dd></div>
          <div><dt>Độ dài</dt><dd>{wordCount(draft.essayText)} từ</dd></div>
          <div><dt>Ảnh đề</dt><dd>{draft.promptImageUrl ? 'Đã gắn' : 'Không'}</dd></div>
        </dl>
        <p className={adminV2Styles.muted}>Chỉ xác nhận thành công khi máy chủ trả đủ mã bài và mã lượt chấm. Nếu mất phản hồi, hệ thống không tự gửi lại.</p>
      </aside>
    </div>
  </AdminV2Page>;
}
