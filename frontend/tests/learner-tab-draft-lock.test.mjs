// LEARNER-DRAFT-TAB-LOCK-1 (item 519): which document of which tab owns the drafts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { claimLearnerTabDrafts, clearLearnerTabDraftAccount, createLearnerTabDrafts, invalidateLearnerTabDraftOwner, LEARNER_DRAFT_KEY, learnerTabDraftsState, subscribeLearnerTabDrafts } from '../lib/learner-tab-drafts.mjs';
import { DRAFT_LOCK_WAIT_MS } from '../lib/learner-tab-draft-lock.mjs';
import { createFakeLocks } from './fixtures/fake-web-locks.mjs';

const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';
/** One document. `tab` is what the browser keeps for the tab: session storage and window.name. */
function page(tab, locks) {
  const target = new EventTarget();
  return {
    name: tab.name, navigator: { userAgent, locks }, crypto: { randomUUID },
    sessionStorage: { getItem: k => tab.data.get(k) ?? null, setItem: (k, v) => { tab.data.set(k, v); }, removeItem: k => { tab.data.delete(k); } },
    addEventListener: target.addEventListener.bind(target),
    leave() { tab.name = this.name; target.dispatchEvent(new Event('pagehide')); },
    comeBack() { target.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); },
  };
}
/** A released lock is free a moment later, as in a browser. */
const heldBy = async locks => { await sleep(0); return locks.heldNames(); };
const newTab = () => ({ name: '', data: new Map() });
const copyOf = (tab, doc) => ({ name: doc.name, data: new Map(tab.data) });
const drafts = (doc, scope = 'reading:a', accountId = 'A') => createLearnerTabDrafts({
  window: doc, accountId, scope, version: 'v1', validate: v => typeof v?.text === 'string', getAccountId: () => accountId,
});
const stored = tab => JSON.parse(tab.data.get(LEARNER_DRAFT_KEY));
const open = async (tab, locks) => { const doc = page(tab, locks); await claimLearnerTabDrafts(doc); return doc; };
async function tabWithDraft(text = 'mine') {
  const locks = createFakeLocks(); const tab = newTab(); const doc = await open(tab, locks);
  assert.equal(drafts(doc).save({ text }).reason, 'saved');
  return { locks, tab, doc };
}

test('a reload keeps the draft under a new owner, and only that owner stays locked', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const before = doc.name;
  doc.leave();
  const next = await open(tab, locks);
  assert.equal(drafts(next).read().value.text, 'mine');
  assert.notEqual(next.name, before); assert.equal(stored(tab).owner, next.name);
  assert.deepEqual(await heldBy(locks), [next.name]);
});

test('a duplicate that copied both storage and name starts empty, and neither tab writes over the other', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  const copy = copyOf(tab, doc); const other = await open(copy, locks);
  assert.equal(drafts(other).read().restored, false);
  assert.deepEqual(stored(copy).drafts, []);
  drafts(other).save({ text: 'copy' });
  assert.equal(drafts(doc).read().value.text, 'mine');
  assert.equal(drafts(other).read().value.text, 'copy');
  assert.notEqual(other.name, doc.name); assert.equal(locks.waiting(), 0);
});

test('a duplicate that wins the lock while the original reloads never costs the original its draft', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  const other = page(copyOf(tab, doc), locks); const waiting = claimLearnerTabDrafts(other);
  doc.leave(); // the duplicate is first in the queue
  const next = await open(tab, locks); await waiting;
  assert.equal(drafts(next).read().value.text, 'mine');
  assert.notEqual(next.name, other.name);
});

test('a request given up after the wait is cancelled for good', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name;
  const other = page(copyOf(tab, doc), locks); const started = performance.now();
  await claimLearnerTabDrafts(other);
  assert.ok(performance.now() - started >= DRAFT_LOCK_WAIT_MS - 20);
  doc.leave(); await sleep(10); // the lock comes free too late
  assert.equal((await heldBy(locks)).includes(owner), false);
  assert.equal(drafts(other).read().restored, false);
});

