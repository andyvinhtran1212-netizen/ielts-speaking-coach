import { essayDocxErrorCopy, essayDocxErrorDetail } from '@/lib/essay-docx-error.mjs';

type SessionReader = { auth: { getSession(): Promise<{ data: { session: { access_token: string } | null } }> } };

/** Saves the returned essay as .docx. Resolves to what went wrong, or null. */
export async function downloadEssay(essayId: string): Promise<string | null> {
  try {
    const supabase = window.getSupabase?.() as SessionReader;
    const { data } = await supabase.auth.getSession();
    if (!data.session) {
      window.location.href = '/login';
      return null;
    }
    const response = await fetch(`${window.api.base}/api/writing/my-essays/${encodeURIComponent(essayId)}/export.docx`, {
      headers: { Authorization: `Bearer ${data.session.access_token}` },
    });
    if (!response.ok) return essayDocxErrorCopy(response.status, await essayDocxErrorDetail(response));
    const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1];
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = name || `essay_${essayId}.docx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    return null;
  } catch {
    return essayDocxErrorCopy(null);
  }
}
