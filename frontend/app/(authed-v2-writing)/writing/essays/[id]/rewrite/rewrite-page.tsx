'use client';

// Viết lại từng đoạn (spec 0090, sheet VietLaiSauCham 2 and 3). The learner
// picks a paragraph of a returned essay, rewrites it next to its comments and
// reads which comments were dealt with. It is never a mark: no band here.
import { useCallback, useEffect, useRef, useState } from 'react';

import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { TextArea } from '@/components/ui/text-area';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJsonAt } from '@/lib/browser-api';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { formatDeadlineDate } from '@/lib/writing-assignment-deadline.mjs';
import {
  countRewriteWords,
  feedbackLines,
  feedbackName,
  keepRewriteDraft,
  limitLines,
  markQuotes,
  overLimitLine,
  quotaLine,
  readRewriteDraft,
  RESULT_LABELS,
  REWRITE_MAX_WORDS,
  sameWords,
  tooLongLine,
} from '@/lib/writing-rewrite-model.mjs';

import { LimitNotice, RewriteResult } from './rewrite-result';
import styles from './rewrite.module.css';
import { tabStorage, useRewrite, type RewriteParagraph, type RewriteView, type SendNote } from './use-rewrite';

const TITLE = 'Viết lại từng đoạn';
const sheetHref = (essayId: string) => `/writing/result?essay_id=${encodeURIComponent(essayId)}`;
const crumbsOf = (essayId: string) => [
  { label: 'Writing', href: '/writing/dashboard' },
  { label: 'Phiếu nhận xét', href: sheetHref(essayId) },
  { label: TITLE },
];

/** What the editor starts from: the last version of this paragraph, or the paragraph. */
const seedOf = (item: RewriteParagraph) => {
  const last = item.history[item.history.length - 1] as { rewrite_text?: unknown } | undefined;
  return typeof last?.rewrite_text === 'string' && last.rewrite_text ? last.rewrite_text : item.text;
};
const commentsOf = (item: RewriteParagraph) => item.feedback_items.length + item.omitted_feedback.length;
/** Nothing to compare against: a paragraph without comments cannot be rewritten here. */
const canOpen = (item: RewriteParagraph) => commentsOf(item) > 0 || item.history.length > 0;

function closedText(status: number) {
  if (status === 409) return 'Phiếu nhận xét của bài này chưa được trả.';
  if (status === 410) return 'Bài này đã hết thời hạn xem.';
  return 'Bài này chưa mở phần viết lại từng đoạn.';
}

export function RewritePage({ essayId, askedParagraph }: { essayId: string; askedParagraph: number | null }) {
  const { status, user } = useAuth();
  useEffect(() => { if (status === 'signed-out') window.location.replace('/login'); }, [status]);
  if (status !== 'signed-in' || !user?.id) {
    return <LearnerPage title={TITLE} crumbs={crumbsOf(essayId)}><PageState kind="loading" title="Đang mở bài viết" /></LearnerPage>;
  }
  // Keyed: nothing typed or loaded for one account is ever on screen for another.
  return <Rewrite key={`${user.id}:${essayId}`} accountId={user.id} essayId={essayId} askedParagraph={askedParagraph} />;
}

