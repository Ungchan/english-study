// Claude API 호출 (공식 TypeScript/JS SDK를 브라우저에서 사용)
import Anthropic from 'https://esm.sh/@anthropic-ai/sdk@latest';
import { getSettings } from './store.js';

const SYSTEM = `You are a friendly English tutor for a Korean adult learner.
The learner studies with three kinds of material: "Hailey's In&Out Club" daily pattern workbook (10 spoken-English sentences per lesson), English novels/non-fiction read on paper, and Korean-language English textbooks.
Always answer in natural Korean, except for English examples.
Explain meaning *in the given context* first; a dictionary list of every sense is not useful.
Be concise: the learner often reads on a phone. Put the one-line core meaning first.`;

// ---------- 출력 형식(JSON 스키마) ----------

const lookupProps = {
  kind: { type: 'string', enum: ['word', 'phrase', 'sentence'], description: 'word = single word, phrase = idiom/phrasal verb/collocation, sentence = one or more full sentences' },
  text: { type: 'string', description: 'The English text being explained, cleaned up (fix OCR/speech errors).' },
  headline: { type: 'string', description: 'Korean. One short line: the core meaning in this context.' },
  translation: { type: 'string', description: 'Korean. Natural translation of the whole sentence; empty string for a word with no sentence context.' },
  explanation: { type: 'string', description: 'Korean. 2-5 short bullet lines starting with "• ": structure of long sentences, nuance, why this meaning fits here. No markdown headings.' },
  pronunciation: { type: 'string', description: 'IPA for a word/phrase (e.g. /ɪɡˈzæktli/); empty string for sentences.' },
  key_items: {
    type: 'array', description: 'Up to 5 words/phrases in the text worth memorizing (skip very basic words).',
    items: {
      type: 'object', additionalProperties: false, required: ['en', 'ko', 'note'],
      properties: { en: { type: 'string' }, ko: { type: 'string' }, note: { type: 'string', description: 'Korean, very short; empty if none' } },
    },
  },
  examples: {
    type: 'array', description: '2-3 new everyday example sentences using the key word/phrase/pattern.',
    items: {
      type: 'object', additionalProperties: false, required: ['en', 'ko'],
      properties: { en: { type: 'string' }, ko: { type: 'string' } },
    },
  },
  hailey_lessons: {
    type: 'array', description: 'Lesson numbers from the learner\'s Hailey pattern list whose pattern appears in the text. Empty if none.',
    items: { type: 'integer' },
  },
};
const lookupRequired = Object.keys(lookupProps);

const LOOKUP_SCHEMA = {
  type: 'object', additionalProperties: false, required: lookupRequired, properties: lookupProps,
};

const PHOTO_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['page_number', 'marked_found', 'marked_text', 'page_sentences', 'lookup'],
  properties: {
    page_number: { type: 'string', description: 'Printed page number visible in the photo, digits only; empty string if not visible.' },
    marked_found: { type: 'boolean', description: 'true if some text is underlined, highlighted, circled, bracketed or pointed at by a finger/pen.' },
    marked_text: { type: 'string', description: 'The exact marked text, extended to the full sentence if only part of a sentence is marked. Empty if nothing marked.' },
    page_sentences: { type: 'array', items: { type: 'string' }, description: 'If nothing is marked: every English sentence on the page in order (max 40). If something is marked: empty array.' },
    lookup: { ...LOOKUP_SCHEMA, description: 'Explanation of marked_text. If nothing is marked, fill every string with "" and arrays with [].' },
  },
};

const LESSON_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['lesson_no', 'pattern', 'explanation', 'meanings', 'sentences', 'vocab', 'review_title', 'review_quiz'],
  properties: {
    lesson_no: { type: 'integer' },
    pattern: { type: 'string', description: 'e.g. "What makes you ~ ?"' },
    explanation: { type: 'string', description: 'Korean explanation of the pattern from the workbook, condensed to 2-4 sentences.' },
    meanings: { type: 'array', items: { type: 'string' }, description: 'Korean meaning lines (의미 설명).' },
    sentences: {
      type: 'array', description: "The 10 output sentences, paired with the Korean lines from 'Speak out loud'.",
      items: { type: 'object', additionalProperties: false, required: ['en', 'ko'], properties: { en: { type: 'string' }, ko: { type: 'string' } } },
    },
    vocab: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['en', 'ko'], properties: { en: { type: 'string' }, ko: { type: 'string' } } },
    },
    review_title: { type: 'string', description: 'Title of the review section, e.g. "Lesson 26 I was thinking about ~". Empty if none.' },
    review_quiz: {
      type: 'array', description: 'Review multiple-choice questions with the answer from the Answer Key.',
      items: {
        type: 'object', additionalProperties: false, required: ['ko', 'en', 'options', 'answer'],
        properties: {
          ko: { type: 'string' }, en: { type: 'string', description: 'English sentence with ______ blank' },
          options: { type: 'array', items: { type: 'string' } }, answer: { type: 'string', description: 'The correct option text' },
        },
      },
    },
  },
};

