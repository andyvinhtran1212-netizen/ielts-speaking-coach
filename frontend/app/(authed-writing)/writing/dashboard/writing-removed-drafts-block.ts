// Item 1011: the old prompt bank's block for drafts whose prompt was removed.
import {
  REMOVED_DRAFTS_HINT, REMOVED_DRAFTS_TITLE, REMOVED_DRAFT_ERROR, REMOVED_DRAFT_LOADING,
  copyDraftText, readRemovedDraft, type RemovedDraft,
} from '@/lib/writing-removed-drafts';

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className = '', text = ''): HTMLElementTagNameMap[Tag] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function actionButton(label: string, onClick: () => void): HTMLButtonElement {
  const button = element('button', 'wd-notice-action', label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function draftRow(draft: RemovedDraft): HTMLDetailsElement {
  const row = element('details', 'wd-sp-outline mt-3');
  const summary = element('summary', 'wd-sp-outline__summary');
  summary.appendChild(element('span', 'wd-sp-outline__title', draft.label));
  const body = element('div', 'wd-retained-draft');
  row.append(summary, body);

  let requested = false;
  const load = async () => {
    requested = true;
    const loading = element('p', '', REMOVED_DRAFT_LOADING);
    loading.setAttribute('role', 'status');
    body.replaceChildren(loading);
    let text: string;
    try {
      text = await readRemovedDraft(draft.sessionId, new AbortController().signal);
    } catch {
      const failed = element('p', '', REMOVED_DRAFT_ERROR);
      failed.setAttribute('role', 'alert');
      // The button leaves with the message: keep the keyboard on the row.
      body.replaceChildren(failed, actionButton('Thử lại', () => { summary.focus(); void load(); }));
      return;
    }
    const area = element('textarea');
    area.readOnly = true;
    area.rows = 6;
    area.value = text;
    area.setAttribute('aria-label', `Bản nháp ${draft.label}`);
    const status = element('span');
    status.setAttribute('role', 'status');
    const actions = element('div', 'wd-notice-actions');
    actions.append(
      actionButton('Sao chép', () => { void copyDraftText(text, area).then((line) => { status.textContent = line; }); }),
      status,
    );
    body.replaceChildren(area, actions);
  };
  row.addEventListener('toggle', () => { if (row.open && !requested) void load(); });
  return row;
}

/**
 * Filters and turn counts redraw the bank often. The same drafts keep their block,
 * so an open one stays open. A reply that comes after the block is gone writes
 * into detached nodes only.
 */
export function renderRemovedDrafts(host: HTMLElement | null, drafts: readonly RemovedDraft[]): void {
  if (!host) return;
  const key = JSON.stringify(drafts);
  const shown = host.firstElementChild as HTMLElement | null;
  if (drafts.length ? shown?.dataset.drafts === key : !shown) return;
  if (!drafts.length) { host.replaceChildren(); return; }
  const block = element('section', 'wd-submit-notice is-warning');
  block.dataset.drafts = key;
  const title = element('h3', 'mb-2 text-base font-semibold', REMOVED_DRAFTS_TITLE);
  title.id = 'removed-drafts-title';
  block.setAttribute('aria-labelledby', title.id);
  block.append(title, element('p', '', REMOVED_DRAFTS_HINT), ...drafts.map(draftRow));
  host.replaceChildren(block);
}
