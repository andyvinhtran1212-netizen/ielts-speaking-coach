// TEACHERKIT-0110: words and small rules shared by /teacher-resources and
// /admin/teacher-resources. The server decides everything that matters
// (access, file type, what a package still needs); this only presents it.

export const FILE_KINDS = ['slides_pptx', 'slides_pdf', 'handout_pdf', 'teacher_pdf'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const FILE_LABEL: Record<FileKind, string> = {
  slides_pptx: 'Slide PowerPoint',
  slides_pdf: 'Slide PDF',
  handout_pdf: 'Phiếu học viên',
  teacher_pdf: 'Tờ giáo viên',
};
export const SKILL_LABEL: Record<string, string> = {
  speaking: 'Speaking', writing: 'Writing', reading: 'Reading', listening: 'Listening',
};
export const SOURCE_LABEL: Record<string, string> = {
  self_written: 'Tự soạn',
  permitted: 'Được cho phép dùng',
  page_reference: 'Dẫn theo trang sách',
};
/** Same caps as the server (services/storage_limits.py), checked before sending. */
export const PDF_MAX_MB = 20;
export const PPTX_MAX_MB = 50;

/** "slide-buoi-1.pdf" → slides_pdf; null when the name does not say (FR-013). */
export function detectKind(filename: string): FileKind | null {
  const name = filename.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (name.endsWith('.pptx')) return 'slides_pptx';
  if (!name.endsWith('.pdf')) return null;
  if (name.startsWith('slide')) return 'slides_pdf';
  if (name.startsWith('phieu')) return 'handout_pdf';
  if (/^(giao[\s_-]*vien)/.test(name)) return 'teacher_pdf';
  return null;
}

const VN_DATE = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' });
const VN_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** "31/12/2026", or with the time "31/12/2026 14:05", in Vietnam time. */
export function vnDate(iso: string | null | undefined, withTime = false): string {
  const at = new Date(iso ?? NaN);
  if (Number.isNaN(at.getTime())) return '—';
  return withTime ? `${VN_DATE.format(at)} ${VN_TIME.format(at)}` : VN_DATE.format(at);
}

/** Today as "2026-12-31" in Vietnam. */
export function vnToday(now = new Date()): string {
  return VN_DATE.format(now).split('/').reverse().join('-');
}

/** A chosen last day → the end of that day in Vietnam; '' → no limit. */
export function expiryInstant(isoDay: string): string | null {
  return isoDay ? `${isoDay}T23:59:59+07:00` : null;
}

export const bandText = (band: number) => band.toFixed(1);

export function errorOf(caught: unknown): { status: number | null; message: string } {
  const error = caught as { status?: unknown; message?: unknown } | null;
  const status = typeof error?.status === 'number' ? error.status : null;
  const message = status && typeof error?.message === 'string' && error.message
    ? error.message
    : 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.';
  return { status, message };
}