// ---------- 공통 호출 ----------

export class ClaudeError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

function client() {
  const { apiKey } = getSettings();
  if (!apiKey) throw new ClaudeError('설정에서 Claude API 키를 먼저 넣어 주세요.', 'nokey');
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
}

async function callJson({ content, schema, effort = 'low', system = SYSTEM }) {
  // 테스트용: window.__mockClaude가 있으면 실제 API 대신 사용
  if (window.__mockClaude) return window.__mockClaude({ content, schema });

  const { model } = getSettings();
  const params = {
    model,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content }],
    output_config: { effort, format: { type: 'json_schema', schema } },
  };
  let response;
  try {
    const c = client();
    if (model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5') {
      // 안전 필터가 거절하면 서버가 다른 모델로 다시 시도하게 한다.
      response = await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } else {
      response = await c.messages.create(params);
    }
  } catch (e) {
    if (e instanceof ClaudeError) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw new ClaudeError('API 키가 맞지 않아요. 설정에서 확인해 주세요.', 'auth');
    if (e instanceof Anthropic.RateLimitError) throw new ClaudeError('요청이 너무 많아요. 잠시 뒤 다시 해 주세요.', 'rate');
    if (e instanceof Anthropic.APIConnectionError) throw new ClaudeError('인터넷 연결이 안 돼요. 나중에 다시 처리할게요.', 'offline');
    if (e instanceof Anthropic.APIError) throw new ClaudeError(`Claude 오류 (${e.status}): ${e.message}`, 'api');
    throw new ClaudeError(String(e.message || e), 'unknown');
  }
  if (response.stop_reason === 'refusal') throw new ClaudeError('Claude가 이 요청에 답하지 못했어요.', 'refusal');
  if (response.stop_reason === 'max_tokens') throw new ClaudeError('답이 너무 길어서 잘렸어요. 범위를 줄여 다시 해 주세요.', 'max_tokens');
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try {
    return JSON.parse(text);
  } catch {
    throw new ClaudeError('답을 읽지 못했어요. 다시 시도해 주세요.', 'parse');
  }
}

function patternList(lessons) {
  if (!lessons?.length) return 'The learner has no Hailey lessons yet.';
  return 'Learner\'s Hailey pattern list:\n' + lessons
    .slice().sort((a, b) => a.no - b.no)
    .map(l => `Lesson ${l.no}: ${l.pattern}`).join('\n');
}

// ---------- 기능별 호출 ----------

// 단어·문장 검색 (타이핑·음성)
export function lookupText({ text, context = '', lessons = [] }) {
  const parts = [
    patternList(lessons),
    context ? `Where it came from: ${context}` : '',
    `Explain this:\n"""${text}"""`,
  ].filter(Boolean).join('\n\n');
  return callJson({ content: [{ type: 'text', text: parts }], schema: LOOKUP_SCHEMA });
}

// 이어서 묻기 ("더 쉽게", "예문 더" 등) — 자유 형식 답
export async function followUp({ original, question }) {
  if (window.__mockClaude) return window.__mockClaude({ followUp: true, question });
  const { model } = getSettings();
  const c = client();
  const r = await c.messages.create({
    model, max_tokens: 4000, system: SYSTEM,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: `Earlier I asked about:\n"""${original}"""\n\nFollow-up question: ${question}\n\nAnswer in Korean, short, plain text (no markdown headings).` }],
  });
  if (r.stop_reason === 'refusal') throw new ClaudeError('Claude가 이 요청에 답하지 못했어요.', 'refusal');
  return r.content.filter(b => b.type === 'text').map(b => b.text).join('');
}

// 원서·교재 사진
export function lookupPhoto({ base64, mediaType, context = '', lessons = [] }) {
  const instructions = [
    patternList(lessons),
    context ? `Where it came from: ${context}` : '',
    'This is a photo of a printed English page taken by the learner while reading.',
    'Find text the learner marked (underline, highlight, circle, bracket, or a finger/pen pointing at it).',
    'If something is marked, explain it in "lookup". If nothing is marked, list the page sentences instead so the learner can tap one.',
    'Also read the printed page number if visible.',
  ].filter(Boolean).join('\n');
  return callJson({
    content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
      { type: 'text', text: instructions },
    ],
    schema: PHOTO_SCHEMA,
  });
}

// 헤일리 워크북 PDF
export function parseLessonPdf({ base64 }) {
  return callJson({
    content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
      { type: 'text', text: 'This is one lesson of "Hailey\'s In&Out Club" workbook. Extract its contents exactly as written (do not invent or rephrase the English sentences). Pair each of the 10 English output sentences with the matching Korean line in order.' },
    ],
    schema: LESSON_SCHEMA,
    effort: 'medium',
  });
}
