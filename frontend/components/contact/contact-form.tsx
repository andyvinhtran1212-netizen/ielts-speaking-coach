'use client';

// ENROLL-0060 FR-043 (G05-T07) — the /contact form. Works signed out; a session,
// when there is one, only attributes the message (the transport adds it).
// Required fields are checked when "Gửi" is pressed, not while typing. Errors
// sit under their field and an error summary at the top takes focus. The button
// is disabled while sending. A server failure keeps everything the visitor typed.

import {
  createContext, useContext, useEffect, useRef, useState,
  type Dispatch, type FormEvent, type MutableRefObject, type ReactNode, type SetStateAction,
} from 'react';

import { Button, Notice, Select, TextArea, TextField } from '@/components/ui';
import { postBrowserJsonAtWith } from '@/lib/browser-api';
import {
  CONTACT_COPY, CONTACT_LIMITS, CONTACT_TOPICS,
  applyErrorReportPrefill, contactErrorMessage, contactPayload,
  isContactServiceUnavailable, validateContact,
} from '@/lib/contact-model.mjs';
import { resolveContactEmail } from '@/lib/site-info-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './contact-form.module.css';

type Field = 'name' | 'email' | 'topic' | 'body';
type Errors = Partial<Record<Field, string>>;
type ContactValues = { name: string; email: string; topic: string; body: string; website: string };

type ContactSlot = {
  owner: string | null;
  epoch: number;
  values: ContactValues;
  errors: Errors;
  failure: string | null;
  serviceUnavailable: boolean;
  busy: boolean;
  sent: boolean;
};

type ContactFormStore = {
  values: ContactValues;
  setValues: Dispatch<SetStateAction<ContactValues>>;
  errors: Errors;
  setErrors: Dispatch<SetStateAction<Errors>>;
  failure: string | null;
  setFailure: Dispatch<SetStateAction<string | null>>;
  serviceUnavailable: boolean;
  setServiceUnavailable: Dispatch<SetStateAction<boolean>>;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  sent: boolean;
  setSent: Dispatch<SetStateAction<boolean>>;
  mounted: MutableRefObject<boolean>;
  epochRef: MutableRefObject<number>;
  appliedErrorPrefillRef: MutableRefObject<string | null>;
};

const EMPTY_VALUES: ContactValues = { name: '', email: '', topic: '', body: '', website: '' };
const ContactDraftContext = createContext<ContactFormStore | null>(null);

function emptySlot(owner: string | null, epoch = 0): ContactSlot {
  return {
    owner, epoch, values: EMPTY_VALUES, errors: {},
    failure: null, serviceUnavailable: false, busy: false, sent: false,
  };
}

/**
 * Keeps /contact form state alive across same-user PublicShell <-> LearnerShell
 * swaps (cold hydration or session expiry/sign-out) while resetting and bumping
 * `epochRef` whenever a different authenticated account takes over the tab.
 */
export function ContactDraftProvider({ accountId, children }: { accountId: string | null; children: ReactNode }) {
  const [slot, setSlot] = useState<ContactSlot>(() => emptySlot(accountId));
  const mounted = useRef(true);
  const epochRef = useRef(slot.epoch);
  const appliedErrorPrefillRef = useRef<string | null>(null);

  if (accountId && slot.owner !== accountId) {
    if (slot.owner === null) {
      setSlot((prev) => ({ ...prev, owner: accountId }));
    } else {
      const nextEpoch = slot.epoch + 1;
      epochRef.current = nextEpoch;
      appliedErrorPrefillRef.current = null;
      setSlot(emptySlot(accountId, nextEpoch));
    }
  }
  epochRef.current = slot.epoch;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const setValues: Dispatch<SetStateAction<ContactValues>> = (next) =>
    setSlot((prev) => ({ ...prev, values: typeof next === 'function' ? next(prev.values) : next }));
  const setErrors: Dispatch<SetStateAction<Errors>> = (next) =>
    setSlot((prev) => ({ ...prev, errors: typeof next === 'function' ? next(prev.errors) : next }));
  const setFailure: Dispatch<SetStateAction<string | null>> = (next) =>
    setSlot((prev) => ({ ...prev, failure: typeof next === 'function' ? next(prev.failure) : next }));
  const setServiceUnavailable: Dispatch<SetStateAction<boolean>> = (next) =>
    setSlot((prev) => ({ ...prev, serviceUnavailable: typeof next === 'function' ? next(prev.serviceUnavailable) : next }));
  const setBusy: Dispatch<SetStateAction<boolean>> = (next) =>
    setSlot((prev) => ({ ...prev, busy: typeof next === 'function' ? next(prev.busy) : next }));
  const setSent: Dispatch<SetStateAction<boolean>> = (next) =>
    setSlot((prev) => ({ ...prev, sent: typeof next === 'function' ? next(prev.sent) : next }));

  return (
    <ContactDraftContext.Provider
      value={{
        values: slot.values,
        setValues,
        errors: slot.errors,
        setErrors,
        failure: slot.failure,
        setFailure,
        serviceUnavailable: slot.serviceUnavailable,
        setServiceUnavailable,
        busy: slot.busy,
        setBusy,
        sent: slot.sent,
        setSent,
        mounted,
        epochRef,
        appliedErrorPrefillRef,
      }}
    >
      {children}
    </ContactDraftContext.Provider>
  );
}

