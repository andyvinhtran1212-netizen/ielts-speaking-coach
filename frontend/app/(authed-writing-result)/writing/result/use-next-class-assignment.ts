'use client';

// The next class assignment on the v2 Writing result opened from "Lớp học của
// tôi" (item 492, D-091). Which one is next comes from `useClassReviewNextStep`,
// as on the Reading and Listening reviews. A Writing assignment opens the way
// the classic sheet (`writing-result-behavior.tsx`) does it: with admission on,
// the attempt is claimed here, because the dashboard link alone never starts one.
import { useEffect, useRef, useState } from 'react';

import { useClassReviewNextStep } from '@/lib/class-review-next';
import { pageErrorMessage } from '@/lib/learner-error-message.mjs';
import { createWritingAdmissionController, shouldUseWritingAdmission } from '@/lib/writing-admission.mjs';

type Row = { itemId?: string; assignment?: { id?: string; skill?: string } };

const editorHref = (id: string) => `/writing/dashboard?assignment_id=${encodeURIComponent(id)}`;
const accountChanged = () => new Error('Phiên đăng nhập đã thay đổi.');

export function useNextClassAssignment({ enabled, essayId, accountId }: { enabled: boolean; essayId: string; accountId: string }) {
  const next = useClassReviewNextStep({
    enabled,
    // The type names two skills; the choice itself treats 'writing' the same way.
    skill: 'writing' as 'listening' | 'reading',
    attemptId: essayId,
    classItemId: null,
    backHref: '/course/assigned',
    ownerKey: accountId,
  });
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const alive = useRef(true);
  const admission = useRef<ReturnType<typeof createWritingAdmissionController> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      admission.current?.dispose();
    };
  }, []);

  async function headersOf(expected: string) {
    const getSupabase = window.getSupabase as undefined | (() => any);
    const { data, error: failed } = typeof getSupabase === 'function' ? await getSupabase().auth.getSession() : { data: null, error: true };
    const session = data?.session;
    if (failed || !alive.current || session?.user?.id !== expected) throw accountChanged();
    return session.access_token ? { Authorization: `Bearer ${session.access_token}` } : undefined;
  }

  async function openWriting(id: string) {
    const admitted = shouldUseWritingAdmission({
      enabled: (window as any).__AVER_RUNTIME_CONFIG__?.writingAdmissionEnabled === true,
      getStorage: () => window.sessionStorage,
      accountId,
      assignmentId: id,
    });
    if (admitted) {
      const api = window.api as any;
      const claim = await api.postWith(
        `/api/writing/my-assignments/${encodeURIComponent(id)}/renderer-affinity`,
        { renderer_affinity: 'next' }, await headersOf(accountId), { noRedirect: true },
      );
      if (!alive.current) return;
      if (claim?.renderer_affinity !== 'next') {
        throw new Error('Phiên làm bài không thuộc trình soạn hiện tại. Mã yêu cầu được giữ; chưa chuyển sang cách bắt đầu khác.');
      }
      admission.current?.dispose();
      const controller = createWritingAdmissionController({
        getAccountId: async () => { await headersOf(accountId); return accountId; },
        getStorage: () => window.sessionStorage,
        request: async (method: string, path: string, body: unknown, owner: string, signal: AbortSignal) => {
          const headers = await headersOf(owner);
          if (signal.aborted) throw accountChanged();
          return method === 'GET'
            ? api.getWith(path, headers, { signal, noRedirect: true })
            : api.postWith(path, body, headers, { signal, noRedirect: true });
        },
      });
      admission.current = controller;
      await controller.enter(accountId, id, { allowCreate: true });
      if (!alive.current) return;
    }
    window.location.assign(editorHref(id));
  }

  const row = next.row as Row | null;
  const ready = next.status === 'ready' && next.nextExit && row;
  const writingId = row?.assignment?.skill === 'writing' ? row.assignment.id || row.itemId : null;

  async function open() {
    if (!writingId) { await next.openNext(); return; }
    if (busy.current) return;
    busy.current = true;
    setOpening(true);
    setError('');
    try {
      await openWriting(writingId);
    } catch (caught) {
      if (alive.current) setError(pageErrorMessage(caught, 'Không mở được bài tiếp theo: vui lòng quay về Lớp học của tôi.') ?? '');
    } finally {
      busy.current = false;
      if (alive.current) setOpening(false);
    }
  }

  return ready
    ? { title: next.nextExit?.detail || '', opening: opening || next.opening, error: error || next.openError, open }
    : null;
}
