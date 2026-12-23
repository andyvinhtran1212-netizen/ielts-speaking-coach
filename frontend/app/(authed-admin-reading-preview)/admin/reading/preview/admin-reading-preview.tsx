'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { adminReadingPreviewReturnHref } from '@/lib/admin-reading-navigation.mjs';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog as Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  PageState,
  adminV2MessageOf as messageOf,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  READING_QUESTION_LABELS, diagramRole, imagePromptForQuestion,
  normalizeReadingAdminPreview, normalizeReadingImageDeleteAck, normalizeReadingImageUploadAck,
  questionsByPassage,
} from '@/lib/admin-reading-preview-model.mjs';

import styles from './admin-reading-preview.module.css';

type Option = { label: string; text: string };
type ImagePrompt = { id: string | null; type: string | null; qrange: string | null; prompt: string };
type SolutionSection = { key: string; label: string; values: string[] };
type Passage = { id: string; order: number; slug: string; title: string; bodyMarkdown: string; wordCount: number | null; estimatedMinutes: number | null; topicTags: string[]; status: string | null; imagePrompts: ImagePrompt[] };
type Question = { id: string | null; qNum: number; passageId: string; passageOrder: number | null; type: string; prompt: string; skillTag: string | null; subSkill: string | null; options: Option[]; imageUrl: string | null; template: { summaryText: string | null; imageStoragePath: string | null; imageSource: string | null; choose: number | null; paragraphLabels: string[]; extras: Record<string, unknown> }; answers: string[]; alternatives: string[]; explanation: string | null; solutionSections: SolutionSection[]; instruction: string | null; wordLimit: string | null };
type Test = { id: string | null; testId: string; title: string; module: string | null; status: string | null; timeLimitMinutes: number | null; passageCount: number; totalQuestions: number; bandTarget: number | null; passages: Passage[]; questions: Question[] };
type Snapshot = { key: string; test: Test; issues: string[]; readAt: string };
type Banner = { kind: 'success' | 'warning' | 'error' | 'info'; title: string; detail: string };
type DeleteAction = { question: Question } | null;

const statusOf = (caught: unknown) => typeof caught === 'object' && caught !== null && 'status' in caught ? Number((caught as { status?: unknown }).status) : 0;
const definitive = (status: number) => status >= 400 && status < 500 && ![408, 425, 429].includes(status);
const timeText = (value: string) => new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
const questionLabels = READING_QUESTION_LABELS as Readonly<Record<string, string>>;

function Markdown({ value }: { value: string }) {
  const [html, setHtml] = useState('');
  useEffect(() => {
    let attempts = 0; let timer = 0; let disposed = false;
    const render = () => {
      if (disposed) return;
      if (window.renderMarkdown) { setHtml(window.renderMarkdown(value, { breaks: false })); return; }
      if (attempts++ < 50) timer = window.setTimeout(render, 50);
    };
    setHtml(''); render(); return () => { disposed = true; window.clearTimeout(timer); };
  }, [value]);
  return html ? <div className="arp-markdown md-body" dangerouslySetInnerHTML={{ __html: html }} /> : <pre className={styles.markdownFallback}>{value}</pre>;
}

function AnswerList({ values, empty }: { values: string[]; empty: string }) {
  return values.length ? (
    <div className={styles.answerChips}>
      {values.map((value, index) => <code key={`${value}-${index}`} className={adminV2Styles.code}>{value}</code>)}
    </div>
  ) : <span className={styles.muted}>{empty}</span>;
}

function TemplateInspector({ question }: { question: Question }) {
  const template = question.template;
  if (!template.summaryText && template.choose == null && !template.paragraphLabels.length && !template.imageStoragePath && !Object.keys(template.extras).length) return null;
  return (
    <div className={styles.templateBox}>
      <strong>Mẫu đã phân tích</strong>
      {template.summaryText ? <pre>{template.summaryText}</pre> : null}
      <dl>
        {template.choose != null ? <div><dt>Số lựa chọn</dt><dd>{template.choose}</dd></div> : null}
        {template.paragraphLabels.length > 0 ? <div><dt>Nhãn đoạn văn</dt><dd>{template.paragraphLabels.join(', ')}</dd></div> : null}
        {template.imageStoragePath ? <div><dt>Đường dẫn ảnh</dt><dd><code className={adminV2Styles.code}>{template.imageStoragePath}</code></dd></div> : null}
        {Object.keys(template.extras).length > 0 ? <div><dt>Dữ liệu bổ sung</dt><dd><code className={adminV2Styles.code}>{JSON.stringify(template.extras)}</code></dd></div> : null}
      </dl>
    </div>
  );
}

