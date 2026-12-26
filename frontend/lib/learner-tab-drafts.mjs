// Optional same-tab drafts. window.name is a candidate tab owner, never auth.
// A Web Lock named after the owner says which document is the real tab: a
// duplicated tab copies the drafts and may copy the name, never the lock.
// Native cloned-history/new-document Back support remains a release gate.
import { acquireDraftLock } from './learner-tab-draft-lock.mjs';
import { isLearnerTabPersistenceSupported } from './learner-tab-draft-support.mjs';
export const LEARNER_DRAFT_KEY = 'aver:learner-tab-drafts:v1';
const OWNER_PREFIX = 'aver-learner-drafts-v1:';
const OWNER = /^aver-learner-drafts-v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_RECORDS = 64;
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const identity = v => typeof v === 'string' && v.length > 0 && v.length <= 4096;
const revision = v => typeof v === 'string' && v.length > 0 && v.length <= MAX_BYTES;
const clone = v => JSON.parse(JSON.stringify(v));

function decode(raw) {
  if (raw === null) return null;
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > MAX_BYTES) throw new Error('corrupt');
  const v = JSON.parse(raw);
  if (!exact(v, ['schema', 'owner', 'drafts']) || v.schema !== 1 || !OWNER.test(v.owner)
      || !Array.isArray(v.drafts) || v.drafts.length > MAX_RECORDS) throw new Error('corrupt');
  const seen = new Set();
  for (const r of v.drafts) {
    if (!exact(r, ['account', 'scope', 'version', 'value']) || !identity(r.account)
        || !identity(r.scope) || !revision(r.version)) throw new Error('corrupt');
    const key = JSON.stringify([r.account, r.scope]);
    if (seen.has(key)) throw new Error('corrupt');
    seen.add(key);
  }
  return v;
}

function write(browser, next) {
  const raw = JSON.stringify(next);
  if (next.drafts.length > MAX_RECORDS || new TextEncoder().encode(raw).length > MAX_BYTES) throw new Error('capacity');
  browser.sessionStorage.setItem(LEARNER_DRAFT_KEY, raw);
  if (browser.sessionStorage.getItem(LEARNER_DRAFT_KEY) !== raw) throw new Error('readback');
}

function setName(browser, owner) {
  browser.name = owner;
  if (browser.name !== owner) throw new Error('owner');
}

function newOwner(browser) {
  const owner = OWNER_PREFIX + browser.crypto.randomUUID();
  if (!OWNER.test(owner)) throw new Error('owner');
  return owner;
}

// One claim for the whole document, shared by every caller. Moving between
// pages inside the app keeps old pages alive, so a claim per caller would make
// the tab lock itself out.
//   idle: nothing asked yet, or the owner was invalidated
//   pending: waiting for the lock; away: the page was left (Back/Forward cache)
//   held: this document owns the drafts; unavailable: drafts cannot be kept
const claims = new WeakMap();
function claimOf(browser) {
  let claim = claims.get(browser);
  if (!claim) {
    claim = {
      state: 'idle', reason: null, owner: null, release: null, corrupt: false,
      wait: null, done: null, resumable: false, watching: false, listeners: new Set(),
    };
    claims.set(browser, claim);
  }
  return claim;
}

const canClaim = browser => isLearnerTabPersistenceSupported(browser)
  && typeof browser.navigator?.locks?.request === 'function';

function settle(claim, next) {
  Object.assign(claim, { owner: null, release: null, corrupt: false, reason: null }, next);
  [...claim.listeners].forEach(listener => listener());
}

/** Cancels a waiting request and gives the lock back; a late grant is ignored. */
function dropClaim(browser, state) {
  const claim = claims.get(browser);
  if (!claim || claim.state === 'idle') return;
  const { wait, release } = claim;
  if (state === 'idle') claim.resumable = false;
  claim.wait = null;
  claim.done = null;
  settle(claim, { state });
  wait?.abort();
  release?.();
}

function watchPageCache(browser, claim) {
  if (claim.watching || typeof browser.addEventListener !== 'function') return;
  claim.watching = true;
  browser.addEventListener('pagehide', () => {
    // The next document of this tab needs the lock while this one is cached.
    if (claim.state !== 'held' && claim.state !== 'pending') return;
    dropClaim(browser, 'away');
  });
  browser.addEventListener('pageshow', (event) => {
    if (!event.persisted || claim.state !== 'away') return;
    void startClaim(browser);
  });
}

/**
 * Moves this tab's drafts to `owner`; returns the owner they end up with.
 * Storage first: if the name changed first and storage then refused, the two
 * owners would differ and the next load would erase the drafts.
 */
