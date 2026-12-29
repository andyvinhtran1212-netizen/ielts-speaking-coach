'use client';

// `/speaking/full-test/result` for learner_v2 (sheet PhieuKetQua, section 1).
// Same saved summary as the old page; a band that is not there is said in
// words, never drawn.
import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';

import { formatBand, useFullTestPdfs, useFullTestResult } from './full-test-result-behavior';

const PRACTICE = liveHref({ href: '/practice', today: null });
const partHref = (part: any) => `/result?id=${encodeURIComponent(part.sessionId)}`;

function Band({ value }: { value: number | null }) {
  return value == null
    ? <p className={page.meta}>Chưa có band</p>
    : <p className={sheet.band}><span className={page.meta}>Band </span>{formatBand(value)}</p>;
}

function Points({ title, items }: { title: string; items: string[] }) {
  return (
    <div className={sheet.column}>
      <h3 className={page.groupTitle}>{title}</h3>
      {items.length
        ? <ul className={sheet.points}>{items.map((item) => <li key={item}>{item}</li>)}</ul>
        : <p className={page.meta}>Chưa có nhận xét tổng hợp.</p>}
    </div>
  );
}

function Pronunciation({ data }: { data: any }) {
  const rows: Array<[string, number | null]> = data ? [
    ['Độ chính xác', data.accuracy],
    ['Độ lưu loát', data.fluency],
    ['Độ đầy đủ', data.completeness],
    ['Ngữ điệu', data.prosody],
  ] : [];
  return (
    <PageBlock id="pronunciation" title="Phát âm tổng hợp"
      note={data ? `Từ ${data.responseCount} câu trả lời đã phân tích` : undefined}>
      {data ? (
        <ul className={page.list}>
          {([['Điểm chung', data.overall], ...rows] as typeof rows).map(([label, value]) => (
            <li key={label} className={page.row}>
              <p className={page.itemTitle}>{label}</p>
              <p className={page.meta}>{value == null ? 'Chưa có' : `${Math.round(value)} trên 100`}</p>
            </li>
          ))}
        </ul>
      ) : <p className={page.meta}>Chưa có dữ liệu phát âm đã lưu cho bài thi này.</p>}
    </PageBlock>
  );
}

