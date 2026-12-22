import type { ReactNode } from 'react';

import type { SiteOperator } from '@/lib/site-info-model.mjs';

import { PublicFooter } from './public-footer';
import { PublicTopNav, type PublicNavItem, type PublicSection } from './public-top-nav';
import styles from './public-shell.module.css';

export type PublicShellProps = {
  active?: PublicSection;
  mobileExtraItem?: PublicNavItem;
  /** Signed-in visitor on a public page: see PublicTopNavProps.account. */
  account?: ReactNode;
  /** Optional public operator info rendered under copyright (SITE-OPERATOR-INFO-1). */
  operator?: SiteOperator | null;
  /** Optional streamed server-component slot for operator info inside static/PPR shells. */
  operatorSlot?: ReactNode;
  children: ReactNode;
};

/**
 * Page frame of the public area for guests (UIBASE-0056 FR-011, plan 5.5):
 * PublicTopNav, the page in a <main>, PublicFooter. No bottom bar at any width.
 * Pages render inside `.av2-root` (the `(public-v2)` layout provides it).
 */
export function PublicShell({ active, mobileExtraItem, account, operator, operatorSlot, children }: PublicShellProps) {
  return (
    <div className={styles.shell}>
      <a href="#main-content" className={styles.skip}>Bỏ qua tới nội dung</a>
      <PublicTopNav active={active} mobileExtraItem={mobileExtraItem} account={account} />
      <main id="main-content" tabIndex={-1} className={styles.main}>{children}</main>
      <PublicFooter operator={operator} operatorSlot={operatorSlot} />
    </div>
  );
}
