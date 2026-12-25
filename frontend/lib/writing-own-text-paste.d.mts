type Field = { value: string; selectionStart: number | null; selectionEnd: number | null };
export type OwnTextMemory = { remember(field: Field): void; owns(pasted: string): boolean; forget(): void };
export function normalizeLineBreaks(text: string | null | undefined): string;
export function selectedText(field: Field | null | undefined): string;
export function createOwnTextMemory(): OwnTextMemory;
