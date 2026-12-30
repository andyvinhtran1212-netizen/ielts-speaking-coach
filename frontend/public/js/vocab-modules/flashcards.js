/**
 * frontend/js/vocab-modules/flashcards.js
 *
 * Sprint 7.4 — flashcards as a vocab-module. DEBT-2026-05-09-B Phase
 * 2/4. Follows the contract established by Sprint 7.3 (my-vocab):
 *
 *   mount(container, opts) → Promise<{ unmount }>
 *
 * This module is the stack-list page (NOT the per-card flip surface —
 * that lives at the native /vocabulary/flashcards/study route). On click, a stack card
 * navigates to that shared player.
 *
 * Cleanup needs on unmount (more than my-vocab):
 *   - Cancel _state.previewTimer (debounced create-stack preview).
 *   - Cancel toast._t (toast auto-hide).
 *   - Remove click + input + change listeners.
 *
 * Phase B contract (carried from Sprint 7.2):
 *   - Q1 event delegation (data-action attrs, no window.* leak).
 *   - Q2 embedded → window.top.location.href for auth redirect.
 *   - Q3 idempotent mount via guardMount (data-mounted attribute).
 */

import { guardMount, redirectToLogin } from './_loader.js';


// Sentinel matching backend services/flashcards._UNCATEGORIZED_TOPIC.
// Sent as a topic value when the user picks "Chưa phân loại" so the
// backend can map it to a topic IS NULL clause.
const UNCATEGORIZED = '__uncategorized__';


function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}


const HTML = /* html */ `
  <main class="max-w-3xl mx-auto px-4 pt-4 pb-8">

    <!-- Sprint 9.1 — .subpage-header primitive (components.css). The
         pre-9.1 .fc-header "context bar" was retired; 📚 emoji prefix
         dropped per Phase D Q5 (chrome's active="vocabulary" highlight
         + eyebrow already anchor the IA position). -->
    <header class="subpage-header mb-6">
      <div class="subpage-header__lhs">
        <button type="button" class="subpage-header__back" data-action="back-to-dashboard" aria-label="Quay về dashboard Vocabulary">
          <i data-lucide="arrow-left"></i>
          <span>Vocabulary</span>
        </button>
        <span class="subpage-header__sep">|</span>
        <h1 class="subpage-header__title">Flashcards</h1>
      </div>
    </header>

    <!-- Sprint 6.0 banner — Sprint 7.4 visibility controlled by mount() opts.embedded. -->
    <div data-banner="moved" class="fc-banner rounded-lg p-3 mb-5 text-sm flex items-center gap-3 hidden">
      <span class="fc-banner__icon" aria-hidden="true">📍</span>
      <div class="fc-banner__body">
        Flashcards giờ là một tab trong trang
        <a href="/vocabulary/hub#flashcards" class="fc-banner__link">Từ vựng</a>
        — quản lý vocab + ôn flashcards trong một nơi.
      </div>
    </div>

    <!-- Stack list renders into this region. -->
    <div data-fc-container>
      <div class="state-msg"><div class="spinner"></div></div>
    </div>
  </main>

  <!-- Create Stack Modal -->
  <div data-fc-modal class="modal-backdrop">
    <div class="modal">
      <h2>Tạo nhóm mới</h2>

      <div class="modal-section">
        <label class="modal-label" for="m-name">Tên nhóm</label>
        <input id="m-name" class="modal-input" type="text" maxlength="50"
               placeholder="VD: Business words from January" />
      </div>

      <div class="modal-section">
        <label class="modal-label">Chủ đề</label>
        <div data-fc-topics class="chip-group">
          <span class="fc-modal-loading">Đang tải…</span>
        </div>
      </div>

      <div class="modal-section">
        <label class="modal-label">Phân loại</label>
        <div class="chip-group">
          <span class="chip" data-action="toggle-category" data-cat="used_well">Dùng tốt</span>
          <span class="chip" data-action="toggle-category" data-cat="upgrade_suggested">Có thể nâng cấp</span>
          <span class="chip" data-action="toggle-category" data-cat="manual">Thêm thủ công</span>
        </div>
      </div>

      <div class="modal-section">
        <label class="modal-label" for="m-search">Tìm kiếm trong từ / định nghĩa (tuỳ chọn)</label>
        <input id="m-search" class="modal-input" type="text" placeholder="VD: implement" />
      </div>

      <div class="modal-section">
        <label class="modal-label" for="m-after">Thêm sau ngày (tuỳ chọn)</label>
        <input id="m-after" class="modal-input" type="date" />
      </div>

      <div class="modal-section">
        <label class="modal-label">Xem trước</label>
        <div data-fc-preview class="preview-box">
          <span class="fc-modal-loading">Chọn bộ lọc để xem số thẻ phù hợp.</span>
        </div>
      </div>

      <div class="modal-actions">
        <button data-action="close-stack-modal" class="btn-ghost">Hủy</button>
        <button data-action="save-stack" data-fc-save class="btn-primary" disabled>Lưu</button>
      </div>
    </div>
  </div>

  <div data-fc-toast class="toast"></div>
`;