function SolutionInspector({ question }: { question: Question }) {
  if (!question.explanation && !question.solutionSections.length) return <span className={styles.muted}>Chưa có lời giải</span>;
  return (
    <div className={styles.solution}>
      {question.explanation ? <p>{question.explanation}</p> : null}
      {question.solutionSections.map((section) => (
        <section key={section.key} aria-label={section.label}>
          <strong>{section.label}</strong>
          {section.values.length === 1 ? <p>{section.values[0]}</p> : <ul>{section.values.map((value, index) => <li key={index}>{value}</li>)}</ul>}
        </section>
      ))}
    </div>
  );
}

function QuestionCard({ question, passageQuestions, index, passage, busy, onUpload, onDelete }: { question: Question; passageQuestions: Question[]; index: number; passage: Passage; busy: boolean; onUpload(question: Question, file: File): void; onDelete(question: Question): void }) {
  const role = diagramRole(passageQuestions, index) as { lead: boolean; leadQNum: number } | null;
  const prompt = role?.lead ? imagePromptForQuestion(passage, question.qNum) as ImagePrompt | null : null;
  const canManageImage = Boolean(role?.lead && question.id);
  const copyPrompt = async () => {
    if (!prompt?.prompt) return;
    try { await navigator.clipboard.writeText(prompt.prompt); } catch {
      const promptNode = document.getElementById(`arp-imgprompt-${question.qNum}`);
      if (promptNode) window.getSelection()?.selectAllChildren(promptNode);
    }
  };
  return (
    <article className={cx('arp-question', styles.question)} id={`q${question.qNum}`} data-question={question.qNum}>
      <header className={styles.questionHead}>
        <span className={styles.qnum}>Q{question.qNum}</span>
        <div className={styles.questionTitle}>
          <strong>{questionLabels[question.type] || question.type}</strong>
          <code className={adminV2Styles.code}>{question.type}</code>
        </div>
        {question.skillTag ? <span className={adminV2Styles.pill}>{question.skillTag}</span> : null}
      </header>
      <p className={styles.prompt}>{question.prompt || <em>Không có prompt</em>}</p>
      {(question.instruction || question.wordLimit) ? (
        <dl className={styles.rubric}>
          {question.instruction ? <div><dt>Hướng dẫn</dt><dd>{question.instruction}</dd></div> : null}
          {question.wordLimit ? <div><dt>Giới hạn trả lời</dt><dd>{question.wordLimit}</dd></div> : null}
        </dl>
      ) : null}
      {question.options.length > 0 ? (
        <ol className={styles.options}>
          {question.options.map((option, optionIndex) => (
            <li key={`${option.label}-${optionIndex}`}><strong>{option.label}</strong><span>{option.text}</span></li>
          ))}
        </ol>
      ) : null}
      <TemplateInspector question={question} />
      {role && !role.lead ? <p className={styles.sharedImage}>Dùng chung ảnh sơ đồ với Q{role.leadQNum}; quản lý ảnh ở câu đầu block.</p> : null}
      {role?.lead ? (
        <section className={styles.imageWorkflow} aria-label={`Ảnh sơ đồ cho câu ${question.qNum}`}>
          <div className={styles.imageWorkflowHead}>
            <div>
              <strong>Ảnh dùng cho block câu hỏi</strong>
              <span>{question.template.imageStoragePath ? 'Đã có ảnh canonical' : 'Chưa có ảnh; student view dùng fallback văn bản'}</span>
            </div>
            {canManageImage ? (
              <div className={styles.imageActions}>
                <label className={cx('arp-file-label', styles.fileLabel)}>
                  {busy ? 'Đang xử lý…' : question.template.imageStoragePath ? 'Thay ảnh' : 'Tải ảnh'}
                  <input className="arp-file-input" type="file" aria-label={`${question.template.imageStoragePath ? 'Thay' : 'Tải'} ảnh sơ đồ cho câu ${question.qNum}`} accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; if (file) onUpload(question, file); event.currentTarget.value = ''; }} />
                </label>
                {question.template.imageStoragePath ? (
                  <Button variant="danger" size="sm" type="button" disabled={busy} onClick={() => onDelete(question)}>Xóa ảnh</Button>
                ) : null}
              </div>
            ) : null}
          </div>
          {question.imageUrl ? (
            <img src={question.imageUrl} alt={`Sơ đồ cho block bắt đầu tại câu ${question.qNum}`} />
          ) : question.template.imageStoragePath ? (
            <div className={styles.imageUnavailable}>Metadata ảnh tồn tại nhưng signed preview chưa khả dụng.</div>
          ) : null}
          {prompt ? (
            <details className={styles.imgPrompt}>
              <summary>Prompt tạo ảnh được trích từ file</summary>
              <div className={styles.imgPromptHead}>
                <code className={adminV2Styles.code}>{[prompt.id, prompt.type, prompt.qrange && `Q${prompt.qrange}`].filter(Boolean).join(' · ')}</code>
                <Button variant="secondary" size="sm" type="button" onClick={() => void copyPrompt()}>Sao chép prompt</Button>
              </div>
              <pre id={`arp-imgprompt-${question.qNum}`}>{prompt.prompt}</pre>
            </details>
          ) : null}
        </section>
      ) : null}
      <dl className={styles.keys}>
        <div><dt>Đáp án canonical</dt><dd><AnswerList values={question.answers} empty="Thiếu đáp án" /></dd></div>
        <div><dt>Đáp án thay thế</dt><dd><AnswerList values={question.alternatives} empty="Không có" /></dd></div>
        <div className={styles.keysWide}><dt>Lời giải</dt><dd><SolutionInspector question={question} /></dd></div>
      </dl>
    </article>
  );
}

