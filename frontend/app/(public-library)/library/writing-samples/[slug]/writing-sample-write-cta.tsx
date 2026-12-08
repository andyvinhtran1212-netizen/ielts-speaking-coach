'use client';

// Course- and credit-aware write CTA on `/library/writing-samples/[slug]`
// (K-D52-S018-WRITING). Keeps the public page free of server-side cookie
// reads and preserves guest SSR markup; once hydrated with a signed-in session,
// reads `/auth/me` (`permissions` `writing`) and `/api/me/courses` (active
// `online`/`classes` & `credits.total`) via `noRedirect: true` so expired
// sessions stay on the public Library page as guests (LIBRARY-0061 FR-018).
import { useEffect, useState } from 'react';

import { normalizeMyCourses } from '@/lib/account-model.mjs';
import { getCurrentUser } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { hasPermission } from '@/lib/speaking-copy.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './sample-page.module.css';

export type WritingOffer = 'guest' | 'write' | 'buy' | 'no-course' | 'unknown';

export type WritingAccessInput = {
  signedIn?: boolean;
  hasWritingPermission?: boolean;
  hasActiveCourse?: boolean;
  creditsLeft?: number | null;
  readFailed?: boolean;
} | null | undefined;

export function writingSampleWriteOffer(access: WritingAccessInput): WritingOffer {
  if (!access?.signedIn) return 'guest';
  if (access.readFailed) return 'unknown';
  if (!access.hasWritingPermission || !access.hasActiveCourse) return 'no-course';
  if (typeof access.creditsLeft !== 'number') return 'unknown';
  return access.creditsLeft > 0 ? 'write' : 'buy';
}

type ResolvedState = {
  accountId: string;
  offer: WritingOffer;
};

function isUnauthorized(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 401;
}

export function WritingSampleWriteCta() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [resolved, setResolved] = useState<ResolvedState | null>(null);

  useEffect(() => {
    if (!accountId) return undefined;
    const abort = new AbortController();

    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean(window.api?.getWith),
        'window.api',
        { signal: abort.signal },
      );
      if (!ready || abort.signal.aborted) return;

      const [meResult, coursesResult] = await Promise.allSettled([
        getCurrentUser(abort.signal, { noRedirect: true }),
        getBrowserJson('/api/me/courses', undefined, abort.signal, { noRedirect: true }),
      ]);
      if (abort.signal.aborted) return;

      if (
        (meResult.status === 'rejected' && isUnauthorized(meResult.reason))
        || (coursesResult.status === 'rejected' && isUnauthorized(coursesResult.reason))
      ) {
        setResolved({ accountId, offer: 'guest' });
        return;
      }

      const me = meResult.status === 'fulfilled' ? meResult.value : null;
      const ownMe = me && me.id === accountId ? me : null;
      const hasWritingPermission = Boolean(
        ownMe
        && ownMe.is_active === true
        && ownMe.suspended !== true
        && Array.isArray(ownMe.permissions)
        && hasPermission(ownMe.permissions, 'writing'),
      );

      const courses = coursesResult.status === 'fulfilled'
        ? normalizeMyCourses(coursesResult.value)
        : null;
      const hasActiveCourse = Boolean(
        courses
        && (
          courses.online.some((course) => course.state === 'active')
          || courses.classes.some((course) => course.state === 'active')
        ),
      );
      const readFailed = !ownMe || courses === null;

      setResolved({
        accountId,
        offer: writingSampleWriteOffer({
          signedIn: true,
          hasWritingPermission,
          hasActiveCourse,
          creditsLeft: courses?.total ?? null,
          readFailed,
        }),
      });
    })();

    return () => abort.abort();
  }, [accountId]);

  const own = accountId && resolved?.accountId === accountId ? resolved : null;
  const offer: WritingOffer = own ? own.offer : 'guest';
  const coursesTarget = coursesHref(undefined);

  if (offer === 'write') {
    return (
      <p className={styles.writeLine} data-testid="write-block">
        Thử viết bài của bạn rồi so với bài 7.0 · <a href="/writing/dashboard">Viết đề này ›</a>
      </p>
    );
  }

  if (offer === 'buy') {
    return (
      <section aria-labelledby="tu-viet" className={styles.writeBlock} data-testid="write-block">
        <h2 id="tu-viet" className={styles.writeTitle}>Tự viết đề này và để AI chấm</h2>
        <p>
          Viết bài của bạn cho đúng đề này; AI chấm theo bốn tiêu chí và chú thích từng câu như phần so sánh ở trên. Tài
          khoản của bạn hiện đã hết lượt chấm AI. Bài mẫu vẫn đọc miễn phí.
        </p>
        <p className={styles.writeActions}>
          {coursesTarget ? (
            <>
              <a href={coursesTarget} className={styles.secondary}>Đăng ký thêm lượt chấm</a>
              <a href="/account">Xem tài khoản</a>
            </>
          ) : (
            <a href="/account" className={styles.secondary}>Xem tài khoản</a>
          )}
        </p>
      </section>
    );
  }

  if (offer === 'no-course') {
    return (
      <section aria-labelledby="tu-viet" className={styles.writeBlock} data-testid="write-block">
        <h2 id="tu-viet" className={styles.writeTitle}>Tự viết đề này và để AI chấm</h2>
        <p>
          Viết bài của bạn cho đúng đề này; AI chấm theo bốn tiêu chí và chú thích từng câu như phần so sánh ở trên. Việc nộp
          bài cần một khoá học có lượt chấm AI. Bài mẫu vẫn đọc miễn phí.
        </p>
        <p className={styles.writeActions}>
          {coursesTarget ? (
            <>
              <a href={coursesTarget} className={styles.secondary}>Xem các khoá học</a>
              <a href="/account">Xem tài khoản</a>
            </>
          ) : (
            <a href="/account" className={styles.secondary}>Xem tài khoản</a>
          )}
        </p>
      </section>
    );
  }

  if (offer === 'unknown') {
    return (
      <section aria-labelledby="tu-viet" className={styles.writeBlock} data-testid="write-block">
        <h2 id="tu-viet" className={styles.writeTitle}>Tự viết đề này và để AI chấm</h2>
        <p>
          Viết bài của bạn cho đúng đề này; AI chấm theo bốn tiêu chí và chú thích từng câu như phần so sánh ở trên. Bài mẫu
          vẫn đọc miễn phí.
        </p>
        <p className={styles.writeActions}>
          <a href="/account" className={styles.secondary}>Xem tài khoản</a>
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="tu-viet" className={styles.writeBlock} data-testid="write-block">
      <h2 id="tu-viet" className={styles.writeTitle}>Tự viết đề này và để AI chấm</h2>
      <p>
        Viết bài của bạn cho đúng đề này; AI chấm theo bốn tiêu chí và chú thích từng câu như phần so sánh ở trên. Việc nộp
        bài cần một khoá học có lượt chấm AI. Bài mẫu vẫn đọc miễn phí.
      </p>
      <p className={styles.writeActions}>
        {coursesTarget ? <a href={coursesTarget} className={styles.secondary}>Xem các khoá học</a> : null}
        <a href="/login">Đã có khoá? Đăng nhập</a>
      </p>
    </section>
  );
}
