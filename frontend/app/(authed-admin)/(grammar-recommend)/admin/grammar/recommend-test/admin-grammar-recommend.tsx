'use client';

import { useRef, useState } from 'react';
import {
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  formatGrammarMatchScore,
  normalizeGrammarRecommendPayload,
} from '@/lib/admin-grammar-recommend-model.mjs';

import styles from './admin-grammar-recommend.module.css';

type Candidate = {
  slug: string;
  category: string;
  title: string;
  url: string;
  status: string;
  score: number;
  summary: string | null;
  anchor: string | null;
};
type Result = {
  issue: string;
  outcome: 'matched' | 'below_threshold' | 'draft_suppressed';
  match: Candidate | null;
  candidate: Candidate | null;
};

const presets = [
  'nhầm thì quá khứ và hiện tại hoàn thành khi kể câu chuyện',
  'dùng giới từ chưa chính xác',
  'câu phức và mệnh đề quan hệ',
  'thiếu mạo từ trước danh từ',
];

function messageOf(value: unknown) {
  return value instanceof Error ? value.message : String(value || 'Không đọc được kết quả.');
}

export function AdminGrammarRecommend() {
  const [issue, setIssue] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const run = async (raw = issue) => {
    const clean = raw.trim();
    if (!clean) {
      setError('Nhập mô tả lỗi trước khi chạy matcher.');
      return;
    }
    const id = ++seq.current;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const normalized = normalizeGrammarRecommendPayload(
        await window.api.post('/admin/grammar/recommend-test', { issue: clean }),
        clean,
      ) as Result | null;
      if (!normalized) throw new Error('Phản hồi matcher không đúng contract.');
      if (id === seq.current) setResult(normalized);
    } catch (caught) {
      if (id === seq.current) setError(messageOf(caught));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  };

  const editIssue = (next: string) => {
    seq.current += 1;
    setIssue(next);
    setResult(null);
    setError(null);
    setLoading(false);
  };

  const clear = () => {
    seq.current += 1;
    setIssue('');
    setResult(null);
    setError(null);
    setLoading(false);
  };

  const c = result?.candidate;

  return (
    <AdminV2Page className="grt-next-shell">
      <AdminV2Header
        eyebrow="Ngữ pháp · Kiểm soát chất lượng"
        title="Recommendation lab"
        subtitle="Chạy đúng bộ khớp và quy tắc ẩn bài nháp mà học viên gặp sau khi chấm."
        actions={
          <a className={adminV2Styles.actionLink} href="/admin/grammar">← Quản lý ngữ pháp</a>
        }
      />

      <AdminV2Section>
        <div className={styles.contract}>
          <span className={cx('adm-status-pill', 'is-readonly', adminV2Styles.pill)}>NO PERSISTENCE</span>
          <div>
            <strong>Đây là phép thử, không ghi recommendation</strong>
            <p>
              Kết quả chỉ xem trước ứng viên, điểm neo và quyết định hiển thị thực tế. Không tạo dòng trong{' '}
              <code className={adminV2Styles.code}>grammar_recommendations</code>.
            </p>
          </div>
        </div>
      </AdminV2Section>

      <AdminV2Section>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <AdminV2Field label="Mô tả lỗi grammar" htmlFor="grt-next-issue">
            <textarea
              id="grt-next-issue"
              className={styles.textarea}
              maxLength={2000}
              value={issue}
              onChange={(event) => editIssue(event.target.value)}
              placeholder="Ví dụ: học viên dùng sai thì khi kể một câu chuyện đã kết thúc"
            />
          </AdminV2Field>

          <div className={styles.presets} aria-label="Mẫu kiểm thử">
            {presets.map((item) => (
              <button
                type="button"
                key={item}
                className={styles.presetBtn}
                onClick={() => {
                  editIssue(item);
                  void run(item);
                }}
              >
                {item}
              </button>
            ))}
          </div>

          <div className={styles.actions}>
            <Button type="submit" disabled={loading}>
              {loading ? 'Đang chạy matcher…' : 'Chạy matcher'}
            </Button>
            <Button type="button" variant="secondary" onClick={clear}>
              Xóa kết quả
            </Button>
            <span className={styles.counter}>{issue.length}/2000</span>
          </div>
        </form>
      </AdminV2Section>

      {error ? (
        <Notice
          kind="error"
          title="Không chạy được matcher"
          action={issue.trim() ? (
            <Button type="button" variant="secondary" size="sm" onClick={() => void run()} disabled={loading}>
              Thử lại
            </Button>
          ) : undefined}
        >
          {error}
        </Notice>
      ) : null}

      {result?.outcome === 'below_threshold' ? (
        <AdminV2Section
          eyebrow="Kết quả hiển thị thực tế"
          title="Không phát recommendation"
          className={styles.outcomeEmpty}
        >
          <p className={adminV2Styles.muted}>
            Không candidate nào vượt ngưỡng matcher cho issue này. Đây không phải lỗi tải dữ liệu.
          </p>
        </AdminV2Section>
      ) : null}

      {c ? (
        <AdminV2Section
          eyebrow="Kết quả hiển thị thực tế"
          title={result?.outcome === 'draft_suppressed' ? 'Candidate bị chặn vì còn draft' : 'Recommendation sẽ được phát'}
          aside={<span className={styles.score}>{formatGrammarMatchScore(c.score)}</span>}
          className={result?.outcome === 'draft_suppressed' ? styles.outcomeWarning : styles.outcomeMatch}
        >
          <div className={styles.candidateGrid}>
            <div className={styles.candidateCell}>
              <small>Bài viết</small>
              <strong>{c.title}</strong>
              <code className={adminV2Styles.code}>{c.slug}</code>
            </div>
            <div className={styles.candidateCell}>
              <small>Chuyên mục</small>
              <strong>{c.category}</strong>
            </div>
            <div className={styles.candidateCell}>
              <small>Điểm neo</small>
              <strong>{c.anchor || 'Không có điểm neo đủ điểm'}</strong>
            </div>
            <div className={styles.candidateCell}>
              <small>Trạng thái biên tập</small>
              <strong>{c.status}</strong>
            </div>
          </div>
          {c.summary ? <p className={styles.summary}>{c.summary}</p> : null}
          <a className={styles.destLink} href={c.url} target="_blank" rel="noopener noreferrer">
            Mở đúng trang học viên ↗
          </a>
          {result?.outcome === 'draft_suppressed' ? (
            <p className={styles.note}>
              Production sẽ bỏ candidate này; cần publish article trước khi học viên có thể nhận recommendation.
            </p>
          ) : null}
        </AdminV2Section>
      ) : null}
    </AdminV2Page>
  );
}
