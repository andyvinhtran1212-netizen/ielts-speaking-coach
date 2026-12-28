import type { components } from '@/types/api';

export type AssignmentProgress = {
  assigned: number;
  submitted: number;
  late: number;
  missing: number;
  no_account: number;
  left: number;
};

export type ClassAssignment = {
  id: string;
  title: string;
  skill: 'speaking' | 'reading' | 'listening' | 'course' | 'grammar';
  kind: 'daily' | 'lesson';
  status: 'published' | 'archived';
  due_at: string | null;
  content_id: string | null;
  content_config: Record<string, unknown>;
  recipient_scope: 'class' | 'subset';
  created_at: string | null;
  timed_started_at: string | null;
  progress: AssignmentProgress | null;
};

export type AssignmentPayload = {
  assignments: ClassAssignment[];
  reconcile_failed: boolean;
  degraded?: string[];
};

export type CatalogOption = Partial<Pick<components['schemas']['CatalogEntry'],
  'objective_count' | 'writing_count' | 'core_count' | 'supplementary_count' | 'practice_kind'>> & {
  id: string;
  title: string;
  category?: string | null;
  dictation_ready?: boolean;
  code: string | null;
  part: number | null;
  lesson_no: number | null;
  ready: boolean;
  already_given: boolean;
  /** Đã giao nhưng vẫn giao lại được — `already_given` chỉ là ghi chú. */
  can_regive?: boolean;
  last_given_at?: string | null;
  reason: string | null;
  exam_only: boolean;
  cohort_ids: string[];
  explanation_ready: boolean;
  explanation_state: string;
  explanation_count: number | null;
  explanation_ready_count: number | null;
  runtime: string | null;
  is_published: boolean;
  single_attempt_ready: boolean;
  focus?: string | null;
  question_count?: number;
  article?: { category: string; slug: string; title: string } | null;
};

export type QuestionOption = {
  id: string;
  text: string;
  ready: boolean;
  blocked_by: 'voice' | 'audio' | null;
  audio_url: string | null;
};

export type HomeworkDraft = {
  kind: 'daily' | 'lesson';
  skill: 'speaking' | 'reading' | 'listening' | 'course' | 'grammar' | 'grammar_lesson';
  title: string;
  /** Tên đang được tự điền theo đề; rỗng khi ô tên là do người dùng gõ. */
  autoTitle?: string;
  contentId: string;
  listeningLibrary?: 'exam' | 'drill';
  drillGroup?: string;
  dictationRequired?: boolean;
  /** Ý muốn bắt buộc chép chính tả, giữ qua các bài luyện kỹ năng thiếu transcript. */
  dictationPreferred?: boolean;
  dictationMode?: 'none' | 'optional' | 'required';
  mode: 'practice' | 'test_part';
  part: '1' | '2' | '3';
  questionMode: 'random' | 'manual';
  questionIds: string[];
  dueDate: string;
  dueTime: string;
  dueDays: string;
  instructions: string;
  recipientScope: 'class' | 'subset';
  studentIds: string[];
  passPct: string;
  retakeSize: string;
  completionMode: 'mastery' | 'single_attempt';
  timeLimitMinutes: string;
  deliveryMode: 'standard' | 'assigned_practice';
  webExplanationMode: 'disabled' | 'immediate_after_capture' | 'admin_release';
  postTestCaptureRequired: boolean;
  error: string;
};

export type CourseBankPreviewQuestion = components['schemas']['CourseBankPreviewQuestion'];
export type CourseBankPreview = components['schemas']['CourseBankPreviewResponse'];

export type DueDraft = {
  assignment: ClassAssignment;
  dueDate: string;
  dueTime: string;
  confirmed: {
    date: string | null;
    time: string | null;
    flips: { to_ontime: number; to_late: number };
    openedUnsubmitted: number;
  } | null;
  warning: string;
  error: string;
};

export type ActionLogRow = {
  id: string;
  action: string;
  created_at: string | null;
  actor_email: string | null;
  assignment_title: string | null;
  student_name: string | null;
  details: Record<string, unknown>;
};

export type ActionLogPayload = {
  actions: ActionLogRow[];
  has_more: boolean;
  next_before: string | null;
};