function adopt(browser, namespace, raw, owner) {
  try {
    write(browser, { ...namespace, owner });
    setName(browser, owner);
    return owner;
  } catch {
    if (browser.sessionStorage.getItem(LEARNER_DRAFT_KEY) !== raw) browser.sessionStorage.setItem(LEARNER_DRAFT_KEY, raw);
    // The old owner stays usable only if it can still be invalidated. If logout
    // lost both its name and storage writes, a later document must not revive it.
    setName(browser, owner);
    setName(browser, namespace.owner);
    if (browser.sessionStorage.getItem(LEARNER_DRAFT_KEY) !== raw) throw new Error('readback');
    return namespace.owner;
  }
}

function startFresh(browser, owner) {
  // Purge the entire copied app namespace before any domain read/write.
  browser.sessionStorage.removeItem(LEARNER_DRAFT_KEY);
  if (browser.sessionStorage.getItem(LEARNER_DRAFT_KEY) !== null) throw new Error('purge');
  write(browser, { schema: 1, owner, drafts: [] });
  setName(browser, owner);
  return owner;
}

function readNamespace(browser) {
  try {
    const raw = browser.sessionStorage.getItem(LEARNER_DRAFT_KEY);
    return { raw, namespace: decode(raw), corrupt: false };
  } catch { return { raw: null, namespace: null, corrupt: true }; }
}

async function runClaim(browser, claim, wait) {
  const live = () => claim.wait === wait;
  const locks = new Map();
  const lock = async (owner) => {
    const release = await acquireDraftLock(browser, owner, { signal: wait.signal });
    if (release) locks.set(owner, release);
    return live() && Boolean(release);
  };
  let result = { state: 'unavailable', reason: 'storage-unavailable' };
  try {
    let previous = browser.name;
    if (previous !== '' && !OWNER.test(previous)) throw new Error('unrelated-name'); // Preserve it.
    // Two documents know they are this very tab although the name does not say
    // so: one back from the Back/Forward cache still has the name it was left
    // with, while a later page has moved the drafts to a newer owner; and Chrome
    // drops the name of a tab it discarded to save memory. Storage names the
    // owner for them; the lock still decides.
    if (previous === '' ? browser.document?.wasDiscarded === true : claim.resumable) {
      previous = readNamespace(browser).namespace?.owner ?? previous;
    }
    const ownsPrevious = previous !== '' && await lock(previous);
    const next = newOwner(browser);
    // Nothing is erased or renamed before the new lock is held.
    if (live() && await lock(next)) {
      const { raw, namespace, corrupt } = readNamespace(browser);
      const owner = ownsPrevious && namespace?.owner === previous
        ? adopt(browser, namespace, raw, next) : startFresh(browser, next);
      result = { state: 'held', owner, corrupt, resumable: true };
    }
  } catch { /* unavailable: input stays editable and is reported as unsaved */ }
  // Keep only the lock of the owner this document ends up with.
  const kept = live() && result.owner ? locks.get(result.owner) : null;
  locks.forEach((release) => { if (release !== kept) release(); });
  if (!live()) return;
  claim.wait = null;
  settle(claim, { ...result, release: kept });
}

function startClaim(browser) {
  const claim = claimOf(browser);
  const wait = new AbortController();
  claim.wait = wait;
  settle(claim, { state: 'pending' });
  watchPageCache(browser, claim);
  claim.done = runClaim(browser, claim, wait);
  return claim.done;
}

/** Asks once per document for this tab's drafts. Resolves when they can be read, or never will be. */
export function claimLearnerTabDrafts(browser = globalThis.window) {
  const claim = claimOf(browser);
  if (!canClaim(browser) || claim.state === 'held' || claim.state === 'unavailable') return Promise.resolve();
  return claim.state === 'idle' ? startClaim(browser) : claim.done ?? Promise.resolve();
}

/**
 * 'settled': drafts can be opened, or this browser cannot keep them at all.
 * 'idle': someone must call claimLearnerTabDrafts. 'waiting': the claim is on its way.
 */
export function learnerTabDraftsState(browser = globalThis.window) {
  if (!canClaim(browser)) return 'settled';
  const { state } = claimOf(browser);
  if (state === 'idle') return 'idle';
  return state === 'held' || state === 'unavailable' ? 'settled' : 'waiting';
}

export function subscribeLearnerTabDrafts(listener, browser = globalThis.window) {
  const claim = claimOf(browser);
  claim.listeners.add(listener);
  return () => {
    claim.listeners.delete(listener);
    // Storage that refused once may work again: the next page asks anew.
    if (!claim.listeners.size && claim.state === 'unavailable') claim.state = 'idle';
  };
}

