// 강세 분석: 음절마다 얼마나 크고(세기) 높고(음높이) 길게(길이) 났는지 재서 '두드러짐'을 계산한다.
// Azure 결과의 단어·음절 시작 시각(Offset)과 길이(Duration, 100ns 단위)로 녹음을 자른다.
const SR = 16000;
const TICK = 1e7;

// ---------- 소리 재기 ----------

function frameRms(x, s, n) {
  let sum = 0;
  for (let i = s; i < s + n && i < x.length; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / n);
}

// 자기상관으로 기본 주파수(음높이) 찾기. 목소리가 아니면 null
function framePitch(x, s, n) {
  const minLag = Math.floor(SR / 400), maxLag = Math.floor(SR / 70);
  if (s + n + maxLag > x.length) return null;
  let best = 0, bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let xy = 0, xx = 0, yy = 0;
    for (let i = s; i < s + n; i += 2) {
      const a = x[i], b = x[i + lag];
      xy += a * b; xx += a * a; yy += b * b;
    }
    const r = xy / Math.sqrt(xx * yy + 1e-12);
    if (r > best) { best = r; bestLag = lag; }
  }
  return best > 0.55 ? SR / bestLag : null;
}

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((p, q) => p - q);
  return s[Math.floor(s.length / 2)];
}

// 한 구간(음절)의 세기·음높이·길이
function measure(pcm, startSec, durSec, noiseDb) {
  const s0 = Math.max(0, Math.floor(startSec * SR));
  const s1 = Math.min(pcm.length, Math.floor((startSec + durSec) * SR));
  const win = 640, hop = 160;
  const dbs = [], pitches = [];
  for (let s = s0; s + win <= s1 || (s === s0 && s < s1); s += hop) {
    const n = Math.min(win, s1 - s);
    if (n < 160) break;
    const db = 20 * Math.log10(frameRms(pcm, s, n) + 1e-9);
    dbs.push(db);
    if (db > noiseDb + 12 && n === win) {
      const f0 = framePitch(pcm, s, win);
      if (f0) pitches.push(12 * Math.log2(f0 / 100)); // 반음 단위
    }
  }
  dbs.sort((a, b) => b - a);
  const loud = dbs.slice(0, Math.max(1, Math.ceil(dbs.length / 2)));
  return {
    energy: loud.length ? loud.reduce((a, b) => a + b, 0) / loud.length : null,
    pitch: median(pitches),
    dur: durSec,
  };
}

function zscores(vals) {
  const ok = vals.filter(v => v != null);
  if (ok.length < 2) return vals.map(v => (v == null ? null : 0));
  const m = ok.reduce((a, b) => a + b, 0) / ok.length;
  const sd = Math.sqrt(ok.reduce((a, b) => a + (b - m) ** 2, 0) / ok.length) || 1;
  return vals.map(v => (v == null ? null : (v - m) / sd));
}

// ---------- 분석 ----------

