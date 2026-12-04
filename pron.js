// 발음 연습: 마이크 녹음 → Azure 발음 평가, Azure 원어민 목소리
// Azure Speech 키는 기기마다 설정에 넣는다 (동기화 안 함).
import { getSettings } from './store.js';
import { analyzeStress, wavToPcm } from './stress.js';

export class PronError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export function azureReady() {
  const s = getSettings();
  return !!(s.azKey && s.azRegion);
}

// ---------------- 녹음 (16kHz 모노 WAV) ----------------

export class Recorder {
  constructor(onLevel) { this.onLevel = onLevel; this.chunks = []; }

  async start() {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      throw new PronError(e?.name === 'NotAllowedError'
        ? '마이크 권한이 꺼져 있어요. 브라우저(사파리) 설정에서 마이크를 허용해 주세요.'
        : '마이크를 열지 못했어요.', 'mic');
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    await this.ctx.resume?.();
    this.rate = this.ctx.sampleRate;
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = e => {
      const d = e.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(d));
      if (this.onLevel) {
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] * d[i];
        this.onLevel(Math.min(1, Math.sqrt(sum / (d.length / 4)) * 4));
      }
    };
    this.src.connect(this.proc);
    this.proc.connect(this.ctx.destination);
    this.startedAt = Date.now();
  }

  async stop() {
    this.proc?.disconnect();
    this.src?.disconnect();
    this.stream?.getTracks().forEach(t => t.stop());
    await this.ctx?.close().catch(() => {});
    const seconds = (Date.now() - (this.startedAt || Date.now())) / 1000;
    const pcm = downsample(concat(this.chunks), this.rate, 16000);
    return { wav: encodeWav(pcm, 16000), pcm, seconds };
  }
}

function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function downsample(data, from, to) {
  if (from === to) return data;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(data.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const s = Math.floor(i * ratio), e = Math.min(data.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = s; j < e; j++) sum += data[j];
    out[i] = sum / Math.max(1, e - s);
  }
  return out;
}

function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// ---------------- Azure 발음 평가 ----------------

function b64json(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  bytes.forEach(b => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

async function azureFetch(url, opts) {
  let res;
  try {
    res = await fetch(url, opts);
  } catch {
    throw new PronError('Azure에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', 'offline');
  }
  if (res.status === 401 || res.status === 403) throw new PronError('Azure 키나 지역이 맞지 않아요. 설정에서 확인해 주세요.', 'auth');
  if (res.status === 429) throw new PronError('Azure 무료 사용량을 넘었거나 너무 자주 요청했어요. 잠시 뒤 다시 해 주세요.', 'rate');
  return res;
}

export async function assess(wav, referenceText) {
  if (window.__mockAzure) { const j = await window.__mockAzure(referenceText, wav); const r = parseResult(j, referenceText); r.raw = j; return r; }
  const { azKey, azRegion } = getSettings();
  if (!azKey) throw new PronError('설정에서 Azure 음성 키를 먼저 넣어 주세요.', 'nokey');
  const url = `https://${azRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed`;
  const params = {
    ReferenceText: referenceText, GradingSystem: 'HundredMark', Granularity: 'Phoneme',
    Dimension: 'Comprehensive', EnableMiscue: true, PhonemeAlphabet: 'IPA', EnableProsodyAssessment: true,
  };
  const send = p => azureFetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': azKey,
      'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
      'Pronunciation-Assessment': b64json(p),
      Accept: 'application/json',
    },
    body: wav,
  });
  let res = await send(params);
  if (res.status === 400) { // 운율 평가를 지원하지 않는 경우 빼고 다시
    delete params.EnableProsodyAssessment;
    res = await send(params);
  }
  if (!res.ok) throw new PronError(`Azure 오류 (${res.status})`, 'api');
  const json = await res.json();
  if (json.RecognitionStatus && json.RecognitionStatus !== 'Success') {
    throw new PronError(json.RecognitionStatus === 'NoMatch' || json.RecognitionStatus === 'InitialSilenceTimeout'
      ? '말소리가 잘 안 들렸어요. 마이크 가까이에서 다시 말해 주세요.' : `인식 실패 (${json.RecognitionStatus})`, 'nomatch');
  }
  const r = parseResult(json, referenceText);
  r.raw = json; // 강세 분석용 (저장하지 않음)
  return r;
}

