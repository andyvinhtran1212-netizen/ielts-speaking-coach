'use client';

// `/course/grammar-checkup` for learner_v2 (sheet NguPhapHocVien, screen 1).
// Same run as the old page through `useGrammarCheckup`. The sheet's
// question-by-question review is not here: the API has no answer key to read
// after a session.
import { useEffect, useRef } from 'react';

import { InlineBold } from '@/components/learner/inline-bold';
import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import work from '@/components/learner/learner-work.module.css';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';
import { primaryReportWikiTarget } from '@/lib/grammar-checkup-review-links.mjs';
import { grammarLessonSourcesText } from '@/lib/learning-labels.mjs';

import { useGrammarCheckup, type Report } from './grammar-checkup';

type Run = ReturnType<typeof useGrammarCheckup>;

const TITLE = 'Grammar Check-up';
const CRUMBS = [{ label: 'Ngữ pháp', href: '/grammar' }, { label: TITLE }];
const LENGTHS = {
  QUICK: { name: 'Kiểm tra nhanh', size: '28 câu', time: 'khoảng 15–20 phút', detail: '18 câu hỏi rộng, 10 câu xác nhận' },
  FULL: { name: 'Chẩn đoán đầy đủ', size: '54 câu', time: 'có thể tạm dừng', detail: '34 câu hỏi rộng, 20 câu xác nhận' },
} as const;

function Setup({ run }: { run: Run }) {
  const chosen = LENGTHS[run.length];
  return (
    <LearnerPage title={TITLE} crumbs={CRUMBS}
      lead="Bài trắc nghiệm cho biết nhóm ngữ pháp nào bạn đã vững và nhóm nào nên ôn trước. Kết quả là danh sách ưu tiên ôn, không phải band IELTS.">
      <PageBlock id="setup" title="Bắt đầu">
        <div className={work.form}>
          <ChoiceGroup mode="single" legend="Chọn độ dài" value={run.length}
            onChange={(value) => run.setLength(value as 'QUICK' | 'FULL')}
            options={(Object.keys(LENGTHS) as Array<keyof typeof LENGTHS>).map((value) => ({
              value, label: `${LENGTHS[value].name} · ${LENGTHS[value].size} · ${LENGTHS[value].time}`,
            }))} />
          <ChoiceGroup mode="single" legend="Điểm xuất phát" value={run.mode}
            onChange={(value) => run.setMode(value as 'ENTRY' | 'REVIEW')}
            options={[
              { value: 'ENTRY', label: 'Kiểm tra nền tảng phổ thông' },
              { value: 'REVIEW', label: 'Ôn theo chương trình ngữ pháp' },
            ]} />
          <ChoiceGroup mode="single" legend="Hướng học" value={run.module}
            onChange={(value) => run.setModule(value as 'GENERAL' | 'ACADEMIC')}
            options={[
              { value: 'GENERAL', label: 'Tiếng Anh tổng quát và IELTS chung' },
              { value: 'ACADEMIC', label: 'IELTS Academic' },
            ]} />
          <dl className={work.facts}>
            <div className={work.fact}><dt>Số câu</dt><dd>{chosen.size}: {chosen.detail}</dd></div>
            <div className={work.fact}><dt>Dạng câu</dt><dd>Chọn một đáp án, chấm tự động</dd></div>
            <div className={work.fact}><dt>Đáp án</dt><dd>Giữ kín tới khi xong cả bài</dd></div>
            <div className={work.fact}><dt>Lưu bài</dt><dd>Lưu sau mỗi câu; thoát rồi quay lại làm tiếp được</dd></div>
          </dl>
          {run.error ? <Notice kind="error" title="Chưa bắt đầu được.">{run.error}</Notice> : null}
          <div className={sheet.actions}>
            <Button onClick={() => void run.start()} loading={run.busy} loadingLabel="Đang tạo bài…">Bắt đầu Check-up</Button>
          </div>
        </div>
      </PageBlock>
    </LearnerPage>
  );
}

function Question({ run }: { run: Run }) {
  const item = run.item!;
  const last = item.ordinal === item.total;
  // The pressed button is gone with the previous question: move the focus to
  // the next one, but not on the first question of the visit.
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef(item.item_id);
  useEffect(() => {
    if (shown.current === item.item_id) return;
    shown.current = item.item_id;
    box.current?.focus();
  }, [item.item_id]);

  return (
    <LearnerPage title={TITLE} crumbs={CRUMBS}
      lead={`${LENGTHS[run.session!.test_length as keyof typeof LENGTHS]?.name ?? TITLE} · ${item.phase === 'BASELINE' ? 'Phần 1: hỏi rộng mọi nhóm' : 'Phần 2: hỏi thêm để xác nhận'}`}>
      <div className={work.form}>
        <ProgressBar label="Đã lưu" value={item.ordinal - 1} total={item.total} unit="câu"
          note="Lưu sau mỗi câu; thoát rồi quay lại làm tiếp được." />
        <div ref={box} tabIndex={-1} className={work.question} role="group" aria-label={`Câu ${item.ordinal} trên ${item.total}`}>
          <p className={page.meta}>Câu {item.ordinal} trên {item.total}</p>
          <ChoiceGroup key={item.item_id} mode="single" legend={<InlineBold text={item.prompt} />}
            value={run.selected == null ? '' : String(run.selected)}
            onChange={(value) => run.setSelected(Number(value))}
            options={item.options.map((option, index) => ({
              value: String(index), label: `${String.fromCharCode(65 + index)}. ${option}`, disabled: run.busy,
            }))} />
          {run.error ? (
            <Notice kind="error" title="Chưa sang được câu tiếp theo.">
              Lựa chọn của bạn vẫn còn trên màn hình. {run.error}
            </Notice>
          ) : null}
          <div className={sheet.actions}>
            <Button onClick={() => void run.answer()} disabled={run.selected == null} loading={run.busy} loadingLabel="Đang lưu…">
              {run.error ? 'Lưu lại' : last ? 'Hoàn tất và xem kết quả' : 'Lưu và tiếp tục'}
            </Button>
          </div>
        </div>
      </div>
    </LearnerPage>
  );
}

