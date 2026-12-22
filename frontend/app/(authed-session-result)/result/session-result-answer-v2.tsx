'use client';

// One answer on the v2 Speaking sheet: the recording, the numbered transcript,
// the feedback and the pronunciation. Data, playback and events come from the
// hooks the old page uses.
import { useId, type ReactNode } from 'react';

import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import { AnnotatedText, type AnnotatedSegment, type AnnotationNote } from '@/components/ui/annotated-text';
import { Button } from '@/components/ui/button';
import { formatMediaTime } from '@/components/ui/media-time';
import { Notice } from '@/components/ui/notice';
import {
  WEAK_WORD_AUDIO_UNAVAILABLE_COPY,
  resolvePronunciationSampleStartSeconds,
  type WeakWordWindow,
} from '@/lib/speaking-weak-word-playback.mjs';

import {
  PRON_NOT_SAMPLED_NOTE,
  formatBand,
  grammarPracticeHrefFor,
  hasDetailedFeedback,
  trackGrammarRecommendationClick,
  usePronunciationDrill,
  useSampleSpeech,
  vocabRecommendationItems,
  type useQuestionCards,
  type useResultContent,
} from './session-result-behavior';
import styles from './session-result-v2.module.css';

type Content = ReturnType<typeof useResultContent>;
type CardState = ReturnType<ReturnType<typeof useQuestionCards>>;

const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const wikiHref = (rec: any) => (rec?.slug && rec?.category
  ? `/grammar/${encodeURIComponent(rec.category)}/${encodeURIComponent(rec.slug)}${rec.anchor ? `#${encodeURIComponent(rec.anchor)}` : ''}`
  : '');

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.part}>
      <h4 className={page.groupTitle}>{title}</h4>
      {children}
    </div>
  );
}

function Points({ title, items }: { title: string; items: unknown }) {
  const points = list(items);
  if (!points.length) return null;
  return (
    <Part title={title}>
      <ul className={sheet.points}>{points.map((item, index) => <li key={`${String(item)}:${index}`}>{String(item)}</li>)}</ul>
    </Part>
  );
}