// azureJson: Azure 원본 응답, pcm: 16kHz Float32Array, refTokens: 원래 문장 단어들
export function analyzeStress(azureJson, pcm, refTokens) {
  const nb = azureJson?.NBest?.[0];
  if (!nb?.Words?.length || !pcm?.length) return null;
  // 잡음 바닥: 녹음 전체에서 조용한 쪽 10%
  const frames = [];
  for (let s = 0; s + 640 <= pcm.length; s += 640) frames.push(20 * Math.log10(frameRms(pcm, s, 640) + 1e-9));
  frames.sort((a, b) => a - b);
  const noiseDb = frames[Math.floor(frames.length * 0.1)] ?? -60;

  const norm = t => String(t).toLowerCase().replace(/[^a-z0-9']/g, '');
  const sylls = []; // 모든 음절 (문장 전체에서 비교)
  const words = [];
  let ri = 0;
  for (const w of nb.Words) {
    const pa = w.PronunciationAssessment || w;
    if (pa.ErrorType === 'Insertion') continue;
    // 원래 문장 단어와 순서대로 맞추기
    let idx = null;
    if (ri < refTokens.length && norm(refTokens[ri]) === norm(w.Word)) idx = ri++;
    if (pa.ErrorType === 'Omission' || w.Offset == null) { words.push({ ri: idx, w: w.Word, omitted: true, syl: [] }); continue; }
    const parts = (w.Syllables || []).filter(s => s.Offset != null && s.Duration);
    const segs = parts.length
      ? parts.map(s => ({ g: s.Grapheme || s.Syllable, start: s.Offset / TICK, dur: s.Duration / TICK }))
      : [{ g: w.Word, start: w.Offset / TICK, dur: w.Duration / TICK }];
    const word = { ri: idx, w: w.Word, syl: segs.map(seg => {
      const m = measure(pcm, seg.start, seg.dur, noiseDb);
      const o = { g: seg.g, ...m };
      sylls.push(o);
      return o;
    }) };
    words.push(word);
  }
  // 문장 전체에서 표준화 → 두드러짐
  const zE = zscores(sylls.map(s => s.energy));
  const zP = zscores(sylls.map(s => s.pitch));
  const zD = zscores(sylls.map(s => Math.log(s.dur)));
  sylls.forEach((s, i) => {
    const parts = [[zE[i], 0.45], [zP[i], 0.35], [zD[i], 0.2]].filter(p => p[0] != null);
    const wsum = parts.reduce((a, p) => a + p[1], 0) || 1;
    s.prom = parts.reduce((a, p) => a + p[0] * p[1], 0) / wsum;
  });
  for (const w of words) {
    if (w.omitted) continue;
    w.prom = Math.max(...w.syl.map(s => s.prom));
    if (w.syl.length >= 2) {
      const order = w.syl.map((s, i) => [s.prom, i]).sort((a, b) => b[0] - a[0]);
      w.stressIdx = order[0][1];
      w.margin = order[0][0] - order[1][0]; // 작으면 강세가 뚜렷하지 않음
    }
  }
  // 문장 안 강약 폭(실제 크기): 음절 세기(dB)와 음높이(반음)의 위아래 폭
  const range = vals => {
    const v = vals.filter(x => x != null).sort((a, b) => a - b);
    if (v.length < 3) return null;
    return +(v[Math.floor(v.length * 0.9)] - v[Math.floor(v.length * 0.1)]).toFixed(2);
  };
  // 저장용으로 작게
  const out = words.map(w => ({
    ri: w.ri, w: w.w, omitted: !!w.omitted,
    prom: w.prom != null ? +w.prom.toFixed(2) : null,
    syl: w.syl.map(s => s.g),
    stressIdx: w.stressIdx ?? null,
    margin: w.margin != null ? +w.margin.toFixed(2) : null,
  }));
  return { words: out, eRange: range(sylls.map(x => x.energy)), pRange: range(sylls.map(x => x.pitch)) };
}

// 원어민과 비교
export function compareStress(native, mine) {
  if (!native?.words || !mine?.words) return null;
  const nat = native;
  native = native.words;
  const me = mine;
  mine = mine.words;
  const byRi = new Map(native.filter(w => w.ri != null).map(w => [w.ri, w]));
  const rows = [];
  for (const m of mine) {
    if (m.ri == null) continue;
    const n = byRi.get(m.ri);
    if (!n) continue;
    const row = { ri: m.ri, w: m.w, native: n.prom, mine: m.omitted ? null : m.prom };
    // 단어 강세: 두 음절 이상이고 음절 수가 같을 때만
    if (n.syl.length >= 2 && n.syl.length === m.syl.length && n.stressIdx != null && m.stressIdx != null) {
      row.syl = n.syl;
      row.nIdx = n.stressIdx;
      row.mIdx = m.stressIdx;
      row.flat = m.margin < 0.25;           // 음절끼리 세기 차이가 거의 없음
      row.ok = !row.flat && m.stressIdx === n.stressIdx;
    }
    rows.push(row);
  }
  // 문장 강세: 원어민이 가장 힘준 단어들 vs 내가 가장 힘준 단어들
  const top = (key, k) => rows.filter(r => r[key] != null).sort((a, b) => b[key] - a[key]).slice(0, k).map(r => r.ri);
  const k = Math.max(2, Math.round(rows.length / 3));
  const nTop = new Set(top('native', k)), mTop = new Set(top('mine', k));
  for (const r of rows) { r.nFocus = nTop.has(r.ri); r.mFocus = mTop.has(r.ri); }
  // 강약 폭: 원어민 대비 내 세기·음높이 폭 (1 = 원어민만큼, 0.5 = 절반)
  const ratios = [];
  if (nat.eRange && me.eRange != null) ratios.push(me.eRange / nat.eRange);
  if (nat.pRange && me.pRange != null) ratios.push(me.pRange / nat.pRange);
  const flatness = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null;
  return { rows, flatness };
}

// WAV 파일(Blob) → 16kHz Float32
export async function wavToPcm(blob) {
  const buf = await blob.arrayBuffer();
  const v = new DataView(buf);
  let p = 12, rate = SR, bits = 16, ch = 1;
  while (p + 8 <= v.byteLength) {
    const id = String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
    const size = v.getUint32(p + 4, true);
    if (id === 'fmt ') { ch = v.getUint16(p + 10, true); rate = v.getUint32(p + 12, true); bits = v.getUint16(p + 22, true); }
    if (id === 'data') {
      const n = Math.floor(size / (bits / 8) / ch);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getInt16(p + 8 + i * ch * 2, true) / 32768;
      return rate === SR ? out : null;
    }
    p += 8 + size + (size % 2);
  }
  return null;
}