// Azure 응답 → 앱에서 쓰는 간단한 모양
export function parseResult(json, referenceText) {
  const nb = json.NBest?.[0];
  if (!nb) throw new PronError('말소리가 잘 안 들렸어요. 다시 말해 주세요.', 'nomatch');
  const pa = nb.PronunciationAssessment || nb;
  const round = x => (typeof x === 'number' ? Math.round(x) : null);
  let monotone = false;
  const words = (nb.Words || []).map(w => {
    const wp = w.PronunciationAssessment || w;
    const pros = wp.Feedback?.Prosody || {};
    const breakErr = (pros.Break?.ErrorTypes || []).find(t => t && t !== 'None') || null;
    if ((pros.Intonation?.ErrorTypes || []).includes('Monotone')) monotone = true;
    return {
      w: w.Word,
      a: round(wp.AccuracyScore),
      e: wp.ErrorType || 'None',
      br: breakErr, // UnexpectedBreak(끊지 말 곳에서 끊음) / MissingBreak(쉬어야 할 곳에서 안 쉼)
      ph: (w.Phonemes || []).map(p => [p.Phoneme, round((p.PronunciationAssessment || p).AccuracyScore)]),
      sy: (w.Syllables || []).map(s => [s.Grapheme || s.Syllable, round((s.PronunciationAssessment || s).AccuracyScore)]),
    };
  });
  // 화면에는 원래 문장의 대소문자·문장부호 그대로 보여준다 (덧붙인 단어 제외, 순서대로 맞춤)
  const tokens = referenceText.split(/\s+/).filter(Boolean);
  let ti = 0;
  for (const w of words) {
    if (w.e === 'Insertion') continue;
    const tok = tokens[ti];
    if (tok && tok.toLowerCase().replace(/[^a-z0-9']/g, '') === String(w.w).toLowerCase().replace(/[^a-z0-9']/g, '')) {
      w.d = tok; ti++;
    }
  }
  return {
    text: referenceText,
    heard: nb.Display || json.DisplayText || '',
    scores: {
      pron: round(pa.PronScore), acc: round(pa.AccuracyScore), flu: round(pa.FluencyScore),
      comp: round(pa.CompletenessScore), pros: round(pa.ProsodyScore),
    },
    words,
    monotone,
  };
}

// ---------------- Azure 원어민 목소리 ----------------

export const VOICES = [
  ['en-US-AvaNeural', '여성 (Ava, 미국)'],
  ['en-US-AndrewNeural', '남성 (Andrew, 미국)'],
  ['en-GB-SoniaNeural', '여성 (Sonia, 영국)'],
];

const ttsCache = new Map();
function xmlEsc(s) { return s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c])); }

export async function ttsUrl(text, slow = false) {
  const { azKey, azRegion, azVoice } = getSettings();
  const voice = azVoice || VOICES[0][0];
  const key = `${voice}|${slow}|${text}`;
  if (ttsCache.has(key)) return ttsCache.get(key);
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="${voice}">`
    + `<prosody rate="${slow ? '-25%' : '0%'}">${xmlEsc(text)}</prosody></voice></speak>`;
  const res = await azureFetch(`https://${azRegion}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': azKey,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
    },
    body: ssml,
  });
  if (!res.ok) throw new PronError(`Azure 목소리 오류 (${res.status})`, 'api');
  const url = URL.createObjectURL(await res.blob());
  ttsCache.set(key, url);
  return url;
}

// ---------------- 원어민 강세 (문장마다 한 번만 분석해서 기억) ----------------

const STRESS_KEY = 'english-study-native-stress-v2';
function stressCache() { try { return JSON.parse(localStorage.getItem(STRESS_KEY) || '{}'); } catch { return {}; } }

async function ttsWav(text) {
  const { azKey, azRegion, azVoice } = getSettings();
  const voice = azVoice || VOICES[0][0];
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="${voice}">${xmlEsc(text)}</voice></speak>`;
  const res = await azureFetch(`https://${azRegion}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': azKey, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'riff-16khz-16bit-mono-pcm' },
    body: ssml,
  });
  if (!res.ok) throw new PronError(`Azure 목소리 오류 (${res.status})`, 'api');
  return res.blob();
}

export async function nativeStress(text) {
  const voice = getSettings().azVoice || VOICES[0][0];
  const key = `${voice}|${text}`;
  const cache = stressCache();
  if (cache[key]) return cache[key];
  const wav = window.__mockNativeWav ? await window.__mockNativeWav(text) : await ttsWav(text);
  const r = await assess(wav, text);
  const pcm = await wavToPcm(wav);
  const result = analyzeStress(r.raw, pcm, text.split(/\s+/).filter(Boolean));
  if (result) {
    const keys = Object.keys(cache);
    if (keys.length > 300) delete cache[keys[0]];
    cache[key] = result;
    try { localStorage.setItem(STRESS_KEY, JSON.stringify(cache)); } catch { /* 가득 차면 기억 안 함 */ }
  }
  return result;
}

// ---------------- 말한 것을 글로 (검색·원서·대화 입력용) ----------------
export async function transcribe(wav, lang = 'en-US') {
  if (window.__mockTranscribe) return window.__mockTranscribe(wav, lang);
  const { azKey, azRegion } = getSettings();
  const url = `https://${azRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${lang}&format=simple`;
  const res = await azureFetch(url, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': azKey, 'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000', Accept: 'application/json' },
    body: wav,
  });
  if (!res.ok) throw new PronError(`Azure 오류 (${res.status})`, 'api');
  const json = await res.json();
  if (json.RecognitionStatus !== 'Success' || !json.DisplayText) {
    throw new PronError('말소리를 알아듣지 못했어요. 마이크 가까이에서 다시 말해 주세요.', 'nomatch');
  }
  return json.DisplayText;
}