test('two callers in one document share one claim and both keep their draft', async () => {
  const locks = createFakeLocks(); const doc = page(newTab(), locks);
  await Promise.all([claimLearnerTabDrafts(doc), claimLearnerTabDrafts(doc)]);
  const a = drafts(doc, 'reading:a'); const b = drafts(doc, 'speaking:own-topic');
  assert.equal(a.save({ text: 'a' }).reason, 'saved'); assert.equal(b.save({ text: 'b' }).reason, 'saved');
  assert.equal(a.read().value.text, 'a'); assert.equal(b.read().value.text, 'b');
  assert.equal((await heldBy(locks)).length, 1);
});

test('storage that refuses the new owner leaves the old owner, its lock and its draft', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name; const raw = tab.data.get(LEARNER_DRAFT_KEY);
  doc.leave();
  const next = page(tab, locks);
  next.sessionStorage.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
  await claimLearnerTabDrafts(next);
  assert.equal(next.name, owner); assert.equal(tab.data.get(LEARNER_DRAFT_KEY), raw);
  assert.deepEqual(await heldBy(locks), [owner]);
  assert.equal(drafts(next).read().value.text, 'mine');
  assert.equal(drafts(next).save({ text: 'newer' }).status, 'unavailable');
});

test('storage that takes the new owner but reads back something else is put back', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name; const raw = tab.data.get(LEARNER_DRAFT_KEY);
  doc.leave();
  const next = page(tab, locks); const set = next.sessionStorage.setItem; let writes = 0;
  next.sessionStorage.setItem = (k, v) => set(k, writes++ ? v : `${v} `);
  await claimLearnerTabDrafts(next);
  assert.equal(next.name, owner); assert.equal(tab.data.get(LEARNER_DRAFT_KEY), raw);
  assert.equal(drafts(next).read().value.text, 'mine');
});

test('a name that cannot change puts storage back and reports unsaved', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name; const raw = tab.data.get(LEARNER_DRAFT_KEY);
  doc.leave();
  const next = page(tab, locks); Object.defineProperty(next, 'name', { get: () => owner, set: () => {} });
  await claimLearnerTabDrafts(next);
  assert.equal(tab.data.get(LEARNER_DRAFT_KEY), raw);
  assert.equal(drafts(next).read().status, 'unavailable');
  assert.deepEqual(await heldBy(locks), []);
});

test('no new lock: nothing is erased or renamed, and the draft is still there on the next load', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name; const raw = tab.data.get(LEARNER_DRAFT_KEY);
  doc.leave();
  const refusing = { request: (name, options, callback) => (name === owner ? locks.request(name, options, callback) : Promise.reject(new DOMException('no', 'SecurityError'))) };
  const next = await open(tab, refusing);
  assert.equal(drafts(next).read().status, 'unavailable');
  assert.equal(next.name, owner); assert.equal(tab.data.get(LEARNER_DRAFT_KEY), raw); assert.deepEqual(await heldBy(locks), []);
  next.leave();
  assert.equal(drafts(await open(tab, locks)).read().value.text, 'mine');
});

test('without Web Locks, or when the browser refuses them outright, nothing is kept or touched', async () => {
  for (const locks of [undefined, { request() { throw new DOMException('no', 'SecurityError'); } }]) {
    const tab = newTab(); const doc = await open(tab, locks);
    assert.equal(learnerTabDraftsState(doc), 'settled');
    assert.equal(drafts(doc).save({ text: 'typed' }).status, 'unavailable');
    assert.equal(tab.data.size, 0); assert.equal(doc.name, '');
  }
});

