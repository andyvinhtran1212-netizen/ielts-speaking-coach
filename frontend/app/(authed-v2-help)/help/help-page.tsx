'use client';

// /help: six fixed groups of short answers (lib/help-faq.mjs), a search box
// that is case- and accent-insensitive over question and answer, an empty
// search prompt wired to ContactForm (TroGiupLanDau.dc.html), and a direct
// contact block linking /contact. Every question is a button with aria-expanded;
// many can be open at once; each has its own address (`/help#<id>`).
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { ContactForm } from '@/components/contact/contact-form';
import { Button } from '@/components/ui/button';
import { TextField } from '@/components/ui/text-field';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { errorReportPrefill } from '@/lib/contact-model.mjs';
import { HELP_GROUPS, type HelpItem } from '@/lib/help-faq.mjs';
import { filterHelp } from '@/lib/help-search-model.mjs';

import styles from './help.module.css';

const TOTAL = HELP_GROUPS.reduce((sum, group) => sum + group.items.length, 0);

function Answer({ item, open, onToggle }: { item: HelpItem; open: boolean; onToggle: () => void }) {
  const panelId = `${item.id}-tra-loi`;
  const href = item.href ? liveHref({ href: item.href, today: null }) : null;
  return (
    <li id={item.id} className={styles.item}>
      <h3 className={styles.question}>
        <button type="button" aria-expanded={open} aria-controls={panelId} onClick={onToggle} className={styles.toggle}>
          <span>{item.q}</span>
          <span aria-hidden="true" className={styles.mark}>{open ? '−' : '+'}</span>
        </button>
      </h3>
      <div id={panelId} hidden={!open} className={styles.answer}>
        <p>{item.a}</p>
        {href && item.link ? <p><a href={href}>{item.link}</a></p> : null}
      </div>
    </li>
  );
}

export function HelpPage({
  fallbackEmail,
  fallbackEmailPromise,
}: {
  fallbackEmail?: string;
  fallbackEmailPromise?: Promise<string>;
} = {}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [prefill, setPrefill] = useState<{ body: string; seq: number }>({ body: '', seq: 0 });
  const [errorPrefill, setErrorPrefill] = useState<{ body: string; topic: 'other' } | null>(null);
  const contactRef = useRef<HTMLElement>(null);
  const statusId = useId();
  const contactHref = liveHref({ href: '/contact', today: null });

  // Read error-report ref/from once on mount without useSearchParams.
  useEffect(() => {
    const parsed = errorReportPrefill(window.location.search);
    if (!parsed) return;
    setErrorPrefill(parsed);
    contactRef.current?.scrollIntoView?.({ block: 'start' });
  }, []);

  // A shared address (`/help#<id>`) opens that answer and scrolls to it.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!id || !HELP_GROUPS.some((g) => g.items.some((it) => it.id === id))) return;
    setOpen((prev) => ({ ...prev, [id]: true }));
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }));
  }, []);

  const result = useMemo(() => filterHelp(HELP_GROUPS, query), [query]);
  const status = result.searching
    ? result.hits
      ? `Tìm thấy ${result.hits} câu trả lời.`
      : 'Không có câu trả lời nào khớp.'
    : `${HELP_GROUPS.length} nhóm, ${TOTAL} câu hỏi.`;

  function prefillQuestion() {
    setPrefill((prev) => ({ body: query.trim(), seq: prev.seq + 1 }));
    contactRef.current?.scrollIntoView?.({ block: 'start' });
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1 className={styles.title}>Trợ giúp</h1>
        <p className={styles.lead}>Câu trả lời ngắn cho những việc hay gặp.</p>
      </header>

      <div className={styles.search} role="search">
        <TextField
          label="Tìm trong Trợ giúp"
          value={query}
          onChange={(value) => setQuery(value)}
          aria-describedby={statusId}
          autoComplete="off"
        />
        <p id={statusId} className={styles.status} role="status">{status}</p>
      </div>

      <div className={styles.layout}>
        <div className={styles.main}>
          {result.searching && result.hits === 0 ? (
            <section className={styles.empty} aria-labelledby="help-empty-title">
              <h2 id="help-empty-title" className={styles.emptyTitle}>Chưa có câu trả lời cho “{query.trim()}”</h2>
              <p>Thử từ ngắn hơn, hoặc gửi câu hỏi cho chúng tôi. Câu bạn vừa gõ đã điền sẵn vào ô nội dung.</p>
              <div className={styles.emptyActions}>
                <Button variant="primary" onClick={prefillQuestion}>Gửi câu hỏi này</Button>
                <Button variant="secondary" onClick={() => setQuery('')}>Xoá ô tìm, xem mọi nhóm</Button>
              </div>
            </section>
          ) : (
            result.groups.map((group) => (
              <section key={group.id} className={styles.group} aria-labelledby={`nhom-${group.id}`}>
                <h2 id={`nhom-${group.id}`} className={styles.groupTitle}>{group.name}</h2>
                <ul className={styles.items}>
                  {group.items.map((item) => (
                    <Answer
                      key={item.id}
                      item={item}
                      // While searching, the matching answers are shown open.
                      open={result.searching || Boolean(open[item.id])}
                      onToggle={() => setOpen((prev) => ({ ...prev, [item.id]: !(result.searching || prev[item.id]) }))}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>

        <aside className={styles.aside}>
          <section ref={contactRef} className={styles.asideBlock} aria-labelledby="contact-form-title">
            <ContactForm
              headingLevel={3}
              prefillBody={prefill.body}
              prefillSignal={prefill.seq}
              errorPrefill={errorPrefill}
              fallbackEmail={fallbackEmail}
              fallbackEmailPromise={fallbackEmailPromise}
            />
          </section>
          <section className={styles.asideBlock} aria-labelledby="h-contact">
            <h3 id="h-contact" className={styles.asideTitle}>Liên hệ trực tiếp</h3>
            <p className={styles.contactNote}>
              Học viên lớp offline hỏi về bài được giao: liên hệ giáo viên lớp trước. Thông tin liên hệ của Aver Learning ở trang{' '}
              {contactHref ? <a href={contactHref}>Liên hệ</a> : 'Liên hệ'}.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