const FIELD_ID: Record<Field, string> = {
  name: 'contact-name', email: 'contact-email', topic: 'contact-topic', body: 'contact-body',
};
const ORDER: Field[] = ['name', 'email', 'topic', 'body'];
const TOPIC_OPTIONS = [{ value: '', label: CONTACT_COPY.topicPlaceholder }, ...CONTACT_TOPICS];

async function transportReady(): Promise<void> {
  if (!await whenGlobalReady(() => !!window.api?.postWith, 'window.api')) {
    throw new Error('window.api unavailable');
  }
}

type ErrorReportPrefill = { body: string; topic?: string };

type ContactFormProps = {
  headingLevel?: 2 | 3;
  prefillBody?: string;
  prefillTopic?: string;
  prefillSignal?: number;
  errorPrefill?: ErrorReportPrefill | null;
  fallbackEmail?: string | null;
  fallbackEmailPromise?: Promise<string>;
};

function validContactTopic(value: unknown): string {
  return typeof value === 'string' && CONTACT_TOPICS.some((t) => t.value === value) ? value : '';
}

export function ContactForm({
  headingLevel = 2,
  prefillBody,
  prefillTopic,
  prefillSignal = 0,
  errorPrefill,
  fallbackEmail,
  fallbackEmailPromise,
}: ContactFormProps = {}) {
  const shared = useContext(ContactDraftContext);
  const [localValues, setLocalValues] = useState<ContactValues>(EMPTY_VALUES);
  const [localErrors, setLocalErrors] = useState<Errors>({});
  const [localFailure, setLocalFailure] = useState<string | null>(null);
  const [localServiceUnavailable, setLocalServiceUnavailable] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localSent, setLocalSent] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [streamedFallbackEmail, setStreamedFallbackEmail] = useState<string | null>(null);
  const localMounted = useRef(true);
  const localEpochRef = useRef(0);
  const localAppliedErrorPrefillRef = useRef<string | null>(null);
  const copySeqRef = useRef(0);
  const values = shared ? shared.values : localValues;
  const setValues = shared ? shared.setValues : setLocalValues;
  const errors = shared ? shared.errors : localErrors;
  const setErrors = shared ? shared.setErrors : setLocalErrors;
  const failure = shared ? shared.failure : localFailure;
  const setFailure = shared ? shared.setFailure : setLocalFailure;
  const serviceUnavailable = shared ? shared.serviceUnavailable : localServiceUnavailable;
  const setServiceUnavailable = shared ? shared.setServiceUnavailable : setLocalServiceUnavailable;
  const busy = shared ? shared.busy : localBusy;
  const setBusy = shared ? shared.setBusy : setLocalBusy;
  const sent = shared ? shared.sent : localSent;
  const setSent = shared ? shared.setSent : setLocalSent;
  const mounted = shared ? shared.mounted : localMounted;
  const epochRef = shared ? shared.epochRef : localEpochRef;
  const summary = useRef<HTMLDivElement>(null);
  const appliedErrorPrefillRef = shared ? shared.appliedErrorPrefillRef : localAppliedErrorPrefillRef;
  const [focusSummary, setFocusSummary] = useState(0);
  const [focusBodyAtEnd, setFocusBodyAtEnd] = useState(0);

  useEffect(() => {
    if (shared) return undefined;
    localMounted.current = true;
    return () => { localMounted.current = false; };
  }, [shared]);
  useEffect(() => {
    if (focusSummary > 0) summary.current?.focus();
  }, [focusSummary]);
  useEffect(() => {
    if (focusBodyAtEnd <= 0) return;
    const textarea = document.getElementById(FIELD_ID.body) as HTMLTextAreaElement | null;
    if (!textarea) return;
    textarea.focus();
    const end = textarea.value.length;
    textarea.setSelectionRange?.(end, end);
    textarea.scrollIntoView?.({ block: 'center' });
  }, [focusBodyAtEnd]);
  useEffect(() => {
    if (!fallbackEmailPromise) {
      setStreamedFallbackEmail(null);
      return undefined;
    }
    let active = true;
    void Promise.resolve(fallbackEmailPromise)
      .then((email) => {
        if (active) setStreamedFallbackEmail(resolveContactEmail(email));
      })
      .catch(() => {
        if (active) setStreamedFallbackEmail(null);
      });
    return () => { active = false; };
  }, [fallbackEmailPromise]);
  useEffect(() => {
    if (!prefillSignal) return;
    const topic = validContactTopic(prefillTopic);
    copySeqRef.current += 1;
    setSent(false);
    setFailure(null);
    setServiceUnavailable(false);
    setCopyNotice(null);
    setValues((current) => ({
      ...current,
      body: prefillBody ?? '',
      topic: topic ? (current.topic || topic) : current.topic,
    }));
    setErrors((current) => (current.body ? { ...current, body: undefined } : current));
    document.getElementById(FIELD_ID.body)?.focus();
  }, [prefillBody, prefillSignal, prefillTopic]);
  useEffect(() => {
    const body = errorPrefill?.body;
    if (!body || appliedErrorPrefillRef.current === body) return;
    appliedErrorPrefillRef.current = body;
    const topic = validContactTopic(errorPrefill?.topic ?? prefillTopic);
    copySeqRef.current += 1;
    setSent(false);
    setFailure(null);
    setServiceUnavailable(false);
    setCopyNotice(null);
    setValues((current) => applyErrorReportPrefill(current, { body, topic }));
    setErrors((current) => (current.body ? { ...current, body: undefined } : current));
    setFocusBodyAtEnd((n) => n + 1);
  }, [errorPrefill, prefillTopic]);

  function change(field: Field, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => (current[field] ? { ...current, [field]: undefined } : current));
    if (field === 'body') {
      copySeqRef.current += 1;
      setCopyNotice(null);
    }
  }

  async function copyMessageBody() {
    const token = ++copySeqRef.current;
    try {
      if (!navigator.clipboard?.writeText) {
        if (mounted.current && copySeqRef.current === token) {
          setCopyNotice('Trình duyệt không hỗ trợ chép tự động — bạn chọn và chép từ ô Nội dung nhé.');
        }
        return;
      }
      await navigator.clipboard.writeText(values.body);
      if (mounted.current && copySeqRef.current === token) {
        setCopyNotice('Đã chép nội dung.');
      }
    } catch {
      if (mounted.current && copySeqRef.current === token) {
        setCopyNotice('Không tự chép được — bạn chọn và chép từ ô Nội dung nhé.');
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const found = validateContact(values) as Errors;
    copySeqRef.current += 1;
    setFailure(null);
    setServiceUnavailable(false);
    setCopyNotice(null);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusSummary((n) => n + 1);
      return;
    }
    const submitEpoch = epochRef.current;
    setErrors({});
    setBusy(true);
    try {
      await transportReady();
      if (!mounted.current || epochRef.current !== submitEpoch) return;
      await postBrowserJsonAtWith('/api/contact', '/api/contact', contactPayload(values), { noRedirect: true });
      if (mounted.current && epochRef.current === submitEpoch) setSent(true);
    } catch (caught) {
      if (!mounted.current || epochRef.current !== submitEpoch) return;
      const { message, field } = contactErrorMessage(caught);
      if (field) {
        setErrors({ [field]: message });
      } else {
        setFailure(message);
        setServiceUnavailable(isContactServiceUnavailable(caught));
      }
      setFocusSummary((n) => n + 1);
    } finally {
      if (mounted.current && epochRef.current === submitEpoch) setBusy(false);
    }
  }

  if (sent) {
    return (
      <div data-contact="sent">
        <Notice kind="success" title={CONTACT_COPY.sentTitle}>{CONTACT_COPY.sent}</Notice>
        <Button
          variant="text"
          onClick={() => {
            copySeqRef.current += 1;
            setValues({ name: '', email: '', topic: '', body: '', website: '' });
            setFailure(null);
            setServiceUnavailable(false);
            setCopyNotice(null);
            setSent(false);
          }}
        >
          {CONTACT_COPY.sendAnother}
        </Button>
      </div>
    );
  }

  const shown = ORDER.filter((field) => errors[field]);
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  const resolvedFallbackEmail = resolveContactEmail(fallbackEmail ?? streamedFallbackEmail);
  return (
    <form data-contact="form" onSubmit={submit} noValidate aria-labelledby="contact-form-title">
      <Heading id="contact-form-title">{CONTACT_COPY.title}</Heading>
      <div ref={summary} tabIndex={-1} data-contact="summary">
        {shown.length > 0 ? (
          <Notice kind="error" live="alert">
            {CONTACT_COPY.summary}
            <ul>
              {shown.map((field) => (
                <li key={field}><a href={`#${FIELD_ID[field]}`}>{errors[field]}</a></li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {failure ? (
          <>
            <Notice kind="error" live="alert">{failure}</Notice>
            {serviceUnavailable ? (
              <div className={styles.fallback} data-contact="fallback">
                <p className={styles.fallbackText}>
                  Bạn có thể gửi email trực tiếp tới{' '}
                  <strong className={styles.fallbackEmail}>{resolvedFallbackEmail}</strong>.
                </p>
                <div className={styles.fallbackActions}>
                  <Button variant="secondary" size="sm" href={`mailto:${resolvedFallbackEmail.replaceAll('%', '%25')}`}>
                    Mở email
                  </Button>
                  <Button variant="secondary" size="sm" type="button" onClick={() => void copyMessageBody()}>
                    Chép nội dung
                  </Button>
                </div>
                {copyNotice ? (
                  <p className={styles.fallbackStatus} role="status">{copyNotice}</p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      <TextField
        id={FIELD_ID.name} label={CONTACT_COPY.name} autoComplete="name" value={values.name}
        onChange={(value) => change('name', value)} error={errors.name} maxLength={CONTACT_LIMITS.name + 40}
      />
      <TextField
        id={FIELD_ID.email} label={CONTACT_COPY.email} type="email" autoComplete="email" value={values.email}
        onChange={(value) => change('email', value)} error={errors.email} hint={CONTACT_COPY.emailHint}
        maxLength={CONTACT_LIMITS.email + 40}
      />
      <Select
        id={FIELD_ID.topic} label={CONTACT_COPY.topic} options={TOPIC_OPTIONS} value={values.topic}
        onChange={(value) => change('topic', value)} error={errors.topic}
      />
      <TextArea
        id={FIELD_ID.body} label={CONTACT_COPY.body} rows={6} value={values.body}
        onChange={(value) => change('body', value)} error={errors.body} hint={CONTACT_COPY.bodyHint}
        maxLength={CONTACT_LIMITS.bodyMax + 400}
      />
      {/* Honeypot: people never see or reach it; a bot that fills every field does. */}
      <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
        <label>Để trống<input type="text" name="hp_field" tabIndex={-1} autoComplete="off" value={values.website} onChange={(event) => setValues((current) => ({ ...current, website: event.target.value }))} /></label>
      </div>
      <Button type="submit" loading={busy} loadingLabel={CONTACT_COPY.sending}>{CONTACT_COPY.submit}</Button>
    </form>
  );
}
