// `/auth/me` through the single flight shared by <aver-chrome>, the v2 switches
// and LearnerFrame, so two of them mounting together send one request. A refusal
// (401/403) resolves to a record with that status; any other failure rejects.
import { getCurrentUser } from '@/lib/auth-api';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';

type SessionReader = { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string } | null } }> } };

/** The access token of the current session, or null when there is no session to read. */
export async function currentAccessToken(): Promise<string | null> {
  const client = window.getSupabase?.() as SessionReader | undefined;
  return (await client?.auth?.getSession?.())?.data?.session?.access_token || null;
}

/** `onSend` runs only when this call is the one that sends the request. */
export function readSharedAuthMe(token: string, signal: AbortSignal, onSend?: () => void) {
  return sharedAuthMe(
    token,
    async (flightSignal) => {
      onSend?.();
      try {
        const body = JSON.stringify(await getCurrentUser(flightSignal));
        return { ok: true, status: 200, text: async () => body } as unknown as Response;
      } catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        if (status !== 401 && status !== 403) throw error;
        return { ok: false, status, text: async () => '' } as unknown as Response;
      }
    },
    { signal },
  );
}
