'use client';

// EXAMROOM-0066 FR-017: this tab is read-only because another tab of the same
// browser holds the write right; "Use this tab" asks for it, "Reload" starts over
// when the other tab did not answer within five seconds, or answered that it still
// has unsaved answers (then closing it could lose them).
import { Button } from '../ui/button';
import { Notice } from '../ui/notice';
import type { ExamRoomStrings } from './strings';

export type TabGuardState = 'pending' | 'writer' | 'read-only' | 'releasing' | 'acquiring' | 'stuck' | 'load-failed' | 'unsupported';

export function stuckText(
  state: 'stuck' | 'load-failed', otherTabUnsaved: boolean,
  strings: Pick<ExamRoomStrings, 'otherTabStuck' | 'otherTabUnsaved' | 'tabLoadFailed'>,
): string {
  if (state === 'load-failed') return strings.tabLoadFailed;
  return otherTabUnsaved ? strings.otherTabUnsaved : strings.otherTabStuck;
}

export function OtherTabNotice({ state, otherTabUnsaved = false, strings, onTakeover, onReload }: {
  state: TabGuardState; otherTabUnsaved?: boolean; strings: ExamRoomStrings; onTakeover(): void; onReload(): void;
}) {
  const lang = strings.lang === 'en' ? 'en' : 'vi';
  if (state === 'read-only') {
    return (
      <Notice kind="warning" lang={lang} action={<Button variant="secondary" size="sm" onClick={onTakeover}>{strings.useThisTab}</Button>}>
        {strings.otherTab}
      </Notice>
    );
  }
  if (state === 'stuck' || state === 'load-failed') {
    return (
      <Notice kind="warning" lang={lang} action={<Button variant="secondary" size="sm" onClick={onReload}>{strings.reload}</Button>}>
        {stuckText(state, otherTabUnsaved, strings)}
      </Notice>
    );
  }
  return null;
}
