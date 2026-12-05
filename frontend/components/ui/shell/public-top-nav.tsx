'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from '../button';
import { cx } from '../cx';
import { IconButton } from '../icon-button';
import { ThemeChoiceGroup } from '../theme-choice';
import { ThemeMenu } from '../theme-menu';
import { PUBLIC_HREF } from './public-links';
import styles from './public-shell.module.css';

export type PublicSection = 'library' | 'courses';

export type PublicNavItem = { label: string; href: string };

export type PublicTopNavProps = {
  /** The section the page belongs to; marked with a 3px rule and bold text. */
  active?: PublicSection;
  /**
   * One extra row in the phone menu, e.g. G05-T21's "Chấm thử" while the free
   * trial is open. Not passed: the menu has no empty row.
   */
  mobileExtraItem?: PublicNavItem;
  /**
   * PUBLICSITE-0059 G05-T03 (TrangChuCongKhai §3): the home page for a signed-in
   * visitor. The right side becomes this account button plus one primary
   * "Vào học" (Hôm nay); "Đăng nhập", "Xem các khoá" and the theme menu (which
   * the account menu carries) leave the bar. Not passed: the guest bar.
   */
  account?: ReactNode;
};

const SECTIONS: readonly (PublicNavItem & { id: PublicSection })[] = [
  { id: 'library', label: 'Thư viện', href: PUBLIC_HREF.library },
  { id: 'courses', label: 'Khoá học', href: PUBLIC_HREF.courses },
];

const CTA = 'Xem các khoá';
const ENTER_LEARNING = { label: 'Vào học', href: '/home' } as const;

function MobileExtraRow({
  item,
  className,
  onFocusedUnmount,
}: {
  item: PublicNavItem;
  className: string;
  onFocusedUnmount: () => void;
}) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const onFocusedUnmountRef = useRef(onFocusedUnmount);
  onFocusedUnmountRef.current = onFocusedUnmount;
  useLayoutEffect(() => () => {
    if (linkRef.current && document.activeElement === linkRef.current) {
      onFocusedUnmountRef.current();
    }
  }, []);
  return (
    <li><a ref={linkRef} href={item.href} className={className}>{item.label}</a></li>
  );
}

/**
 * Top bar of the public area (UIBASE-0056 FR-011, KhungTrang §4): Thư viện ·
 * Khoá học · "Đăng nhập" as a text link · one primary button "Xem các khoá".
 * Below 768px "Đăng nhập" stays on the bar and the rest moves into a menu.
 * No bottom bar, no AI credits, no account button: guests only.
 */
export function PublicTopNav({ active, mobileExtraItem, account }: PublicTopNavProps) {
  const cta = account ? ENTER_LEARNING : { label: CTA, href: PUBLIC_HREF.courses };
  const [open, setOpen] = useState(false);
  const bar = useRef<HTMLElement>(null);
  const menuId = useId();

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) bar.current?.querySelector<HTMLButtonElement>('[data-menu-trigger]')?.focus();
  };

  const pendingRefocusRef = useRef(false);
  useLayoutEffect(() => {
    if (open && !mobileExtraItem && pendingRefocusRef.current) {
      pendingRefocusRef.current = false;
      bar.current?.querySelector<HTMLButtonElement>('[data-menu-trigger]')?.focus();
    } else if (!open || mobileExtraItem) {
      pendingRefocusRef.current = false;
    }
  }, [open, mobileExtraItem]);

  // A tap outside the bar closes the menu without moving focus.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  };

  const sectionLink = (item: (typeof SECTIONS)[number], className: string) => (
    <a
      href={item.href}
      className={cx(className, active === item.id && styles.current)}
      aria-current={active === item.id ? 'page' : undefined}
    >
      {item.label}
    </a>
  );

  return (
    <header ref={bar} className={styles.topbar} onKeyDown={onKeyDown}>
      <div className={styles.topbarInner}>
        <a href={PUBLIC_HREF.home} className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">A</span>
          Aver Learning
        </a>

        <nav aria-label="Khu công khai" className={styles.sections}>
          <ul className={styles.sectionList}>
            {SECTIONS.map((item) => <li key={item.id}>{sectionLink(item, styles.sectionLink)}</li>)}
          </ul>
        </nav>

        <div className={styles.actions}>
          {account ?? <ThemeMenu className={styles.wideOnly} />}
          {account ? null : <a href={PUBLIC_HREF.login} className={styles.login}>Đăng nhập</a>}
          <Button href={cta.href} variant="primary" size="md" className={styles.wideOnly}>{cta.label}</Button>
          <IconButton
            data-menu-trigger=""
            icon="menu"
            label={open ? 'Đóng menu' : 'Mở menu'}
            aria-expanded={open}
            aria-controls={menuId}
            className={styles.phoneOnly}
            onClick={() => setOpen((was) => !was)}
          />
        </div>
      </div>

      {open ? (
        <div id={menuId} className={styles.menu}>
          <nav aria-label="Menu khu công khai">
            <ul className={styles.menuList}>
              {SECTIONS.map((item) => <li key={item.id}>{sectionLink(item, styles.menuLink)}</li>)}
              {mobileExtraItem ? (
                <MobileExtraRow
                  item={mobileExtraItem}
                  className={styles.menuLink}
                  onFocusedUnmount={() => { pendingRefocusRef.current = true; }}
                />
              ) : null}
            </ul>
          </nav>
          <Button href={cta.href} variant="primary" size="lg" className={styles.menuCta}>{cta.label}</Button>
          {account ? null : <ThemeChoiceGroup className={styles.menuTheme} />}
        </div>
      ) : null}
    </header>
  );
}
