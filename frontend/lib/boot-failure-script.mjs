// PAGE-BOOT-FILE-FAIL-1 (D-1337): a page's HTML names 13 to 18 script files
// under /_next/static/. When one of them fails once (a dropped connection, or a
// 404 just after a release) React never starts, and the page stays on "Đang
// tải" with no button. app/error.tsx cannot help: it needs React.
//
// This snippet runs inside the anti-flash <script> each layout already has
// (AuthedShell's carries the CSP nonce), so it adds no inline script and needs
// no other file. When a script file has failed AND the page has not come alive
// one second later, it puts one notice at the end of <body>, outside the React
// tree. It looks again every half second and takes the notice away if the page
// comes alive after all. It never reloads by itself.
//
// How a failed file is found. Next puts its own files first in the HTML, so a
// file may fail before this snippet runs:
//   * the `error` event of a /_next/static/ <script>, for failures after it;
//   * the Resource Timing entries, for failures before it, read when the
//     snippet runs and again at `load`: a status of 400 or more, or status 0
//     with an empty body (a dropped connection);
//   * at `load`, a <script> with no entry at all: WebKit leaves a dropped file
//     out of the list. WebKit also has no responseStatus, and it reports size 0
//     for every file it takes from its own memory, so there an entry proves
//     nothing: if the page still waits a second after `load`, ask the server
//     (HEAD) whether the file exists.
// A wrong guess costs nothing by itself: the notice still needs a page that has
// not come alive.
//
// How "the page is alive" is told. THIS READS REACT INTERNALS: React keeps
// `__reactFiber…` on <body> once the root has hydrated, and sets a `__react…`
// key on the `<!--$-->` comment of each server-rendered Suspense boundary when
// that boundary hydrates. The page is alive when <body> has its key and no
// `$`, `$?`, `$!`, `$~` comment lacks one. The root alone is not enough: at
// /login two of the files leave the root hydrated and the form dead. If a React
// upgrade renames these keys, tooling/verify-login-flow.mjs goes red in CI.
//
// Kept short because it travels in every page's HTML. Colours are written here
// because the stylesheet files can fail too. ES5: it runs before any bundle.

export const BOOT_FAILURE_ID = 'aver-boot-failed';
export const BOOT_FAILURE_TITLE = 'Chưa tải được trang này';
export const BOOT_FAILURE_COPY = 'Mạng bị ngắt, hoặc trang vừa được cập nhật. Kiểm tra mạng rồi tải lại trang.';
export const BOOT_FAILURE_OFFLINE = 'Máy đang mất mạng. Có mạng lại rồi bấm Tải lại trang.';
export const BOOT_FAILURE_ACTION = 'Tải lại trang';

export const BOOT_FAILURE_SCRIPT = `
(function(w,d){
var box,timer,P='/_next/static/',ink='#1b1a17';
function key(n,k){return Object.keys(n).some(function(x){return !x.indexOf(k)})}
function waiting(){
if(!d.body||!key(d.body,'__reactFiber'))return 1;
var n,t=d.createTreeWalker(d.body,128);
while(n=t.nextNode())if(/^\\$[?!~]?$/.test(n.data)&&!key(n,'__react'))return 1}
function el(tag,css,text){var e=d.createElement(tag);e.style.cssText='all:initial;display:block;box-sizing:border-box;font:16px/1.5 system-ui,sans-serif;color:'+ink+';'+css;e.textContent=text||'';return box.appendChild(e)}
function show(){
box=d.createElement('div');box.id='${BOOT_FAILURE_ID}';box.setAttribute('role','alert');
box.style.cssText='all:initial;display:block;box-sizing:border-box;position:fixed;z-index:2147483647;left:16px;right:16px;bottom:calc(88px + env(safe-area-inset-bottom,0px));max-width:480px;margin:0 auto;padding:16px;background:#fff;border:2px solid '+ink;
el('strong','font-weight:700','${BOOT_FAILURE_TITLE}');
var warned,p=el('p','margin:4px 0 12px','${BOOT_FAILURE_COPY}'),b=el('button','height:44px;padding:0 20px;background:'+ink+';color:#fff;font-weight:600;text-align:center;cursor:pointer','${BOOT_FAILURE_ACTION}');
b.type='button';
b.onfocus=function(){b.style.outline='3px solid '+ink;b.style.outlineOffset='2px'};
b.onblur=function(){b.style.outline=''};
b.onclick=function(){if(navigator.onLine===false&&!warned){warned=1;p.textContent='${BOOT_FAILURE_OFFLINE}'}else location.reload()};
w.addEventListener('online',function(){warned=0;p.textContent='${BOOT_FAILURE_COPY}'});
d.body.appendChild(box)}
function check(){
timer=0;
if(waiting()){if(!box&&d.body)show();timer=setTimeout(check,500)}
else if(box){box.remove();box=0}}
function failed(){timer=timer||setTimeout(check,1000)}
function look(){
var seen={};
try{performance.getEntriesByType('resource').forEach(function(e){
var c=e.responseStatus;seen[e.name]=c==null?1:2;
if(e.name.indexOf(P)>0&&/\\.js(\\?|$)/.test(e.name)&&(c>399||c===0&&e.responseEnd>0&&!e.decodedBodySize))failed()})}catch(e){}
return seen}
w.addEventListener('error',function(e){var s=e.target;s&&s.tagName=='SCRIPT'&&s.src.indexOf(P)>0&&failed()},true);
w.addEventListener('load',function(){
var seen=look();
[].forEach.call(d.querySelectorAll('script[src*="'+P+'"]:not([nomodule])'),function(s){
if(!seen[s.src])failed();
else if(seen[s.src]<2)setTimeout(function(){waiting()&&fetch(s.src,{method:'HEAD'}).then(function(r){r.ok||failed()},function(){})},1000)})});
look()
})(window,document);
`.trim();
