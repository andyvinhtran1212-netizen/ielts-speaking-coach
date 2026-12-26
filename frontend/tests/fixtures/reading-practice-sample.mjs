// Invented Reading practice articles with aligned translations. The real ones
// carry answers and live outside this public repo.
import { createHash } from 'node:crypto';

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function article({ id, slug, paragraphs, glossary = [], evidence = {}, imageUrl, questions }) {
  const body = paragraphs.map((sentences) => sentences.map((row) => row.markdown || row.en).join(' ')).join('\n\n');
  const translation = paragraphs.map((sentences) => sentences.map((row) => row.vi).join(' ')).join('\n\n');
  const units = paragraphs.flatMap((sentences, p) => sentences.map((row, s) => ({
    id: `p${p + 1}-s${s + 1}`, source: row.en, translation_vi: row.vi, precision: 'sentence',
    phrases: (row.phrases || []).map(([source, target]) => ({ source, target })),
  })));
  return {
    passage_id: id, slug, source_sha256: digest(body), source_body_markdown: body, questions,
    changes: {
      image_url: imageUrl, glossary,
      metadata: {
        translation_vi: translation,
        practice_support: {
          schema_version: 1, source_sha256: digest(body), translation_sha256: digest(translation),
          units, illustrations: [], question_evidence: evidence,
        },
      },
    },
  };
}

const options = (...texts) => texts.map((text, index) => ({ label: 'ABCDE'[index], text }));
const HERDER = 'Each herder reasons that one extra cow costs almost nothing, but if everyone thinks this way the grass is soon depleted.';

export const COMMONS = article({
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'sample-shared-meadow',
  imageUrl: '/reading-illustrations/commons-scene.svg',
  paragraphs: [[
    { en: 'Our sample village owns one large meadow.', vi: 'Ngôi làng mẫu của chúng ta có một đồng cỏ lớn.',
      phrases: [['large meadow', 'đồng cỏ lớn']] },
    { en: 'It is a commons, so every family may graze their cattle there.',
      markdown: 'It is a **commons**, so every family may **graze** their cattle there.',
      vi: 'Đó là tài nguyên chung, nên nhà nào cũng được cho gia súc của mình ăn cỏ ở đó.',
      phrases: [['commons', 'tài nguyên chung'], ['graze their cattle', 'cho gia súc của mình ăn cỏ']] },
    { en: HERDER, markdown: HERDER.replace('depleted', '**depleted**'),
      vi: 'Mỗi người chăn nuôi nghĩ rằng thêm một con bò gần như không tốn gì, nhưng nếu ai cũng nghĩ vậy thì cỏ sẽ sớm bị cạn kiệt.',
      phrases: [['one extra cow', 'thêm một con bò'], ['depleted', 'cạn kiệt']] },
  ], [
    { en: 'A simple calendar solves the problem.', vi: 'Một cuốn lịch đơn giản giải quyết được vấn đề.',
      phrases: [['simple calendar', 'cuốn lịch đơn giản']] },
  ]],
  glossary: [
    { term: 'deplete', aliases: ['depleted'], definition: 'làm cạn kiệt', ipa: '/dɪˈpliːt/', pos: 'v.', example: 'Too many cows deplete the meadow.', synonyms: ['use up'] },
    { term: 'graze', definition: 'gặm cỏ', ipa: '/ɡreɪz/', pos: 'v.', example: 'Cows graze all day.', synonyms: ['feed'] },
  ],
  evidence: { 1: { question_sha256: '0'.repeat(64), source: HERDER, precision: 'quote', illustrations: [
    { src: '/reading-illustrations/commons-review.svg', alt: 'Một đồng cỏ dùng chung', caption: 'Nhiều người cùng dùng một đồng cỏ.' },
  ] } },
  questions: [
    { q_num: 1, question_type: 'mcq_single', prompt: 'Why does the sample meadow run out of grass?', skill_tag: 'detail',
      payload: { options: options('The weather changes', 'Everyone adds animals', 'The fence is broken', 'Nobody visits it') } },
    { q_num: 2, question_type: 'true_false_not_given', prompt: 'The sample village owns two meadows.', skill_tag: 'detail', payload: {} },
  ],
});

const plain = (id, slug, questions) => article({
  id, slug, questions, paragraphs: [[
    { en: 'This is an invented passage for a browser check.', vi: 'Đây là đoạn văn đặt ra để kiểm tra trình duyệt.' },
    { en: 'It has two short sentences.', vi: 'Nó có hai câu ngắn.' },
  ]],
});

export const MULTI_SELECT = plain('00000000-0000-4000-8000-000000000002', 'sample-paint-colours', [
  { q_num: 1, question_type: 'mcq_single', prompt: 'Pick a sample colour.', payload: { options: options('Red', 'Blue', 'Green', 'Grey') }, skill_tag: 'inference' },
  { q_num: 2, question_type: 'mcq_single', prompt: 'Pick a sample shade.', payload: { options: options('Light', 'Dark', 'Warm', 'Cold') }, skill_tag: 'inference' },
  { q_num: 3, question_type: 'mcq_multi', prompt: 'Which TWO things does the sample painter own?', skill_tag: 'detail',
    payload: { options: options('A small brush', 'A blue boat', 'A wooden ladder', 'A silver car', 'A paper map') } },
]);

export const TABLE = plain('00000000-0000-4000-8000-000000000003', 'sample-garden-table', [
  { q_num: 1, question_type: 'summary_completion', prompt: 'Complete the summary with ONE WORD.\n\nThe sample gardener waters the (1) __________ and then the (2) __________ before sweeping the (3) __________.', payload: {}, skill_tag: 'detail' },
  { q_num: 4, question_type: 'table_completion', skill_tag: 'detail', payload: {},
    prompt: 'Complete the table with ONE WORD.\n\n| Garden tool | What it does |\n| --- | --- |\n| Spade, kept in the (4) __________ | turns the soil |\n| Rake, kept by the (5) __________ | collects leaves |' },
]);

export const MATCHING = plain('00000000-0000-4000-8000-000000000004', 'sample-club-members', [
  { q_num: 1, question_type: 'matching_features', skill_tag: 'detail',
    prompt: 'Match the statement with the correct club member.\n\nBrings a home-made cake to every sample meeting.',
    payload: { options: options('Ann', 'Binh', 'Chi', 'Dan') } },
]);

export const ARTICLES = [COMMONS, MULTI_SELECT, TABLE, MATCHING];
