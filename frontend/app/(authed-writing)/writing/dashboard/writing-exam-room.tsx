'use client';

// EXAMWRITE-0068 T002 (G08-T09): the Writing editor drawn in the shared exam
// room, behind examRoomEnabled('writing'). Drawing only: every request, timer
// and copy decision lives in writing-exam-room-controller.ts (FR-001).
// Untimed work is an overlay on the dashboard (frame in `bare` mode); timed
// work uses the focus bar (`mode='practice'`, FR-003). No confirm()/alert().
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type { TabGuardState } from '@/components/exam-room/other-tab-notice';
import { trackExamRoomEvent } from '@/components/exam-room/track';
import { ExamImage } from '@/components/exam-room/exam-image';
import type { ExamRoomSaveStatus } from '@/components/exam-room/types';
import { useGuardWait } from '@/components/exam-room/use-guard-wait';
import { Task1LearnLinks } from '@/components/writing/task1-learn-links';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { countWords } from '@/lib/writing-draft-recovery.mjs';
import { choiceLine, REOPEN_CHOICE } from '@/lib/writing-submit-conflict.mjs';
import { clockLabel, wordCounterModel } from '@/lib/writing-exam-room-model.mjs';
import { writingSelfCheckPrompts } from '@/lib/writing-structure-hints.mjs';

import type { CloseResult, RoomSnapshot, WritingRoomController } from './writing-exam-room-controller';
import styles from './writing-exam-room.module.css';

const DASHBOARD = '/writing/dashboard';

const trackWriting = (name: string, data: Record<string, string | number | boolean> = {}) =>
  trackExamRoomEvent(name, { surface: 'writing', ...data });

function useSnapshot(controller: WritingRoomController): RoomSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

/** D-324: where to go next, after the notice text (e.g. out of AI credits). */
function NoticeLinks({ links }: { links: { label: string; href: string }[] }) {
  return (
    <>
      {links.map((link, index) => (
        <span key={link.href}>{index > 0 ? ' · ' : null}<a href={link.href}>{link.label}</a></span>
      ))}
    </>
  );
}

type Step =
  | { kind: 'none' }
  | { kind: 'spell'; issues: Array<{ word: string; suggestions?: string[] }> }
  | { kind: 'ungraded'; title: string; body: string }
  | { kind: 'short'; words: number }
  | { kind: 'structure'; hints: string[] }
  | { kind: 'confirm' };

