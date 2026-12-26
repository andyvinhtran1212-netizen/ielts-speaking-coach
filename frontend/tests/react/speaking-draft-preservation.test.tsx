import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { LEARNER_DRAFT_KEY } from '@/lib/learner-tab-drafts.mjs';
import { freshDraftDocument, holdDraftLocks } from '../helpers/fresh-draft-document';
const support=vi.hoisted(()=>({ok:true}));
vi.mock('@/lib/learner-tab-draft-support.mjs',()=>({isLearnerTabPersistenceSupported:()=>support.ok}));
const auth=vi.hoisted(()=>({status:'signed-in',user:{id:'A'} as {id:string}|null}));
vi.mock('@/lib/auth/auth-provider',()=>({useAuth:()=>auth}));
const runtime=vi.hoisted(()=>({ready:vi.fn(async()=>true)}));
vi.mock('@/lib/when-global-ready.mjs',()=>({whenGlobalReady:runtime.ready}));
const el=(id:string)=>document.getElementById(id)!;
const input=(id:string)=>el(id) as HTMLInputElement;
const click=(id:string)=>fireEvent.click(el(id));
const mode=(name:string)=>fireEvent.click(document.querySelector(`[data-mode="${name}"]`)!);
const edit=(id:string,value:string)=>fireEvent.input(input(id),{target:{value}});
const mount=()=>render(<><SpeakingShell/><SpeakingBehavior/></>);
let get:ReturnType<typeof vi.fn>, post:ReturnType<typeof vi.fn>, topics=true;
beforeEach(()=>{
  freshDraftDocument(); support.ok=true; auth.status='signed-in'; auth.user={id:'A'}; topics=true;
  runtime.ready.mockReset().mockResolvedValue(true);
  get=vi.fn(async(path:string)=>path==='/auth/me'?{id:auth.user?.id,email:'a@example.com',permissions:['all']}:
    path.startsWith('/topics?')?(topics?[{title:'Approved topic',category:'Public'}]:[]):[]);
  post=vi.fn(); Object.defineProperty(window,'api',{configurable:true,value:{get,post,postWith:post}});
  Object.defineProperty(window,'getSupabase',{configurable:true,value:()=>({auth:{getSession:async()=>({data:{session:{user:auth.user}}})}})});
});
afterEach(()=>{cleanup();vi.restoreAllMocks();window.sessionStorage.clear();window.name='';});
const ready=()=>waitFor(()=>expect(get).toHaveBeenCalledWith('/auth/me'));
const greeted=()=>waitFor(()=>expect(el('greeting-name').textContent).not.toBe('bạn'));
it('opens with no draft bar or notice when nothing was edited or restored, on any browser',async()=>{
  for(const ok of [true,false]){
    support.ok=ok;const view=mount();await ready();await greeted();
    expect(el('speaking-draft-controls').hidden).toBe(true);expect(el('speaking-draft-notice').textContent).toBe('');
    mode('practice');edit('prac-custom-q','typed');
    expect(el('speaking-draft-controls').hidden).toBe(false);
    expect(el('speaking-draft-notice').textContent).toContain(ok?'đã được lưu':'chưa lưu được nháp');
    view.unmount();window.sessionStorage.clear();
  }
  support.ok=false;get.mockImplementation(async(path:string)=>{if(path==='/auth/me')throw Error('offline');return [];});
  mount();await ready();await act(async()=>{});
  expect(el('speaking-draft-controls').hidden).toBe(true);expect(el('speaking-draft-notice').textContent).toBe('');
});
it('shows the bar for a restored draft on a fresh load before any new edit',async()=>{
  let view=mount();await ready();mode('practice');edit('prac-custom-q','restore me');view.unmount();
  view=mount();await waitFor(()=>expect(input('prac-custom-q').value).toBe('restore me'));
  expect(el('speaking-draft-controls').hidden).toBe(false);expect(el('speaking-draft-notice').textContent).toBe('Đã khôi phục nháp trong tab này.');
  expect(input('speaking-draft-discard').disabled).toBe(false);expect(post).not.toHaveBeenCalled();
});
it('keeps what is typed while the tab lock is awaited, then saves it',async()=>{
  const release=holdDraftLocks();mount();mode('practice');click('prac-part-2');edit('prac-custom-q','typed while waiting');
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toBeNull();
  await act(async()=>release());await ready();
  await waitFor(()=>expect(el('speaking-draft-notice').textContent).toContain('trong tab này'));
  expect(input('prac-custom-q').value).toBe('typed while waiting');expect(el('prac-part-2').classList.contains('selected')).toBe(true);
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toContain('typed while waiting');
});
it('keeps the submitted Part when a later preparation edit precedes runtime readiness',async()=>{
  let release!:(value:boolean)=>void;
  runtime.ready.mockReturnValue(new Promise<boolean>(resolve=>{release=resolve}));
  auth.status='initial-loading';auth.user=null;
  post.mockRejectedValue(new Error('fixture stops navigation'));
  const view=mount();mode('practice');click('prac-tp-part-2');edit('prac-topic-custom','Early Part2 topic');click('prac-topic-start');
  click('prac-tp-part-3');
  auth.status='signed-in';auth.user={id:'550e8400-e29b-41d4-a716-446655440000'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  expect(el('prac-tp-part-3').classList.contains('selected')).toBe(true);
  await act(async()=>release(true));
  await waitFor(()=>expect(post).toHaveBeenCalled());
  expect(post.mock.calls[0][1]).toMatchObject({mode:'practice',part:2,topic:'Early Part2 topic'});
  expect(post).toHaveBeenCalledTimes(1);
});
it('keeps fresh panel, Part and raw edits at first account confirmation, then clears them at a switch',async()=>{
  auth.status='initial-loading';auth.user=null;
  const view=mount();mode('practice');click('prac-part-2');edit('prac-custom-q','  Fresh cue\nYou should say:\nwhy  ');edit('prac-topic-custom','  Fresh topic  ');
  auth.status='signed-in';auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await ready();
  expect(el('tab-practice').classList.contains('active')).toBe(true);
  expect(el('prac-part-2').classList.contains('selected')).toBe(true);
  expect(input('prac-custom-q').value).toBe('  Fresh cue\nYou should say:\nwhy  ');
  expect(input('prac-topic-custom').value).toBe('  Fresh topic  ');
  auth.user={id:'B'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  expect(input('prac-custom-q').value).toBe('');expect(input('prac-topic-custom').value).toBe('');
  expect(el('tab-dashboard').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('drops unconfirmed preparation on signed-out instead of adopting it at a later sign-in',async()=>{
  auth.status='initial-loading';auth.user=null;
  const view=mount();mode('practice');edit('prac-custom-q','unconfirmed text');
  auth.status='signed-out';view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  expect(input('prac-custom-q').value).toBe('');
  auth.status='signed-in';auth.user={id:'B'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await ready();expect(input('prac-custom-q').value).toBe('');
  expect(el('tab-dashboard').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('rechecks permissions on persisted return before restoring a now disallowed preparation',async()=>{
  mount();await ready();mode('practice');edit('prac-custom-q','private preparation');
  const before=get.mock.calls.filter(([p])=>p==='/auth/me').length;
  get.mockImplementation(async(path:string)=>path==='/auth/me'?{id:'A',permissions:[]}:[]);
  act(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
  await waitFor(()=>expect(get.mock.calls.filter(([p])=>p==='/auth/me').length).toBeGreaterThan(before));
  expect(input('prac-custom-q').value).toBe('');expect(el('tab-dashboard').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('ignores an old same-account profile after an A to B to A transition',async()=>{
  let resolveOld!:(profile:any)=>void;let profiles=0;
  get.mockImplementation(async(path:string)=>{
    if(path!=='/auth/me')return [];
    profiles++;if(profiles===1)return new Promise(resolve=>{resolveOld=resolve});
    return {id:auth.user?.id,permissions:[]};
  });
  const view=mount();await ready();mode('practice');edit('prac-custom-q','private A');
  auth.user={id:'B'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await waitFor(()=>expect(profiles).toBeGreaterThanOrEqual(3));
  await act(async()=>resolveOld({id:'A',permissions:['all']}));
  expect(input('prac-custom-q').value).toBe('');expect(el('tab-dashboard').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('restores latest raw cue, Part and panel without Start or AI, including an empty edit',async()=>{
  let view=mount();await ready();mode('practice');click('prac-part-2');edit('prac-custom-q','  Describe a place\nYou should say:\nwhere it is  ');edit('prac-topic-custom','older');edit('prac-topic-custom','');
  view.unmount();view=mount();await waitFor(()=>expect(input('prac-custom-q').value).toContain('Describe a place'));
  expect(input('prac-custom-q').value).toBe('  Describe a place\nYou should say:\nwhere it is  ');expect(input('prac-topic-custom').value).toBe('');expect(el('prac-part-2').classList.contains('selected')).toBe(true);expect(el('tab-practice').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('does not erase an existing draft when its panel is opened before returning auth is confirmed',async()=>{
  let view=mount();await ready();mode('practice');click('prac-part-2');edit('prac-custom-q','saved cue');edit('prac-topic-custom','saved topic');
  view.unmount();auth.status='initial-loading';auth.user=null;view=mount();mode('practice');
  auth.status='signed-in';auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await waitFor(()=>expect(get.mock.calls.filter(([path])=>path==='/auth/me')).toHaveLength(2));
  expect(input('prac-custom-q').value).toBe('saved cue');expect(input('prac-topic-custom').value).toBe('saved topic');
  expect(el('prac-part-2').classList.contains('selected')).toBe(true);expect(el('tab-practice').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('keeps an explicit empty edit before profile readiness and immediate navigation, preserving untouched fields',async()=>{
  let view=mount();await ready();mode('practice');click('prac-part-2');edit('prac-custom-q','old cue');edit('prac-topic-custom','old topic');view.unmount();
  let resolveOld!:(profile:any)=>void;
  get.mockImplementation(async(path:string)=>path==='/auth/me'?new Promise(resolve=>{resolveOld=resolve}):[]);
  view=mount();await waitFor(()=>expect(get.mock.calls.filter(([path])=>path==='/auth/me')).toHaveLength(2));
  mode('practice');expect(input('prac-custom-q').value).toBe('');edit('prac-custom-q','');view.unmount();
  get.mockImplementation(async(path:string)=>path==='/auth/me'?{id:'A',permissions:['all']}:[]);
  view=mount();await waitFor(()=>expect(input('prac-topic-custom').value).toBe('old topic'));
  expect(input('prac-custom-q').value).toBe('');expect(el('prac-part-2').classList.contains('selected')).toBe(true);
  await act(async()=>resolveOld({id:'A',permissions:[]}));expect(input('prac-topic-custom').value).toBe('old topic');expect(post).not.toHaveBeenCalled();
});
it('merges early question and Part edits without erasing the untouched topic',async()=>{
  let view=mount();await ready();mode('practice');click('prac-part-2');edit('prac-custom-q','old cue');edit('prac-topic-custom','old topic');view.unmount();
  auth.status='initial-loading';auth.user=null;view=mount();mode('practice');click('prac-part-3');edit('prac-custom-q','  replacement question  ');
  auth.status='signed-in';auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await waitFor(()=>expect(input('prac-topic-custom').value).toBe('old topic'));
  expect(input('prac-custom-q').value).toBe('  replacement question  ');expect(el('prac-part-3').classList.contains('selected')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('keeps all other Full Test topics when only one is edited before profile readiness',async()=>{
  let view=mount();await ready();mode('fulltest');const ids=['ft-p1-topic-1','ft-p1-topic-2','ft-p1-topic-3','ft-p2-topic'];
  ids.forEach((id,i)=>edit(id,`old${i}`));view.unmount();
  auth.status='initial-loading';auth.user=null;view=mount();mode('fulltest');edit(ids[1],'');
  auth.status='signed-in';auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  await waitFor(()=>expect(input(ids[0]).value).toBe('old0'));expect(ids.map(id=>input(id).value)).toEqual(['old0','','old2','old3']);expect(post).not.toHaveBeenCalled();
});
it('preserves early edits in another panel and an explicit discard while account confirmation is pending',async()=>{
  auth.status='initial-loading';auth.user=null;const view=mount();mode('practice');edit('prac-custom-q','early practice');
  mode('fulltest');edit('ft-p2-topic','discard me');click('speaking-draft-discard');
  auth.status='signed-in';auth.user={id:'A'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);await ready();
  expect(input('ft-p2-topic').value).toBe('');mode('practice');expect(input('prac-custom-q').value).toBe('early practice');expect(post).not.toHaveBeenCalled();
});
it('shows unsaved preparation before account confirmation without assigning it to storage',()=>{
  auth.status='initial-loading';auth.user=null;mount();mode('practice');edit('prac-custom-q','unconfirmed');
  expect(el('speaking-draft-controls').hidden).toBe(false);expect(el('speaking-draft-notice').textContent).toContain('chưa lưu được nháp');
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toBeNull();expect(post).not.toHaveBeenCalled();
});
it('does not expose a saved modal until fresh permissions authorize that mode',async()=>{
  let view=mount();await ready();click('history-empty-start');click('tab-myq');edit('myq-input','private modal');view.unmount();
  let resolveProfile!:(profile:any)=>void;
  get.mockImplementation(async(path:string)=>path==='/auth/me'?new Promise(resolve=>{resolveProfile=resolve}):[]);
  view=mount();await waitFor(()=>expect(get.mock.calls.filter(([path])=>path==='/auth/me')).toHaveLength(2));click('history-empty-start');
  expect(input('myq-input').value).toBe('');await act(async()=>resolveProfile({id:'A',permissions:[]}));
  expect(input('myq-input').value).toBe('');expect(post).not.toHaveBeenCalled();
});
it('merges a fresh modal edit and subtab with saved fields after its permission read',async()=>{
  let view=mount();await ready();click('history-empty-start');click('tab-myq');edit('myq-input','old modal');click('tab-custom');edit('topic-custom-input','old custom');view.unmount();
  let resolveProfile!:(profile:any)=>void;
  get.mockImplementation(async(path:string)=>path==='/auth/me'?new Promise(resolve=>{resolveProfile=resolve}):[]);
  view=mount();await waitFor(()=>expect(get.mock.calls.filter(([path])=>path==='/auth/me')).toHaveLength(2));click('history-empty-start');click('tab-myq');edit('myq-input','new modal');
  await act(async()=>resolveProfile({id:'A',permissions:['all']}));
  expect(input('myq-input').value).toBe('new modal');expect(input('topic-custom-input').value).toBe('old custom');expect(el('tab-myq').classList.contains('active')).toBe(true);expect(post).not.toHaveBeenCalled();
});
it('preserves full-test and Part-by-Part drafts independently and discards only the current mode',async()=>{
  let view=mount();await ready();mode('practice');edit('prac-custom-q','practice');mode('fulltest');
  ['ft-p1-topic-1','ft-p1-topic-2','ft-p1-topic-3','ft-p2-topic'].forEach((id,i)=>edit(id,`  topic${i}  `));
  mode('partbpart');click('pbp-card-3');edit('pbp-topic-custom','  custom Part3  ');click('speaking-draft-discard');expect(input('pbp-topic-custom').value).toBe('');
  mode('fulltest');expect(input('ft-p2-topic').value).toBe('  topic3  ');view.unmount();view=mount();await waitFor(()=>expect(input('ft-p1-topic-2').value).toBe('  topic1  '));mode('practice');expect(input('prac-custom-q').value).toBe('practice');expect(post).not.toHaveBeenCalled();
});
it('restores modal subtab and custom questions and never adopts a removed public topic',async()=>{
  let view=mount();await ready();click('history-empty-start');click('tab-myq');edit('myq-input','  My question?\nNext?  ');
  view.unmount();view=mount();await waitFor(()=>expect(input('myq-input').value).toBe('  My question?\nNext?  '));expect(el('tab-myq').classList.contains('active')).toBe(true);click('modal-close');mode('practice');
  await waitFor(()=>expect(input('prac-topic-select').disabled).toBe(false));fireEvent.change(input('prac-topic-select'),{target:{value:'Approved topic'}});
  view.unmount();topics=false;view=mount();await waitFor(()=>expect(el('speaking-draft-notice').textContent).toContain('không có trong danh sách'));expect(input('prac-topic-select').value).toBe('');expect(post).not.toHaveBeenCalled();
});
it('offers modal-local discard and status, preserves Practice, and disables dashboard discard after close',async()=>{
  let view=mount();await ready();mode('practice');edit('prac-custom-q','keep Practice');
  click('history-empty-start');click('tab-myq');edit('myq-input','discard modal');click('tab-custom');edit('topic-custom-input','discard topic');
  const dialog=document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('#speaking-modal-draft-discard')).not.toBeNull();
  expect(el('speaking-draft-controls').hidden).toBe(true);
  expect(input('speaking-draft-discard').disabled).toBe(true);
  expect(el('speaking-modal-draft-controls').hidden).toBe(false);
  expect(el('speaking-modal-draft-notice').textContent).toContain('đã được lưu');
  click('speaking-modal-draft-discard');
  expect(input('myq-input').value).toBe('');expect(input('topic-custom-input').value).toBe('');
  expect(el('speaking-modal-draft-notice').textContent).toContain('Đã bỏ nháp');
  expect(input('prac-custom-q').value).toBe('keep Practice');
  click('modal-close');expect(el('speaking-draft-controls').hidden).toBe(false);
  fireEvent.click(document.querySelector('#tab-practice [data-action="back-to-dashboard"]')!);
  click('history-empty-start');click('modal-close');
  expect(input('speaking-draft-discard').disabled).toBe(true);
  view.unmount();view=mount();await ready();mode('practice');
  await waitFor(()=>expect(input('prac-custom-q').value).toBe('keep Practice'));
  click('history-empty-start');expect(input('myq-input').value).toBe('');expect(input('topic-custom-input').value).toBe('');
  expect(post).not.toHaveBeenCalled();
});
it('shows unsaved preparation inside the modal before account confirmation and conceals it on sign-out',async()=>{
  auth.status='initial-loading';auth.user=null;const view=mount();await act(async()=>{});click('history-empty-start');click('tab-myq');edit('myq-input','fresh modal');
  expect(el('speaking-draft-controls').hidden).toBe(true);
  expect(el('speaking-modal-draft-controls').hidden).toBe(false);
  expect(el('speaking-modal-draft-notice').textContent).toContain('chưa lưu được nháp');
  expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).toBeNull();
  auth.status='signed-out';view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);
  expect(el('topic-modal').hidden).toBe(true);expect(el('speaking-draft-controls').hidden).toBe(true);
  expect(input('myq-input').value).toBe('');expect(post).not.toHaveBeenCalled();
});
it('keeps the dialog within a shortened visual viewport without changing preparation',async()=>{
  const original=Object.getOwnPropertyDescriptor(window,'visualViewport');
  const viewport=Object.assign(new window.EventTarget(),{height:900,offsetTop:0});
  Object.defineProperty(window,'visualViewport',{configurable:true,value:viewport});
  let view:ReturnType<typeof mount>|undefined;
  try {
    view=mount();await ready();mode('practice');edit('prac-custom-q','keep Practice');click('history-empty-start');click('tab-myq');edit('myq-input','keep modal');
    viewport.height=320;viewport.offsetTop=70;
    act(()=>viewport.dispatchEvent(new window.Event('resize')));
    expect(el('topic-modal').style.height).toBe('320px');expect(el('topic-modal').style.top).toBe('70px');
    expect((document.querySelector('[role="dialog"]') as HTMLElement).style.overflowY).toBe('auto');
    viewport.offsetTop=90;act(()=>viewport.dispatchEvent(new window.Event('scroll')));
    expect(el('topic-modal').style.top).toBe('90px');
    expect(input('myq-input').value).toBe('keep modal');expect(input('prac-custom-q').value).toBe('keep Practice');
    click('modal-close');expect(el('topic-modal').hidden).toBe(true);expect(document.body.style.overflow).toBe('');expect(post).not.toHaveBeenCalled();
  } finally {
    view?.unmount();if(original) Object.defineProperty(window,'visualViewport',original);else delete (window as any).visualViewport;
  }
});
it('conceals unconfirmed account and BFCache text then requires a current session before restore',async()=>{
  const view=mount();await ready();mode('practice');edit('prac-custom-q','private A');
  auth.status='initial-loading';auth.user=null;view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);expect(input('prac-custom-q').value).toBe('');
  auth.status='signed-in';auth.user={id:'B'};view.rerender(<><SpeakingShell/><SpeakingBehavior/></>);await ready();expect(input('prac-custom-q').value).toBe('');mode('practice');edit('prac-custom-q','private B');
  let resolve!:(x:any)=>void;const pending=new Promise(r=>{resolve=r});Object.defineProperty(window,'getSupabase',{configurable:true,value:()=>({auth:{getSession:()=>pending}})});
  act(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});expect(input('prac-custom-q').value).toBe('');
  await act(async()=>resolve({data:{session:{user:{id:'B'}}}}));await waitFor(()=>expect(input('prac-custom-q').value).toBe('private B'));expect(post).not.toHaveBeenCalled();
});
it('keeps input usable and reports unsaved when persistence is unavailable; copied DOM is not a draft',async()=>{
  const set=vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('quota')});let view=mount();await ready();mode('practice');edit('prac-custom-q','editable');expect(input('prac-custom-q').value).toBe('editable');expect(el('speaking-draft-notice').textContent).toContain('chưa lưu được nháp');
  view.unmount();set.mockRestore();window.sessionStorage.clear();view=mount();await ready();input('prac-custom-q').value='browser-restored';view.unmount();mount();await ready();expect(input('prac-custom-q').value).toBe('');expect(post).not.toHaveBeenCalled();expect(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)).not.toContain('browser-restored');
});

it('SPK-DRAFT-FALSE-NOTICE-1: suppresses false unavailable notice on mode clicks and profile errors until an actual edit occurs', async () => {
  const NEW_MSG = 'Trình duyệt này chưa lưu được nháp. Giữ trang mở để không mất phần bạn vừa gõ.';
  support.ok = false;

  // (1) Clicking mode cards without editing keeps notice empty; (2) typing 1 char shows new copy
  let view = mount();
  await ready();
  await greeted();
  mode('practice');
  expect(el('speaking-draft-notice').textContent).toBe('');
  mode('partbpart');
  expect(el('speaking-draft-notice').textContent).toBe('');
  mode('fulltest');
  expect(el('speaking-draft-notice').textContent).toBe('');
  mode('practice');
  edit('prac-custom-q', 'a');
  expect(el('speaking-draft-notice').textContent).toBe(NEW_MSG);
  view.unmount();

  // (3) Changing a topic select marks the scope edited and shows the new copy
  view = mount();
  await ready();
  mode('practice');
  expect(el('speaking-draft-notice').textContent).toBe('');
  await waitFor(() => expect(input('prac-topic-select').disabled).toBe(false));
  fireEvent.change(input('prac-topic-select'), { target: { value: 'Approved topic' } });
  expect(el('speaking-draft-notice').textContent).toBe(NEW_MSG);
  click('speaking-draft-discard');
  expect(el('speaking-draft-notice').textContent).toBe(NEW_MSG);
  view.unmount();

  // (3') Profile read failure after clicking only a mode card without editing keeps notice empty
  let rejectProfile!: (err: Error) => void;
  get.mockImplementation(async (path: string) => {
    if (path === '/auth/me') {
      return new Promise((_resolve, reject) => {
        rejectProfile = reject;
      });
    }
    return [];
  });
  view = mount();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/auth/me'));
  mode('practice');
  expect(el('speaking-draft-notice').textContent).toBe('');
  await act(async () => {
    rejectProfile(new Error('profile read failed'));
  });
  expect(el('speaking-draft-notice').textContent).toBe('');
});
