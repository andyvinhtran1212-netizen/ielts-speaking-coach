'use client';

// v2 of /vocabulary/flashcards: the learner's card stacks and the form that
// makes a new one. Cards themselves open in /vocabulary/flashcards/study.
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DateField } from '@/components/ui/date-fields';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { TextField } from '@/components/ui/text-field';
import { useAuth } from '@/lib/auth/auth-provider';
import { getCurrentUser } from '@/lib/auth-api';
import { getBrowserJson, postBrowserJsonAtWith } from '@/lib/browser-api';

import { ListError, ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { useListLoad } from '../practice-list/use-list-load';
import { VOCABULARY_PARENT, VocabSection } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Stack = { id: string; name: string; type: 'auto' | 'manual'; card_count: number | null; count_failed?: boolean };
type Stacks = { locked: true } | { locked: false; stacks: Stack[] };
type Filter = { topics?: string[]; categories?: string[]; search?: string; added_after?: string };
type Preview = { status: 'none' } | { status: 'loading' } | { status: 'error' } | { status: 'ready'; count: number; words: string[] };

/** The value the backend reads as "no topic". */
const UNCATEGORIZED = '__uncategorized__';
const NAME_MIN = 3;
const NAME_MAX = 50;
const PREVIEW_DELAY_MS = 250;
const CATEGORIES = [
  { value: 'used_well', label: 'Dùng tốt' },
  { value: 'upgrade_suggested', label: 'Có thể nâng cấp' },
  { value: 'manual', label: 'Thêm thủ công' },
];

const studyHref = (id: string) => `/vocabulary/flashcards/study?stack=${encodeURIComponent(id)}`;

async function readStacks(signal: AbortSignal): Promise<Stacks> {
  const me = await getCurrentUser(signal);
  if (!me) throw new Error('profile unavailable');
  if (me.flashcard_enabled !== true) return { locked: true };
  // The API contract leaves the stack bodies untyped; the page's own shapes stay.
  const payload = await getBrowserJson('/api/flashcards/stacks', undefined, signal) as { stacks?: Stack[] };
  return { locked: false, stacks: Array.isArray(payload?.stacks) ? payload.stacks : [] };
}

function isCountFailed(stack: Stack | undefined): boolean {
  return Boolean(!stack || stack.count_failed === true || stack.card_count === null || stack.card_count === undefined);
}

function StackList({ stacks, onDelete }: { stacks: Stack[]; onDelete?: (stack: Stack) => void }) {
  return (
    <ul className={styles.stacks}>
      {stacks.map((stack) => {
        const failed = isCountFailed(stack);
        const canOpen = failed || (stack.card_count ?? 0) > 0;
        const countLabel = failed
          ? 'Chưa đếm được'
          : (stack.card_count ? `${stack.card_count} thẻ` : 'Chưa có thẻ nào');
        return (
          <li key={stack.id} className={styles.stack}>
            <div>
              <h3 className={styles.pathTitle}>{stack.name}</h3>
              <p className={styles.note}>{countLabel}</p>
            </div>
            <p className={styles.stackActions}>
              {onDelete ? <Button className={styles.stackDelete} variant="text" aria-label={`Xoá nhóm ${stack.name}`} onClick={() => onDelete(stack)}>Xoá</Button> : null}
              {canOpen ? <Button variant="secondary" href={studyHref(stack.id)} aria-label={`Ôn thẻ: ${stack.name}`}>Ôn thẻ</Button> : null}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function PreviewLine({ preview }: { preview: Preview }) {
  if (preview.status === 'none') return <>Chọn điều kiện để xem có bao nhiêu thẻ.</>;
  if (preview.status === 'loading') return <>Đang đếm thẻ…</>;
  if (preview.status === 'error') return <>Chưa đếm được số thẻ. Bạn đổi điều kiện hoặc thử lại sau.</>;
  if (!preview.count) return <>Không có thẻ nào khớp điều kiện.</>;
  const more = preview.count > preview.words.length ? '…' : '';
  return (
    <>
      <strong>{preview.count} thẻ</strong> sẽ vào nhóm này
      {preview.words.length ? <>: <span lang="en">{preview.words.join(', ')}{more}</span></> : null}.
    </>
  );
}

function NewStackDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (stack: Stack) => void }) {
  const [name, setName] = useState('');
  const [topics, setTopics] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [after, setAfter] = useState('');
  const [known, setKnown] = useState<{ value: string; label: string }[] | 'unread' | null>(null);
  const [preview, setPreview] = useState<Preview>({ status: 'none' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    (getBrowserJson('/api/flashcards/vocab-topics', undefined, controller.signal) as Promise<{ topics?: string[] | null; has_uncategorized?: boolean | null }>)
      .then((payload) => {
        if (controller.signal.aborted) return;
        const options = [
          ...(payload?.has_uncategorized ? [{ value: UNCATEGORIZED, label: 'Chưa phân loại' }] : []),
          ...(Array.isArray(payload?.topics) ? payload.topics : []).map((topic) => ({ value: topic, label: topic })),
        ];
        // `null` = the server could not read it: an empty list is then not "no topics yet".
        const unread = !Array.isArray(payload?.topics) || payload.has_uncategorized == null;
        setKnown(!options.length && unread ? 'unread' : options);
      })
      .catch(() => { if (!controller.signal.aborted) setKnown('unread'); });
    return () => { alive.current = false; controller.abort(); };
  }, []);

  const filter: Filter = {
    ...(topics.length ? { topics } : {}),
    ...(categories.length ? { categories } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
    ...(after ? { added_after: after } : {}),
  };
  const filterKey = JSON.stringify(filter);
  const filtered = filterKey !== '{}';

  useEffect(() => {
    if (!filtered) { setPreview({ status: 'none' }); return undefined; }
    const controller = new AbortController();
    setPreview({ status: 'loading' });
    const timer = window.setTimeout(() => {
      (postBrowserJsonAtWith(
        '/api/flashcards/stacks/preview', '/api/flashcards/stacks/preview', { filter_config: JSON.parse(filterKey) }, { signal: controller.signal },
      ) as Promise<{ card_count?: number; preview_headwords?: string[] }>).then(
        (payload) => {
          if (controller.signal.aborted) return;
          setPreview({
            status: 'ready',
            count: Number(payload?.card_count || 0),
            words: Array.isArray(payload?.preview_headwords) ? payload.preview_headwords.slice(0, 10) : [],
          });
        },
        () => { if (!controller.signal.aborted) setPreview({ status: 'error' }); },
      );
    }, PREVIEW_DELAY_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [filterKey, filtered]);

  const trimmed = name.trim();
  const ready = trimmed.length >= NAME_MIN && trimmed.length <= NAME_MAX
    && (!filtered || (preview.status === 'ready' && preview.count > 0));

  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError('');
    try {
      const stack = await postBrowserJsonAtWith('/api/flashcards/stacks', '/api/flashcards/stacks', { name: trimmed, type: 'manual', filter_config: filter }) as Stack;
      if (!stack?.id) throw new Error('stack response has no id');
      if (alive.current) onCreated(stack);
    } catch (caught) {
      console.warn('[flashcards] create failed', caught);
      if (!alive.current) return;
      setError('Chưa tạo được nhóm. Những gì bạn điền vẫn còn; bạn thử lại nhé.');
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      size="md"
      title="Tạo nhóm thẻ"
      busy={saving}
      onClose={onClose}
      actions={(
        <>
          <Button variant="secondary" disabled={saving} onClick={onClose}>Huỷ</Button>
          <Button disabled={!ready || saving} onClick={() => void save()}>{saving ? 'Đang tạo…' : 'Tạo nhóm'}</Button>
        </>
      )}
    >
      <div className={styles.dialogForm}>
        <TextField
          label="Tên nhóm"
          value={name}
          maxLength={NAME_MAX}
          hint={`Từ ${NAME_MIN} đến ${NAME_MAX} ký tự.`}
          placeholder="Từ vựng công việc tháng 1"
          onChange={(value) => setName(value)}
        />
        {Array.isArray(known) && known.length ? (
          <ChoiceGroup mode="multiple" legend="Chủ đề" options={known} value={topics} onChange={setTopics} />
        ) : (
          <p className={styles.note}>
            {known === 'unread' ? 'Chưa đọc được chủ đề. Đóng rồi mở lại để thử lại; bạn vẫn lọc được theo các mục dưới.' : known ? 'Chưa có chủ đề nào. Chủ đề được gắn khi bạn luyện Speaking.' : 'Đang tải chủ đề…'}
          </p>
        )}
        <ChoiceGroup mode="multiple" legend="Phân loại" options={CATEGORIES} value={categories} onChange={setCategories} />
        <TextField label="Có chữ này trong từ hoặc nghĩa (không bắt buộc)" value={search} placeholder="implement" onChange={(value) => setSearch(value)} />
        <DateField label="Lưu từ ngày (không bắt buộc)" value={after} onChange={setAfter} />
        <p className={styles.text} role="status"><PreviewLine preview={preview} /></p>
        {error ? <Notice kind="error" live="alert">{error}</Notice> : null}
      </div>
    </Dialog>
  );
}

function Ready({ stacks, reload }: { stacks: Stack[]; reload: () => void }) {
  const [creating, setCreating] = useState(false);
  const [target, setTarget] = useState<Stack | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState('');
  const autos = stacks.filter((stack) => stack.type === 'auto');
  const manuals = stacks.filter((stack) => stack.type === 'manual');

  const allStack = autos.find((stack) => stack.id === 'auto:all_vocab');
  const anyCountFailed = stacks.some((stack) => isCountFailed(stack));
  // F-1 (mục 849 · D-1079): show empty state ONLY when card_count is literally 0,
  // never when null / count_failed.
  if (allStack && !isCountFailed(allStack) && allStack.card_count === 0) {
    return (
      <PageState
        kind="empty"
        title="Bạn chưa có thẻ nào"
        body="Thẻ lấy từ những từ bạn đã lưu. Bạn có thể học theo chủ đề trước."
        action={<Button href="/vocabulary/hub#vocab-topics">Học theo chủ đề</Button>}
      />
    );
  }

  const remove = async () => {
    if (!target || deleting) return;
    setDeleting(true);
    setFailed('');
    try {
      await window.api.delete(`/api/flashcards/stacks/${encodeURIComponent(target.id)}`);
      setTarget(null);
      reload();
    } catch (caught) {
      console.warn('[flashcards] delete failed', caught);
      setTarget(null);
      setFailed(`Chưa xoá được nhóm ${target.name}. Bạn thử lại nhé.`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className={styles.sections}>
      {failed ? <Notice kind="error" live="alert">{failed}</Notice> : null}
      {anyCountFailed ? (
        <Notice kind="warning" live="status">Chưa đọc được số này. Tải lại trang để thử lại.</Notice>
      ) : null}
      <VocabSection title="Nhóm có sẵn" note="Hệ thống tự xếp từ những từ bạn đã lưu.">
        <StackList stacks={autos} />
      </VocabSection>
      <VocabSection title="Nhóm của bạn" count={manuals.length ? `${manuals.length} nhóm` : undefined}>
        {manuals.length
          ? <StackList stacks={manuals} onDelete={setTarget} />
          : <p className={styles.text}>Bạn chưa tạo nhóm nào. Gom từ theo chủ đề hoặc ngày lưu để ôn riêng.</p>}
        <p className={styles.actions}><Button variant="secondary" onClick={() => setCreating(true)}>Tạo nhóm thẻ</Button></p>
      </VocabSection>
      {creating ? (
        <NewStackDialog
          onClose={() => setCreating(false)}
          onCreated={(stack) => {
            if (stack.card_count === null || stack.count_failed || stack.card_count > 0) { window.location.assign(studyHref(stack.id)); return; }
            setCreating(false);
            reload();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(target)}
        tone="warning"
        title={`Xoá nhóm ${target?.name ?? ''}?`}
        body="Từ và tiến độ ôn của các thẻ vẫn được giữ."
        confirmLabel="Xoá nhóm"
        cancelLabel="Giữ lại"
        busyLabel="Đang xoá…"
        busy={deleting}
        onConfirm={() => void remove()}
        onCancel={() => setTarget(null)}
      />
    </div>
  );
}

export function FlashcardStacksV2() {
  const { status, user } = useAuth();
  const { state, retry } = useListLoad(status === 'signed-in' && user?.id ? user.id : null, readStacks);

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  return (
    <PracticeListFrame
      title="Thẻ ghi nhớ"
      lede="Lật thẻ để ôn những từ bạn đã lưu, theo nhóm có sẵn hoặc nhóm bạn tự gom."
      parents={[VOCABULARY_PARENT]}
      path="/vocabulary/flashcards"
    >
      {state.status === 'loading' ? <ListLoading title="Đang tải các nhóm thẻ" /> : null}
      {state.status === 'error' ? <ListError title="Chưa tải được các nhóm thẻ." onRetry={retry} /> : null}
      {state.status === 'ready' && state.data.locked ? (
        <PageState
          kind="locked"
          label="Chưa mở"
          title="Thẻ ghi nhớ chưa mở cho tài khoản của bạn"
          action={<Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
        />
      ) : null}
      {state.status === 'ready' && !state.data.locked ? <Ready stacks={state.data.stacks} reload={retry} /> : null}
    </PracticeListFrame>
  );
}
