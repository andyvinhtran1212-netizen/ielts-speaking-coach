/**
 * EXAMLISTENT-0070, item 897: what the exam room says when the recording fails. One short line, so the
 * box fits in the player's place. The button beside it already says what to do.
 */
export function roomAudioError(kind: 'play' | 'load' | 'reload', { online, started, timedByMock }: { online: boolean; started: boolean; timedByMock: boolean }): string {
  if (!online) return `Audio ${started ? 'stopped' : 'could not start'}. It will reload when you are back online.`;
  const what = kind === 'reload' ? 'could not reload' : kind === 'load' && started ? 'stopped' : 'could not start';
  return `Audio ${what}.${timedByMock ? ' The test timer continues.' : ''}`;
}
