'use client';

// Data and actions of the v2 Writing sheet. Same requests as the old page
// (`writing-result-behavior.tsx`): the essay, its regrade request, the tips and
// the .docx export. The old file keeps its own copy because it is owned by
// another change while both trees live (mục 479).
import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson, getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import { essayDocxErrorCopy, essayDocxErrorDetail } from '@/lib/essay-docx-error.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { classifyWritingResult, selectWritingResultView, selectWritingTips } from '@/lib/writing-result-model.mjs';

export type ReadyView = { kind: 'ready'; essay: any; feedback: any; instructorNote: string; feedbackJson: any; rewriteEnabled?: boolean };
export type WritingView =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'flagged'; essay: any }
  | { kind: 'not-delivered'; essay: any }
  | ReadyView;

export type WritingTip = { id: string; title?: string; body_markdown?: string; task_type?: string };

export const REGRADE_MIN = 50;
export const REGRADE_MAX = 500;

const messageOf = (caught: unknown, fallback: string) => (caught instanceof Error && caught.message ? caught.message : fallback);
const essayPath = (essayId: string) => `/api/writing/my-essays/${encodeURIComponent(essayId)}`;
const REGRADE_PATH = '/api/writing/essays/{essay_id}/regrade-request';
const regradePath = (essayId: string) => `/api/writing/essays/${encodeURIComponent(essayId)}/regrade-request`;

export function useWritingResult(essayId: string, accountId: string) {
  const { status, user } = useAuth();
  const [result, setResult] = useState<{ key: string; value: WritingView }>({ key: '', value: { kind: 'loading' } });
  const [nonce, setNonce] = useState(0);
  // The tree is mounted for one account; a session that moved to another one
  // reads nothing until the switch remounts it.
  const owned = status === 'signed-in' && user?.id === accountId;
  const requestKey = owned ? `${accountId}:${essayId}` : '';

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (!requestKey) return undefined;
    const put = (value: WritingView) => setResult({ key: requestKey, value });
    put({ kind: 'loading' });
    if (!essayId) {
      leaveForParent('/writing/dashboard');
      return undefined;
    }
    let dead = false;
    void (async () => {
      const ready = await whenGlobalReady(
        () => typeof window.api?.getWith === 'function' && Boolean((window as any).WritingRenderers),
        'window.api + WritingRenderers (writing result v2)',
      );
      if (dead) return;
      if (!ready) {
        put({ kind: 'error', message: 'Không tải được công cụ hiển thị bài viết. Vui lòng tải lại trang.' });
        return;
      }
      try {
        const payload = await getBrowserJsonAt('/api/writing/my-essays/{essay_id}', essayPath(essayId));
        if (!dead) {
          const value = classifyWritingResult(payload) as WritingView;
          put(value.kind === 'ready' ? { ...value, rewriteEnabled: payload?.rewrite_enabled === true } : value);
        }
      } catch (caught) {
        if (!dead) put({ kind: 'error', message: messageOf(caught, 'Có lỗi xảy ra. Vui lòng thử lại sau.') });
      }
    })();
    return () => { dead = true; };
  }, [essayId, requestKey, nonce]);

  const reload = useCallback(() => setNonce((current) => current + 1), []);
  const view: WritingView = requestKey ? selectWritingResultView(result, requestKey) as WritingView : { kind: 'loading' };
  return { view, reload };
}

/** `request` is `undefined` until it is known: no form is offered on a failed read. */
export function useRegradeRequest(essayId: string) {
  const [request, setRequest] = useState<any>(undefined);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);

  useEffect(() => {
    let dead = false;
    getBrowserJsonAt(REGRADE_PATH, regradePath(essayId)).then(
      (body: any) => { if (!dead) setRequest(body?.request || null); },
      () => {},
    );
    return () => { dead = true; };
  }, [essayId]);

  const send = async (reason: string) => {
    if (busy.current) return false;
    const trimmed = reason.trim();
    if (trimmed.length < REGRADE_MIN) {
      setError(`Vui lòng nhập tối thiểu ${REGRADE_MIN} ký tự.`);
      return false;
    }
    busy.current = true;
    setSending(true);
    setError('');
    try {
      await postBrowserJsonAt(REGRADE_PATH, regradePath(essayId), { reason: trimmed });
      setRequest({ status: 'pending' });
      return true;
    } catch (caught) {
      setError(messageOf(caught, 'Không gửi được yêu cầu.'));
      return false;
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  return { request, sending, error, clearError: () => setError(''), send };
}

export function useWritingTips(taskType: unknown): WritingTip[] {
  const [tips, setTips] = useState<WritingTip[]>([]);
  useEffect(() => {
    let dead = false;
    getBrowserJson('/api/writing/tips').then(
      (body: any) => { if (!dead) setTips(selectWritingTips(body?.tips, taskType as string) as WritingTip[]); },
      () => {},
    );
    return () => { dead = true; };
  }, [taskType]);
  return tips;
}

export function useEssayDocx(essayId: string) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setError('');
    try {
      const session = (await (window.getSupabase() as any).auth.getSession()).data.session;
      if (!session) {
        window.location.href = '/login';
        return;
      }
      const response = await fetch(`${window.api.base}${essayPath(essayId)}/export.docx`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!response.ok) {
        setError(essayDocxErrorCopy(response.status, await essayDocxErrorDetail(response)));
        return;
      }
      const name = (response.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1];
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = name || `essay_${essayId}.docx`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (caught) {
      console.error('[writing-result] download failed', caught);
      setError(essayDocxErrorCopy(null));
    } finally {
      setDownloading(false);
    }
  };

  return { download, downloading, error };
}
