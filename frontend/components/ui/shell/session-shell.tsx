'use client';

// Single page frame that switches between guest (PublicShell) and signed-in
// learner (LearnerShell) chrome without changing the component type or tree
// position of `<main id="main-content">` (LIBRARY-FRAME-REMOUNT-1 / mục 661).
//
// IMPORTANT (production build / static prerender): never call
// `useLearnerSection()` (`usePathname()`) at the root of SessionShell, or
// static prerendering fails on dynamic routes such as
// `/grammar/[category]/[slug]` with "usePathname() outside of Suspense".
// Only the learner-only top nav and bottom bar call it.
import { Fragment, type ReactNode } from 'react';

import { BottomTabBar } from './bottom-tab-bar';
import { CompactFooter } from './compact-footer';
import { LearnerPanelProvider } from './learner-panel';
import { useLearnerSection, type LearnerShellProps } from './learner-shell';
import learnerStyles from './learner-shell.module.css';
import { LearnerTopNav } from './learner-top-nav';
import { PublicFooter } from './public-footer';
import type { PublicShellProps } from './public-shell';
import publicStyles from './public-shell.module.css';
import { PublicTopNav } from './public-top-nav';

export type SessionShellProps = {
  /** Props for the guest PublicShell chrome (used on SSR and when `learner` is null). */
  publicProps: Omit<PublicShellProps, 'children'>;
  /** Props for the signed-in LearnerShell chrome; `null` keeps the guest chrome. */
  learner: Omit<LearnerShellProps, 'children'> | null;
  /**
   * Key for the inner Fragment around `children`. Bump on real session boundary
   * changes (sign-out, account switch, settled guest -> signed-in) without
   * unmounting `<main>`.
   */
  contentEpoch?: number;
  children: ReactNode;
};

function SessionLearnerTopNav({ demo, ...bar }: Omit<LearnerShellProps, 'children'>) {
  const fromPath = useLearnerSection();
  const current = demo ? demo.section : fromPath;
  return <LearnerTopNav current={current} {...bar} />;
}

function SessionLearnerBottomTabBar({ demo }: { demo?: LearnerShellProps['demo'] }) {
  const fromPath = useLearnerSection();
  const current = demo ? demo.section : fromPath;
  return <BottomTabBar current={current} />;
}

export function SessionShell({
  publicProps,
  learner,
  contentEpoch = 0,
  children,
}: SessionShellProps) {
  const shellClass = learner ? learnerStyles.shell : publicStyles.shell;
  const skipClass = learner ? learnerStyles.skip : publicStyles.skip;
  const mainClass = learner ? learnerStyles.main : publicStyles.main;

  return (
    <LearnerPanelProvider>
      <div className={shellClass}>
        <a key="skip" href="#main-content" className={skipClass}>Bỏ qua tới nội dung</a>
        {learner
          ? <SessionLearnerTopNav key="top-nav" {...learner} />
          : <PublicTopNav key="top-nav" {...publicProps} />}
        <main key="main" id="main-content" tabIndex={-1} className={mainClass}>
          <Fragment key={contentEpoch}>{children}</Fragment>
        </main>
        {learner
          ? <CompactFooter key="footer" />
          : <PublicFooter key="footer" operator={publicProps.operator} operatorSlot={publicProps.operatorSlot} />}
        {learner ? <SessionLearnerBottomTabBar key="bottom-tab-bar" demo={learner.demo} /> : null}
      </div>
    </LearnerPanelProvider>
  );
}
