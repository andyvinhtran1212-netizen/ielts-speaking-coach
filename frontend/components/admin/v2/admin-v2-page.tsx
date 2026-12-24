'use client';

// Shared v2 wrapper and directory primitives for admin/teacher content pages
// (mục 662 · D-799). Mirrors `components/admin-directory-ui.tsx` on top of the
// "Bản in" primitives in `components/ui/**` without modifying `components/ui/**`
// or `components/admin/admin-frame.*`.
import type { ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { Dialog, Notice, type DialogProps, type NoticeKind } from '@/components/ui';
import { cx } from '@/components/ui/cx';

import styles from './admin-v2.module.css';

export function adminV2MessageOf(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught || 'lỗi không xác định');
}

export type AdminV2Banner = { kind: 'success' | 'warning' | 'error' | 'info'; text: string };

/**
 * Whole-page wrapper providing `.av2-root`, `tokens.css` and `base.css`.
 * Font variables (`av2FontClass`) come from `AdminFrame` or the route `layout.tsx`
 * — never imported in client components because `next/font` does not run in Vitest.
 * Pass `className` for page-specific layout or legacy smoke-script selectors.
 */
export function AdminV2Page({
  as = 'main',
  className,
  children,
}: {
  as?: 'main' | 'div' | 'section';
  className?: string;
  children: ReactNode;
}) {
  const Tag = as;
  return (
    <Tag className={cx('av2-root', styles.root, className)}>
      {children}
    </Tag>
  );
}

export function AdminV2Header({
  eyebrow,
  title,
  subtitle,
  actions,
  backHref,
  backLabel,
  className,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  backHref?: string;
  backLabel?: string;
  className?: string;
}) {
  return (
    <header className={cx(styles.header, className)}>
      <div className={styles.headerCopy}>
        {backHref && backLabel ? (
          <a className={styles.backLink} href={backHref}>{backLabel}</a>
        ) : null}
        {eyebrow ? <p className={styles.eyebrow}>{eyebrow}</p> : null}
        <h1 className={styles.title}>{title}</h1>
        {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </header>
  );
}

export function AdminV2Section({
  id,
  eyebrow,
  title,
  aside,
  children,
  className,
}: {
  id?: string;
  eyebrow?: string;
  title?: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cx(styles.section, className)} aria-labelledby={id}>
      {title || eyebrow || aside ? (
        <div className={styles.sectionHead}>
          <div>
            {eyebrow ? <p className={styles.eyebrow}>{eyebrow}</p> : null}
            {title ? <h2 id={id} className={styles.sectionTitle}>{title}</h2> : null}
          </div>
          {aside ?? null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Drop-in v2 replacement for `Field` in `components/admin-directory-ui.tsx`. */
export function AdminV2Field({
  label,
  hint,
  htmlFor,
  children,
  className,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx(styles.field, className)} htmlFor={htmlFor}>
      <span className={styles.labelText}>{label}</span>
      {children}
      {hint ? <small className={styles.hint}>{hint}</small> : null}
    </label>
  );
}

/** Drop-in v2 replacement for `StatusBanner` in `components/admin-directory-ui.tsx`. */
export function AdminV2StatusBanner({
  banner,
  action,
  className,
}: {
  banner: AdminV2Banner | null;
  action?: ReactNode;
  className?: string;
}) {
  if (!banner) return null;
  const kind: NoticeKind = banner.kind;
  return (
    <Notice kind={kind} action={action} className={className}>
      {banner.text}
    </Notice>
  );
}

/**
 * Drop-in v2 dialog wrapping `components/ui/Dialog`. Explicitly applies
 * `.av2-root` and the v2 font class on the overlay frame so modals/drawers in
 * the browser top layer or portals keep `--av2-*` tokens and typography.
 */
export function AdminV2Dialog({ className, ...props }: DialogProps) {
  return (
    <Dialog
      {...props}
      className={cx('av2-root', styles.dialogFrame, className)}
    />
  );
}

export { styles as adminV2Styles };