function ReportView({ report }: { report: Report }) {
  const wiki = primaryReportWikiTarget(report.priorities);
  return (
    <LearnerPage title="Bản đồ ngữ pháp của bạn"
      crumbs={[{ label: 'Ngữ pháp', href: '/grammar' }, { label: TITLE }, { label: 'Kết quả' }]}
      lead="Mức của mỗi nhóm dựa trên số câu bạn trả lời ở nhóm đó. Đây không phải điểm hay band IELTS.">
      <PageBlock id="priorities" title="Nên ôn trước" note="Tối đa ba nhóm">
        {report.priorities.length ? (
          <ol className={sheet.steps}>
            {report.priorities.map((priority) => {
              const lessons = grammarLessonSourcesText(priority.lesson_sources);
              return (
                <li key={priority.attribute_id} className={sheet.step}>
                  <div className={sheet.stepBody}>
                    <h3 className={page.itemTitle}>{priority.title}</h3>
                    <p className={page.meta}>
                      {[priority.confidence_label, `${priority.evidence_status.independent_items} câu độc lập`, lessons].filter(Boolean).join(' · ')}
                    </p>
                    <p>{priority.observed_pattern}</p>
                    <p>{priority.risk}</p>
                    {priority.contrast_example ? <p className={work.sample} lang="en">{priority.contrast_example}</p> : null}
                    <p><strong>Bước tiếp theo:</strong> {priority.next_action}</p>
                    {priority.route_id ? (
                      <p className={sheet.links}>
                        <a href={`/course/grammar-checkup/review/${encodeURIComponent(priority.route_id)}?session=${encodeURIComponent(report.session_id)}`}>
                          Mở tuyến ôn: {priority.title}
                        </a>
                      </p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        ) : <p className={page.meta}>Chưa có nhóm nào cần ôn gấp.</p>}
        {typeof report.hidden_review_count === 'number' && report.hidden_review_count > 0 ? (
          <p className={page.meta}>
            Còn {report.hidden_review_count} nhóm khác cũng nên ôn. Bắt đầu từ nhóm nền này trước.
          </p>
        ) : null}
      </PageBlock>

      <PageBlock id="groups" title="Nhóm làm tốt và nhóm chưa đủ dữ liệu" note="Tối đa hai nhóm làm tốt">
        {report.strengths.length || report.insufficient_evidence.length ? (
          <ul className={page.list}>
            {report.strengths.map((row) => (
              <li key={row.attribute_id} className={page.row}>
                <div className={page.rowText}>
                  <p className={page.itemTitle}>{row.title}</p>
                  <p className={page.meta}>{row.independent_items} câu độc lập</p>
                </div>
                <p className={page.action}>{row.state === 'CONFIRMED_STRENGTH' ? 'Vững' : 'Có vẻ vững'}</p>
              </li>
            ))}
            {report.insufficient_evidence.map((row) => (
              <li key={row.attribute_id} className={page.row}>
                <p className={page.itemTitle}>{row.title}</p>
                <p className={page.action}>Chưa đủ dữ liệu</p>
              </li>
            ))}
          </ul>
        ) : <p className={page.meta}>Lượt này chưa có nhóm nào làm tốt rõ, và không có nhóm nào thiếu dữ liệu.</p>}
      </PageBlock>

      <PageBlock id="next" title="Làm gì tiếp">
        <p className={page.meta}>Bài tự viết câu không nằm trong Check-up; giáo viên giao riêng và chấm tay.</p>
        <div className={sheet.actions}>
          <Button href={wiki.href}>{wiki.label}</Button>
          <Button href="/grammar/exercises" variant="secondary">Luyện quiz ngữ pháp</Button>
          {report.assigned
            ? <Button href="/course/assigned" variant="secondary">Về Lớp học</Button>
            : <Button href="/course/grammar-checkup" variant="secondary">Làm lượt mới</Button>}
        </div>
      </PageBlock>
    </LearnerPage>
  );
}

export function GrammarCheckupV2() {
  const run = useGrammarCheckup();
  if (run.phase === 'setup') return <Setup run={run} />;
  if (run.phase === 'question' && run.session && run.item) return <Question run={run} />;
  if (run.phase === 'report' && run.report) return <ReportView report={run.report} />;
  return (
    <LearnerPage title={TITLE} crumbs={CRUMBS}>
      {run.phase === 'error' ? (
        <>
          <RetryNotice title="Chưa mở được Grammar Check-up." onRetry={run.retry}>{run.error}</RetryNotice>
          <div className={sheet.actions}><Button href="/course/assigned" variant="secondary">Về Lớp học</Button></div>
        </>
      ) : run.phase === 'assigned-only' ? (
        <PageState kind="empty" label="Chỉ dành cho lớp" title="Grammar Check-up mở khi giáo viên giao cho lớp của bạn."
          body="Nếu đã được giao, hãy mở bài từ trang Lớp học. Bạn vẫn đọc được mọi bài ngữ pháp và làm quiz theo nhóm."
          action={<Button href="/course/assigned">Mở Lớp học</Button>} />
      ) : <PageState kind="loading" title="Đang mở Grammar Check-up" />}
    </LearnerPage>
  );
}