/** The prompt helps, but the page works without it: it stays on the sheet too. */
function usePrompt(essayId: string) {
  const [prompt, setPrompt] = useState('');
  useEffect(() => {
    let dead = false;
    void (async () => {
      if (!await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (writing rewrite prompt)')) return;
      const body = await withDeadline(getBrowserJsonAt('/api/writing/my-essays/{essay_id}', `/api/writing/my-essays/${encodeURIComponent(essayId)}`));
      const value = (body as { essay?: { prompt_text?: unknown } } | null)?.essay?.prompt_text;
      if (!dead && typeof value === 'string') setPrompt(value.trim());
    })().catch(() => undefined);
    return () => { dead = true; };
  }, [essayId]);
  return prompt;
}

function Rewrite({ accountId, essayId, askedParagraph }: { accountId: string; essayId: string; askedParagraph: number | null }) {
  const [picked, setPicked] = useState<number | null>(askedParagraph);
  /** Paragraph → the version on screen; absent while writing. */
  const [shown, setShown] = useState<Record<number, string | undefined>>({});
  const [texts, setTexts] = useState<Record<number, string | undefined>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  const [focusTurn, setFocusTurn] = useState(0);
  const prompt = usePrompt(essayId);

  const onScreen = useRef<number | null>(null);

  const onDone = useCallback((index: number, requestId: string, sentText: string) => {
    setShown((all) => ({ ...all, [index]: requestId }));
    setTexts((all) => (all[index] === sentText ? { ...all, [index]: undefined } : all));
    // Someone writing another paragraph keeps their place.
    if (onScreen.current === index) setFocusTurn((turn) => turn + 1);
  }, []);
  const rewrite = useRewrite(accountId, essayId, onDone);

  // After a pick or a result, the keyboard and the reader go where the page changed.
  useEffect(() => { if (focusTurn) heading.current?.focus(); }, [focusTurn]);

  const { load } = rewrite;
  const open = load.kind === 'ready' ? load.view.paragraphs.filter(canOpen) : [];
  const current = open.find((item) => item.paragraph_index === picked) ?? open[0] ?? null;
  useEffect(() => { onScreen.current = current?.paragraph_index ?? null; });

  if (load.kind !== 'ready') {
    return (
      <LearnerPage title={TITLE} crumbs={crumbsOf(essayId)}>
        {load.kind === 'loading' ? <PageState kind="loading" title="Đang mở bài viết" /> : null}
        {load.kind === 'error' ? <RetryNotice title="Không tải được bài viết." onRetry={() => void rewrite.reload()} /> : null}
        {load.kind === 'closed' ? (
          <PageState
            kind="empty"
            label="Chưa mở được"
            title={closedText(load.status)}
            action={<Button variant="secondary" href={load.status === 410 ? '/writing/dashboard' : sheetHref(essayId)}>{load.status === 410 ? 'Về trang Writing' : 'Về phiếu nhận xét'}</Button>}
          />
        ) : null}
      </LearnerPage>
    );
  }

  const { view } = load;
  const pick = (index: number) => {
    setPicked(index);
    setFocusTurn((turn) => turn + 1);
    const url = new URL(window.location.href);
    url.searchParams.set('doan', String(index));
    window.history.replaceState(window.history.state, '', url);
  };

  return (
    <LearnerPage
      title={TITLE}
      lead="Chọn một đoạn, sửa theo nhận xét rồi nộp để xem nhận xét nào đã xử lý. Đây không phải điểm."
      crumbs={crumbsOf(essayId)}
    >
      {prompt ? <p className={styles.prompt}><strong>Đề:</strong> <span lang="en">{prompt}</span></p> : null}
      <Picker view={view} current={current?.paragraph_index ?? null} onPick={pick} />
      {current ? (
        <Workspace
          key={current.paragraph_index}
          accountId={accountId}
          essayId={essayId}
          view={view}
          paragraph={current}
          heading={heading}
          rewrite={rewrite}
          shown={shown[current.paragraph_index]}
          onShow={(requestId) => {
            setShown((all) => ({ ...all, [current.paragraph_index]: requestId }));
            setFocusTurn((turn) => turn + 1);
          }}
          text={texts[current.paragraph_index]}
          onText={(value) => setTexts((all) => ({ ...all, [current.paragraph_index]: value }))}
        />
      ) : <p>Phiếu này không có nhận xét nào gắn với một đoạn cụ thể, nên chưa có đoạn để viết lại.</p>}
      {view.general_feedback.length ? (
        <PageBlock id="rw-general" title="Nhận xét chung" note="Nhận xét cho cả bài, không gắn với đoạn nào.">
          <ul className={page.plainList}>
            {view.general_feedback.map((item) => (
              <li key={item.id}><p className={styles.name}>{feedbackName(item)}</p><p className={styles.words}>{feedbackLines(item)}</p></li>
            ))}
          </ul>
        </PageBlock>
      ) : null}
    </LearnerPage>
  );
}

function Picker({ view, current, onPick }: { view: RewriteView; current: number | null; onPick: (index: number) => void }) {
  return (
    <nav aria-label="Các đoạn của bài">
      <ul className={styles.picker}>
        {view.paragraphs.map((item) => {
          const index = item.paragraph_index;
          const count = commentsOf(item);
          const about = count ? `${count} nhận xét cần sửa` : 'không có nhận xét cần sửa';
          return (
            <li key={index}>
              {canOpen(item) ? (
                <button type="button" className={styles.pick} aria-current={index === current ? 'true' : undefined} onClick={() => onPick(index)}>
                  <strong>Đoạn {index}</strong> · {about}{item.history.length ? ` · đã viết lại ${item.history.length} lần` : ''}
                </button>
              ) : <span className={styles.pickOff}>Đoạn {index} · {about}</span>}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

type WorkspaceProps = {
  accountId: string;
  essayId: string;
  view: RewriteView;
  paragraph: RewriteParagraph;
  heading: React.RefObject<HTMLHeadingElement | null>;
  rewrite: ReturnType<typeof useRewrite>;
  shown: string | undefined;
  onShow: (requestId: string | undefined) => void;
  text: string | undefined;
  onText: (value: string) => void;
};

function Workspace(props: WorkspaceProps) {
  const { essayId, view, paragraph, heading, shown, onShow } = props;
  const index = paragraph.paragraph_index;
  const version = shown ? paragraph.history.find((item) => item.request_id === shown) : undefined;
  return (
    <section className={styles.workspace} aria-labelledby="rw-paragraph">
      <h2 id="rw-paragraph" ref={heading} tabIndex={-1} className={styles.heading}>
        {version ? `Kết quả viết lại Đoạn ${index}` : `Viết lại Đoạn ${index}`}
      </h2>
      {version ? (
        <RewriteResult
          paragraph={paragraph}
          version={version}
          onVersion={onShow}
          again={limitLines(paragraph, view)}
          quota={quotaLine(paragraph, view)}
          onAgain={() => onShow(undefined)}
          sheetHref={sheetHref(essayId)}
        />
      ) : tooLongLine(paragraph) ? <Locked {...props} reason={String(tooLongLine(paragraph))} /> : <Editor {...props} />}
    </section>
  );
}

function Editor({ accountId, essayId, view, paragraph, rewrite, onShow, text: typed, onText }: WorkspaceProps) {
  const index = paragraph.paragraph_index;
  const seed = seedOf(paragraph);
  const [draft] = useState(() => readRewriteDraft(tabStorage(), accountId, essayId, index));
  const [saved, setSaved] = useState<{ ok: boolean; at: number } | null>(() => (draft ? { ok: true, at: draft.savedAt } : null));
  const text = typed ?? draft?.text ?? seed;
  const words = countRewriteWords(text);
  const sending = rewrite.sending === index;
  const waiting = paragraph.in_flight || sending;
  /** This page sends one paragraph at a time. */
  const elsewhere = rewrite.sending !== null && !sending ? rewrite.sending : null;
  const note = waiting ? undefined : rewrite.notes[index];
  // The last send has no known outcome: the button asks for that one, whatever was typed since.
  const pending = note?.kind === 'lost' || note?.kind === 'closed';
  // A running turn counts as used, so its paragraph can look full before it ends.
  const limits = waiting || pending ? [] : limitLines(paragraph, view);
  const over = words > REWRITE_MAX_WORDS;
  const unchanged = sameWords(text, seed) || sameWords(text, paragraph.text);
  const last = paragraph.history[paragraph.history.length - 1];
  const ready = !waiting && elsewhere === null && (pending || (!limits.length && !over && !unchanged && words > 0));

  const type = (value: string) => {
    onText(value);
    const needed = Boolean(value.trim()) && value !== seed;
    const ok = keepRewriteDraft(tabStorage(), accountId, essayId, index, value, seed);
    setSaved(needed ? { ok, at: Date.now() } : null);
  };
  const saveStatus = !saved || text === seed ? undefined
    : saved.ok ? `Đã lưu nháp lúc ${formatDeadlineDate(new Date(saved.at).toISOString())}`
      : 'Trình duyệt này không lưu được nháp. Bạn nộp trước khi đóng trang nhé.';

  return (
    <div className={styles.columns}>
      <div className={styles.side}>
        <Original paragraph={paragraph} />
      </div>
      <form
        className={styles.side}
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void rewrite.send(index, text);
        }}
      >
        <TextArea
          label="Bản viết lại"
          lang="en"
          rows={10}
          value={text}
          spellCheck={false}
          error={over ? overLimitLine(words) : undefined}
          readOnlyReason={waiting ? 'Đang đối chiếu, bạn sửa tiếp được khi có kết quả.' : undefined}
          saveStatus={saveStatus}
          wordCount={over ? undefined : { count: words, limit: REWRITE_MAX_WORDS }}
          onChange={type}
        />
        {/* Kept in place so a change is read out, not a new region. */}
        <p role="status" className={styles.srOnly}>{over ? overLimitLine(words) : sending ? 'Đang đối chiếu bản viết lại' : ''}</p>
        <LimitNotice lines={limits} />
        {waiting && !sending ? <Running gaveUp={rewrite.gaveUp} onCheck={() => void rewrite.reload()} /> : null}
        <Note note={note} />
        <div className={styles.actions}>
          <Button
            type="submit"
            loading={sending}
            loadingLabel="Đang đối chiếu…"
            disabled={!sending && !ready}
          >
            {pending ? 'Nhận lại kết quả' : 'Nộp bản viết lại'}
          </Button>
          <a href={sheetHref(essayId)}>Để sau</a>
          {last?.request_id ? <Button variant="text" onClick={() => onShow(String(last.request_id))}>Xem kết quả lần trước</Button> : null}
        </div>
        {elsewhere !== null ? <p className={page.meta}>Đoạn {elsewhere} đang được đối chiếu. Xong đoạn đó bạn nộp được đoạn này.</p> : null}
        {unchanged && !limits.length && !waiting && !pending ? <p className={page.meta}>Bạn sửa đoạn này rồi mới nộp được.</p> : null}
        {pending ? null : <p className={page.meta}>{quotaLine(paragraph, view)}</p>}
      </form>
    </div>
  );
}

function Original({ paragraph }: { paragraph: RewriteParagraph }) {
  return (
    <>
      <h3 className={styles.label}>Đoạn gốc của bạn · {countRewriteWords(paragraph.text)} từ</h3>
      <p lang="en" className={styles.essay}>
        {markQuotes(paragraph.text, paragraph.feedback_items.map((item, i) => ({ quote: item.quote, number: i + 1 }))).map((piece, i) => (
          piece.mark ? <span key={i}><span className={styles.markLeft}>{piece.text}</span><sup className={styles.ref}>{piece.mark.number}</sup></span> : piece.text
        ))}
      </p>
      <Comments paragraph={paragraph} />
    </>
  );
}

/** Too long to compare: the reason comes first, and only a draft already typed is shown, to copy. */
function Locked({ accountId, essayId, paragraph, onShow, text, reason }: WorkspaceProps & { reason: string }) {
  const index = paragraph.paragraph_index;
  const [kept] = useState(() => readRewriteDraft(tabStorage(), accountId, essayId, index)?.text);
  const draft = text ?? kept;
  const last = paragraph.history[paragraph.history.length - 1];
  return (
    <div className={styles.result}>
      <Notice live="none" title={reason} />
      <div className={draft ? styles.columns : undefined}>
        <div className={styles.side}><Original paragraph={paragraph} /></div>
        {draft ? (
          <div className={styles.side}>
            <h3 className={styles.label}>Nháp của bạn, chọn chữ để sao chép</h3>
            <p lang="en" className={styles.essay}>{draft}</p>
          </div>
        ) : null}
      </div>
      <div className={styles.actions}>
        <Button variant="secondary" href={sheetHref(essayId)}>Về phiếu nhận xét</Button>
        {last?.request_id ? <Button variant="text" onClick={() => onShow(String(last.request_id))}>Xem kết quả lần trước</Button> : null}
      </div>
    </div>
  );
}

function Comments({ paragraph }: { paragraph: RewriteParagraph }) {
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const all = [...paragraph.feedback_items, ...paragraph.omitted_feedback];
  if (!all.length) return null;
  const omitted = new Set(paragraph.omitted_feedback.map((item) => item.id));
  return (
    <>
      <h3 className={styles.label}>Nhận xét cần xử lý · {all.length}</h3>
      <ul className={styles.comments}>
        {all.map((item, i) => (
          <li key={item.id}>
            <label className={styles.comment}>
              <input
                type="checkbox"
                checked={ticked.includes(item.id)}
                onChange={(event) => setTicked((ids) => (event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id)))}
              />
              <span className={styles.commentText}>
                <span className={styles.name}>{i + 1} · {feedbackName(item)}</span>
                <span className={styles.words}>{feedbackLines(item)}</span>
                {omitted.has(item.id) ? <span className={page.meta}>{RESULT_LABELS.unchecked}</span> : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className={page.meta}>Ô đánh dấu để bạn tự theo dõi; máy không dùng nó khi đối chiếu.</p>
    </>
  );
}

function Running({ gaveUp, onCheck }: { gaveUp: boolean; onCheck: () => void }) {
  return (
    <Notice
      title={gaveUp ? 'Chưa có kết quả đối chiếu.' : 'Đang đối chiếu bản viết lại của đoạn này.'}
      action={gaveUp ? <Button variant="secondary" onClick={onCheck}>Kiểm tra lại</Button> : undefined}
    >
      {gaveUp ? 'Chữ bạn viết vẫn còn.' : 'Kết quả tự hiện ở đây.'}
    </Notice>
  );
}

function Note({ note }: { note: SendNote | undefined }) {
  if (!note) return null;
  if (note.kind === 'closed') return <Notice kind="error" title={closedText(note.status)}>Chữ bạn viết vẫn còn ở ô trên.</Notice>;
  if (note.kind === 'lost') {
    return (
      <Notice kind="error" title="Chưa nhận được kết quả của lần gửi vừa rồi.">
        Chữ bạn viết vẫn còn. Bấm &quot;Nhận lại kết quả&quot;, lần gửi đó không bị tính hai lượt.
      </Notice>
    );
  }
  return <Notice kind="error" title="Chưa đối chiếu được bản này.">{note.message ?? 'Chữ bạn viết vẫn còn, bạn có thể nộp lại.'}</Notice>;
}
