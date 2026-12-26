// The chrome of /vocabulary/hub is `role-source="page"`, so this page's own
// profile read is the only `/auth/me` of the load. It goes through the shared
// single flight, which records the profile that `useLearnerV2` observes;
// without it a first visit never learns that `learner_v2` is on and stays on
// the old page (same reason as speaking/read-auth-me-shared.ts).
import { getCurrentUser } from '@/lib/auth-api';
import { sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';

type CurrentUser = Awaited<ReturnType<typeof getCurrentUser>>;

async function currentToken(): Promise<string | null> {
  try {
    const client = window.getSupabase?.() as
      | { auth?: { getSession?: () => Promise<{ data?: { session?: { access_token?: string } | null } }> } }
      | undefined;
    return (await client?.auth?.getSession?.())?.data?.session?.access_token || null;
  } catch {
    return null;
  }
}

export async function readCurrentUserShared(signal: AbortSignal): Promise<CurrentUser> {
  const token = await currentToken();
  if (!token) return getCurrentUser(signal);
  const record = await sharedAuthMe(
    token,
    async (flightSignal) => {
      const body = JSON.stringify(await getCurrentUser(flightSignal));
      return { ok: true, status: 200, text: async () => body } as unknown as Response;
    },
    { signal },
  );
  // Another reader's flight can answer with a refusal; it must not look like a profile.
  if (!record.ok || !record.payload) {
    throw Object.assign(new Error('Không đọc được hồ sơ người học.'), { status: record.status });
  }
  return record.payload as CurrentUser;
}
