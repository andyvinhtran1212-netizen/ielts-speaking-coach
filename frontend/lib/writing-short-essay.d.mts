export const MIN_GRADED_WORDS: number;
export function serverWordCount(text: string): number;
export function ungradedEssayWarning(
  text: string,
): { title: string; body: string; question: string } | null;
