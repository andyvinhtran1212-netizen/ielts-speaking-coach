'use client';

// Wraps a v2 page that may be mounted before `/auth/me` has answered. If that
// page throws while the answer is still open, the switch above must survive:
// it is what reads the profile, corrects the remembered hint and goes back to
// the classic page after a rollback. Once the profile says "on" the error goes
// to the route boundary as before. Callers key it by account.
import { Component, type ReactNode } from 'react';

type Props = { settled: boolean; fallback: ReactNode; children: ReactNode };

export class EarlyTreeBoundary extends Component<Props, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.settled) throw this.state.error;
    return this.props.fallback;
  }
}
