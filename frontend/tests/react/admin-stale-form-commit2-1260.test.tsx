// @vitest-environment jsdom
// Mục 1260 · D-1652 — Commit 2 behavioral tests (TESTPOLICY-0057: real model &
// component checks, zero source-reading regexes).
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import {
  diffWritingTipPayload,
  pendingTipOperation,
  tipOperationMatches,
} from '@/lib/admin-writing-tips-model.mjs';

let mockSearch = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1260', email: 'admin@example.invalid', role: 'admin' }),
}));

vi.mock('dompurify', () => ({
  default: { sanitize: (s: string) => s },
}));

vi.mock('marked', () => ({
  marked: { parse: (s: string) => s },
}));

describe('1260 Commit 2 — Writing tip diff & partial reconciliation', () => {
  it('diffWritingTipPayload returns only changed wire keys and camelCase field names', () => {
    const before = {
      title: 'Old Title', slug: 'old-title', body_markdown: 'Body v1',
      task_type: 'task_2', category: 'Essay', published: true, display_order: 1,
    };
    const after = { ...before, title: 'New Title', category: null };
    expect(diffWritingTipPayload(before, after)).toEqual({
      patch: { title: 'New Title', category: null },
      changedFields: ['title', 'category'],
    });
  });

  it('tipOperationMatches checks only changedFields so concurrent display_order change does not lock', () => {
    const op = pendingTipOperation({
      account: 'admin-1260',
      action: 'update',
      id: 'tip-1',
      changedFields: ['title'],
      expected: {
        slug: 'old-title', title: 'New Title', published: true, bodyMarkdown: 'Body v1',
        taskType: 'task_2', contentType: 'tip', category: 'Essay', displayOrder: 1, typeData: {},
      },
      startedAt: '2026-12-28T00:00:00Z',
    }, 'admin-1260');
    expect(op).not.toBeNull();
    const serverTipAfterConcurrentOrderEdit = {
      id: 'tip-1', slug: 'old-title', title: 'New Title', published: true, bodyMarkdown: 'Body v1',
      taskType: 'task_2', contentType: 'tip', category: 'Essay', displayOrder: 99, typeData: {},
    };
    expect(tipOperationMatches(op, serverTipAfterConcurrentOrderEdit)).toBe(true);
    // Still fails if the edited field itself did not land!
    expect(tipOperationMatches(op, { ...serverTipAfterConcurrentOrderEdit, title: 'Stale Title' })).toBe(false);
  });
});