test('sign-out or an account switch while the lock is awaited drops the late answer', async () => {
  for (const end of [doc => invalidateLearnerTabDraftOwner(doc), doc => clearLearnerTabDraftAccount('A', doc)]) {
    const { locks, tab, doc } = await tabWithDraft(); const owner = doc.name;
    const next = page({ name: owner, data: tab.data }, locks);
    const waiting = claimLearnerTabDrafts(next);
    end(next); doc.leave(); await waiting; await sleep(5);
    assert.equal(next.name, ''); assert.equal(learnerTabDraftsState(next), 'idle');
    assert.deepEqual(await heldBy(locks), []); assert.equal(locks.waiting(), 0);
    await claimLearnerTabDrafts(next); // the next account in the same document
    assert.equal(drafts(next, 'reading:a', 'B').read().restored, false);
    assert.deepEqual(stored(tab).drafts, []);
  }
});

test('sign-out gives the lock back and old handles stop writing', async () => {
  const { locks, tab, doc } = await tabWithDraft(); const old = drafts(doc);
  clearLearnerTabDraftAccount('A', doc);
  assert.deepEqual(await heldBy(locks), []); assert.deepEqual(stored(tab).drafts, []);
  await claimLearnerTabDrafts(doc);
  assert.equal(old.save({ text: 'late' }).status, 'unavailable'); assert.deepEqual(stored(tab).drafts, []);
});

test('a page back from the Back/Forward cache takes over what a later page of the same tab saved', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  doc.leave();
  const later = await open(tab, locks); drafts(later).save({ text: 'newer' }); later.leave();
  // Chrome keeps the cached page's own window.name, now older than storage.
  assert.notEqual(doc.name, stored(tab).owner);
  assert.equal(learnerTabDraftsState(doc), 'waiting');
  doc.comeBack(); await claimLearnerTabDrafts(doc);
  assert.equal(drafts(doc).read().value.text, 'newer');
  assert.equal(drafts(doc).save({ text: 'newest' }).reason, 'saved');
  assert.equal(stored(tab).owner, doc.name); assert.deepEqual(await heldBy(locks), [doc.name]);
});

test('leaving again before the takeover ends still finds the draft on the next return', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  doc.leave(); const later = await open(tab, locks); later.leave();
  doc.comeBack(); doc.leave(); doc.comeBack();
  await claimLearnerTabDrafts(doc);
  assert.equal(drafts(doc).read().value.text, 'mine');
});

test('a page back from the cache after the later page signed out has nothing to show', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  doc.leave(); const later = await open(tab, locks); clearLearnerTabDraftAccount('A', later); later.leave();
  doc.comeBack(); await claimLearnerTabDrafts(doc);
  assert.equal(drafts(doc).read().restored, false);
});

test('a tab Chrome discarded comes back without its name and keeps its draft, unless another tab holds it', async () => {
  const { locks, tab, doc } = await tabWithDraft();
  const reopen = async (from) => { const next = Object.assign(page({ name: '', data: from.data }, locks), { document: { wasDiscarded: true } }); await claimLearnerTabDrafts(next); return next; };
  assert.equal(drafts(await reopen(copyOf(tab, doc))).read().restored, false); // a duplicate, original still open
  doc.leave();
  assert.equal(drafts(await reopen(tab)).read().value.text, 'mine');
});

test('listeners hear the claim settle, and storage that refused once is asked again by the next page', async () => {
  const locks = createFakeLocks(); const tab = newTab(); const doc = page(tab, locks); const heard = [];
  const get = doc.sessionStorage.getItem; doc.sessionStorage.getItem = () => { throw new DOMException('no', 'SecurityError'); };
  const stop = subscribeLearnerTabDrafts(() => heard.push(learnerTabDraftsState(doc)), doc);
  await claimLearnerTabDrafts(doc);
  assert.deepEqual(heard, ['waiting', 'settled']); assert.equal(drafts(doc).read().status, 'unavailable');
  stop(); doc.sessionStorage.getItem = get;
  assert.equal(learnerTabDraftsState(doc), 'idle');
  await claimLearnerTabDrafts(doc); assert.equal(drafts(doc).save({ text: 'ok' }).reason, 'saved');
});
