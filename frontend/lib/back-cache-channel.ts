'use client';

// Item 1152: lets the browser keep a learner page for the Back button.
//
// supabase-js opens a BroadcastChannel to tell other tabs about the session.
// The page a learner goes to restores its session and posts SIGNED_IN; Chromium
// then drops every kept page that has that channel open, so Back loaded the
// page from zero (`notRestoredReasons`: broadcastchannel-message). Here the
// channel closes while the page is away and opens again when it is shown.
//
// Only for a page that asks (`keepForBack`). A kept page makes no request of
// its own, so any other page would come back with old data.

let asking = 0;

/** The page on screen reads its own news after Back. Returns the undo. */
export function keepForBack(): () => void {
  let asked = true;
  asking += 1;
  return () => {
    if (asked) asking -= 1;
    asked = false;
  };
}

type Listener = Parameters<BroadcastChannel['addEventListener']>;

const idOf = (session: unknown): string | null => {
  const id = (session as { user?: { id?: unknown } } | null | undefined)?.user?.id;
  return typeof id === 'string' ? id : null;
};

/** supabase-js names the channel after the localStorage key of the session. */
function storedAccount(key: string): string | null {
  try { return idOf(JSON.parse(window.localStorage.getItem(key) ?? 'null')); } catch { return null; }
}

function pausable(Native: typeof BroadcastChannel) {
  /** The four things auth-js uses: constructor, addEventListener, postMessage, close. */
  return class PausableChannel {
    private channel: BroadcastChannel | null = null;
    private readonly listeners: Listener[] = [];
    // Every account this page had. It outlives a sign-out on the page, so
    // leaving signed out and coming back is not "the same nobody"; and a page
    // that went from A to B is not A's again when A signs back in elsewhere.
    private readonly accounts = new Set<string>();

    constructor(private readonly name: string) {
      this.remember(storedAccount(name));
      this.listeners.push(['message', (event: Event) => this.note((event as MessageEvent).data)]);
      this.open();
      window.addEventListener('pagehide', this.onHide);
      window.addEventListener('pageshow', this.onShow);
    }

    private open() {
      this.channel = new Native(this.name);
      for (const listener of this.listeners) this.channel.addEventListener(...listener);
    }

    private remember(account: string | null) {
      if (account) this.accounts.add(account);
    }

    private note(message: unknown) {
      this.remember(idOf((message as { session?: unknown } | null)?.session));
    }

    /** Only one account was ever here and it is the stored one, or nobody was and nobody is. */
    private sameAccount(): boolean {
      const now = storedAccount(this.name);
      return now ? this.accounts.size === 1 && this.accounts.has(now) : this.accounts.size === 0;
    }

    private readonly onHide = () => {
      if (!asking) return;
      this.channel?.close();
      this.channel = null;
    };

    private readonly onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const paused = !this.channel;
      // Sign-outs and account changes were not heard while away: read them.
      if ((paused || this.accounts.size) && !this.sameAccount()) {
        // The old page stays drawn until the reload answers, so hide it first.
        document.documentElement.style.visibility = 'hidden';
        window.location.reload();
        return;
      }
      if (paused) this.open();
    };

    addEventListener(...listener: Listener) {
      this.listeners.push(listener);
      this.channel?.addEventListener(...listener);
    }

    postMessage(message: unknown) {
      this.note(message);
      this.channel?.postMessage(message);
    }

    close() {
      window.removeEventListener('pagehide', this.onHide);
      window.removeEventListener('pageshow', this.onShow);
      this.channel?.close();
      this.channel = null;
    }
  };
}

/**
 * Runs `create` with the global swapped, then puts it back. auth-js opens its
 * channel synchronously in the constructor and takes no option for it (checked
 * with 2.107.0); the test with the real package fails if a version moves that.
 */
export function withPausableChannel<T>(create: () => T): T {
  const Native = globalThis.BroadcastChannel;
  if (!Native) return create();
  globalThis.BroadcastChannel = pausable(Native) as unknown as typeof BroadcastChannel;
  try { return create(); } finally { globalThis.BroadcastChannel = Native; }
}
