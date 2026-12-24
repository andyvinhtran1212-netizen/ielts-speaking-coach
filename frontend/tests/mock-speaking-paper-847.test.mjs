// Mục 847 (D-1075) PR 1 — mockSpeakingTopic, speakingResume normalization, and
// stale tab ielts_ft_p2topic ignored for mock sitting Part 2.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mockSpeakingTopic,
  normalizeMockExamState,
} from '../lib/mock-exam-model.mjs';
import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { SpeakingFullTestController } from '../public/js/speaking-full-test-controller.mjs';

const PRACTICE_JS = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'),
  'utf8',
);
const FUTURE = '2099-01-01T00:00:00.000Z';

describe('mock-exam-model speaking helpers (Mục 847)', () => {
  test('mockSpeakingTopic joins up to 3 Part 1 topics (strings or objects)', () => {
    assert.equal(
      mockSpeakingTopic({ exam: { speakingTopicSet: { part1: ['Work', { title: 'Travel' }, { topic: 'Food' }] } } }),
      'Work|||Travel|||Food',
    );
    assert.equal(mockSpeakingTopic({ exam: { speakingTopicSet: {} } }), 'General');
  });

  test('normalizeMockExamState preserves hasSpeaking and speakingResume', () => {
    const state = normalizeMockExamState({
      sitting: { id: 'sit-1', status: 'speaking_pending', assigned_skills: ['speaking'] },
      exam: { speaking_topic_set: {}, has_speaking: true, total_minutes: 150, reading_minutes: 60, writing_minutes: 60 },
      exam_mode: 'retake',
      assigned_skills: ['speaking'],
      active_section: 'not_started',
      speaking_resume: { has_in_progress: true, expired_restart: false, session_id: 's-p1' },
    });
    assert.equal(state.exam.hasSpeaking, true);
    assert.deepEqual(state.speakingResume, {
      hasInProgress: true,
      expiredRestart: false,
      sessionId: 's-p1',
    });
  });
});

describe('practice.js mock Part 2 ignores stale tab ielts_ft_p2topic (Mục 847)', () => {
  test('sends neutral General instead of leftover ielts_ft_p2topic for mock sitting', async () => {
    const dom = new JSDOM('', {
      url: 'https://example.test/practice/session?session_id=s1',
      runScripts: 'outside-only',
    });
    const win = dom.window;
    win.sessionStorage.setItem('ielts_ft_p2topic', 'Stale Practice Topic');
    const posts = [];
    const gets = [];
    win.fetch = async () => ({ ok: false });
    win.api = {
      get: async (url) => { gets.push(url); throw new Error(`unexpected GET ${url}`); },
      patch: async () => ({}),
      post: async (url, body) => {
        posts.push([url, body]);
        if (url === '/sessions') return { id: 's2', part: 2, mode: 'test_full', topic: 'Official Mock P2', status: 'in_progress' };
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/questions/generate')) return [{ id: 'p2-q1', part: 2, question_text: 'Cue card?' }];
        throw new Error(`unexpected POST ${url}`);
      },
    };
    const fullTest = new SpeakingFullTestController({
      storage: win.sessionStorage,
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: clearTimeout,
      submit: async () => ({ response_id: 'r' }),
      finalize: async () => ({ accepted: true }),
      getSession: async () => ({}),
    });
    win.PracticeFullTest = fullTest;
    const player = installPracticePlayerController(win);
    try {
      win.eval(PRACTICE_JS);
      const p1Qs = Array.from({ length: 9 }, (_, i) => ({ id: `p1-q${i + 1}`, part: 1, question_text: `Q${i + 1}?` }));
      await win.PracticeApp.init({
        source: 'next-native-bootstrap-v1',
        rendererAffinity: 'next',
        examRoomMode: false,
        sessionId: 's1',
        userId: 'u1',
        sessionData: {
          id: 's1',
          mode: 'test_full',
          part: 1,
          topic: 'Work|||Travel|||Food',
          sitting_id: 'sit-1',
          status: 'in_progress',
          responses: [],
          response_receipts: p1Qs.map((q) => ({ id: `r-${q.id}`, question_id: q.id })),
          results_sealed: true,
          full_test_parts: [{ id: 's1', part: 1, status: 'in_progress', resume_expires_at: FUTURE }],
        },
        questions: p1Qs,
        navigate: () => {},
      });
      for (let i = 0; i < 16; i += 1) await new Promise((r) => setImmediate(r));
      const createCall = posts.find(([url]) => url === '/sessions');
      assert.ok(createCall);
      assert.equal(createCall[1].topic, 'General');
      assert.notEqual(createCall[1].topic, 'Stale Practice Topic');
      assert.equal(gets.includes('/topics?part=2'), false);
    } finally {
      fullTest.destroy();
      player.cleanup();
      win.close();
    }
  });
});