export function AdminReadingPreview() {
  const profile = useAdminProfile(); const params = useSearchParams(); const testId = (params?.get('test_id') || '').trim(); const key = `${profile.id}:${testId}`;
  const scope = useRef(key); const sequence = useRef(0); const [snapshot, setSnapshot] = useState<Snapshot | null>(null); const [loading, setLoading] = useState(true); const [loadError, setLoadError] = useState<string | null>(null); const [banner, setBanner] = useState<Banner | null>(null); const [activePassage, setActivePassage] = useState<string | null>(null); const [busyQuestion, setBusyQuestion] = useState<string | null>(null); const [deleteAction, setDeleteAction] = useState<DeleteAction>(null); const [deleteError, setDeleteError] = useState<string | null>(null);
  const returnHref = adminReadingPreviewReturnHref(params || undefined);
  const current = snapshot?.key === key ? snapshot : null; const test = current?.test || null; const passage = test?.passages.find((item) => item.id === activePassage) || test?.passages[0] || null;
  const passageQuestions = useMemo(() => passage && test ? questionsByPassage(test, passage.id) as Question[] : [], [passage, test]);

  const load = useCallback(async (preserve = true) => {
    if (!testId) { setLoading(false); setLoadError('Thiếu test_id. Hãy mở preview từ một dòng L3 Test trong thư viện.'); return null; }
    const owner = key; const request = ++sequence.current; setLoading(true); setLoadError(null);
    try {
      const normalized = normalizeReadingAdminPreview(await window.api.get<unknown>(`/admin/reading/content/tests/${encodeURIComponent(testId)}`)) as { test: Test; issues: string[] } | null;
      if (!normalized) throw new Error('Payload preview không đúng contract gốc.');
      if (request !== sequence.current || scope.current !== owner) return null;
      setSnapshot({ key: owner, ...normalized, readAt: new Date().toISOString() });
      const deepLinkedQuestion = /^#q(\d+)$/.exec(window.location.hash);
      const deepLinkedPassage = deepLinkedQuestion
        ? normalized.test.questions.find((item) => item.qNum === Number(deepLinkedQuestion[1]))?.passageId
        : null;
      setActivePassage((previous) => deepLinkedPassage || (normalized.test.passages.some((item) => item.id === previous) ? previous : normalized.test.passages[0]?.id || null));
      return normalized;
    } catch (caught) {
      if (request === sequence.current && scope.current === owner) setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
      return null;
    } finally { if (request === sequence.current && scope.current === owner) setLoading(false); }
  }, [current, key, testId]);

  useEffect(() => { scope.current = key; setSnapshot(null); setBanner(null); setActivePassage(null); setBusyQuestion(null); setDeleteAction(null); void load(false); return () => { sequence.current += 1; }; }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!test) return;
    const selectDeepLinkedPassage = () => {
      const match = /^#q(\d+)$/.exec(window.location.hash);
      if (!match) return;
      const owner = test.questions.find((item) => item.qNum === Number(match[1]))?.passageId;
      if (owner) setActivePassage(owner);
    };
    selectDeepLinkedPassage();
    window.addEventListener('hashchange', selectDeepLinkedPassage);
    return () => window.removeEventListener('hashchange', selectDeepLinkedPassage);
  }, [test]);
  useEffect(() => { if (!test || !activePassage || !window.location.hash.startsWith('#q')) return; const timer = window.setTimeout(() => document.getElementById(window.location.hash.slice(1))?.scrollIntoView({ block: 'center' }), 60); return () => window.clearTimeout(timer); }, [activePassage, test]);

  const upload = async (question: Question, file: File) => {
    if (!question.id || busyQuestion) return;
    if (file.type && !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return setBanner({ kind: 'error', title: 'File không được hỗ trợ', detail: 'Chỉ chấp nhận PNG, JPEG hoặc WebP.' });
    if (file.size < 100 || file.size > 5 * 1024 * 1024) return setBanner({ kind: 'error', title: 'Kích thước ảnh không hợp lệ', detail: 'Ảnh phải từ 100 B đến 5 MB.' });
    const owner = key; setBusyQuestion(question.id); setBanner(null); setDeleteError(null); const form = new FormData(); form.append('image_file', file);
    let acknowledgedPath: string | null = null;
    try {
      const ack = normalizeReadingImageUploadAck(await window.api.upload<unknown>(`/admin/reading/questions/${encodeURIComponent(question.id)}/upload-diagram-image`, form), question.id) as { path: string } | null;
      if (scope.current !== owner) return;
      if (!ack) throw new Error('ACK upload ảnh không khớp question identity.');
      acknowledgedPath = ack.path;
      const refreshed = await load(false); const canonical = refreshed?.test.questions.find((item) => item.id === question.id);
      if (!canonical || canonical.template.imageStoragePath !== ack.path) throw new Error('Canonical GET chưa xác nhận đúng ảnh vừa upload.');
      setBanner({ kind: 'success', title: `Đã cập nhật ảnh Q${question.qNum}`, detail: 'ACK và canonical question payload đã khớp.' });
    } catch (caught) {
      if (scope.current !== owner) return; const status = statusOf(caught);
      const refreshed = definitive(status) ? null : await load(false);
      const canonical = refreshed?.test.questions.find((item) => item.id === question.id);
      if (acknowledgedPath && canonical?.template.imageStoragePath === acknowledgedPath) {
        setBanner({ kind: 'success', title: `Đã đối chiếu ảnh Q${question.qNum}`, detail: 'Mutation response không trọn vẹn nhưng canonical GET xác nhận đúng ảnh mới.' });
      } else {
        setBanner({ kind: status && definitive(status) ? 'error' : 'warning', title: definitive(status) ? 'Upload bị từ chối' : 'Chưa xác minh được upload', detail: `${messageOf(caught)} Không tự upload lại; kiểm tra snapshot canonical vừa tải.` });
      }
    } finally { if (scope.current === owner) setBusyQuestion(null); }
  };

  const removeImage = async () => {
    const question = deleteAction?.question; if (!question?.id || busyQuestion) return;
    const owner = key; setBusyQuestion(question.id); setBanner(null); setDeleteError(null);
    try {
      const ack = normalizeReadingImageDeleteAck(await window.api.delete<unknown>(`/admin/reading/questions/${encodeURIComponent(question.id)}/diagram-image`), question.id);
      if (scope.current !== owner) return;
      if (!ack) throw new Error('ACK xóa ảnh không khớp question identity.');
      const refreshed = await load(false); const canonical = refreshed?.test.questions.find((item) => item.id === question.id);
      if (!canonical || canonical.template.imageStoragePath) throw new Error('Canonical GET vẫn còn image metadata.');
      setDeleteAction(null); setDeleteError(null); setBanner({ kind: 'success', title: `Đã xóa ảnh Q${question.qNum}`, detail: 'Metadata canonical đã được xóa; student view sẽ dùng fallback.' });
    } catch (caught) {
      if (scope.current !== owner) return; const refreshed = definitive(statusOf(caught)) ? null : await load(false); const canonical = refreshed?.test.questions.find((item) => item.id === question.id);
      if (canonical && !canonical.template.imageStoragePath) { setDeleteAction(null); setDeleteError(null); setBanner({ kind: 'success', title: `Đã đối chiếu xóa ảnh Q${question.qNum}`, detail: 'Mutation response không rõ nhưng canonical GET xác nhận ảnh đã được xóa.' }); }
      else setDeleteError(`${definitive(statusOf(caught)) ? 'Xóa ảnh bị từ chối' : 'Chưa xác minh được xóa ảnh'}: ${messageOf(caught)} Không tự gửi lại mutation.`);
    } finally { if (scope.current === owner) setBusyQuestion(null); }
  };

  if (!testId) {
    return (
      <AdminV2Page className={cx('arp-shell', styles.shell)}>
        <PageState
          kind="error"
          title="Không có đề để xem trước"
          body={<>URL cần tham số <code className={adminV2Styles.code}>test_id</code>. Hãy quay lại thư viện và chọn “Xem trước”.</>}
          action={<a className={cx(adminV2Styles.actionLink, adminV2Styles.actionPrimary)} href={returnHref}>Về thư viện Reading</a>}
        />
      </AdminV2Page>
    );
  }

  return (
    <AdminV2Page className={cx('arp-shell', styles.shell)}>
      <AdminV2Header
        eyebrow="Reading · Kiểm định đề thi"
        title={test?.title || 'Kiểm định đề Reading'}
        subtitle={test ? `${test.testId} · ${test.module || 'module chưa đặt'}` : `Đang đọc ${testId}`}
        actions={<a className={cx(adminV2Styles.actionLink, adminV2Styles.actionPrimary)} href={returnHref}>Về thư viện</a>}
      />
      <div className={styles.modeNote}>
        <strong>Chế độ kiểm định admin</strong>
        <span>Đáp án, alternatives và lời giải được mở để rà nội dung. Đây không phải mô phỏng lượt làm của học viên.</span>
      </div>
      {banner ? (
        <div
          className={cx(styles.banner, banner.kind === 'error' ? styles.bannerError : banner.kind === 'warning' ? styles.bannerWarning : banner.kind === 'success' ? styles.bannerSuccess : '')}
          role={banner.kind === 'error' ? 'alert' : 'status'}
        >
          <div className={styles.bannerBody}><strong>{banner.title}</strong><span>{banner.detail}</span></div>
          <button className={styles.bannerClose} type="button" aria-label="Đóng thông báo" onClick={() => setBanner(null)}>×</button>
        </div>
      ) : null}
      {loadError ? (
        <div className={cx(styles.banner, styles.bannerError)} role="alert">
          <div className={styles.bannerBody}>
            <strong>{current ? 'Đang giữ snapshot cũ' : 'Không tải được đề'}</strong>
            <span>{loadError}{current ? ` · đọc lúc ${timeText(current.readAt)}` : ''}</span>
          </div>
          <Button variant="secondary" size="sm" type="button" onClick={() => void load()} disabled={loading}>Thử lại</Button>
        </div>
      ) : null}
      {current?.issues.length ? (
        <AdminV2Section id="arp-contract-title" eyebrow="Kiểm định" title={`${current.issues.length} vấn đề contract cần rà`}>
          <p className={styles.muted}>Preview chỉ hiển thị các record đủ identity; không suy diễn dữ liệu bị thiếu.</p>
          <ul className={styles.contractList}>
            {current.issues.map((issue, index) => <li key={`${issue}-${index}`}>{issue}</li>)}
          </ul>
        </AdminV2Section>
      ) : null}
      {!current ? (
        loading ? <PageState kind="loading" title="Đang đọc đề và answer key…" /> : loadError ? null : <PageState kind="error" title="Chưa có snapshot canonical" />
      ) : (
        <>
          <section className={styles.metrics} aria-label="Tổng quan đề">
            <div className={styles.metricCard}><span>Bài đọc</span><strong>{test!.passageCount}</strong></div>
            <div className={styles.metricCard}><span>Câu hỏi</span><strong>{test!.totalQuestions}</strong></div>
            <div className={styles.metricCard}><span>Thời lượng</span><strong>{test!.timeLimitMinutes ? `${test!.timeLimitMinutes}′` : '—'}</strong></div>
            <div className={styles.metricCard}><span>Trạng thái</span><strong>{test!.status || 'unknown'}</strong></div>
            <div className={styles.metricCard}><span>Vấn đề kiểm định</span><strong>{current.issues.length}</strong></div>
          </section>
          {!test!.passages.length ? (
            <PageState kind="error" title="Không có passage hợp lệ" body="Không thể kiểm định câu hỏi cho tới khi payload được sửa." />
          ) : (
            <div className={cx('arp-workspace', styles.workspace)}>
              <aside className={cx('arp-nav', styles.nav)} aria-label="Điều hướng passage">
                <div className={styles.navHead}>
                  <span>Cấu trúc đề</span>
                  <Button variant="secondary" size="sm" type="button" onClick={() => void load()} disabled={loading || Boolean(busyQuestion)}>
                    {loading ? 'Đang tải…' : 'Làm mới'}
                  </Button>
                </div>
                {test!.passages.map((item) => {
                  const count = questionsByPassage(test, item.id).length;
                  const active = item.id === passage?.id;
                  return (
                    <button
                      type="button"
                      className={cx(styles.navItem, active && styles.navItemActive)}
                      aria-current={active ? 'true' : undefined}
                      key={item.id}
                      onClick={() => { setActivePassage(item.id); window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }}
                    >
                      <span>Passage {item.order}</span>
                      <strong>{item.title}</strong>
                      <small>{count} câu · {item.wordCount ?? '—'} từ</small>
                    </button>
                  );
                })}
                <a className={styles.navLink} href={`/reading/review?admin_test_id=${encodeURIComponent(testId)}`} target="_blank" rel="noreferrer">Xem như học viên ↗</a>
              </aside>
              {passage ? (
                <div className={styles.mainCol}>
                  <AdminV2Section eyebrow={`Passage ${passage.order}`} title={passage.title} aside={<span className={adminV2Styles.pill}>{passageQuestions.length} câu</span>}>
                    <div className={styles.passageMeta}>
                      <code className={adminV2Styles.code}>{passage.slug}</code>
                      {passage.status ? <span className={adminV2Styles.pill}>{passage.status}</span> : null}
                      {passage.wordCount != null ? <span>{passage.wordCount} từ</span> : null}
                    </div>
                    <Markdown value={passage.bodyMarkdown} />
                  </AdminV2Section>
                  <AdminV2Section id="arp-questions-title" eyebrow="Soát từng câu hỏi" title="Đáp án & lời giải" aside={<span className={adminV2Styles.pill}>Q{passageQuestions[0]?.qNum ?? '—'}–Q{passageQuestions.at(-1)?.qNum ?? '—'}</span>}>
                    {passageQuestions.length ? (
                      passageQuestions.map((question, index) => (
                        <QuestionCard
                          key={question.id || question.qNum}
                          question={question}
                          passageQuestions={passageQuestions}
                          index={index}
                          passage={passage}
                          busy={Boolean(question.id) && busyQuestion === question.id}
                          onUpload={(row, file) => void upload(row, file)}
                          onDelete={(row) => { setDeleteError(null); setDeleteAction({ question: row }); }}
                        />
                      ))
                    ) : (
                      <PageState kind="empty" title="Passage này chưa có câu hỏi hợp lệ" />
                    )}
                  </AdminV2Section>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
      <Dialog
        open={deleteAction !== null}
        title={`Xóa ảnh block Q${deleteAction?.question.qNum || ''}?`}
        onClose={() => { if (!busyQuestion) { setDeleteError(null); setDeleteAction(null); } }}
        busy={Boolean(busyQuestion)}
        actions={
          <div className={styles.rowActions}>
            <Button variant="secondary" type="button" onClick={() => { setDeleteError(null); setDeleteAction(null); }} disabled={Boolean(busyQuestion)}>Hủy</Button>
            <Button variant="danger" type="button" onClick={() => void removeImage()} disabled={Boolean(busyQuestion)}>
              {busyQuestion ? 'Đang đối chiếu…' : 'Xóa ảnh'}
            </Button>
          </div>
        }
      >
        <p className={styles.dialogCopy}>
          Ảnh trong Storage và metadata canonical sẽ bị xóa. Student view quay về fallback văn bản; thao tác chỉ được báo thành công sau readback.
        </p>
        {deleteError ? <p className={styles.imageUnavailable} role="alert">{deleteError}</p> : null}
      </Dialog>
    </AdminV2Page>
  );
}
