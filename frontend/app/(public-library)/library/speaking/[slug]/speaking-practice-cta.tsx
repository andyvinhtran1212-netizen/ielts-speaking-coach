'use client';

// Course- and commerce-aware section 7 CTA on `/library/speaking/[slug]`
// (K-D52-S018-SPEAKING). Keeps the public page free of server-side cookie
// reads; once hydrated with a signed-in session, reads `/auth/me`
// (`speaking_course_access` + legacy permissions) and `/api/me/courses` (usable
// `credits.total`) via `noRedirect: true` so expired sessions stay on the
// public Library page as guests (LIBRARY-0061 FR-001).
import { useEffect, useState } from 'react';

import { Button, Notice } from '@/components/ui';
import { normalizeMyCourses } from '@/lib/account-model.mjs';
import { getCurrentUser } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { DEFAULT_PERMISSIONS, hasPermission, permissionsUnread } from '@/lib/speaking-copy.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from '../speaking.module.css';

export type SpeakingOffer = 'guest' | 'practice' | 'buy' | 'no-course' | 'unknown';

export type SpeakingAccessInput = {
  signedIn?: boolean;
  hasLegacySpeakingPermission?: boolean;
  speakingCourseAccess?: boolean;
  creditsLeft?: number | null;
  readFailed?: boolean;
} | null | undefined;

export function speakingPracticeOffer(access: SpeakingAccessInput): SpeakingOffer {
  if (!access?.signedIn) return 'guest';
  if (access.hasLegacySpeakingPermission) return 'practice';
  if (access.readFailed) return 'unknown';
  if (!access.speakingCourseAccess) return 'no-course';
  if (typeof access.creditsLeft !== 'number') return 'unknown';
  return access.creditsLeft > 0 ? 'practice' : 'buy';
}

type ResolvedState = {
  accountId: string;
  offer: SpeakingOffer;
  attempt: number;
};

function isUnauthorized(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 401;
}

export function SpeakingPracticeCta({ nextPath }: { nextPath: string }) {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [resolved, setResolved] = useState<ResolvedState | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return undefined;
    const abort = new AbortController();

    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean(window.api?.getWith),
        'window.api',
        { signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      if (!ready) {
        setResolved({ accountId, offer: 'unknown', attempt });
        return;
      }

      const [meResult, coursesResult] = await Promise.allSettled([
        getCurrentUser(abort.signal, { noRedirect: true }),
        getBrowserJson('/api/me/courses', undefined, abort.signal, { noRedirect: true }),
      ]);
      if (abort.signal.aborted) return;

      if (
        (meResult.status === 'rejected' && isUnauthorized(meResult.reason))
        || (coursesResult.status === 'rejected' && isUnauthorized(coursesResult.reason))
      ) {
        setResolved({ accountId, offer: 'guest', attempt });
        return;
      }

      const me = meResult.status === 'fulfilled' ? meResult.value : null;
      const ownMe = me && me.id === accountId ? me : null;
      const hasLegacySpeakingPermission = Boolean(
        ownMe
        && ownMe.is_active === true
        && Array.isArray(ownMe.permissions)
        && DEFAULT_PERMISSIONS.some((scope) => hasPermission(ownMe.permissions, scope)),
      );

      const courses = coursesResult.status === 'fulfilled'
        ? normalizeMyCourses(coursesResult.value)
        : null;
      const speakingCourseAccess = ownMe?.is_active === true && ownMe?.speaking_course_access === true;
      const readFailed = !ownMe || courses === null
        || (permissionsUnread(ownMe) && !hasLegacySpeakingPermission && !speakingCourseAccess);

      setResolved({
        accountId,
        attempt,
        offer: speakingPracticeOffer({
          signedIn: true,
          hasLegacySpeakingPermission,
          speakingCourseAccess,
          creditsLeft: courses?.total ?? null,
          readFailed,
        }),
      });
    })();

    return () => abort.abort();
  }, [accountId, attempt]);

  const own = accountId && resolved?.accountId === accountId ? resolved : null;
  const retrying = Boolean(accountId && own && own.attempt !== attempt);
  const offer: SpeakingOffer = own ? own.offer : 'guest';
  const coursesUrl = coursesHref(undefined);
  const loginHref = `/login?next=${encodeURIComponent(nextPath)}`;

  if (offer === 'practice') {
    return (
      <>
        <p>
          Bạn ghi âm câu trả lời của mình theo nhịp thi và AI chấm theo bốn tiêu chí Speaking, trích đúng câu bạn nói để
          chỉ chỗ cần sửa.
        </p>
        <p className={styles.practiceActions}>
          <a href="/speaking" className={styles.primaryLink}>Luyện đề này</a>
        </p>
      </>
    );
  }

  if (offer === 'buy') {
    return (
      <>
        <p>
          Bạn ghi âm câu trả lời của mình theo nhịp thi và AI chấm theo bốn tiêu chí Speaking, trích đúng câu bạn nói để
          chỉ chỗ cần sửa. Tài khoản của bạn hiện đã hết lượt chấm AI.
        </p>
        <p className={styles.practiceActions}>
          {coursesUrl ? (
            <>
              <a href={coursesUrl} className={styles.primaryLink}>Đăng ký thêm lượt chấm</a>
              <a href="/account">Xem tài khoản</a>
            </>
          ) : (
            <a href="/account" className={styles.primaryLink}>Xem tài khoản</a>
          )}
        </p>
      </>
    );
  }

  if (offer === 'no-course') {
    return (
      <>
        <p>
          Bạn ghi âm câu trả lời của mình theo nhịp thi và AI chấm theo bốn tiêu chí Speaking, trích đúng câu bạn nói để
          chỉ chỗ cần sửa. Việc này cần một khoá học. Video, lời thoại và ghi chú trên trang này luôn mở miễn phí.
        </p>
        <p className={styles.practiceActions}>
          {coursesUrl ? (
            <>
              <a href={coursesUrl} className={styles.primaryLink}>Xem các khoá</a>
              <a href="/account">Xem tài khoản</a>
            </>
          ) : (
            <a href="/account" className={styles.primaryLink}>Xem tài khoản</a>
          )}
        </p>
      </>
    );
  }

  if (offer === 'unknown') {
    return (
      <>
        <p>
          Bạn ghi âm câu trả lời của mình theo nhịp thi và AI chấm theo bốn tiêu chí Speaking, trích đúng câu bạn nói để
          chỉ chỗ cần sửa. Video, lời thoại và ghi chú trên trang này luôn mở miễn phí.
        </p>
        <Notice kind="warning">
          Chưa kiểm tra được quyền luyện tập và lượt chấm của tài khoản. Bạn có thể thử lại hoặc xem tài khoản.
        </Notice>
        <p className={styles.practiceActions}>
          <a href="/account" className={styles.primaryLink}>Xem tài khoản</a>
          <Button
            variant="secondary"
            size="md"
            loading={retrying}
            loadingLabel="Đang thử lại…"
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            Thử lại
          </Button>
        </p>
      </>
    );
  }

  return (
    <>
      <p>
        Bạn ghi âm câu trả lời của mình theo nhịp thi và AI chấm theo bốn tiêu chí Speaking, trích đúng câu bạn nói để chỉ
        chỗ cần sửa. Việc này cần một khoá học. Video, lời thoại và ghi chú trên trang này luôn mở miễn phí.
      </p>
      <p className={styles.practiceActions}>
        {coursesUrl ? <a href={coursesUrl} className={styles.primaryLink}>Xem các khoá</a> : null}
        <a href={loginHref}>Đã có khoá? Đăng nhập</a>
      </p>
    </>
  );
}
