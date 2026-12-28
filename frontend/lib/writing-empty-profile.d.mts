export const WRITING_UNASSIGNED_PROFILE_TITLE: string;
export const WRITING_EMPTY_PROFILE_TITLE: string;
export const WRITING_EMPTY_PROFILE_HINT: string;

export function writingActivationHref(): '/activate' | null;

export function isWritingUnassignedProfileError(err: unknown): boolean;

export function renderWritingUnassignedProfileHtml(escapeHtml: (value: unknown) => string): string;
export function writingUnassignedProfileCopy(): {
  title: string;
  hint: string;
  actions: Array<{ label: string; href: string }>;
};
