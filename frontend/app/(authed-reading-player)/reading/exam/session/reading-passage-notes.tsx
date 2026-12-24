'use client';

// READING-ROOM-NOTE-1 (EXAMREAD-0067 FR-018): notes on the passage of the Reading exam room.
// Everything drawn here is a sibling of the passage, never inside it, so the character offsets
// that highlights and notes are stored with do not move. The passage gives up a strip on its
// right: 44px for the numbers, or a margin for the notes themselves when the column is wide.
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from 'react';

import { offsetsToRanges, scopeTextLength, type HighlightSpan } from '@/lib/reading-highlight-model.mjs';
import { READING_NOTE_MAX_LENGTH, putNote, readNotesStore, writeNotesStore, type ReadingNote, type ReadingNotesStore } from '@/lib/reading-notes-model.mjs';
import styles from './reading-passage-notes.module.css';

/** Column width from which the notes sit in the margin instead of behind a number. */
const MARGIN_FROM_PX = 680;
const NUMBER_PX = 44;
const GAP_PX = 8;
const HIGHLIGHT_NAME = 'reading-note';

/** Notes of the attempt on screen. They follow its life: a finished attempt has none and takes none. */
export function useReadingNotes({ owner, persist, finished, active, storage }: {
  owner: string | null;
  /** Admin preview keeps them in memory only. */
  persist: boolean;
  finished: boolean;
  active: boolean;
  storage: () => Storage | null;
}) {
  const [state, setState] = useState<{ owner: string | null; scopes: ReadingNotesStore }>({ owner: null, scopes: {} });
  const stateRef = useRef(state);
  const live = useRef({ owner, finished });
  live.current = { owner, finished };
  const put = useCallback((next: typeof state) => { stateRef.current = next; setState(next); }, []);

  useEffect(() => {
    if (finished) { if (stateRef.current.owner !== null) put({ owner: null, scopes: {} }); return; }
    if (!active || !owner || stateRef.current.owner === owner) return;
    put({ owner, scopes: persist ? readNotesStore(storage(), owner) : {} });
  }, [active, finished, owner, persist, put, storage]);

  const change = useCallback((scopeKey: string, edit: (notes: ReadingNote[]) => ReadingNote[]) => {
    // A note typed for an attempt that has since ended or been replaced is dropped, not written back.
    if (!owner || live.current.owner !== owner || live.current.finished || stateRef.current.owner !== owner) return;
    const scopes = { ...stateRef.current.scopes, [scopeKey]: edit(stateRef.current.scopes[scopeKey] ?? []) };
    put({ owner, scopes });
    if (persist) writeNotesStore(storage(), owner, scopes);
  }, [owner, persist, put, storage]);

  return { scopes: state.owner === owner ? state.scopes : {}, change };
}

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };
function highlightApi() {
  const registry = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return registry && Highlight ? { registry, Highlight } : null;
}

type Place = { x: number; top: number; bottom: number };
/** `before`: the words Cancel goes back to; null for a new note, which Cancel leaves out. */
type Editor = { id: string | null; before: string | null; start: number; end: number; len: number; text: string; top: number };

export interface ReadingPassageNotesHandle { begin(span: HighlightSpan): void }

let noteSeq = 0;
const newNoteId = () => { noteSeq += 1; return `n${Date.now().toString(36)}-${noteSeq}`; };