function Ready({ view }: { view: any }) {
  const { pdfBusy, toast, downloadPdfs } = useFullTestPdfs(view);
  return (
    <>
      <div className={sheet.top}>
        {view.isMockSitting ? null : <ResultGradingSource bandSource="ai" />}
        {view.chainVerified ? null : (
          <Notice live="none">
            Đây là bài thi được tạo trước khi hệ thống lưu mã chuỗi ba Part. Kết quả vẫn được kiểm tra theo đúng Part và tài khoản.
          </Notice>
        )}
        <div className={sheet.score}>
          <p className={sheet.scoreLabel}>Band tổng quan</p>
          {view.overallBand == null
            ? <p className={page.itemTitle}>Chưa có band tổng quan</p>
            : <p className={sheet.scoreValue} data-testid="overall">{formatBand(view.overallBand)}</p>}
          <p className={sheet.note}>Tổng hợp từ ba Part đã hoàn thành.</p>
        </div>
      </div>

      <PageBlock id="criteria" title="Điểm theo từng tiêu chí">
        <ul className={page.list}>
          {view.criteria.map((criterion: any) => (
            <li key={criterion.key} className={page.row} data-criterion={criterion.key}>
              <p className={page.itemTitle} lang="en">{criterion.label}</p>
              <Band value={criterion.value} />
            </li>
          ))}
        </ul>
      </PageBlock>

      <PageBlock id="parts" title="Kết quả từng phần">
        <ul className={page.list}>
          {view.parts.map((part: any) => (
            <li key={part.sessionId} className={page.row} data-part={part.part}>
              <div className={page.rowText}>
                <p className={page.itemTitle}>Part {part.part}: {topicLabel(part.topic) || 'Chưa có chủ đề'}</p>
                <p className={page.meta}>{part.questionCount} câu hỏi</p>
                {part.keyFeedback?.strength ? <p>Làm tốt: {part.keyFeedback.strength}</p> : null}
                {part.keyFeedback?.improvement ? <p>Nên sửa: {part.keyFeedback.improvement}</p> : null}
                <p className={sheet.links}><a href={partHref(part)}>Xem chi tiết Part {part.part}</a></p>
              </div>
              <Band value={part.band} />
            </li>
          ))}
        </ul>
      </PageBlock>

      <PageBlock id="feedback" title="Nhận xét chung">
        <div className={sheet.columns}>
          <Points title="Điểm mạnh nổi bật" items={view.strengths} />
          <Points title="Cần cải thiện" items={view.improvements} />
        </div>
      </PageBlock>

      {view.grammarIssues.length ? (
        <PageBlock id="grammar" title="Lỗi ngữ pháp tái diễn">
          <ol className={sheet.steps}>
            {view.grammarIssues.map((issue: string, index: number) => {
              const wiki = view.grammarLinks?.[index] ?? null;
              return (
                <li key={issue} className={sheet.step}>
                  <div className={sheet.stepBody}>
                    <p>{issue}</p>
                    {wiki ? <p className={sheet.links}><a href={wiki.href} target="_blank" rel="noopener">{wiki.title}</a></p> : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </PageBlock>
      ) : null}

      <Pronunciation data={view.pronunciation} />

      <PageBlock id="next" title="Làm gì tiếp">
        <div className={sheet.actions}>
          <Button href="/speaking">Luyện lại</Button>
          <Button variant="secondary" onClick={downloadPdfs} loading={pdfBusy} loadingLabel="Đang tạo PDF…">Tải 3 PDF</Button>
        </div>
        <p role="status" className={page.meta}>{toast}</p>
      </PageBlock>
    </>
  );
}

export function FullTestResultPageV2() {
  const { requestKey, result, error, heading, date, reload } = useFullTestResult();
  const crumbs = [...(PRACTICE ? [{ label: 'Luyện tập', href: PRACTICE }] : []), { label: 'Speaking', href: '/speaking' }, { label: 'Kết quả' }];
  const back = <Button href="/speaking">Quay lại Speaking</Button>;

  return (
    <LearnerPage title={heading} lead={date ? `Bài thi ngày ${date}` : undefined} crumbs={crumbs}>
      {error ? (
        <>
          <RetryNotice title="Chưa tải được kết quả." onRetry={reload}>{error}</RetryNotice>
          <div className={sheet.actions}><Button href="/speaking" variant="secondary">Quay lại Speaking</Button></div>
        </>
      ) : !result ? <PageState kind="loading" title="Đang tổng hợp kết quả" />
        : result.sealed ? (
          <PageState kind="empty" label="Chưa công bố" title="Kết quả chưa được công bố"
            body="Bài thi đang được niêm phong. Điểm và nhận xét chỉ xuất hiện sau khi giám khảo công bố."
            action={<Button href="/tests">Xem trạng thái bài thi</Button>} />
        ) : result.failed ? (
          <PageState kind="error" label="Chưa chấm xong" title="Một phần chấm điểm chưa hoàn tất"
            body="Hệ thống không tạo điểm tổng từ dữ liệu thiếu. Bài đã ghi vẫn được lưu để quản trị viên xử lý lại." action={back} />
        ) : !result.ready ? (
          <PageState kind="empty" label="Đang chấm" title="Kết quả đang được tổng hợp"
            body="Ba Part chưa có đủ điểm chính thức. Hãy đợi ít phút rồi tải lại; hệ thống sẽ không hiển thị điểm tạm."
            action={<Button onClick={reload}>Tải lại kết quả</Button>} />
        ) : <Ready key={requestKey || ''} view={result} />}
    </LearnerPage>
  );
}