export function WritingExamRoom({ controller }: { controller: WritingRoomController }) {
  const s = useSnapshot(controller);
  const [step, setStep] = useState<Step>({ kind: 'none' });
  const [checking, setChecking] = useState(false);
  const [unsaved, setUnsaved] = useState<Extract<CloseResult, { kind: 'unsaved' }> | null>(null);
  const [busyClose, setBusyClose] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  // The frame's one-tab guard: while it is still deciding, no other tab has been found.
  const [guardState, setGuardState] = useState<TabGuardState>('pending');
  // The frame and its guard only start once the assignment is on screen.
  const guardWait = useGuardWait(s.phase === 'ready' ? guardState : 'unsupported');
  const trackedShort = useRef(false);
  const trackedStructure = useRef(false);

  useEffect(() => { if (s.phase === 'ready' && !s.recovery) areaRef.current?.focus(); }, [s.phase, s.recovery]);

  // The result appears above the two columns, out of sight when a low window was scrolled down to the submit button.
  useEffect(() => { if (s.outcome !== 'idle' && overlayRef.current) overlayRef.current.scrollTop = 0; }, [s.outcome]);

  // "Submitted but not marked" is a box, not only a notice: the notice sits in the answer tab, which a phone may be hiding.
  const [warningRead, setWarningRead] = useState(false);
  const unmarked = s.outcome === 'confirmed' && s.notice?.kind === 'warning' ? s.notice.text : null;

  const lastSaved = clockLabel(s.lastSavedAt);
  const words = countWords(s.text);
  const counter = wordCounterModel({ words, target: s.target });
  const timed = s.timed;

  const saveStatus: ExamRoomSaveStatus = (() => {
    const last = s.lastSavedAt != null ? { lastSavedAt: new Date(s.lastSavedAt) } : {};
    if (s.save === 'saving') return { state: 'saving', ...last };
    if (s.save === 'retrying') return { state: 'retrying', unsaved: 1, ...last };
    if (s.save === 'failed') return { state: 'failed', unsaved: 1, onRetry: () => controller.saveNow(), ...last };
    if (s.save === 'saved' && s.lastSavedAt != null) return { state: 'saved', lastSavedAt: new Date(s.lastSavedAt) };
    return { state: 'idle', ...last };
  })();

  const startSubmit = useCallback(async (skipSpell = false, skipStructure = false) => {
    if (checking) return;
    setChecking(true);
    try {
      const next = await controller.beforeSubmit(skipSpell, skipStructure);
      if (next.next === 'spell') setStep({ kind: 'spell', issues: next.issues as any });
      else if (next.next === 'ungraded' || next.next === 'short') {
        if (!trackedShort.current) {
          trackedShort.current = true;
          trackWriting('exam_room_short_essay_warning', { task_type: s.taskType, words_bucket: controller.shortEssayBucket() });
        }
        setStep(next.next === 'short'
          ? { kind: 'short', words: next.words }
          : { kind: 'ungraded', title: next.title, body: next.body });
      } else if (next.next === 'structure') {
        if (!trackedStructure.current) {
          trackedStructure.current = true;
          trackWriting('exam_room_structure_hint', { task_type: s.taskType, hint_count: next.hints.length });
        }
        setStep({ kind: 'structure', hints: next.hints });
      } else setStep({ kind: 'confirm' });
    } finally { setChecking(false); }
  }, [checking, controller, s.taskType]);

  // The dialog returns focus to the button that opened it; the box's own way back is the text box (FR-005).
  const closeStep = () => {
    setStep({ kind: 'none' });
    trackedShort.current = false;
    trackedStructure.current = false;
    window.setTimeout(() => areaRef.current?.focus(), 0);
  };
  const confirmSubmit = () => {
    setStep({ kind: 'none' });
    trackedShort.current = false;
    trackedStructure.current = false;
    void controller.submit();
  };

  const requestClose = async () => {
    setBusyClose(true);
    try {
      const r = await controller.requestClose();
      if (r.kind === 'unsaved') setUnsaved(r);
    } finally { setBusyClose(false); }
  };

  const submitBlocked = !s.canWrite || s.readOnly || s.locked || s.outcome !== 'idle' || !s.online || s.session !== 'active' || checking;
  const blockedReason = !s.online ? 'Chờ kết nối'
    : guardWait !== 'none' ? (guardWait === 'long' ? 'Đang mở bài…' : null)
      : !s.canWrite ? 'Bài này đang mở ở tab khác' : null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && !timed && step.kind === 'none' && !unsaved && !s.recovery) { e.preventDefault(); void requestClose(); }
  };

  const prompt = (
    <div className={styles.pane}>
      <p>{s.meta}</p>
      <h2>{s.promptTitle}</h2>
      <p className={styles.prompt}>{s.promptText}</p>
      {s.taskType === 'task1_academic' && !timed ? <Task1LearnLinks className={styles.prompt} /> : null}
      {s.promptImageUrl ? (
        <ExamImage className={styles.chart} src={s.promptImageUrl} alt="Biểu đồ hoặc hình minh họa của đề Writing Task 1" lang="vi" refresh={controller.freshImage} closed={s.outcome === 'confirmed'} />
      ) : null}
      {s.promptImageFailed ? (
        <Notice kind="warning" live="alert" action={<Button variant="secondary" size="sm" onClick={() => void controller.retryImage()}>Tải lại hình</Button>}>
          Không tải được hình đề Task 1. Bạn cần hình để làm bài, hãy thử tải lại hình.
        </Notice>
      ) : null}
      {s.instructions ? <Notice kind="info"><strong>Lưu ý từ giáo viên</strong> {s.instructions}</Notice> : null}
    </div>
  );

  const editor = (
    <div className={styles.pane}>
      {s.readOnly ? <Notice kind="info" live="status">Lớp đã lưu trữ, bài đã đóng. Bài và bản nháp của bạn vẫn được giữ; bài này không nhận bài nộp mới.</Notice> : null}
      {timed ? (
        // FR-010 for timed work too: the focus bar's "Thoát" leaves by navigation; this closes in place
        // (saved check, device copy, URL cleaned, no reload). Same id the legacy modal's X has.
        <Button id="modal-close" className={styles.closeInline} variant="secondary" size="sm" disabled={busyClose} aria-label="Đóng bài viết và quay lại danh sách" onClick={() => void requestClose()}>Đóng bài</Button>
      ) : null}
      {timed ? <p className={styles.timer}>Thời gian làm bài {s.totalMinutes} phút</p> : null}
      {s.notice ? <Notice kind={s.notice.kind === 'success' ? 'success' : s.notice.kind} live={s.notice.kind === 'error' ? 'alert' : 'status'} action={s.notice.links?.length ? <NoticeLinks links={s.notice.links} /> : undefined}>{s.notice.text}</Notice> : null}
      <label className={styles.srOnly} htmlFor="modal-essay-textarea">Bài viết của bạn</label>
      <textarea
        id="modal-essay-textarea"
        ref={areaRef}
        className={styles.textarea}
        value={s.text}
        rows={20}
        readOnly={s.readOnly || s.locked || !s.canWrite}
        placeholder="Bắt đầu bài viết của bạn tại đây…"
        aria-describedby="modal-word-target"
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        data-gramm="false" data-gramm_editor="false" data-enable-grammarly="false"
        data-word-target={s.target}
        onChange={(e) => controller.setText(e.target.value)}
        onCopy={(e) => controller.onCopy(e.currentTarget)}
        onCut={(e) => controller.onCopy(e.currentTarget)}
        onPaste={(e) => {
          if (controller.onPaste(e.clipboardData?.getData('text') || '') === 'blocked') e.preventDefault();
        }}
      />
      <div id="modal-word-target" className={`${styles.counter} ${counter.warn ? styles.counterWarn : ''}`} data-exam-room-counter={counter.warn ? 'warn' : 'ok'}>
        <strong id="modal-word-counter">{counter.text}</strong>
        {counter.label ? <span className={styles.counterLabel}>{counter.label}</span> : null}
      </div>
      {!s.readOnly ? (
        <div className={styles.footer}>
          <span id="modal-save-status" hidden={s.save !== 'saved'}>{lastSaved ? `Đã lưu lúc ${lastSaved}` : 'Đã lưu bản nháp'}</span>
          <div className={styles.actions}>
            <Button id="modal-btn-save" variant="secondary" disabled={s.locked || !s.canWrite} onClick={() => controller.saveNow()}>Lưu bản nháp</Button>
            <Button id="modal-btn-submit" disabled={submitBlocked} aria-describedby={blockedReason ? 'wr-submit-reason' : undefined} onClick={() => void startSubmit()}>Nộp chấm</Button>
          </div>
          {blockedReason ? <span id="wr-submit-reason">{blockedReason}</span> : null}
        </div>
      ) : null}
    </div>
  );

  if (s.phase === 'closed') return null;
  if (s.phase === 'loading') {
    // The way out stays on screen while the assignment loads (as in the legacy modal).
    return (
      <div id="submit-modal" className={styles.overlay} role="presentation">
        <header className={styles.head}>
          <h1 id="modal-title" className={styles.headTitle}>Làm bài</h1>
          <Button id="modal-close" variant="secondary" aria-label="Đóng bài viết và quay lại danh sách" onClick={() => void requestClose()}>Đóng</Button>
        </header>
        <p role="status" className={styles.loading}>Đang tải…</p>
      </div>
    );
  }

  const selfChecks = s.allowSoftCheck ? writingSelfCheckPrompts(s.taskType) : [];
  const dialogs = (
    <>
      <Dialog
        open={Boolean(unmarked) && !warningRead} onClose={() => setWarningRead(true)} tone="warning" title="Bài đã nộp nhưng không được chấm"
        actions={<Button variant="primary" onClick={() => setWarningRead(true)}>Đã hiểu</Button>}
      >
        <p>{unmarked}</p>
      </Dialog>
      <Dialog
        open={step.kind === 'spell'} onClose={closeStep} title="Có thể có lỗi chính tả"
        actions={<><Button variant="primary" onClick={closeStep}>Quay lại sửa</Button><Button variant="secondary" onClick={() => { setStep({ kind: 'none' }); void startSubmit(true); }}>Vẫn nộp</Button></>}
      >
        <p>Có {step.kind === 'spell' ? step.issues.length : 0} từ có thể sai chính tả:</p>
        <ul className={styles.spellList} data-exam-room-spell="">
          {step.kind === 'spell' ? step.issues.map((it) => (
            <li key={it.word}><strong>{it.word}</strong>{it.suggestions?.length ? ' → ' + it.suggestions.join(', ') : ' (không có gợi ý)'}</li>
          )) : null}
        </ul>
      </Dialog>
      <Dialog
        open={step.kind === 'ungraded'} onClose={closeStep} tone="warning"
        title={step.kind === 'ungraded' ? step.title : ''}
        actions={<><Button variant="primary" onClick={closeStep}>Viết tiếp</Button><Button variant="secondary" data-exam-room-ungraded-confirm="" onClick={confirmSubmit}>Vẫn nộp</Button></>}
      >
        <p>{step.kind === 'ungraded' ? step.body : ''}</p>
      </Dialog>
      <Dialog
        open={step.kind === 'short'} onClose={closeStep} tone="warning"
        title={`Nộp chấm khi bài mới có ${step.kind === 'short' ? step.words : words} từ?`}
        actions={<><Button variant="primary" onClick={closeStep}>Viết tiếp</Button><Button variant="secondary" data-exam-room-short-confirm="" onClick={() => setStep({ kind: 'confirm' })}>Vẫn nộp chấm</Button></>}
      >
        <p>Task này cần ít nhất {s.target} từ. Nộp ít hơn có thể bị trừ điểm.</p>
      </Dialog>
      <Dialog
        open={step.kind === 'structure'} onClose={closeStep} tone="warning"
        title="Soát nhanh bố cục trước khi nộp"
        actions={(
          <>
            <Button variant="primary" onClick={closeStep}>Sửa tiếp</Button>
            <Button
              variant="secondary"
              data-exam-room-structure-confirm=""
              onClick={() => { setStep({ kind: 'none' }); void startSubmit(true, true); }}
            >
              Vẫn nộp chấm
            </Button>
          </>
        )}
      >
        <ul className={styles.spellList} data-exam-room-structure="">
          {step.kind === 'structure' ? step.hints.map((hint, index) => <li key={index}>{hint}</li>) : null}
        </ul>
        {selfChecks.length > 0 ? (
          <ul className={styles.spellList} data-exam-room-self-check="">
            {selfChecks.map((promptText, index) => <li key={index}>{promptText}</li>)}
          </ul>
        ) : null}
      </Dialog>
      <Dialog
        open={step.kind === 'confirm'} onClose={closeStep} title="Nộp chấm bài này?"
        actions={<><Button data-exam-room-submit-confirm="" onClick={confirmSubmit}>Nộp chấm</Button><Button variant="secondary" onClick={closeStep}>Quay lại</Button></>}
      >
        <p>Sau khi nộp bạn không sửa được bài.</p>
        {selfChecks.length > 0 ? (
          <ul className={styles.spellList} data-exam-room-self-check="">
            {selfChecks.map((promptText, index) => <li key={index}>{promptText}</li>)}
          </ul>
        ) : null}
      </Dialog>
      <Dialog
        open={Boolean(unsaved)} onClose={() => setUnsaved(null)} tone="warning" title="Bài còn phần chưa lưu"
        actions={(
          <>
            <Button variant="primary" onClick={() => setUnsaved(null)}>Ở lại</Button>
            {unsaved?.copyKept
              ? <Button variant="secondary" data-exam-room-close-keep="" onClick={() => { controller.closeKeepingCopy(); }}>Đóng, giữ bản trên máy này</Button>
              : <Button variant="secondary" onClick={() => { controller.saveNow(); setUnsaved(null); }}>Thử lưu lại</Button>}
          </>
        )}
      >
        {unsaved?.copyKept
          ? <p>Bản trên máy này chỉ mở lại được trên trình duyệt này.</p>
          : <p>{unsaved?.lastSavedLabel ? `Phần viết sau ${unsaved.lastSavedLabel} chưa được lưu ở đâu cả.` : 'Bài này chưa được lưu ở đâu cả.'} Kiểm tra kết nối rồi thử lưu lại.</p>}
        {timed ? <p>Đồng hồ vẫn chạy khi bạn đóng bài.</p> : null}
      </Dialog>
      <Dialog
        open={Boolean(s.recovery?.afterSubmit)} onClose={() => {}} dismissible={false} title={REOPEN_CHOICE.title}
        actions={<><Button onClick={() => controller.chooseRecovery('local')}>{REOPEN_CHOICE.useLater}</Button><Button variant="secondary" onClick={() => controller.chooseRecovery('server')}>{REOPEN_CHOICE.useSubmitted}</Button></>}
      >
        {s.recovery && s.locked ? <p>{REOPEN_CHOICE.timeUp}</p> : null}
        {s.recovery ? (
          <>
            <p>{REOPEN_CHOICE.intro}</p>
            <p>{choiceLine(REOPEN_CHOICE.later, s.recovery.local.wordCount, clockLabel(s.recovery.local.savedAt))}</p>
            <p>{choiceLine(REOPEN_CHOICE.submitted, s.recovery.server.wordCount, clockLabel(s.recovery.server.savedAt))}</p>
            <p>{REOPEN_CHOICE.warning}</p>
          </>
        ) : null}
      </Dialog>
      <Dialog
        open={Boolean(s.recovery) && !s.recovery?.afterSubmit} onClose={() => {}} dismissible={false} title="Viết tiếp bản nháp còn trên máy này?"
        actions={<><Button onClick={() => controller.chooseRecovery('local')}>Dùng bản trên máy này</Button><Button variant="secondary" onClick={() => controller.chooseRecovery('server')}>{`Dùng bản đã lưu lúc ${clockLabel(s.recovery?.server.savedAt) ?? '—'}`}</Button></>}
      >
        {s.recovery && s.locked ? <p>Đã hết giờ. Bạn chọn bản nào thì bản đó được nộp ngay.</p> : null}
        {s.recovery ? (
          <>
            <p>Bản trên máy này: {s.recovery.local.wordCount} từ{clockLabel(s.recovery.local.savedAt) ? `, lúc ${clockLabel(s.recovery.local.savedAt)}` : ''}.</p>
            <p>Bản đã lưu: {s.recovery.server.wordCount} từ{clockLabel(s.recovery.server.savedAt) ? `, lúc ${clockLabel(s.recovery.server.savedAt)}` : ''}.</p>
          </>
        ) : null}
      </Dialog>
    </>
  );

  const shell = (
    <ExamRoomShell
      mode="practice"
      surface="writing"
      bare={!timed}
      attemptKey={s.assignmentId}
      ownerKey={s.ownerKey}
      title={s.title}
      timer={timed && s.remainingSeconds != null
        ? { kind: 'countdown', remainingSeconds: s.remainingSeconds, onExpire: () => { void controller.expire(); } }
        : null}
      saveStatus={saveStatus}
      layout={{ kind: 'split', left: prompt, right: editor, leftLabel: 'Đề bài', rightLabel: 'Bài làm' }}
      submit={s.outcome !== 'idle' ? {
        label: 'Nộp chấm', onSubmit: async () => {}, outcome: s.outcome,
        savedUpTo: lastSaved ?? undefined, onRetry: () => controller.retrySubmit(),
      } : undefined}
      exit={{
        href: controller.exitHref(),
        flush: async () => { const r = await controller.flush(); return { unsaved: r.secured ? 0 : r.unsaved }; },
        losesWork: () => controller.isDirty() && !controller.flushCopy(),
        note: timed ? 'Đồng hồ vẫn chạy khi bạn đóng bài.' : undefined,
      }}
      session={s.session === 'expired' ? 'expired' : 'active'}
      onSessionExpired={{
        saveLocalCopy: () => controller.flushCopy(),
        returnUrl: typeof window === 'undefined' ? DASHBOARD : window.location.pathname + window.location.search,
      }}
      tabGuard={{
        flush: () => controller.flush(),
        reloadFromServer: () => controller.reloadFromServer(),
        onWriteRightChange: (can) => controller.setWriteRight(can),
        onGuardStateChange: setGuardState,
      }}
    />
  );

  if (timed) return <div id="submit-modal" ref={overlayRef} className={styles.overlay} role="presentation" onKeyDown={onKeyDown}>{shell}{dialogs}</div>;
  return (
    <div id="submit-modal" ref={overlayRef} className={styles.overlay} role="presentation" onKeyDown={onKeyDown}>
      <header className={styles.head}>
        <h1 id="modal-title" className={styles.headTitle}>{s.title}</h1>
        <Button id="modal-close" variant="secondary" disabled={busyClose} aria-label="Đóng bài viết và quay lại danh sách" onClick={() => void requestClose()}>Đóng</Button>
      </header>
      {shell}
      {dialogs}
    </div>
  );
}