export function ReadingPassageNotes({ ref, scopeRef, ready, palette, notes, readOnly, onChange, children }: {
  ref?: Ref<ReadingPassageNotesHandle>;
  /** The element the character offsets are counted in; it is inside `children`. */
  scopeRef: RefObject<HTMLElement | null>;
  /** The passage text is on screen; before that no note has a place. */
  ready: boolean;
  palette: string;
  notes: ReadingNote[];
  /** Time up, or this tab may not write: the notes stay readable. */
  readOnly: boolean;
  onChange(edit: (notes: ReadingNote[]) => ReadingNote[]): void;
  children: ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const noteRefs = useRef(new Map<string, HTMLElement>());
  const [wide, setWide] = useState(false);
  const [tick, setTick] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [places, setPlaces] = useState<Record<string, Place>>({});
  const [tops, setTops] = useState<Record<string, number>>({});
  const [openId, setOpenId] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const focusNext = useRef<string | null>(null);

  const placed = ready && length !== null ? notes.filter((note) => note.len === length) : [];
  const lost = ready && length !== null ? notes.filter((note) => note.len !== length) : [];

  const placeOf = useCallback((span: HighlightSpan): Place | null => {
    const wrap = wrapRef.current;
    const range = scopeRef.current ? offsetsToRanges(scopeRef.current, span.start, span.end).at(-1) : undefined;
    if (!wrap || !range) return null;
    const rect = Array.from(range.getClientRects?.() ?? []).at(-1);
    const base = wrap.getBoundingClientRect();
    return rect ? { x: rect.right - base.left, top: rect.top - base.top, bottom: rect.bottom - base.top } : { x: 0, top: 0, bottom: 0 };
  }, [scopeRef]);

  // The text reflows with the separator, the text size, the fonts and the tab it is shown in.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => { setWide(wrap.clientWidth >= MARGIN_FROM_PX); setTick((n) => n + 1); });
    observer.observe(wrap);
    if (scopeRef.current) observer.observe(scopeRef.current);
    return () => observer.disconnect();
  }, [scopeRef]);

  useLayoutEffect(() => {
    setLength(ready && scopeRef.current ? scopeTextLength(scopeRef.current) : null);
  }, [ready, scopeRef, notes]);

  const editorSpan = editor?.id === null ? editor : null;
  useLayoutEffect(() => {
    const nextPlaces: Record<string, Place> = {};
    const nextTops: Record<string, number> = {};
    let free = 0;
    for (const note of placed) {
      const place = placeOf(note);
      if (!place) continue;
      nextPlaces[note.id] = place;
      const wanted = wide ? place.top : (place.top + place.bottom - NUMBER_PX) / 2;
      const top = Math.max(wanted, free);
      nextTops[note.id] = top;
      free = top + (wide ? (noteRefs.current.get(note.id)?.offsetHeight ?? 0) + GAP_PX : NUMBER_PX);
    }
    setPlaces(nextPlaces);
    setTops(nextTops);
    setEditor((now) => {
      const place = now && placeOf(now);
      return now && place && place.bottom + GAP_PX !== now.top ? { ...now, top: place.bottom + GAP_PX } : now;
    });
    const api = highlightApi();
    if (!api) return;
    const root = scopeRef.current;
    const ranges = root ? [...placed, ...(editorSpan ? [editorSpan] : [])].flatMap((span) => offsetsToRanges(root, span.start, span.end)) : [];
    if (ranges.length) api.registry.set(HIGHLIGHT_NAME, new api.Highlight(...ranges));
    else api.registry.delete(HIGHLIGHT_NAME);
    // `placed` is made from notes, ready and length on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes, ready, length, wide, tick, editorSpan?.start, editorSpan?.end, placeOf, scopeRef]);
  useEffect(() => () => { highlightApi()?.registry.delete(HIGHLIGHT_NAME); }, []);

  // ---- the box where a note is typed -------------------------------------
  const editorNow = useRef(editor);
  editorNow.current = editor;
  const onChangeNow = useRef(onChange);
  onChangeNow.current = onChange;

  /** Keeps what was typed. An emptied note keeps its old words: only Delete removes a note. */
  const keep = useCallback((): string | null => {
    const now = editorNow.current;
    const text = now?.text.trim();
    if (!now || !text) return null;
    const id = now.id ?? newNoteId();
    onChangeNow.current((list) => putNote(list, { id, start: now.start, end: now.end, len: now.len, text }));
    return id;
  }, []);
  const closeEditor = () => { editorNow.current = null; setEditor(null); };

  // The passage or the layout changes under an open box: what was typed is kept.
  useEffect(() => () => { keep(); }, [keep]);
  // A reload, a closed tab or a phone that drops the page in the background runs no cleanup.
  // The box may still be open afterwards, so a new note takes its id now and is not saved twice.
  useEffect(() => {
    const hold = () => {
      const id = keep();
      const now = editorNow.current;
      if (!id || !now || now.id === id) return;
      editorNow.current = { ...now, id };
      setEditor((open) => open && { ...open, id });
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') hold(); };
    window.addEventListener('pagehide', hold);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', hold);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [keep]);
  // Time up, or another tab took over.
  useEffect(() => {
    if (!readOnly || !editorNow.current) return;
    keep();
    editorNow.current = null;
    setEditor(null);
  }, [keep, readOnly]);

  useImperativeHandle(ref, () => ({
    begin(span) {
      const root = scopeRef.current;
      if (readOnly || !root) return;
      keep();
      setOpenId(null);
      setEditor({ id: null, before: null, start: span.start, end: span.end, len: scopeTextLength(root), text: '', top: (placeOf(span)?.bottom ?? 0) + GAP_PX });
    },
  }), [keep, placeOf, readOnly, scopeRef]);

  const editorKey = editor ? `${editor.before === null ? null : editor.id}:${editor.start}:${editor.end}` : null;
  useEffect(() => {
    if (!editorKey) return;
    const field = editorRef.current?.querySelector('textarea');
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
    editorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [editorKey]);
  useEffect(() => {
    if (openId) noteRefs.current.get(openId)?.scrollIntoView?.({ block: 'nearest' });
  }, [openId]);

  /** Puts the keyboard back on the note's number or its Edit button; without one, on the column. */
  useEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    const target = wrapRef.current?.querySelector<HTMLElement>(`[data-note-focus="${id}"]`);
    if (!target && id && notes.some((note) => note.id === id) && !tops[id]) return; // not drawn yet
    focusNext.current = null;
    (target ?? wrapRef.current?.closest<HTMLElement>('[tabindex="0"]'))?.focus({ preventScroll: true });
  });

  const save = () => { const id = keep(); focusNext.current = id ?? ''; closeEditor(); setOpenId(null); };
  const cancel = () => {
    const { id = null, before = null } = editor ?? {};
    // The page may have been hidden meanwhile and the words kept: put back what was there.
    if (id) onChange((list) => (before === null ? list.filter((note) => note.id !== id) : list.map((note) => (note.id === id ? { ...note, text: before } : note))));
    focusNext.current = before === null ? '' : id ?? '';
    closeEditor();
    setOpenId(null);
  };
  const edit = (note: ReadingNote) => {
    keep();
    setOpenId(null);
    setEditor({ id: note.id, before: note.text, start: note.start, end: note.end, len: note.len, text: note.text, top: note.len === length ? (placeOf(note)?.bottom ?? 0) + GAP_PX : 0 });
  };
  const remove = (note: ReadingNote) => {
    // In the margin the buttons stay beside a note while its box is open: the box must not write it back.
    if (editorNow.current?.id === note.id) closeEditor();
    focusNext.current = '';
    setOpenId(null);
    onChange((list) => list.filter((item) => item.id !== note.id));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    if (editor) {
      // Escape never throws away words: it closes the box only when nothing was changed.
      if (editor.text.trim() === (editor.before ?? '')) cancel();
      return;
    }
    if (openId) { focusNext.current = openId; setOpenId(null); }
  };

  const actions = (note: ReadingNote, focusHere: boolean) => (readOnly ? null : (
    <div className={styles.actions}>
      <button type="button" aria-label={`Edit note: ${note.text.slice(0, 40)}`} data-note-focus={focusHere ? note.id : undefined} onClick={() => edit(note)}>Edit</button>
      <button type="button" aria-label={`Delete note: ${note.text.slice(0, 40)}`} onClick={() => remove(note)}>Delete</button>
    </div>
  ));
  const noteRef = (id: string) => (el: HTMLElement | null) => { if (el) noteRefs.current.set(id, el); else noteRefs.current.delete(id); };
  const editorBox = editor && !readOnly ? (
    <div ref={editorRef} className={styles.editor} style={editor.len === length ? { top: editor.top } : undefined} data-flow={editor.len === length ? undefined : ''} lang="en">
      <label><span>Your note</span>
        <textarea rows={3} maxLength={READING_NOTE_MAX_LENGTH} value={editor.text} onChange={(event) => setEditor({ ...editor, text: event.target.value })} />
      </label>
      <div className={styles.actions}>
        <button type="button" disabled={!editor.text.trim()} onClick={save}>Save note</button>
        <button type="button" onClick={cancel}>Cancel</button>
        <small>{editor.text.length}/{READING_NOTE_MAX_LENGTH}</small>
      </div>
    </div>
  ) : null;

  return (
    <div ref={wrapRef} className={styles.wrap} data-notes={placed.length ? (wide ? 'margin' : 'numbers') : undefined} onKeyDown={onKeyDown}>
      {children}
      {placed.map((note, index) => places[note.id] ? (
        <span key={note.id} aria-hidden="true" className={styles.mark} data-palette={palette} style={{ left: places[note.id].x, top: places[note.id].top }}>{index + 1}</span>
      ) : null)}
      {placed.length ? (
        <aside aria-label="Notes" lang="en">
          {placed.map((note, index) => wide ? (
            <div key={note.id} ref={noteRef(note.id)} className={styles.margin} style={{ top: tops[note.id] ?? 0 }} data-note={index + 1} data-note-focus={readOnly ? note.id : undefined} tabIndex={readOnly ? -1 : undefined}>
              <p className={styles.text}><b>{index + 1}</b> {note.text}</p>
              {actions(note, true)}
            </div>
          ) : (
            <div key={note.id}>
              {/* Not a <button>: the frame disables every form control when time is up, and a note must still open. */}
              <span
                role="button"
                tabIndex={0}
                className={styles.number}
                style={{ top: tops[note.id] ?? 0 }}
                data-note-focus={note.id}
                aria-expanded={openId === note.id}
                aria-label={`Note ${index + 1}`}
                onClick={() => setOpenId(openId === note.id ? null : note.id)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  setOpenId(openId === note.id ? null : note.id);
                }}
              ><b>{index + 1}</b></span>
              {openId === note.id && !editor ? (
                <div ref={noteRef(note.id)} className={styles.open} style={{ top: Math.max(places[note.id]?.bottom ?? 0, (tops[note.id] ?? 0) + NUMBER_PX) + GAP_PX / 2 }}>
                  <p className={styles.text}>{note.text}</p>
                  {actions(note, false)}
                </div>
              ) : null}
            </div>
          ))}
        </aside>
      ) : null}
      {editorBox}
      {lost.length ? (
        <aside aria-label="Notes from an earlier version of this passage" lang="en" className={styles.lost}>
          <p><strong>Your notes from an earlier version of this passage</strong></p>
          {lost.map((note) => editor?.id === note.id ? null : (
            <div key={note.id}><p className={styles.text}>{note.text}</p>{actions(note, true)}</div>
          ))}
        </aside>
      ) : null}
    </div>
  );
}