/** The transcript with its grammar notes numbered; a note without a place in the text is listed below. */
function Transcript({ card }: { card: any }) {
  const kinds = new Map<string, string>();
  for (const group of card.grammarGroups) for (const error of group.errors) kinds.set(error.id, group.label);
  const segments: AnnotatedSegment[] = [];
  const notes: AnnotationNote[] = [];
  const placed = new Set<string>();
  for (const segment of card.transcript) {
    if (segment.kind !== 'error') {
      segments.push({ text: segment.text });
      continue;
    }
    const number = notes.length + 1;
    placed.add(segment.id);
    segments.push({ text: segment.text, mark: 1, note: number });
    notes.push({
      number,
      label: kinds.get(segment.id) || 'Ngữ pháp',
      body: [segment.suggestion ? `Nên nói: ${segment.suggestion}.` : '', segment.explanation].filter(Boolean).join(' '),
    });
  }
  const others = card.grammarGroups.flatMap((group: any) => group.errors.filter((error: any) => !placed.has(error.id)));

  return (
    <>
      {segments.length ? (
        <Part title={notes.length ? 'Bản ghi lời nói có chú thích' : 'Bản ghi lời nói'}>
          {notes.length
            ? <AnnotatedText segments={segments} notes={notes} />
            : <p className={styles.english} lang="en">{segments.map((segment) => segment.text).join('')}</p>}
        </Part>
      ) : null}
      {others.length ? (
        <Part title={notes.length ? 'Lỗi ngữ pháp khác' : 'Lỗi ngữ pháp'}>
          <ul className={styles.pairs}>
            {others.map((error: any, index: number) => (
              <li key={`${error.id}:${index}`} className={styles.pair}>
                <p lang="en"><span className={styles.wrong}>{error.original}</span> → {error.suggestion}</p>
                {error.explanation ? <p className={page.meta}>{error.explanation}</p> : null}
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {card.grammarMoreCount > 0 ? <p className={page.meta}>Còn {card.grammarMoreCount} lỗi khác đã được phát hiện.</p> : null}
    </>
  );
}

function GrammarIssues({ feedback, practiceMap }: { feedback: any; practiceMap: ReadonlyMap<string, string> }) {
  const issues = list(feedback?.grammar_issues);
  if (!issues.length) return null;
  const recs = new Map(list(feedback?.grammar_recommendations).map((rec: any) => [String(rec?.issue || ''), rec]));
  return (
    <Part title="Lỗi ngữ pháp">
      <ul className={sheet.points}>
        {issues.map((issue, index) => {
          const rec: any = recs.get(String(issue));
          const href = wikiHref(rec);
          const practiceHref = grammarPracticeHrefFor(practiceMap, rec?.category, rec?.slug);
          const track = () => trackGrammarRecommendationClick(rec?.rec_id);
          return (
            <li key={`${String(issue)}:${index}`}>
              <p>{String(issue)}</p>
              {href || practiceHref ? (
                <p className={sheet.links}>
                  {href ? <a href={href} target="_blank" rel="noopener" onClick={track}>{rec.title || rec.slug}</a> : null}
                  {practiceHref ? <a href={practiceHref} onClick={track}>Luyện tập</a> : null}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Part>
  );
}

function VocabLessons({ recommendations }: { recommendations: unknown }) {
  const items = vocabRecommendationItems(recommendations);
  if (!items.length) return null;
  return (
    <Part title="Học từ lỗi vừa nói">
      <ul className={styles.pairs}>
        {items.map((item) => (
          <li key={item.id} className={styles.pair}>
            {item.evidence && item.corrected ? (
              <>
                <p>Bạn đã nói: <span lang="en">{item.evidence}</span></p>
                <p>Nên nói: <span lang="en">{item.corrected}</span></p>
              </>
            ) : null}
            {item.reason ? <p className={page.meta}>{item.reason}</p> : null}
            <p className={sheet.links}>
              <a href={`/vocabulary/learn/${encodeURIComponent(item.slug)}?recommendation=${encodeURIComponent(item.id)}`} target="_blank" rel="noopener">
                Mở bài học: {item.title}
              </a>
            </p>
          </li>
        ))}
      </ul>
    </Part>
  );
}

function Corrections({ corrections }: { corrections: unknown }) {
  const items = list(corrections);
  if (!items.length) return null;
  return (
    <Part title="Sửa lỗi">
      <ul className={styles.pairs}>
        {items.map((item: any, index) => (
          <li key={`${String(item?.original || '')}:${index}`} className={styles.pair}>
            <p>Bạn đã nói: <span lang="en">{item?.original}</span></p>
            <p>Nên nói: <strong lang="en">{item?.corrected}</strong></p>
            {item?.explanation ? <p className={page.meta}>{item.explanation}</p> : null}
          </li>
        ))}
      </ul>
    </Part>
  );
}

function SampleAnswer({ text, content }: { text: string; content: Content }) {
  const speech = useSampleSpeech({ text, onAnalytics: content.reportSampleAnalytics, onBeforePlay: content.pauseActiveAudio });
  const shadowing = speech.mode === 'shadow';
  return (
    <Part title="Bài nói mẫu">
      {speech.canSpeak ? (
        <div className={styles.controls}>
          <Button size="sm" variant="secondary" onClick={speech.startListen}>{speech.mode === 'listen' ? 'Dừng' : 'Nghe bài mẫu'}</Button>
          {shadowing ? (
            <>
              <span className={page.meta} aria-live="polite">Câu {speech.shadowIndex + 1}/{speech.sentences.length}</span>
              <Button size="sm" variant="secondary" onClick={speech.replayShadowSentence}>Đọc lại câu này</Button>
              <Button size="sm" variant="secondary" onClick={speech.nextShadowSentence}>
                {speech.shadowIndex + 1 < speech.sentences.length ? 'Câu kế' : 'Xong'}
              </Button>
              <Button size="sm" variant="text" onClick={speech.stopSpeech}>Thoát</Button>
            </>
          ) : <Button size="sm" variant="secondary" onClick={speech.startShadow}>Nhại từng câu</Button>}
        </div>
      ) : null}
      <p className={styles.english} lang="en">
        {shadowing
          ? speech.sentences.map((sentence: string, index: number) => (
            <span key={`${index}:${sentence}`} className={index === speech.shadowIndex ? styles.current : undefined}>{sentence}{' '}</span>
          ))
          : text}
      </p>
    </Part>
  );
}

function Feedback({ card, content }: { card: any; content: Content }) {
  const { feedback } = card;
  if (card.gradingFailed || (card.contentPurged && !feedback)) return <p className={page.meta}>{card.statusMessage}</p>;
  if (card.isPractice) {
    return (
      <>
        <p className={page.meta}>Bài luyện tập: nhận xét dạng gợi ý, không chấm theo bốn tiêu chí IELTS.</p>
        <Points title="Điểm mạnh" items={feedback?.strengths} />
        <GrammarIssues feedback={feedback} practiceMap={content.grammarPracticeMap} />
        <Points title="Lỗi từ vựng" items={feedback?.vocabulary_issues} />
        <VocabLessons recommendations={feedback?.vocab_recommendations} />
        <Points title="Gợi ý chung về phát âm" items={feedback?.pronunciation_issues} />
        <Corrections corrections={feedback?.corrections} />
        {feedback?.sample_answer ? <SampleAnswer text={feedback.sample_answer} content={content} /> : null}
      </>
    );
  }
  if (!feedback) return null;
  if (!hasDetailedFeedback(feedback)) return <p className={page.meta}>Chưa có nhận xét chi tiết cho câu trả lời này.</p>;
  return (
    <>
      {[
        ['fc_feedback', 'Fluency and Coherence'],
        ['lr_feedback', 'Lexical Resource'],
        ['gra_feedback', 'Grammatical Range and Accuracy'],
        ['p_feedback', 'Pronunciation'],
      ].map(([key, label]) => (feedback[key] ? (
        <Part key={key} title={label}><p className={sheet.prose}>{feedback[key]}</p></Part>
      ) : null))}
      <Points title="Điểm mạnh" items={feedback.strengths} />
      <Points title="Cần cải thiện" items={feedback.improvements} />
      {feedback.improved_response ? (
        <Part title="Câu trả lời mẫu"><p className={styles.english} lang="en">{feedback.improved_response}</p></Part>
      ) : null}
    </>
  );
}

function WeakWords({ card, state, content }: { card: any; state: CardState; content: Content }) {
  const { response } = card;
  const data = usePronunciationDrill(response, content.sessionPart);
  const id = useId();
  if (!data) return null;
  if (data.legacy) {
    return <p className={page.meta}>Phiên này chưa có phân tích từng âm. Các phiên luyện tập gần đây sẽ có nhận xét chi tiết hơn.</p>;
  }
  const audioUrl = state.effectiveAudioUrl;
  return (
    <Part title="Từ cần luyện phát âm">
      {data.hasPlayableWeakWord && !audioUrl ? <p role="status" className={page.meta}>{WEAK_WORD_AUDIO_UNAVAILABLE_COPY}</p> : null}
      <div>
        {data.weakWordEntries.map(({ word, wordIndex, window: wordWindow }) => {
          const phonemes = list(word.phonemes).slice().sort((a, b) => (a.score ?? 999) - (b.score ?? 999));
          const weak = phonemes.filter((phoneme) => phoneme.score != null && phoneme.score < 70).length;
          const text = String(word.word || '').trim();
          const audioKey = `weak:${card.key}:${wordIndex}`;
          const playing = content.activeAudio === audioKey;
          const labelId = `${id}-word-${wordIndex}`;
          return (
            <div key={`${text}:${wordIndex}`} className={styles.word} data-weak-word={text}>
              <details open={data.weakWordEntries.length <= 1 || undefined}>
                <summary>
                  <strong id={labelId} lang="en">{text}</strong>
                  <span className={page.meta}>{weak ? `${weak} âm cần luyện` : `${phonemes.length} âm`}</span>
                </summary>
                {phonemes.length ? (
                  <ul className={styles.phonemes}>
                    {phonemes.map((phoneme, index) => {
                      const ref = data.drill.PHONEME_REF?.[phoneme.symbol];
                      const score = phoneme.score == null ? NaN : Number(phoneme.score);
                      return (
                        <li key={`${phoneme.symbol}:${index}`}>
                          <p><strong lang="en">{ref ? `/${ref.ipa}/` : phoneme.symbol}</strong>{Number.isFinite(score) ? ` · ${Math.round(score)} trên 100` : ' · chưa có điểm'}</p>
                          {ref ? (
                            <>
                              <p className={page.meta}>Ví dụ: <span lang="en">{ref.examples.join(', ')}</span></p>
                              <p>{ref.tip_vn}</p>
                            </>
                          ) : <p className={page.meta}>Hướng dẫn cho âm này đang được cập nhật.</p>}
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className={page.meta}>Không có dữ liệu từng âm cho từ này.</p>}
              </details>
              {wordWindow || text ? (
                <div className={styles.controls}>
                  {wordWindow ? (
                    <Button size="sm" variant="secondary" aria-pressed={playing} aria-describedby={labelId} disabled={!audioUrl}
                      onClick={() => { if (audioUrl) state.playWord(audioKey, state.questionId, audioUrl, wordWindow); }}>
                      {playing ? 'Dừng' : 'Nghe bạn nói'}
                    </Button>
                  ) : null}
                  {text ? (
                    <Button size="sm" variant="secondary" aria-describedby={labelId} disabled={!data.sampleVoice}
                      onClick={() => content.speakSample(text, response?.pronunciation_locale)}>
                      Nghe mẫu
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Part>
  );
}

/** The stretch of the recording that pronunciation was marked on, when it was not all of it. */
function markedExcerpt(response: any): WeakWordWindow | null {
  if (response?.pronunciation_sample_scope !== 'segment') return null;
  const start = resolvePronunciationSampleStartSeconds(response);
  const stop = response.pronunciation_sample_end_s;
  if (start == null || typeof stop !== 'number' || !Number.isFinite(stop) || stop <= start) return null;
  return { startSeconds: start, durationSeconds: stop - start, stopSeconds: stop };
}

function Pronunciation({ card, state, content }: { card: any; state: CardState; content: Content }) {
  const { response, feedback } = card;
  if (response?.pronunciation_status !== 'completed' || response?.pronunciation_score == null) {
    // The mock-mode Pronunciation feedback already carries this sentence (D-409).
    const said = !card.gradingFailed && !card.isPractice && Boolean(feedback?.p_feedback);
    return response?.pronunciation_sample_scope === 'not_sampled' && !said
      ? <p className={page.meta}>{PRON_NOT_SAMPLED_NOTE}</p>
      : null;
  }
  const scores = [
    ['Điểm chung', response.pronunciation_score],
    ['Độ lưu loát', response.pronunciation_fluency],
    ['Độ chính xác', response.pronunciation_accuracy],
    ['Độ đầy đủ', response.pronunciation_completeness],
  ].filter(([, value]) => value != null);
  const excerpt = markedExcerpt(response);
  const audioUrl = state.effectiveAudioUrl;
  const excerptKey = `excerpt:${card.key}`;
  const playing = content.activeAudio === excerptKey;
  return (
    <>
      <Part title="Phân tích phát âm">
        <p className={page.meta}>Thang 0–100, khác thang band 0–9.</p>
        <ul className={page.list}>
          {scores.map(([label, value]) => (
            <li key={String(label)} className={page.row}>
              <p>{label}</p>
              <p className={page.meta}>{Number(value).toFixed(0)} trên 100</p>
            </li>
          ))}
        </ul>
        {excerpt ? (
          <div className={styles.controls}>
            <p className={page.meta}>
              Phát âm được chấm trên đoạn từ {formatMediaTime(excerpt.startSeconds)} đến {formatMediaTime(excerpt.stopSeconds)} của bản ghi.
            </p>
            {audioUrl ? (
              <Button size="sm" variant="secondary" aria-pressed={playing} onClick={() => content.playAudio(excerptKey, state.questionId, audioUrl, excerpt)}>
                {playing ? 'Dừng' : 'Nghe đoạn được chấm'}
              </Button>
            ) : null}
          </div>
        ) : null}
        {list(response.pronunciation_summary).length ? (
          <ul className={sheet.points}>
            {response.pronunciation_summary.map((line: unknown, index: number) => <li key={`${String(line)}:${index}`}>{String(line)}</li>)}
          </ul>
        ) : null}
      </Part>
      <WeakWords card={card} state={state} content={content} />
    </>
  );
}

function summaryLine(card: any): string {
  const parts: string[] = card.bandPills.map((pill: any) => (
    pill.key === 'overall' ? `Band ${formatBand(pill.value)}` : `${pill.label} ${formatBand(pill.value)}`
  ));
  if (!parts.length) {
    parts.push(card.gradingFailed ? 'Chấm điểm không thành công' : card.response ? 'Đã ghi nhận câu trả lời' : 'Chưa có câu trả lời');
  }
  if (card.contentPurged && !card.feedback) parts.push('Đã xoá nhận xét (hết hạn lưu trữ)');
  if (card.speechRateText) parts.push(card.speechRateText);
  return parts.join(' · ');
}

export function AnswerCard({ card, state, content }: { card: any; state: CardState; content: Content }) {
  const bodyId = useId();
  const audioUrl = state.effectiveAudioUrl;
  const playing = content.activeAudio === card.key;
  return (
    <article className={styles.answer} data-answer={card.key}>
      <h3 className={styles.question}>
        <button type="button" className={styles.toggle} aria-expanded={state.isOpen} aria-controls={bodyId} onClick={state.toggle}>
          <span className={styles.questionText} lang="en">{card.questionText}</span>
          <span className={styles.toggleWord}>{state.isOpen ? 'Thu gọn' : 'Xem nhận xét'}</span>
          <span className={styles.summary}>{summaryLine(card)}</span>
        </button>
      </h3>

      {audioUrl ? (
        <div className={styles.controls}>
          <Button variant="secondary" aria-pressed={playing} onClick={() => content.playAudio(card.key, state.questionId, audioUrl)}>
            {playing ? 'Dừng' : 'Nghe lại'}
          </Button>
          <Button variant="secondary" onClick={() => content.downloadAudio(audioUrl, card.audioFilename)}>Tải bản ghi</Button>
        </div>
      ) : card.audioLookupFailed ? (
        <p role="status" className={page.meta}>
          Tạm thời chưa tải được liên kết ghi âm. Hãy tải lại trang để thử lại; kết quả chấm vẫn được giữ nguyên.
        </p>
      ) : state.hasOverride ? <p role="status" className={page.meta}>{WEAK_WORD_AUDIO_UNAVAILABLE_COPY}</p> : null}

      <div id={bodyId} className={styles.body} hidden={!state.isOpen}>
        {card.cueBullets.length || card.cueReflection ? (
          <div className={styles.part} lang="en">
            <p>You should say:</p>
            {card.cueBullets.length ? (
              <ul className={sheet.points}>{card.cueBullets.map((bullet: string, index: number) => <li key={`${index}:${bullet}`}>{bullet}</li>)}</ul>
            ) : null}
            {card.cueReflection ? <p>{card.cueReflection}</p> : null}
          </div>
        ) : null}
        {card.warnings.map((warning: any) => (
          <Notice key={warning.message} kind="warning" live="none">{warning.message.replace(/^Cảnh báo: /, '')}</Notice>
        ))}
        <Transcript card={card} />
        <Feedback card={card} content={content} />
        <Pronunciation card={card} state={state} content={content} />
      </div>
    </article>
  );
}