describe('1260 Commit 2 — Speaking / Vocab / Prompts changed-only PATCH via UI', () => {
  const patches: Array<{ path: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    mockSearch = '';
    patches.length = 0;
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('Speaking topic edit sends only category:"" when cleared and skips PATCH on no-op', async () => {
    const topic = { id: 'tp-1', title: 'Work', part: 1, category: 'Life', is_active: true, question_count: 0, audio_ready_count: 0 };
    const state = { ...topic };
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === '/admin/topics') return [state];
        return [];
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        Object.assign(state, body);
        return state;
      }),
      post: vi.fn(),
      delete: vi.fn(),
    };

    const { AdminSpeakingTopics } = await import('@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/admin-speaking-topics');
    render(React.createElement(AdminSpeakingTopics));
    await screen.findByText('Work');

    // Open edit dialog and save with zero changes -> no PATCH
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    fireEvent.click(screen.getByRole('button', { name: /Lưu/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches).toHaveLength(0);

    // Clear category -> sends ONLY { category: "" } (not null, not title/part)
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    const catInput = screen.getByDisplayValue('Life');
    fireEvent.change(catInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Lưu/ }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ path: '/admin/topics/tp-1', body: { category: '' } });
  });

  it('Vocab D1 edit sends only hint:"" when cleared (never null, never other fields)', async () => {
    const id = '00000000-0000-4000-8000-000000000301';
    const current = {
      id,
      user_id: '00000000-0000-4000-8000-000000000101',
      vocabulary_id: '00000000-0000-4000-8000-000000000201',
      context_sentence: 'She must adapt quickly.',
      target_answer: 'adapt',
      acceptable_variants: ['adapt'],
      hint: 'adjust',
      source_evidence_substring: 'adapt',
      generated_by: 'fallback_evidence',
      generated_at: '2026-12-08T00:00:00Z',
      is_active: true,
      attempt_count: 1,
      last_used_at: '2026-12-08T01:00:00Z',
      created_at: '2026-12-08T00:00:00Z',
      headword: 'adapt',
    };
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async () => ({ items: [current], total: 1, offset: 0, limit: 50 })),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        Object.assign(current, body);
        return { ok: true, id, updated_fields: Object.keys(body) };
      }),
      delete: vi.fn(),
    };

    const { AdminVocabD1Curation } = await import('@/app/(authed-admin)/(vocab)/admin/vocab/d1-curation/admin-vocab-d1-curation');
    render(React.createElement(AdminVocabD1Curation));
    await screen.findByText('She must adapt quickly.');
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    const hintInput = screen.getByDisplayValue('adjust');
    fireEvent.change(hintInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /Lưu/ }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ path: `/admin/vocab/d1-questions/${id}`, body: { hint: '' } });
  });

  it('Speaking question: concurrent edit to question_type (A) survives saving order_num (B)', async () => {
    mockSearch = 'part=1&topic=tp-q';
    const topic = { id: 'tp-q', title: 'Travel', part: 1, category: 'Life', is_active: true, question_count: 1, audio_ready_count: 1 };
    const question: Record<string, unknown> = {
      id: 'q-1', topic_id: 'tp-q', part: 1, question_text: 'Do you like traveling?',
      question_type: 'opinion', order_num: 1, audio_ready: true,
      cue_card_bullets: [], cue_card_reflection: null,
    };
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === '/admin/topics') return [topic];
        if (url === '/admin/topics/tp-q/questions') return [question];
        return [];
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        // Simulate another admin changing field A (question_type) before this PATCH lands.
        question.question_type = 'compare';
        Object.assign(question, body);
        return { ...question };
      }),
      post: vi.fn(),
      delete: vi.fn(),
    };

    const { AdminSpeakingTopics } = await import('@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/admin-speaking-topics');
    render(React.createElement(AdminSpeakingTopics));
    await screen.findByText('Do you like traveling?');

    const editButtons = screen.getAllByRole('button', { name: 'Sửa' });
    fireEvent.click(editButtons[editButtons.length - 1]);
    fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /Lưu/ }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ path: '/admin/topics/tp-q/questions/q-1', body: { order_num: 2 } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(question.question_type).toBe('compare');
    expect(question.order_num).toBe(2);
    expect(question.audio_ready).toBe(true);
  });

  it('Vocab card: concurrent edit to example (A) survives saving gloss_vi (B)', async () => {
    const wordId = '00000000-0000-4000-8000-000000000401';
    const word: Record<string, unknown> = {
      id: wordId, slug: 'mitigate', headword: 'mitigate', category: 'environment',
      level: 'C1', part_of_speech: 'verb', pronunciation: '/ˈmɪt.ɪ.ɡeɪt/', syllables: 'mit-i-gate',
      definition_en: 'make less severe', definition_vi: 'làm giảm nhẹ', gloss_vi: 'giảm bớt',
      example: 'Original example.', register: 'formal', common_error: null, memory_hook: null,
      source: null, group: null, body_html: null, synonyms: ['reduce'], antonyms: [],
      collocations: [], related_words: [], word_family: [],
      audio_headword: null, audio_example: null, audio_status: 'pending', updated_at: '2026-12-28T00:00:00Z',
    };
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url.startsWith('/admin/content-topics')) return [];
        if (url === `/admin/vocabulary/${wordId}`) return { ...word };
        if (url.startsWith('/admin/vocabulary?')) return { words: [{ ...word }], total: 1, limit: 50, offset: 0 };
        return [];
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        // Simulate another admin changing field A (example) before this PATCH lands.
        word.example = 'Updated example from elsewhere.';
        Object.assign(word, body);
        return { ...word };
      }),
      upload: vi.fn(),
      post: vi.fn(),
      delete: vi.fn(),
    };

    const { AdminVocabContent } = await import('@/app/(authed-admin)/(vocab)/admin/vocab/content/admin-vocab-content');
    render(React.createElement(AdminVocabContent));
    await screen.findByText('mitigate');

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    await screen.findByDisplayValue('giảm bớt');
    fireEvent.change(screen.getByDisplayValue('giảm bớt'), { target: { value: 'làm dịu bớt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ path: `/admin/vocabulary/${wordId}`, body: { gloss_vi: 'làm dịu bớt' } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(word.example).toBe('Updated example from elsewhere.');
    expect(word.gloss_vi).toBe('làm dịu bớt');
  });

  it('Vocab topic: concurrent edit to description (A) survives saving title_vi (B)', async () => {
    const topicId = '00000000-0000-4000-8000-000000000501';
    const topic: Record<string, unknown> = {
      id: topicId, slug: 'environment', title: 'Environment', skill_area: 'vocab',
      title_vi: 'Môi trường', description: 'Old desc', order: 1, is_published: true,
    };
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === `/admin/content-topics/${topicId}/bundle?skill_area=vocab` || url.startsWith(`/admin/content-topics/${topicId}`)) {
          return { topic: { ...topic }, counts: { vocab_cards: 0, quiz_banks: 0 }, vocab_cards: [], quiz_banks: [] };
        }
        if (url.startsWith('/admin/content-topics')) return [{ ...topic }];
        return [];
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        // Simulate another admin changing field A (description) before this PATCH lands.
        topic.description = 'New desc from other tab.';
        Object.assign(topic, body);
        return { ...topic };
      }),
      post: vi.fn(),
      delete: vi.fn(),
    };

    const { AdminVocabTopics } = await import('@/app/(authed-admin)/(vocab)/admin/vocab/topics/admin-vocab-topics');
    render(React.createElement(AdminVocabTopics));
    await screen.findByDisplayValue('Môi trường');

    fireEvent.change(screen.getByDisplayValue('Môi trường'), { target: { value: 'Môi trường & Khí hậu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ path: `/admin/content-topics/${topicId}`, body: { title_vi: 'Môi trường & Khí hậu' } });
    await waitFor(() => expect(screen.getByDisplayValue('New desc from other tab.')).toBeTruthy());
    expect(topic.description).toBe('New desc from other tab.');
    expect(topic.title_vi).toBe('Môi trường & Khí hậu');
  });
});
