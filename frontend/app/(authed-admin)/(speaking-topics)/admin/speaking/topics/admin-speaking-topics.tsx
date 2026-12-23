'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog, AdminV2Field, AdminV2Header, AdminV2Page, AdminV2StatusBanner,
  Button, Notice, adminV2MessageOf,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { useDisclosureFocus } from '@/lib/use-disclosure-focus';
import {
  normalizeBulkCreate,
  normalizeBulkTopicResult,
  normalizeGenerateResult,
  normalizeQuestionWrite,
  normalizeSpeakingQuestionList,
  normalizeSpeakingTopicList,
  normalizeTopicWrite,
  speakingTopicsQuery,
  topicMatches,
} from '@/lib/admin-speaking-topics-model.mjs';
import { contentSkillHref } from '@/lib/admin-content-skill-model.mjs';

import type { QuestionDraft, QuestionSnapshot, SpeakingQuestion, SpeakingTopic, TopicAction, TopicDraft } from './admin-speaking-topics-types';
import styles from './admin-speaking-topics.module.css';

const PART_COPY = {
  1: { title: 'Part 1', subtitle: 'Interview', note: 'Câu hỏi cá nhân ngắn, thường 7 câu mỗi topic.' },
  2: { title: 'Part 2', subtitle: 'Cue card + follow-up', note: 'Một cue card Part 2 có thể đi cùng câu hỏi follow-up Part 3.' },
  3: { title: 'Part 3', subtitle: 'Discussion', note: 'Câu hỏi phân tích, quan điểm và mở rộng.' },
} as const;

const EMPTY_TOPIC: TopicDraft = { title: '', part: 1, category: '' };
const EMPTY_QUESTION: QuestionDraft = { text: '', part: 1, questionType: '', orderNum: '0', bullets: '', reflection: '' };

