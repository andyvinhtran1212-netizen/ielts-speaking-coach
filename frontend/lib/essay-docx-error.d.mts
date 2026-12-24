export const DOCX_NOT_FOUND_COPY: string;
export const DOCX_EXPIRED_COPY: string;
export const DOCX_SIGNED_OUT_COPY: string;
export const DOCX_FORBIDDEN_COPY: string;
export const DOCX_NETWORK_COPY: string;
export function essayDocxErrorCopy(status: number | null | undefined, detail?: unknown): string;
export function essayDocxErrorDetail(response: { json(): Promise<unknown> }): Promise<unknown>;