function initialize(browser, accountId) {
  if (!canClaim(browser)) throw new Error('unsupported');
  const claim = claimOf(browser);
  if (claim.state !== 'held') throw new Error(claim.reason || 'unclaimed');
  const { owner } = claim;
  if (claim.corrupt) { claim.corrupt = false; throw new Error('corrupt'); }
  const namespace = decode(browser.sessionStorage.getItem(LEARNER_DRAFT_KEY));
  if (browser.name !== owner || namespace?.owner !== owner) throw new Error('owner');
  if (namespace.drafts.some(r => r.account !== accountId)) {
    write(browser, { ...namespace, drafts: namespace.drafts.filter(r => r.account === accountId) });
  }
  return owner;
}

export function invalidateLearnerTabDraftOwner(browser = globalThis.window) {
  try {
    // Sign-out while the lock is still awaited: the late answer must not count.
    if (browser) dropClaim(browser, 'idle');
    if (!browser || !OWNER.test(browser.name)) return { status: 'ready', reason: 'unrelated-owner' };
    browser.name = '';
    if (browser.name !== '') throw new Error('owner-invalidation');
    return { status: 'ready', reason: 'owner-invalidated' };
  } catch { return { status: 'unavailable', reason: 'owner-invalidation-failed' }; }
}

export function clearLearnerTabDraftAccount(accountId, browser = globalThis.window) {
  try {
    if (browser) dropClaim(browser, 'idle');
    if (!identity(accountId) || !browser || !OWNER.test(browser.name)) throw new Error('identity');
    const previousOwner = browser.name;
    // Invalidate existing handles before optional storage work. A denied clear
    // must not leave the old owner usable on same-account login or BFCache.
    if (invalidateLearnerTabDraftOwner(browser).status !== 'ready') throw new Error('owner-invalidation');
    const namespace = decode(browser.sessionStorage.getItem(LEARNER_DRAFT_KEY));
    if (!namespace) return { status: 'ready', reason: 'empty' };
    if (namespace.owner !== previousOwner) throw new Error('owner-changed');
    write(browser, { ...namespace, drafts: namespace.drafts.filter(r => r.account !== accountId) });
    return { status: 'ready', reason: 'account-cleared' };
  } catch { return { status: 'unavailable', reason: 'account-clear-failed' }; }
}

export function createLearnerTabDrafts({ accountId, scope, version, validate, getAccountId, window: browser = globalThis.window }) {
  let owner = null, disposed = false, failed = null;
  const result = (value = null, restored = false, reason = 'empty') => ({
    value, restored, status: failed ? 'unavailable' : 'ready', reason: failed || reason,
  });
  try {
    if (!identity(accountId) || !identity(scope) || !revision(version) || typeof validate !== 'function'
        || typeof getAccountId !== 'function' || getAccountId() !== accountId) throw new Error('identity');
    owner = initialize(browser, accountId);
  } catch (error) {
    // Distinguish unsupported browsers from corrupt/denied storage so callers can suppress
    // false unsaved warnings on an initial visit without weakening isolation guarantees.
    failed = error instanceof Error && error.message === 'corrupt'
      ? 'corrupt'
      : error instanceof Error && (error.message === 'unsupported' || error.message === 'identity')
        ? 'persistence-unavailable'
        : 'storage-unavailable';
  }
  function current() {
    if (claims.get(browser)?.owner !== owner) throw new Error('guard');
    if (failed || disposed || getAccountId() !== accountId || browser.name !== owner) throw new Error('guard');
    const namespace = decode(browser.sessionStorage.getItem(LEARNER_DRAFT_KEY));
    if (!namespace || namespace.owner !== owner) throw new Error('guard');
    return namespace;
  }
  function attempt(fn) {
    try { return fn(current()); }
    catch { if (!failed) failed = 'draft-not-saved'; return result(); }
  }
  const isScope = r => r.account === accountId && r.scope === scope;
  return {
    read() { return attempt(namespace => {
      const row = namespace.drafts.find(isScope);
      if (!row) return result();
      if (row.version !== version || validate(clone(row.value)) !== true) {
        write(browser, { ...namespace, drafts: namespace.drafts.filter(r => !isScope(r)) });
        return result(null, false, 'incompatible-cleared');
      }
      return result(clone(row.value), true, 'restored');
    }); },
    save(value) { return attempt(namespace => {
      const copy = clone(value);
      if (validate(copy) !== true) throw new Error('shape');
      write(browser, { ...namespace, drafts: [...namespace.drafts.filter(r => !isScope(r)),
        { account: accountId, scope, version, value: copy }] });
      return result(null, false, 'saved');
    }); },
    discard() { return attempt(namespace => {
      write(browser, { ...namespace, drafts: namespace.drafts.filter(r => !isScope(r)) });
      return result(null, false, 'discarded');
    }); },
    dispose() { disposed = true; },
  };
}
