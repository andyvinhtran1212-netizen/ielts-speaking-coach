'use client';

import { useEffect, useRef, useState } from 'react';

import { ContactForm } from '@/components/contact/contact-form';
import { errorReportPrefill } from '@/lib/contact-model.mjs';

export function ContactFormFromUrl({
  fallbackEmail,
  fallbackEmailPromise,
}: {
  fallbackEmail?: string;
  fallbackEmailPromise?: Promise<string>;
} = {}) {
  const [errorPrefill, setErrorPrefill] = useState<{ body: string; topic: 'other' } | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const parsed = errorReportPrefill(window.location.search);
    if (!parsed) return;
    setErrorPrefill(parsed);
    hostRef.current?.scrollIntoView?.({ block: 'start' });
  }, []);

  return (
    <div ref={hostRef}>
      <ContactForm errorPrefill={errorPrefill} fallbackEmail={fallbackEmail} fallbackEmailPromise={fallbackEmailPromise} />
    </div>
  );
}