export async function mount(container, opts = {}) {
  const { embedded = false } = opts;

  const guard = guardMount(container);
  if (guard.alreadyMounted) return guard.getHandle();

  const BASE = window.api && window.api.base;
  if (!BASE) {
    container.innerHTML =
      '<p style="text-align:center;padding:3rem;color:var(--av-text-muted);">' +
      'window.api not initialized — module cannot bootstrap.</p>';
    return { unmount: () => {} };
  }

  // Closure-scoped state. Replaces the IIFE-scoped vars in the legacy
  // /js/flashcards.js. Each mount has its own bag.
  let disposed = false;
  const requests = new AbortController();
  let _token = null;
  const _state = {
    topics: [],
    hasUncategorized: false,
    topicsUnread: false,
    selectedTopics: new Set(),
    selectedCats:   new Set(),
    previewTimer:   null,
  };
  let _toastTimer = null;

  container.innerHTML = HTML;

  const $    = (sel) => container.querySelector(sel);
  const $$   = (sel) => Array.from(container.querySelectorAll(sel));

  // Banner visibility: shown only on the standalone shell.
  const banner = $('[data-banner="moved"]');
  if (banner) banner.classList.toggle('hidden', !!embedded);

  // ── Container helpers (mirror legacy flashcards.js shape) ───────
  // Sprint 9.3 — re-hydrate Lucide icons after every innerHTML swap so
  // the dynamically-rendered stack cards (autoCard / manualCard) get
  // their <i data-lucide="..."> placeholders expanded to inline SVGs.
  // The pre-9.3 emoji icons rendered as plain text and didn't need
  // hydration; canonical Lucide outlines do.
  function setFcContainerHtml(html) {
    if (disposed) return;
    $('[data-fc-container]').innerHTML = html;
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }
  function setFcPreviewHtml(html) {
    if (disposed) return;
    $('[data-fc-preview]').innerHTML = html;
  }
  function setFcTopicsHtml(html) {
    if (disposed) return;
    $('[data-fc-topics]').innerHTML = html;
  }
  function showLoading() {
    setFcContainerHtml('<div class="state-msg"><div class="spinner"></div></div>');
  }
  function showError(msg) {
    setFcContainerHtml(
      `<div class="state-msg error">${esc(msg || 'Không tải được flashcards.')}</div>`,
    );
  }
  function showDisabled() {
    setFcContainerHtml(
      '<div class="state-msg">Tính năng Flashcards chưa bật cho tài khoản của bạn.</div>',
    );
  }

  function toast(message, kind) {
    const el = $('[data-fc-toast]');
    if (!el) return;
    el.className = 'toast ' + (kind === 'error' ? 'error' : 'success');
    el.textContent = message;
    el.classList.add('visible');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => el.classList.remove('visible'), 2500);
  }

  function authHeaders() { return { Authorization: 'Bearer ' + _token }; }

  // ── Bootstrap ───────────────────────────────────────────────────
  async function init() {
    showLoading();
    try {
      const sb = window.getSupabase ? window.getSupabase() : null;
      if (sb) {
        const { data } = await sb.auth.getSession();
        if (disposed) return;
        _token = data?.session?.access_token || null;
      }
    } catch (_) {}

    if (disposed) return;
    if (!_token) {
      redirectToLogin({ embedded });
      return;
    }

    try {
      const meRes = await fetch(BASE + '/auth/me', {
        headers: authHeaders(), signal: requests.signal,
      });
      if (disposed) return;
      if (!meRes.ok) { showDisabled(); return; }
      const me = await meRes.json();
      if (disposed) return;
      if (me.flashcard_enabled !== true) { showDisabled(); return; }
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      showDisabled();
      return;
    }

    await renderStacks();
  }

  // ── Stack list ─────────────────────────────────────────────────
  async function renderStacks() {
    showLoading();
    let stacks = [];
    try {
      const res = await fetch(BASE + '/api/flashcards/stacks', {
        headers: authHeaders(), signal: requests.signal,
      });
      if (disposed) return;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      if (disposed) return;
      stacks = Array.isArray(body.stacks) ? body.stacks : [];
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      console.error('[flashcards] list_stacks', err);
      showError('Không tải được danh sách nhóm. Thử lại sau.');
      return;
    }

    const autos = stacks.filter(s => s.type === 'auto');
    const manuals = stacks.filter(s => s.type === 'manual');

    const allStack = autos.find(s => s.id === 'auto:all_vocab');
    const allCountFailed = !allStack || allStack.count_failed === true || allStack.card_count === null || allStack.card_count === undefined;
    // F-1 (mục 849 · D-1079): show empty state ONLY when count is literally 0.
    if (!allCountFailed && allStack.card_count === 0) {
      setFcContainerHtml(`
        <div class="state-msg">
          <p class="text-base mb-2 text-white">Bạn chưa có thẻ flashcard nào.</p>
          <p class="text-sm">Chọn một chủ đề để học flashcards từ vựng theo lịch lặp khoảng cách.</p>
          <a class="empty-cta" href="/vocabulary/hub#vocab-topics">Học theo chủ đề →</a>
        </div>
      `);
      return;
    }

    const anyCountFailed = stacks.some(s => s.count_failed === true || s.card_count === null || s.card_count === undefined);
    const countWarnHtml = anyCountFailed
      ? `<p class="text-sm text-amber-400 mb-3" role="status">Chưa đọc được số này. Tải lại trang để thử lại.</p>`
      : '';

    const cardsHtml =
      `<div class="grid grid-cols-1 md:grid-cols-2 gap-4">` +
        autos.map(autoCard).join('') +
        manuals.map(manualCard).join('') +
      `</div>`;

    setFcContainerHtml(`
      <div class="flex items-center justify-between mb-5">
        <div>
          <h2 class="fc-stacks-title">Bộ từ đã lưu</h2>
          <p class="text-sm text-slate-400">${autos.length} nhóm tự động${manuals.length ? ` + ${manuals.length} nhóm cá nhân` : ''}</p>
        </div>
        <button data-action="open-stack-modal" class="btn-primary">+ Tạo nhóm mới</button>
      </div>
      ${countWarnHtml}
      ${cardsHtml}
    `);
  }

  // Sprint 9.3 — auto stacks adopt the canonical .mode-card inner
  // skeleton (.head > .icon + .arrow, h3, .lede). Emoji icons replaced
  // with Lucide outlines (library / sparkles / target). The pre-9.3
  // top-right "Tự động" pill moved inline into the h3 title row via
  // .mode-card__badge — phân biệt auto vs manual stack semantics is
  // preserved while the corner slot returns to the canonical arrow.
  function cardCountLabel(count) {
    return count == null ? 'Chưa đọc được số thẻ' : `${count} thẻ`;
  }

  function autoCard(s) {
    const iconName = s.id === 'auto:all_vocab' ? 'library'  :
                     s.id === 'auto:recent'    ? 'sparkles' : 'target';
    const failed = s.count_failed === true || s.card_count === null || s.card_count === undefined;
    const disabled = !failed && s.card_count === 0 ? 'disabled' : '';
    const countAttr = failed ? '' : String(s.card_count);
    const countLabel = failed ? 'Chưa đếm được' : `${s.card_count} thẻ`;
    return `
      <article class="mode-card ${disabled}"

           data-stack-id="${esc(s.id)}" data-card-count="${countAttr}">
        <div class="head">
          <div class="icon"><i data-lucide="${iconName}"></i></div>
          <span class="arrow" aria-hidden="true">→</span>
        </div>
        <h3>
          <a class="fc-stack-link" href="/vocabulary/flashcards/study?stack=${encodeURIComponent(s.id)}" data-action="open-stack" data-stack-id="${esc(s.id)}" data-card-count="${countAttr}">${esc(s.name)}</a>
          <span class="mode-card__badge">Tự động</span>
        </h3>
        <p class="lede">${countLabel}</p>
      </article>
    `;
  }

  // Sprint 9.3 — manual stacks adopt the same canonical skeleton. No
  // .mode-card__badge — the absence of the "Tự động" tag is itself the
  // signal that this stack is user-created (and accordingly carries the
  // hover-revealed .delete-btn for removal). Lucide `folder` replaces
  // the pre-9.3 📂 emoji.
  function manualCard(s) {
    const failed = s.count_failed === true || s.card_count === null || s.card_count === undefined;
    const disabled = !failed && s.card_count === 0 ? 'disabled' : '';
    const countAttr = failed ? '' : String(s.card_count);
    const countLabel = failed ? 'Chưa đếm được' : `${s.card_count} thẻ`;
    return `
      <article class="mode-card ${disabled}"

           data-stack-id="${esc(s.id)}" data-card-count="${countAttr}">
        <button class="delete-btn"
                data-action="delete-stack"
                data-stack-id="${esc(s.id)}" aria-label="Xóa nhóm ${esc(s.name)}" title="Xóa nhóm cá nhân">×</button>
        <div class="head">
          <div class="icon"><i data-lucide="folder"></i></div>
          <span class="arrow" aria-hidden="true">→</span>
        </div>
        <h3><a class="fc-stack-link" href="/vocabulary/flashcards/study?stack=${encodeURIComponent(s.id)}" data-action="open-stack" data-stack-id="${esc(s.id)}" data-card-count="${countAttr}">${esc(s.name)}</a></h3>
        <p class="lede">${countLabel}</p>
      </article>
    `;
  }

  function navigateToStudy(stackId) {
    const url = '/vocabulary/flashcards/study?stack=' + encodeURIComponent(stackId);
    if (embedded && window.top && window.top !== window) {
      try { window.top.location.href = url; return; } catch (_) {}
    }
    window.location.href = url;
  }

  function openStack(stackEl) {
    const id = stackEl.getAttribute('data-stack-id');
    const rawCount = stackEl.getAttribute('data-card-count');
    if (rawCount !== null && rawCount !== '' && Number(rawCount) === 0) {
      toast('Nhóm chưa có thẻ nào.', 'error');
      return;
    }
    navigateToStudy(id);
  }

  async function deleteStack(stackId) {
    if (!stackId) return;
    if (!confirm('Xóa nhóm này? (Tiến độ ôn tập của các thẻ vẫn được giữ)')) return;
    try {
      const res = await fetch(BASE + '/api/flashcards/stacks/' + encodeURIComponent(stackId), {
        method: 'DELETE',
        headers: authHeaders(),
        signal: requests.signal,
      });
      if (disposed) return;
      if (res.status === 204 || res.ok) {
        toast('Đã xóa nhóm.', 'success');
        renderStacks();
      } else {
        const err = await res.json().catch(() => ({}));
        if (disposed) return;
        toast(err.detail || 'Không xóa được nhóm.', 'error');
      }
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      console.error('[flashcards] delete', err);
      toast('Không xóa được nhóm.', 'error');
    }
  }

  // ── Create-stack modal ─────────────────────────────────────────
  async function openModal() {
    _state.selectedTopics.clear();
    _state.selectedCats.clear();
    $('#m-name').value = '';
    $('#m-search').value = '';
    $('#m-after').value = '';
    $$('[data-fc-topics] .chip').forEach(c => c.classList.remove('active'));
    $$('.chip-group .chip[data-cat]').forEach(c => c.classList.remove('active'));
    setFcPreviewHtml('<span class="text-xs text-slate-500">Chọn bộ lọc để xem số thẻ phù hợp.</span>');
    $('[data-fc-save]').disabled = true;

    $('[data-fc-modal]').classList.add('visible');

    if (_state.topics.length === 0 && _state.hasUncategorized === false) {
      try {
        const res = await fetch(BASE + '/api/flashcards/vocab-topics', {
          headers: authHeaders(), signal: requests.signal,
        });
        if (disposed) return;
        const body = await res.json();
        if (disposed) return;
        _state.topics = Array.isArray(body.topics) ? body.topics : [];
        _state.hasUncategorized = body.has_uncategorized === true;
        _state.topicsUnread = !Array.isArray(body.topics) || typeof body.has_uncategorized !== 'boolean';
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        _state.topics = [];
        _state.hasUncategorized = false;
        _state.topicsUnread = true;
      }
    }
    renderTopicChips();
  }

  function renderTopicChips() {
    if (!_state.topics.length && !_state.hasUncategorized) {
      if (_state.topicsUnread) {
        setFcTopicsHtml('<span class="text-xs text-slate-500">Chưa đọc được chủ đề. Đóng rồi mở lại để thử lại; bạn vẫn lọc được theo các mục dưới.</span>');
        return;
      }
      setFcTopicsHtml('<span class="text-xs text-slate-500">Chưa có chủ đề nào — luyện Speaking để hệ thống gắn topic tự động.</span>');
      return;
    }
    const parts = [];
    if (_state.hasUncategorized) {
      parts.push(
        `<span class="chip chip-uncategorized"
                data-action="toggle-topic"
                data-topic="${UNCATEGORIZED}"
                title="Vocab chưa được gán topic (thường là từ thêm thủ công)"
                style="border-style:dashed;">📂 Chưa phân loại</span>`,
      );
    }
    parts.push(
      ..._state.topics.map(t =>
        `<span class="chip" data-action="toggle-topic" data-topic="${esc(t)}">${esc(t)}</span>`),
    );
    setFcTopicsHtml(parts.join(''));
  }

  function closeModal() {
    $('[data-fc-modal]').classList.remove('visible');
  }

  function toggleCategoryChip(chipEl) {
    const cat = chipEl.getAttribute('data-cat');
    if (_state.selectedCats.has(cat)) {
      _state.selectedCats.delete(cat);
      chipEl.classList.remove('active');
    } else {
      _state.selectedCats.add(cat);
      chipEl.classList.add('active');
    }
    onFilterChanged();
  }

  function toggleTopicChip(chipEl) {
    const t = chipEl.getAttribute('data-topic');
    if (_state.selectedTopics.has(t)) {
      _state.selectedTopics.delete(t);
      chipEl.classList.remove('active');
    } else {
      _state.selectedTopics.add(t);
      chipEl.classList.add('active');
    }
    onFilterChanged();
  }

  function buildFilterConfig() {
    const cfg = {};
    if (_state.selectedTopics.size) cfg.topics = Array.from(_state.selectedTopics);
    if (_state.selectedCats.size)   cfg.categories = Array.from(_state.selectedCats);
    const search = $('#m-search').value.trim();
    if (search) cfg.search = search;
    const after = $('#m-after').value.trim();
    if (after) cfg.added_after = after;
    return cfg;
  }

  function updateSaveEnabled() {
    const name = $('#m-name').value.trim();
    $('[data-fc-save]').disabled = !(name.length >= 3 && name.length <= 50);
  }

  function onFilterChanged() {
    updateSaveEnabled();
    clearTimeout(_state.previewTimer);
    _state.previewTimer = setTimeout(refreshPreview, 250);
  }

  async function refreshPreview() {
    const cfg = buildFilterConfig();
    setFcPreviewHtml('<span class="text-xs text-slate-500">Đang đếm…</span>');
    try {
      const res = await fetch(BASE + '/api/flashcards/stacks/preview', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ filter_config: cfg }),
        signal: requests.signal,
      });
      if (disposed) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (disposed) return;
        setFcPreviewHtml(
          `<span class="text-xs fc-preview-error">${esc(err.detail || 'Bộ lọc không hợp lệ')}</span>`);
        return;
      }
      const body = await res.json();
      if (disposed) return;
      const count = Number(body.card_count || 0);
      const words = Array.isArray(body.preview_headwords) ? body.preview_headwords : [];
      if (count === 0) {
        setFcPreviewHtml('<span class="text-xs text-slate-500">Không có thẻ nào khớp bộ lọc.</span>');
      } else {
        setFcPreviewHtml(
          `<span class="preview-count">${count} thẻ</span> sẽ được thêm vào nhóm.` +
          (words.length ? `<div class="preview-words">${esc(words.slice(0, 10).join(', '))}…</div>` : ''));
      }
      const name = $('#m-name').value.trim();
      $('[data-fc-save]').disabled = !(name.length >= 3 && name.length <= 50 && count > 0);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      console.error('[flashcards] preview', err);
      setFcPreviewHtml(
        '<span class="text-xs fc-preview-error">Không thể xem trước. Thử lại sau.</span>');
    }
  }

  async function saveStack() {
    const name = $('#m-name').value.trim();
    const cfg = buildFilterConfig();
    $('[data-fc-save]').disabled = true;
    try {
      const res = await fetch(BASE + '/api/flashcards/stacks', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: 'manual', filter_config: cfg }),
        signal: requests.signal,
      });
      if (disposed) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (disposed) return;
        toast(err.detail || 'Không tạo được nhóm.', 'error');
        $('[data-fc-save]').disabled = false;
        return;
      }
      const stack = await res.json();
      if (disposed) return;
      closeModal();
      toast(`Đã tạo "${stack.name}" với ${stack.card_count} thẻ.`, 'success');
      if (stack.card_count > 0 && stack.id) {
        navigateToStudy(stack.id);
        return;
      }
      renderStacks();
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      console.error('[flashcards] save', err);
      toast('Không tạo được nhóm.', 'error');
      $('[data-fc-save]').disabled = false;
    }
  }

  // ── Event delegation ────────────────────────────────────────────
  function handleClick(e) {
    // delete-btn must intercept BEFORE its parent stack-card click bubbles.
    const deleteBtn = e.target.closest('[data-action="delete-stack"]');
    if (deleteBtn && container.contains(deleteBtn)) {
      e.stopPropagation();
      deleteStack(deleteBtn.dataset.stackId);
      return;
    }
    const btn = e.target.closest('[data-action]');
    if (!btn || !container.contains(btn)) return;
    const action = btn.dataset.action;
    switch (action) {
      case 'back-to-dashboard': return backToDashboard();
      case 'open-stack-modal':  return openModal();
      case 'close-stack-modal': return closeModal();
      case 'save-stack':        return saveStack();
      case 'open-stack':        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); return openStack(btn);
      case 'toggle-topic':      return toggleTopicChip(btn);
      case 'toggle-category':   return toggleCategoryChip(btn);
      default: return;
    }
  }

  // Sprint 9.2 — back-link returns the user to the parent Vocabulary
  // dashboard. Embedded: clear hash, let vocab-landing.js handle the
  // hashchange. Standalone: hard-navigate to the canonical Next hub.
  function backToDashboard() {
    if (embedded) {
      if (window.location.hash) {
        history.pushState(null, '', window.location.pathname);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      }
    } else {
      window.location.href = '/vocabulary/hub';
    }
  }

  function handleInput(e) {
    const t = e.target;
    if (!container.contains(t)) return;
    if (t.id === 'm-name') updateSaveEnabled();
    else if (t.id === 'm-search') onFilterChanged();
  }

  function handleChange(e) {
    const t = e.target;
    if (!container.contains(t)) return;
    if (t.id === 'm-after') onFilterChanged();
  }

  container.addEventListener('click', handleClick);
  container.addEventListener('input', handleInput);
  container.addEventListener('change', handleChange);

  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }

  init();

  // ── unmount lifecycle ──────────────────────────────────────────
  function unmount() {
    disposed = true;
    requests.abort();
    container.removeEventListener('click', handleClick);
    container.removeEventListener('input', handleInput);
    container.removeEventListener('change', handleChange);
    clearTimeout(_state.previewTimer);
    clearTimeout(_toastTimer);
    container.innerHTML = '';
    guard.clearHandle();
  }

  const handle = { unmount };
  guard.setHandle(handle);
  return handle;
}
