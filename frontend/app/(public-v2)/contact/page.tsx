import type { Metadata } from 'next';
import { Suspense } from 'react';

import { getFallbackContactEmail } from '@/lib/site-info';

import { ContactFormFromUrl } from './contact-form-from-url';
import { ContactOperatorSection } from './contact-operator-section';

import { CONTACT_CHANNELS, LEGAL_ROBOTS } from '../legal-content';
import { LegalPage } from '../legal-page';
import styles from '../legal.module.css';

export const metadata: Metadata = {
  title: 'Liên hệ — Aver Learning',
  description: 'Kênh liên hệ Aver Learning về đăng ký khoá, thanh toán hoặc lỗi kỹ thuật.',
  alternates: { canonical: '/contact' },
  robots: LEGAL_ROBOTS,
};

// PhapLy.dc.html §2: the shared channels, and beside them the form that posts to
// POST /api/contact (ENROLL-0060 FR-043, G05-T07).
export default function ContactPage() {
  const fallbackEmailPromise = getFallbackContactEmail();
  const visibleChannels = CONTACT_CHANNELS.filter((channel) => {
    const value = channel.value.trim();
    return value.length > 0 && !value.includes('XXX');
  });

  return (
    <LegalPage title="Liên hệ" lead="Hỏi về đăng ký khoá, thanh toán hoặc lỗi kỹ thuật. Chúng tôi trả lời qua email.">
      {visibleChannels.length > 0 ? (
        <section className={styles.channels} aria-labelledby="kenh-lien-he">
          <h2 id="kenh-lien-he">Kênh liên hệ</h2>
          <dl className={styles.channelList}>
            {visibleChannels.map((channel) => (
              <div key={channel.label}>
                <dt>{channel.label}</dt>
                <dd>{channel.value}</dd>
              </div>
            ))}
          </dl>
          <p className={styles.hint}>Hỏi về thanh toán chuyển khoản: ghi rõ khoá và nội dung chuyển khoản trong tin nhắn.</p>
        </section>
      ) : (
        <p className={styles.hint}>Hỏi về thanh toán chuyển khoản: ghi rõ khoá và nội dung chuyển khoản trong tin nhắn.</p>
      )}
      <ContactFormFromUrl fallbackEmailPromise={fallbackEmailPromise} />
      <Suspense fallback={null}>
        <ContactOperatorSection />
      </Suspense>
      <p className={styles.hint}>
        Xem <a href="/privacy">Quyền riêng tư</a> về cách chúng tôi dùng thông tin bạn gửi.
      </p>
    </LegalPage>
  );
}