function formatTime(value: string | null) {
  if (!value) return 'Chưa có';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function topicStatus(topic: SpeakingTopic) {
  if (!topic.isActive) return { label: 'Đang tắt', tone: styles.pillArchived };
  if (topic.questionMetadataLookupFailed || topic.questionCount == null) return { label: 'Không rõ số câu', tone: styles.pillWarning };
  if (topic.questionCount === 0) return { label: 'Chưa có câu', tone: styles.pillWarning };
  return { label: `${topic.questionCount} câu`, tone: styles.pillActive };
}

function questionDraft(question: SpeakingQuestion | null, topic: SpeakingTopic): QuestionDraft {
  if (!question) return { ...EMPTY_QUESTION, part: topic.part };
  return {
    text: question.text,
    part: question.part,
    questionType: question.questionType,
    orderNum: String(question.orderNum),
    bullets: question.cueCardBullets.join('\n'),
    reflection: question.cueCardReflection,
  };
}

function actionCopy(action: TopicAction | null) {
  if (!action) return { title: '', description: '', button: '', danger: false };
  if (action.kind === 'toggle') return {
    title: action.topic.isActive ? 'Tắt topic này?' : 'Bật topic này?',
    description: action.topic.isActive ? 'Topic sẽ không còn được dùng để giao câu mới, nhưng dữ liệu câu hỏi vẫn được giữ.' : 'Topic sẽ trở lại pool giao câu cho học viên.',
    button: action.topic.isActive ? 'Tắt topic' : 'Bật topic', danger: action.topic.isActive,
  };
  if (action.kind === 'generate') return action.mode === 'missing_only'
    ? { title: 'Sinh câu hỏi khi topic đang trống?', description: 'Hệ thống chỉ tạo khi topic chưa có câu hỏi. Nếu đã có, dữ liệu hiện tại được giữ nguyên.', button: 'Sinh khi trống', danger: false }
    : { title: 'Thay toàn bộ bộ câu hỏi?', description: 'AI sẽ tạo bộ mới và thay thế toàn bộ câu hỏi hiện tại của topic. Audio cũ không còn dùng được.', button: 'Thay toàn bộ', danger: true };
  if (action.kind === 'bulk-generate') return action.mode === 'missing_only'
    ? { title: `Sinh câu hỏi cho ${action.topics.length} topic đang trống?`, description: 'Topic đã có câu hỏi sẽ được báo riêng và không bị ghi đè.', button: 'Sinh khi trống', danger: false }
    : { title: `Thay câu hỏi của ${action.topics.length} topic?`, description: 'Toàn bộ câu hỏi hiện tại của từng topic được chọn sẽ bị thay bằng bộ AI mới.', button: 'Thay toàn bộ', danger: true };
  if (action.kind === 'delete-question') return { title: 'Xóa câu hỏi này?', description: 'Câu hỏi sẽ bị xóa khỏi thư viện. Thao tác không thể hoàn tác.', button: 'Xóa câu hỏi', danger: true };
  const count = action.kind === 'bulk-delete' ? action.topics.length : 1;
  return { title: count > 1 ? `Xóa ${count} topic?` : 'Xóa topic này?', description: 'Topic và toàn bộ câu hỏi liên quan sẽ bị xóa vĩnh viễn.', button: count > 1 ? 'Xóa các topic' : 'Xóa topic', danger: true };
}

export function AdminSpeakingTopics({ embedded = false, hideBulkImport = false, secondaryCreate = false }: { embedded?: boolean; hideBulkImport?: boolean; secondaryCreate?: boolean } = {}) {
  const hideBulk = Boolean(hideBulkImport || embedded);
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const parsedPart = Number(params?.get('part'));
  const part = (parsedPart === 2 || parsedPart === 3 ? parsedPart : 1) as 1 | 2 | 3;
  const search = params?.get('q')?.trim() || '';
  const selectedId = params?.get('topic')?.trim() || null;
  const [searchDraft, setSearchDraft] = useState(search);
  const [snapshot, setSnapshot] = useState<{ account: string; rows: SpeakingTopic[]; malformed: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [questions, setQuestions] = useState<QuestionSnapshot | null>(null);
  const [questionsLoading, setQuestionsLoading] = useState(false);
  const [questionsError, setQuestionsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [topicEditor, setTopicEditor] = useState<SpeakingTopic | 'new' | null>(null);
  const [topicDraft, setTopicDraft] = useState<TopicDraft>(EMPTY_TOPIC);
  const [topicFormError, setTopicFormError] = useState<string | null>(null);
  const [questionEditor, setQuestionEditor] = useState<SpeakingQuestion | 'new' | null>(null);
  const [questionForm, setQuestionForm] = useState<QuestionDraft>(EMPTY_QUESTION);
  const [questionFormError, setQuestionFormError] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkLines, setBulkLines] = useState('');
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<TopicAction | null>(null);
  const [busy, setBusy] = useState(false);
  const listSequence = useRef(0);
  const questionSequence = useRef(0);
  const mutationLock = useRef(false);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const profileRef = useRef(profile.id); profileRef.current = profile.id;
  const rows = snapshot?.account === profile.id ? snapshot.rows : [];
  const visibleRows = useMemo(() => rows.filter((row) => topicMatches(row, part, search)), [rows, part, search]);
  const selectedTopic = rows.find((row) => row.id === selectedId) || null;
  const selectedRows = visibleRows.filter((row) => selected.has(row.id));
  const visibleSelected = visibleRows.length > 0 && visibleRows.every((row) => selected.has(row.id));

  const navigate = useCallback((nextPart: 1 | 2 | 3, nextSearch = search, topicId: string | null = selectedId) => {
    const q = speakingTopicsQuery(nextPart, nextSearch, topicId);
    const target = embedded ? `${contentSkillHref('speaking', 'items')}${q ? `&${q}` : ''}` : `/admin/speaking/topics?${q}`;
    router.replace(target, { scroll: false });
  }, [embedded, router, search, selectedId]);

  const detailKeyDown = useDisclosureFocus({
    identity: selectedTopic ? `${profile.id}:${selectedTopic.id}` : null,
    headingRef: detailHeadingRef,
    onClose: () => navigate(part, search, null),
    busy,
  });

  const changePart = (nextPart: 1 | 2 | 3) => {
    setSelected(new Set());
    navigate(nextPart, '', null);
  };

  const readTopics = useCallback(async () => {
    const normalized = normalizeSpeakingTopicList(await window.api.get<unknown>('/admin/topics')) as { rows: SpeakingTopic[]; malformedCount: number } | null;
    if (!normalized) throw new Error('Danh sách topic không đúng định dạng.');
    return normalized;
  }, []);

  const loadTopics = useCallback(async (preserve = true) => {
    const account = profile.id;
    const requestId = ++listSequence.current;
    setLoading(true); setListError(null);
    try {
      const normalized = await readTopics();
      if (requestId !== listSequence.current || profileRef.current !== account) return null;
      setSnapshot({ account, rows: normalized.rows, malformed: normalized.malformedCount });
      setSelected((current) => new Set([...current].filter((id) => normalized.rows.some((row) => row.id === id))));
      return normalized;
    } catch (caught) {
      if (requestId === listSequence.current && profileRef.current === account) {
        setListError(`${preserve && snapshot?.account === account ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${adminV2MessageOf(caught)}`);
      }
      return null;
    } finally {
      if (requestId === listSequence.current && profileRef.current === account) setLoading(false);
    }
  }, [profile.id, readTopics, snapshot]);

  const readQuestions = useCallback(async (topicId: string) => {
    const normalized = normalizeSpeakingQuestionList(await window.api.get<unknown>(`/admin/topics/${encodeURIComponent(topicId)}/questions`), topicId) as { rows: SpeakingQuestion[]; malformedCount: number } | null;
    if (!normalized) throw new Error('Danh sách câu hỏi không đúng định dạng.');
    return normalized;
  }, []);

  const loadQuestions = useCallback(async (topicId: string) => {
    const account = profile.id;
    const requestId = ++questionSequence.current;
    setQuestionsLoading(true); setQuestionsError(null);
    try {
      const normalized = await readQuestions(topicId);
      if (requestId !== questionSequence.current || profileRef.current !== account) return null;
      setQuestions({ account, topicId, rows: normalized.rows, malformed: normalized.malformedCount });
      return normalized;
    } catch (caught) {
      if (requestId === questionSequence.current && profileRef.current === account) setQuestionsError(adminV2MessageOf(caught));
      return null;
    } finally {
      if (requestId === questionSequence.current && profileRef.current === account) setQuestionsLoading(false);
    }
  }, [profile.id, readQuestions]);

  useEffect(() => {
    setSearchDraft(search); setBanner(null); setSelected(new Set()); void loadTopics(false);
    return () => { listSequence.current += 1; };
  }, [profile.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setQuestions(null); setQuestionsError(null);
    if (selectedId) void loadQuestions(selectedId); else questionSequence.current += 1;
    return () => { questionSequence.current += 1; };
  }, [selectedId, profile.id, loadQuestions]);

  const applySearch = () => navigate(part, searchDraft, selectedId);
  const openTopicEditor = (topic: SpeakingTopic | null) => {
    setTopicEditor(topic || 'new');
    setTopicDraft(topic ? { title: topic.title, part: topic.part, category: topic.category } : { ...EMPTY_TOPIC, part });
    setTopicFormError(null);
  };
  const openQuestionEditor = (question: SpeakingQuestion | null) => {
    if (!selectedTopic) return;
    setQuestionEditor(question || 'new'); setQuestionForm(questionDraft(question, selectedTopic)); setQuestionFormError(null);
  };

  const saveTopic = async () => {
    if (mutationLock.current) return;
    const title = topicDraft.title.trim();
    if (!title) { setTopicFormError('Tên topic không được để trống.'); return; }
    mutationLock.current = true; setBusy(true); setTopicFormError(null);
    const account = profile.id;
    try {
      const body = { title, part: topicDraft.part, category: topicDraft.category.trim() };
      const editing = topicEditor !== 'new' && topicEditor;
      const raw = editing
        ? await window.api.patch<unknown>(`/admin/topics/${encodeURIComponent(editing.id)}`, body)
        : await window.api.post<unknown>('/admin/topics', body);
      const acknowledged = normalizeTopicWrite(raw, editing ? editing.id : '') as SpeakingTopic | null;
      if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng topic vừa lưu.');
      const canonical = await readTopics();
      const saved = canonical.rows.find((row) => row.id === acknowledged.id);
      if (!saved || saved.title !== title || saved.part !== topicDraft.part || saved.category !== body.category) throw new Error('Đọc lại không khớp topic vừa lưu.');
      const refreshSelectedQuestions = Boolean(editing && selectedId === saved.id);
      const questionRequestId = refreshSelectedQuestions ? ++questionSequence.current : null;
      const canonicalQuestions = refreshSelectedQuestions ? await readQuestions(saved.id) : null;
      if (profileRef.current !== account) return;
      setSnapshot({ account, rows: canonical.rows, malformed: canonical.malformedCount });
      if (canonicalQuestions && questionRequestId === questionSequence.current) {
        setQuestions({ account, topicId: saved.id, rows: canonicalQuestions.rows, malformed: canonicalQuestions.malformedCount });
        setQuestionsError(null);
      }
      setListError(null);
      setTopicEditor(null); setBanner({ kind: 'success', text: `${editing ? 'Đã cập nhật' : 'Đã tạo'} topic và đối chiếu lại từ máy chủ.` });
      navigate(saved.part, search, saved.id);
    } catch (caught) { if (profileRef.current === account) setTopicFormError(adminV2MessageOf(caught)); }
    finally { mutationLock.current = false; setBusy(false); }
  };

  const saveQuestion = async () => {
    if (!selectedTopic || mutationLock.current) return;
    const text = questionForm.text.trim();
    const orderNum = Number(questionForm.orderNum);
    const editing = questionEditor !== 'new' && questionEditor;
    if (!text) { setQuestionFormError('Câu hỏi không được để trống.'); return; }
    if (!Number.isInteger(orderNum) || orderNum < 0) { setQuestionFormError('Thứ tự phải là số nguyên từ 0 trở lên.'); return; }
    if (editing && orderNum === 0) { setQuestionFormError('Thứ tự 0 chỉ dùng để tự xếp khi tạo câu hỏi mới.'); return; }
    const bullets = questionForm.part === 2 ? questionForm.bullets.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    const reflection = questionForm.part === 2 ? questionForm.reflection.trim() : '';
    const questionType = questionForm.questionType.trim();
    const body: {
      part: 1 | 2 | 3;
      question_text?: string;
      question_type: string;
      order_num: number;
      cue_card_bullets: string[] | null;
      cue_card_reflection: string | null;
    } = {
      part: questionForm.part,
      question_type: questionType,
      order_num: orderNum,
      cue_card_bullets: bullets.length ? bullets : null,
      cue_card_reflection: reflection || null,
    };
    if (!editing || editing.text !== text) body.question_text = text;
    const invalidatesAudio = Boolean(editing && (editing.text !== text || editing.part !== questionForm.part));
    mutationLock.current = true; setBusy(true); setQuestionFormError(null);
    const account = profile.id;
    try {
      const raw = editing
        ? await window.api.patch<unknown>(`/admin/topics/${encodeURIComponent(selectedTopic.id)}/questions/${encodeURIComponent(editing.id)}`, body)
        : await window.api.post<unknown>(`/admin/topics/${encodeURIComponent(selectedTopic.id)}/questions`, body);
      const acknowledged = normalizeQuestionWrite(raw, selectedTopic.id, editing ? editing.id : '') as SpeakingQuestion | null;
      if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng câu hỏi vừa lưu.');
      const canonical = await readQuestions(selectedTopic.id);
      const saved = canonical.rows.find((row) => row.id === acknowledged.id);
      const expectedOrder = orderNum === 0 && !editing ? saved?.orderNum : orderNum;
      if (!saved
        || saved.text !== text
        || saved.part !== questionForm.part
        || saved.questionType !== questionType
        || saved.orderNum !== expectedOrder
        || saved.cueCardReflection !== reflection
        || saved.cueCardBullets.length !== bullets.length
        || saved.cueCardBullets.some((bullet, index) => bullet !== bullets[index])
        || (!editing && orderNum === 0 && saved.orderNum <= 0)
        || (editing && !invalidatesAudio && saved.audioReady !== editing.audioReady)
        || (invalidatesAudio && saved.audioReady)) {
        throw new Error('Đọc lại không khớp câu hỏi vừa lưu.');
      }
      const topicsCanonical = await readTopics();
      if (profileRef.current !== account) return;
      setQuestions({ account, topicId: selectedTopic.id, rows: canonical.rows, malformed: canonical.malformedCount });
      setSnapshot({ account, rows: topicsCanonical.rows, malformed: topicsCanonical.malformedCount });
      setQuestionsError(null); setListError(null);
      setQuestionEditor(null);
      setBanner({ kind: 'success', text: `${editing ? 'Đã cập nhật' : 'Đã thêm'} câu hỏi và đối chiếu lại từ máy chủ.${invalidatesAudio ? ' Audio cũ đã được gỡ để tránh đọc sai đề.' : ''}` });
    } catch (caught) { if (profileRef.current === account) setQuestionFormError(adminV2MessageOf(caught)); }
    finally { mutationLock.current = false; setBusy(false); }
  };

  const renderQuestionAudio = async (question: SpeakingQuestion) => {
    if (!selectedTopic || mutationLock.current || question.part === 2) return;
    mutationLock.current = true; setBusy(true); setBanner(null);
    const account = profile.id;
    try {
      const result = await window.api.post<{ id?: string; audio_ready?: boolean }>(
        `/admin/topics/${encodeURIComponent(selectedTopic.id)}/questions/${encodeURIComponent(question.id)}/render-audio`, {},
      );
      if (result?.id !== question.id || result?.audio_ready !== true) throw new Error('Máy chủ chưa xác nhận audio.');
      const canonical = await readQuestions(selectedTopic.id);
      if (!canonical.rows.find((row) => row.id === question.id)?.audioReady) throw new Error('Đọc lại chưa thấy audio mới.');
      if (profileRef.current !== account) return;
      setQuestions({ account, topicId: selectedTopic.id, rows: canonical.rows, malformed: canonical.malformedCount });
      setQuestionsError(null);
      setBanner({ kind: 'success', text: 'Đã tạo audio và đối chiếu lại câu hỏi từ máy chủ.' });
    } catch (caught) {
      if (profileRef.current === account) setBanner({ kind: 'error', text: `Không tạo được audio: ${adminV2MessageOf(caught)}` });
    } finally { mutationLock.current = false; setBusy(false); }
  };

  const createBulk = async () => {
    if (mutationLock.current) return;
    const lines = bulkLines.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!lines.length) { setBulkError('Nhập ít nhất một topic, mỗi dòng một tên.'); return; }
    mutationLock.current = true; setBusy(true); setBulkError(null);
    const account = profile.id;
    try {
      const acknowledged = normalizeBulkCreate(await window.api.post<unknown>('/admin/topics/bulk', { part, lines: lines.join('\n') })) as { count: number; topics: SpeakingTopic[] } | null;
      if (!acknowledged || acknowledged.count !== lines.length) throw new Error('Máy chủ không xác nhận đủ topic vừa tạo.');
      const canonical = await readTopics();
      if (acknowledged.topics.some((created) => {
        const saved = canonical.rows.find((row) => row.id === created.id);
        return !saved || saved.title !== created.title || saved.part !== part || saved.category !== created.category;
      })) throw new Error('Một số topic không khớp khi đọc lại.');
      if (profileRef.current !== account) return;
      setSnapshot({ account, rows: canonical.rows, malformed: canonical.malformedCount });
      setListError(null);
      setBulkOpen(false); setBulkLines(''); setBanner({ kind: 'success', text: `Đã tạo ${acknowledged.count} topic Part ${part} và đối chiếu lại từ máy chủ.` });
    } catch (caught) { if (profileRef.current === account) setBulkError(adminV2MessageOf(caught)); }
    finally { mutationLock.current = false; setBusy(false); }
  };

  const executeAction = async () => {
    const action = confirming;
    if (!action || mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setBanner(null);
    const account = profile.id;
    try {
      let text = '';
      let partialFailure: string | null = null;
      let deletedIds: string[] = [];
      let toggleExpectation: { id: string; isActive: boolean } | null = null;
      let generatedExpectation: { topicId: string; ids: string[] } | null = null;
      let bulkGeneratedIds: string[] = [];
      if (action.kind === 'toggle') {
        const desired = !action.topic.isActive;
        const ack = normalizeTopicWrite(await window.api.patch<unknown>(`/admin/topics/${encodeURIComponent(action.topic.id)}`, { is_active: desired }), action.topic.id) as SpeakingTopic | null;
        if (!ack || ack.isActive !== desired) throw new Error('Máy chủ không xác nhận đúng trạng thái topic.');
        toggleExpectation = { id: action.topic.id, isActive: desired };
        text = `Đã ${desired ? 'bật' : 'tắt'} topic.`;
      } else if (action.kind === 'generate') {
        const ack = normalizeGenerateResult(await window.api.post<unknown>(`/admin/topics/${encodeURIComponent(action.topic.id)}/generate-questions`, { mode: action.mode }), action.topic.id, action.mode);
        if (!ack) throw new Error('Máy chủ không xác nhận đúng bộ câu hỏi AI.');
        generatedExpectation = { topicId: action.topic.id, ids: ack.questions.map((question) => question.id) };
        text = action.mode === 'missing_only' ? 'Đã sinh câu hỏi cho topic đang trống.' : 'Đã thay toàn bộ bộ câu hỏi.';
      } else if (action.kind === 'delete-question') {
        await window.api.delete(`/admin/topics/${encodeURIComponent(action.topic.id)}/questions/${encodeURIComponent(action.question.id)}`);
        const canonicalQuestions = await readQuestions(action.topic.id);
        if (canonicalQuestions.rows.some((row) => row.id === action.question.id)) throw new Error('Câu hỏi vẫn còn sau khi xóa.');
        text = 'Đã xóa câu hỏi.';
      } else if (action.kind === 'delete') {
        await window.api.delete(`/admin/topics/${encodeURIComponent(action.topic.id)}`);
        deletedIds = [action.topic.id];
        text = 'Đã xóa topic và câu hỏi liên quan.';
      } else if (action.kind === 'bulk-delete') {
        const ids = action.topics.map((topic) => topic.id);
        const ack = normalizeBulkTopicResult(await window.api.post<unknown>('/admin/topics/bulk-delete', { topic_ids: ids }), ids, 'deleted_ids');
        if (!ack) throw new Error('Máy chủ không xác nhận đầy đủ kết quả xóa hàng loạt.');
        deletedIds = ack.successIds;
        text = `Đã xóa ${ack.successIds.length}/${ids.length} topic.`;
        if (ack.failedIds.length) partialFailure = `${ack.failedIds.length} topic không xóa được; trạng thái còn lại đã được đồng bộ từ máy chủ.`;
      } else {
        const ids = action.topics.map((topic) => topic.id);
        const ack = normalizeBulkTopicResult(await window.api.post<unknown>('/admin/topics/bulk-generate-questions', { topic_ids: ids, mode: action.mode }), ids);
        if (!ack) throw new Error('Máy chủ không xác nhận đầy đủ kết quả AI hàng loạt.');
        bulkGeneratedIds = ack.successIds;
        text = `AI hoàn tất ${ack.successIds.length}/${ids.length} topic.`;
        if (ack.failedIds.length) partialFailure = `${ack.failedIds.length} topic được giữ nguyên hoặc gặp lỗi; hãy xem lại trước khi tiếp tục.`;
      }
      const canonical = await readTopics();
      if (deletedIds.some((id) => canonical.rows.some((row) => row.id === id))) throw new Error('Đọc lại cho thấy một topic vẫn chưa được xóa.');
      if (toggleExpectation && canonical.rows.find((row) => row.id === toggleExpectation.id)?.isActive !== toggleExpectation.isActive) throw new Error('Đọc lại không khớp trạng thái bật/tắt vừa lưu.');
      let canonicalQuestions = null;
      const refreshTopicId = action.kind === 'delete-question' || action.kind === 'generate' ? action.topic.id : selectedId;
      if (refreshTopicId && canonical.rows.some((row) => row.id === refreshTopicId)) canonicalQuestions = await readQuestions(refreshTopicId);
      if (generatedExpectation && (!canonicalQuestions
        || canonicalQuestions.rows.length !== generatedExpectation.ids.length
        || generatedExpectation.ids.some((id) => !canonicalQuestions?.rows.some((row) => row.id === id)))) {
        throw new Error('Đọc lại không khớp bộ câu hỏi AI vừa tạo.');
      }
      if (bulkGeneratedIds.length) {
        const generatedCanonical = await Promise.all(bulkGeneratedIds.map(async (topicId) => ({ topicId, snapshot: await readQuestions(topicId) })));
        if (generatedCanonical.some(({ snapshot }) => snapshot.rows.length === 0)) throw new Error('Đọc lại cho thấy một topic chưa có bộ câu hỏi AI vừa tạo.');
      }
      if (profileRef.current !== account) return;
      setSnapshot({ account, rows: canonical.rows, malformed: canonical.malformedCount });
      if (canonicalQuestions && refreshTopicId) setQuestions({ account, topicId: refreshTopicId, rows: canonicalQuestions.rows, malformed: canonicalQuestions.malformedCount });
      setListError(null);
      if (canonicalQuestions) setQuestionsError(null);
      setSelected(new Set());
      setBanner(partialFailure
        ? { kind: 'error', text: `${text} ${partialFailure}` }
        : { kind: 'success', text: `${text} Đã đối chiếu trạng thái đã lưu.` });
      if (selectedId && !canonical.rows.some((row) => row.id === selectedId)) navigate(part, search, null);
    } catch (caught) { if (profileRef.current === account) setBanner({ kind: 'error', text: `Không hoàn tất thao tác: ${adminV2MessageOf(caught)}` }); }
    finally { mutationLock.current = false; setBusy(false); setConfirming(null); }
  };

  const copy = actionCopy(confirming);
  const displayedQuestions = questions?.account === profile.id && questions.topicId === selectedId ? questions.rows : [];
  const metadataFailure = rows.some((row) => row.questionMetadataLookupFailed);
  const now = new Date();
  const dateParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const datePart = (type: string) => dateParts.find((value) => value.type === type)?.value || '';
  const today = `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
  const year = Number(today.slice(0, 4));
  const quarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;
  const datedSourceRows = rows.filter((row) => row.category.startsWith('Mốc tham khảo ') || row.category.startsWith('Mốc cũ '));
  const inSourceWindow = datedSourceRows.filter((row) => {
    const window = row.category.startsWith('Mốc tham khảo 09/2026–04/2027')
      ? ['2026-09-01', '2027-04-30']
      : row.category.startsWith('Mốc tham khảo 05–12/2026')
        ? ['2026-05-01', '2026-12-31'] : null;
    return row.isActive && window !== null && today >= window[0] && today <= window[1];
  }).length;

  return (
    <AdminV2Page as={embedded ? 'div' : 'main'} className={cx(styles.shell, !embedded && styles.standalone)}>
      {!embedded && (
        <AdminV2Header
          eyebrow="Speaking · Vận hành nội dung"
          title="Topics & questions"
          subtitle="Quản lý thư viện câu hỏi theo Part, kiểm soát AI và giữ mọi trạng thái khớp dữ liệu máy chủ."
          actions={<Button variant="secondary" size="sm" href="/admin/speaking">← Khu vực Speaking</Button>}
        />
      )}

      <section className={styles.overview} aria-label="Tổng quan thư viện">
        <div className={styles.overviewCard}><span>Tổng topic</span><strong>{rows.length}</strong><small>{rows.filter((row) => row.isActive).length} đang bật</small></div>
        <div className={styles.overviewCard}><span>Part hiện tại</span><strong>{PART_COPY[part].title}</strong><small>{visibleRows.length} kết quả</small></div>
        <div className={styles.overviewCard}><span>Topic đã chọn</span><strong>{selectedRows.length}</strong><small>Dùng cho thao tác hàng loạt</small></div>
      </section>

      {datedSourceRows.length > 0 && (
        <Notice kind="info" className={styles.notice} title={`Kho đề tham khảo · quý ${quarter}/${year}`}>
          {inSourceWindow} topic đang bật có mốc trong tài liệu bao phủ ngày hiện tại. Các mốc này giúp ưu tiên luyện tập, không xác nhận câu hỏi sẽ xuất hiện trong kỳ thi. Chủ đề mốc cũ vẫn có ích để luyện cách trả lời và phát triển ý.
        </Notice>
      )}

      <nav className={styles.tabs} role="tablist" aria-label="Speaking Part">
        {([1, 2, 3] as const).map((value) => (
          <button key={value} type="button" role="tab" aria-selected={part === value} className={cx(styles.tab, part === value && styles.tabActive)} onClick={() => changePart(value)}>
            <strong>{PART_COPY[value].title}</strong>
            <span>{PART_COPY[value].subtitle}</span>
          </button>
        ))}
      </nav>

      <AdminV2StatusBanner banner={banner} className={styles.notice} />
      {listError && (
        <Notice kind="error" className={styles.notice} title="Không đọc được thư viện mới nhất." action={<Button variant="secondary" size="sm" onClick={() => void loadTopics()}>Thử lại</Button>}>
          {listError}
        </Notice>
      )}
      {metadataFailure && (
        <Notice kind="warning" className={styles.notice} title="Không đọc được metadata câu hỏi.">
          Số câu và trạng thái “đang trống” được để ở trạng thái chưa biết; AI sinh khi trống bị khoá để tránh ghi đè ngoài ý muốn.
        </Notice>
      )}
      {snapshot?.account === profile.id && snapshot.malformed > 0 && (
        <Notice kind="warning" className={styles.notice} title="Dữ liệu sai định dạng.">
          {snapshot.malformed} topic không an toàn đã bị loại khỏi danh sách.
        </Notice>
      )}

      <section className={styles.toolbar} aria-label="Tìm kiếm và thao tác">
        <form className={styles.searchForm} onSubmit={(event) => { event.preventDefault(); applySearch(); }}>
          <label htmlFor="ast-search">Tìm topic</label>
          <div className={styles.searchRow}>
            <input id="ast-search" value={searchDraft} onChange={(event) => setSearchDraft(event.target.value)} placeholder="Tên hoặc category…" />
            <Button variant="secondary" size="md" type="submit">Tìm</Button>
            {search && (
              <Button variant="secondary" size="md" onClick={() => { setSearchDraft(''); navigate(part, '', selectedId); }}>Xóa lọc</Button>
            )}
          </div>
        </form>
        <div className={styles.toolbarActions}>
          {!hideBulk && <Button variant="secondary" size="md" onClick={() => setBulkOpen(true)}>Thêm hàng loạt</Button>}
          <Button variant={secondaryCreate ? 'secondary' : 'primary'} size="md" onClick={() => openTopicEditor(null)}>
            {secondaryCreate ? 'Tạo chủ đề lẻ' : '+ Thêm topic'}
          </Button>
        </div>
      </section>

      {selectedRows.length > 0 && (
        <section className={styles.bulkbar} aria-label="Thao tác hàng loạt">
          <span><strong>{selectedRows.length}</strong> topic đã chọn</span>
          <div className={styles.bulkActions}>
            <Button variant="secondary" size="sm" disabled={busy || selectedRows.some((row) => row.questionMetadataLookupFailed)} onClick={() => setConfirming({ kind: 'bulk-generate', topics: selectedRows, mode: 'missing_only' })}>AI sinh khi trống</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirming({ kind: 'bulk-generate', topics: selectedRows, mode: 'replace_all' })}>AI thay toàn bộ</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirming({ kind: 'bulk-delete', topics: selectedRows })}>Xóa</Button>
            <Button variant="secondary" size="sm" onClick={() => setSelected(new Set())}>Bỏ chọn</Button>
          </div>
        </section>
      )}

      <div className={cx(styles.workspace, selectedTopic && styles.workspaceWithDetail)}>
        <section className={styles.library} aria-labelledby="ast-library-title">
          <div className={styles.sectionHead}>
            <div>
              <p className={styles.eyebrow}>{PART_COPY[part].subtitle}</p>
              <h2 id="ast-library-title">Thư viện {PART_COPY[part].title}</h2>
              <p>{PART_COPY[part].note}</p>
            </div>
            <Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang tải…" onClick={() => void loadTopics()}>Làm mới</Button>
          </div>
          {loading && !snapshot && <div className={styles.state} aria-live="polite"><strong>Đang tải topic…</strong><span>Đọc dữ liệu đã lưu từ máy chủ.</span></div>}
          {!loading && !listError && visibleRows.length === 0 && <div className={styles.state}><strong>Không có topic phù hợp</strong><span>{search ? 'Thử từ khoá khác hoặc xóa bộ lọc.' : `Thêm topic đầu tiên cho Part ${part}.`}</span></div>}
          {visibleRows.length > 0 && (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th><input type="checkbox" aria-label="Chọn tất cả topic đang hiển thị" checked={visibleSelected} onChange={() => setSelected(visibleSelected ? new Set([...selected].filter((id) => !visibleRows.some((row) => row.id === id))) : new Set([...selected, ...visibleRows.map((row) => row.id)]))} /></th>
                    <th>Topic</th><th>Trạng thái</th><th>Cập nhật</th><th><span className={styles.srOnly}>Thao tác</span></th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((topic) => {
                    const status = topicStatus(topic); const active = selectedId === topic.id;
                    return (
                      <tr key={topic.id} className={cx(active && styles.rowOpen, !topic.isActive && styles.rowInactive)}>
                        <td data-label="Chọn"><input type="checkbox" aria-label={`Chọn ${topic.title}`} checked={selected.has(topic.id)} onChange={() => setSelected((current) => { const next = new Set(current); next.has(topic.id) ? next.delete(topic.id) : next.add(topic.id); return next; })} /></td>
                        <td data-label="Topic">
                          <button className={styles.topicLink} type="button" onClick={() => navigate(part, search, topic.id)}>
                            <strong>{topic.title}</strong>
                            <span>{topic.category || 'Chưa phân loại'} · Part {topic.part}</span>
                          </button>
                        </td>
                        <td data-label="Trạng thái"><span className={cx(styles.pill, status.tone)}>{status.label}</span></td>
                        <td data-label="Cập nhật"><time dateTime={topic.lastUpdatedAt || undefined}>{formatTime(topic.lastUpdatedAt)}</time></td>
                        <td data-label="Thao tác">
                          <div className={styles.rowActions}>
                            <Button variant="secondary" size="sm" onClick={() => openTopicEditor(topic)}>Sửa</Button>
                            <Button variant="secondary" size="sm" onClick={() => setConfirming({ kind: 'toggle', topic })}>{topic.isActive ? 'Tắt' : 'Bật'}</Button>
                            <Button variant="secondary" size="sm" disabled={topic.questionMetadataLookupFailed} onClick={() => setConfirming({ kind: 'generate', topic, mode: 'missing_only' })}>AI khi trống</Button>
                            <Button variant="danger" size="sm" onClick={() => setConfirming({ kind: 'delete', topic })}>Xóa</Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {selectedTopic && (
          <aside className={styles.detail} aria-labelledby="ast-detail-title" onKeyDown={detailKeyDown}>
            <div className={styles.sectionHead}>
              <div>
                <p className={styles.eyebrow}>Part {selectedTopic.part} · Kho câu hỏi</p>
                <h2 id="ast-detail-title" ref={detailHeadingRef} tabIndex={-1}>{selectedTopic.title}</h2>
                <p>{selectedTopic.category || 'Chưa phân loại'}</p>
              </div>
              <button className={styles.closeBtn} type="button" aria-label="Đóng chi tiết topic" disabled={busy} onClick={() => navigate(part, search, null)}>×</button>
            </div>
            <div className={styles.detailActions}>
              <Button variant="primary" size="sm" onClick={() => openQuestionEditor(null)}>+ Thêm câu hỏi</Button>
              <Button variant="secondary" size="sm" disabled={busy || selectedTopic.questionMetadataLookupFailed} onClick={() => setConfirming({ kind: 'generate', topic: selectedTopic, mode: 'missing_only' })}>AI sinh khi trống</Button>
              <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirming({ kind: 'generate', topic: selectedTopic, mode: 'replace_all' })}>AI thay toàn bộ</Button>
            </div>
            {questionsError && (
              <Notice kind="error" className={styles.notice} title="Không tải được câu hỏi." action={<Button variant="secondary" size="sm" onClick={() => void loadQuestions(selectedTopic.id)}>Thử lại</Button>}>
                {questionsError}
              </Notice>
            )}
            {questionsLoading && !questions && <div className={styles.state}><strong>Đang tải câu hỏi…</strong><span>Không giả dữ liệu lỗi thành danh sách trống.</span></div>}
            {questions?.account === profile.id && questions.topicId === selectedTopic.id && questions.malformed > 0 && (
              <Notice kind="warning" className={styles.notice} title="Có câu hỏi sai định dạng.">
                {questions.malformed} bản ghi đã bị loại.
              </Notice>
            )}
            {!questionsLoading && !questionsError && questions?.account === profile.id && questions.topicId === selectedTopic.id && displayedQuestions.length === 0 && (
              <div className={styles.state}><strong>Topic chưa có câu hỏi</strong><span>Thêm thủ công hoặc dùng “AI sinh khi trống”.</span></div>
            )}
            <div className={styles.questionList}>
              {displayedQuestions.map((question) => (
                <article className={styles.question} key={question.id}>
                  <div className={styles.questionHead}>
                    <span>Part {question.part} · #{question.orderNum || 'auto'}</span>
                    {question.questionType && <span>{question.questionType}</span>}
                    {question.audioReady && <span>Audio sẵn sàng</span>}
                  </div>
                  <h3>{question.text}</h3>
                  {question.cueCardBullets.length > 0 && <ul>{question.cueCardBullets.map((bullet, index) => <li key={index}>{bullet}</li>)}</ul>}
                  {question.cueCardReflection && <p className={styles.reflection}><strong>Reflection:</strong> {question.cueCardReflection}</p>}
                  <div className={styles.questionFoot}>
                    {question.part !== 2 && !question.audioReady && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void renderQuestionAudio(question)}>Tạo audio</Button>}
                    <Button variant="secondary" size="sm" onClick={() => openQuestionEditor(question)}>Sửa</Button>
                    <Button variant="danger" size="sm" onClick={() => setConfirming({ kind: 'delete-question', topic: selectedTopic, question })}>Xóa</Button>
                  </div>
                </article>
              ))}
            </div>
          </aside>
        )}
      </div>

      <AdminV2Dialog
        open={topicEditor !== null}
        title={topicEditor === 'new' ? 'Thêm topic' : 'Sửa topic'}
        onClose={() => setTopicEditor(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setTopicEditor(null)}>Hủy</Button>
            <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang lưu…" onClick={() => void saveTopic()}>Lưu topic</Button>
          </div>
        )}
      >
        <div className={styles.form}>
          <p>Topic là nhóm nội dung; câu hỏi có Part riêng và được quản lý trong panel chi tiết.</p>
          <AdminV2Field label="Tên topic"><input autoFocus value={topicDraft.title} onChange={(event) => setTopicDraft({ ...topicDraft, title: event.target.value })} placeholder="Travel and tourism" /></AdminV2Field>
          <AdminV2Field label="Part"><select value={topicDraft.part} onChange={(event) => setTopicDraft({ ...topicDraft, part: Number(event.target.value) as 1 | 2 | 3 })}><option value="1">Part 1</option><option value="2">Part 2</option><option value="3">Part 3</option></select></AdminV2Field>
          <AdminV2Field label="Category" hint="Tuỳ chọn; dùng để tìm và nhóm nội dung."><input value={topicDraft.category} onChange={(event) => setTopicDraft({ ...topicDraft, category: event.target.value })} placeholder="Lifestyle" /></AdminV2Field>
          {topicFormError && <Notice kind="error" className={styles.notice}>{topicFormError}</Notice>}
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={questionEditor !== null}
        size="md"
        title={questionEditor === 'new' ? 'Thêm câu hỏi' : 'Sửa câu hỏi'}
        onClose={() => setQuestionEditor(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setQuestionEditor(null)}>Hủy</Button>
            <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang lưu…" onClick={() => void saveQuestion()}>Lưu câu hỏi</Button>
          </div>
        )}
      >
        <div className={styles.form}>
          <p>{questionEditor !== 'new' && questionEditor?.audioReady ? 'Đổi nội dung hoặc Part sẽ gỡ audio hiện tại; cần render lại trước khi giao.' : 'Part 2 dùng cue-card; topic Part 2 vẫn có thể chứa follow-up Part 3.'}</p>
          <AdminV2Field label="Nội dung câu hỏi"><textarea autoFocus rows={4} value={questionForm.text} onChange={(event) => setQuestionForm({ ...questionForm, text: event.target.value })} /></AdminV2Field>
          <div className={styles.formGrid}>
            <AdminV2Field label="Part thực tế"><select value={questionForm.part} onChange={(event) => setQuestionForm({ ...questionForm, part: Number(event.target.value) as 1 | 2 | 3 })}><option value="1">Part 1</option><option value="2">Part 2</option><option value="3">Part 3</option></select></AdminV2Field>
            <AdminV2Field label="Loại câu hỏi"><input value={questionForm.questionType} onChange={(event) => setQuestionForm({ ...questionForm, questionType: event.target.value })} placeholder="personal / cuecard / opinion" /></AdminV2Field>
            <AdminV2Field label="Thứ tự" hint="0 = máy chủ tự xếp khi tạo mới."><input type="number" min="0" step="1" value={questionForm.orderNum} onChange={(event) => setQuestionForm({ ...questionForm, orderNum: event.target.value })} /></AdminV2Field>
          </div>
          {questionForm.part === 2 && (
            <>
              <AdminV2Field label="Cue-card bullets" hint="Mỗi dòng một gợi ý."><textarea rows={5} value={questionForm.bullets} onChange={(event) => setQuestionForm({ ...questionForm, bullets: event.target.value })} /></AdminV2Field>
              <AdminV2Field label="Reflection prompt"><textarea rows={2} value={questionForm.reflection} onChange={(event) => setQuestionForm({ ...questionForm, reflection: event.target.value })} /></AdminV2Field>
            </>
          )}
          {questionFormError && <Notice kind="error" className={styles.notice}>{questionFormError}</Notice>}
        </div>
      </AdminV2Dialog>

      {!hideBulk && (
        <AdminV2Dialog
          open={bulkOpen}
          title={`Thêm nhiều topic · Part ${part}`}
          onClose={() => setBulkOpen(false)}
          busy={busy}
          actions={(
            <div className={styles.dialogActions}>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => setBulkOpen(false)}>Hủy</Button>
              <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang tạo…" onClick={() => void createBulk()}>Tạo topic</Button>
            </div>
          )}
        >
          <div className={styles.form}>
            <p>Mỗi dòng tạo một topic mới trong Part đang mở.</p>
            <AdminV2Field label="Danh sách topic"><textarea autoFocus rows={9} value={bulkLines} onChange={(event) => setBulkLines(event.target.value)} placeholder={'Travel and tourism\nPublic transport\nWeekend activities'} /></AdminV2Field>
            <small className={styles.count}>{bulkLines.split('\n').filter((line) => line.trim()).length} dòng hợp lệ</small>
            {bulkError && <Notice kind="error" className={styles.notice}>{bulkError}</Notice>}
          </div>
        </AdminV2Dialog>
      )}

      <AdminV2Dialog
        open={confirming !== null}
        title={copy.title}
        onClose={() => setConfirming(null)}
        busy={busy}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirming(null)}>Hủy</Button>
            <Button variant={copy.danger ? 'danger' : 'primary'} size="sm" loading={busy} loadingLabel="Đang xử lý…" onClick={() => void executeAction()}>{copy.button}</Button>
          </div>
        )}
      >
        <p>{copy.description}</p>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
