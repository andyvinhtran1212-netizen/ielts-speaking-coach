// Gói L (mục 861 · D-xxx · V2-PAGE-LOAD-COUNT-1): pure metrics, causal waterfall
// builder (from held-response probes, never timestamp guessing), and red-flag
// evaluator. Zero CSS/source-file reads (TESTPOLICY-0057).

export const RED_THRESHOLDS = Object.freeze({
  slowerMs: 300,
  heavierKb: 60,
  maxCls: 0.1,
});

export function medianAndRange(values = []) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { median: null, min: null, max: null };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return { median: Math.round(median), min: Math.round(nums[0]), max: Math.round(nums[nums.length - 1]) };
}

/** Điều kiện 2: keep Next.js viewport prefetches separate from page requests/bytes. */
export function isNextPrefetchRequest({ headers = {}, url = '' } = {}) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), String(v).toLowerCase()]));
  if (h['next-router-prefetch'] === '1' || h.purpose === 'prefetch') return true;
  return /(?:\?|&)_rsc=/.test(String(url || '')) && h['next-router-state-tree'] !== undefined;
}

export function findDuplicateApiCalls(requests = []) {
  const counts = new Map();
  for (const r of requests) {
    if (!r || r.isPrefetch) continue;
    const key = `${String(r.method || 'GET').toUpperCase()} ${String(r.url || '')}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => ({ key, count }));
}

/**
 * Điều kiện 1: compute the longest causal waterfall chain from hold probes.
 * `edges` is an array of `{ from, to }` where holding `from` prevented `to`
 * from being sent.
 */
export function buildWaterfallByHolding(edges = []) {
  const graph = new Map();
  const nodes = new Set();
  for (const edge of edges) {
    if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
    nodes.add(edge.from);
    nodes.add(edge.to);
    if (!graph.has(edge.from)) graph.set(edge.from, []);
    const list = graph.get(edge.from);
    if (!list.includes(edge.to)) list.push(edge.to);
  }
  if (nodes.size === 0) return { length: 0, chain: [] };

  let best = [];
  const dfs = (node, path) => {
    if (path.length > best.length) best = path.slice();
    const nexts = graph.get(node) || [];
    for (const next of nexts) {
      if (path.includes(next)) continue; // cycle guard
      path.push(next);
      dfs(next, path);
      path.pop();
    }
  };
  for (const n of nodes) dfs(n, [n]);
  return { length: best.length, chain: best };
}

export function evaluateRedFlags({ oldRow, newRow } = {}) {
  const flags = [];
  if (
    oldRow?.fcpMs?.median != null &&
    newRow?.fcpMs?.median != null &&
    newRow.fcpMs.median - oldRow.fcpMs.median >= RED_THRESHOLDS.slowerMs
  ) {
    flags.push(`chậm hơn ${newRow.fcpMs.median - oldRow.fcpMs.median}ms`);
  }
  if (Array.isArray(newRow?.duplicates) && newRow.duplicates.length > 0) {
    flags.push(`gọi trùng (${newRow.duplicates.map((d) => `${d.key} ×${d.count}`).join(', ')})`);
  }
  if (
    typeof oldRow?.transferKb === 'number' &&
    typeof newRow?.transferKb === 'number' &&
    newRow.transferKb - oldRow.transferKb >= RED_THRESHOLDS.heavierKb
  ) {
    flags.push(`nặng hơn ${(newRow.transferKb - oldRow.transferKb).toFixed(1)} KB`);
  }
  if (typeof newRow?.cls === 'number' && newRow.cls > RED_THRESHOLDS.maxCls) {
    flags.push(`CLS ${newRow.cls.toFixed(3)} > ${RED_THRESHOLDS.maxCls}`);
  }
  return flags;
}

export function isLoginUrl(finalUrl) {
  try {
    const pathname = new URL(String(finalUrl || ''), 'http://127.0.0.1').pathname;
    return pathname === '/login' || pathname.startsWith('/login/');
  } catch {
    return /^\/login(\/|$|\?)/.test(String(finalUrl || ''));
  }
}

export function assertNotLoginPage({ finalUrl = '', route = '' } = {}) {
  if (isLoginUrl(finalUrl)) {
    return [`Đo nhầm trang đăng nhập: mở "${route || '?'}" nhưng URL cuối là "${finalUrl}".`];
  }
  return [];
}

export function shouldInterceptApiOrAuth(url) {
  return /^https?:\/\/[^/]+\/(api|auth)\//.test(String(url || ''));
}

export function buildSupabaseSessionInitScript({
  apiBase = 'http://127.0.0.1:3112',
  signedIn = true,
  user = { id: 'u-1', email: 'sv@example.com' },
} = {}) {
  const sessionExpr = signedIn
    ? JSON.stringify({ access_token: 'fixture-861-token', user })
    : 'null';
  const cfg = JSON.stringify({ apiBase, environment: 'production', examRoomSurfaces: [] });
  return [
    `Object.defineProperty(window,'__AVER_RUNTIME_CONFIG__',{writable:false,configurable:true,value:Object.freeze(${cfg})});`,
    `window.__AVER_SUPABASE_CLIENT__={auth:{`,
    `getSession:async()=>({data:{session:${sessionExpr}},error:null}),`,
    `onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),`,
    `signOut:async()=>({error:null})`,
    `}};`,
  ].join('');
}

export function formatPageLoadMarkdownTable(rows = []) {
  const sorted = [...rows].sort((a, b) => (b.deltaMs ?? -999999) - (a.deltaMs ?? -999999));
  const lines = [
    '| Trang | Khổ | Chờ trước khi vẽ (ms) | Cũ / Mới (trung vị min..max) | Số lệnh (Mới) | Gọi trùng | Chuỗi nối đuôi | JS+CSS (KB) | Prefetch | CLS | Cờ đỏ | Tệp:dòng |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of sorted) {
    const oldFmt = r.oldFcp ? `${r.oldFcp.median} (${r.oldFcp.min}..${r.oldFcp.max})` : '—';
    const newFmt = r.newFcp ? `${r.newFcp.median} (${r.newFcp.min}..${r.newFcp.max})` : '—';
    lines.push(
      `| ${r.route} | ${r.viewport} | ${r.waitBeforePaintMs ?? '—'} | ${oldFmt} / ${newFmt} | ${r.apiCount ?? '—'} | ${r.duplicates || '0'} | ${r.waterfall || '—'} | ${r.transferKb ?? '—'} | ${r.prefetchCount ?? 0} | ${r.cls ?? '—'} | ${r.redFlags?.length ? `ĐỎ: ${r.redFlags.join('; ')}` : 'OK'} | ${r.suspect || '—'} |`
    );
  }
  return lines.join('\n');
}
