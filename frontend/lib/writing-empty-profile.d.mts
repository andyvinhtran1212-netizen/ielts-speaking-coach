export const WRITING_UNASSIGNED_PROFILE_TITLE: string;

export function writingActivationHref(): '/activate' | '/login';

export function isWritingUnassignedProfileError(err: unknown): boolean;

export function renderWritingUnassignedProfileHtml(escapeHtml: (value: unknown) => string): string;
