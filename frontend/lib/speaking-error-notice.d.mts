export type SpeakingErrorLink = {
  readonly href: '/account' | '/help';
  readonly label: string;
};

export type SpeakingRateLimitNotice = {
  status: 429;
  message: string;
  links: readonly SpeakingErrorLink[];
};

export const SPEAKING_ERROR_LINKS: readonly SpeakingErrorLink[];

export function speakingRateLimitNotice(caught: unknown): SpeakingRateLimitNotice | null;
