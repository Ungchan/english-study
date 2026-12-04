import { state, load, save, saveNow, replaceAll, uid, nowIso, getSettings, setSettings, touch, hooks } from './store.js';
import { sync, scheduleSync, syncEnabled, onSyncChange } from './sync.js';
import { newSrs, grade, isDue, nextLabel, pullForward, dayStart } from './srs.js';
import { lookupText, lookupPhoto, parseLessonPdf, followUp, chatReply, summarizeNote, pronunciationCoach, ClaudeError } from './claude.js';
import { Recorder, assess, ttsUrl, azureReady, VOICES, nativeStress, transcribe } from './pron.js';
import { analyzeStress, compareStress } from './stress.js';

// ====================== 작은 도우미 ======================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const view = $('#view');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function fmtDate(iso) {
  const d = new Date(iso);
  const today = dayStart();
  const diff = Math.round((dayStart(d) - today) / 86400000);
  if (diff === 0) return `오늘 ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff === -1) return '어제';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function daysSince(iso) {
  if (!iso) return null;
  return Math.round((dayStart() - dayStart(new Date(iso))) / 86400000);
}

// 아이폰·아이패드: 다른 앱에서 '공유'로 보내기가 안 되므로 안내 문구를 바꾼다.
const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

const SOURCE_LABEL = { hailey: '헤일리', book: '원서', textbook: '교재', paper: '논문', other: '기타', note: '질문 노트', pron: '발음' };

function sourceText(src) {
  if (!src) return '';
  if (src.type === 'book') {
    const b = state.db.books.find(x => x.id === src.bookId);
    return `${b ? b.title : '원서'}${src.page ? ' p.' + src.page : ''}`;
  }
  if (src.type === 'hailey') return `헤일리 Lesson ${src.lessonNo}`;
  if (src.type === 'note') {
    const n = state.db.notes.find(x => x.id === src.noteId);
    return n ? `📝 ${n.title}` : '질문 노트';
  }
  return SOURCE_LABEL[src.type] || '';
}

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// ---------- 발음 듣기 (기기 내장 음성) ----------
let enVoice = null;
function pickVoice() {
  const voices = speechSynthesis.getVoices();
  enVoice = voices.find(v => v.lang === 'en-US' && /Google|Samsung|Natural/i.test(v.name))
    || voices.find(v => v.lang === 'en-US') || voices.find(v => v.lang.startsWith('en')) || null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.onvoiceschanged = pickVoice;
}
function speak(text, rate = 0.95) {
  if (!('speechSynthesis' in window)) return toast('이 기기는 읽어주기를 지원하지 않아요');
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  if (enVoice) u.voice = enVoice;
  u.rate = rate;
  speechSynthesis.speak(u);
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-speak]');
  if (b) { e.preventDefault(); e.stopPropagation(); speak(b.dataset.speak); }
});
const spk = text => `<button class="speak" data-speak="${esc(text)}" title="듣기">🔊</button>`;

// ---------- 바텀시트 ----------
function openSheet(html) {
  $('#sheetBody').onclick = null; // 이전 상자의 클릭 처리 지우기
  $('#sheetBody').innerHTML = `<button class="ghost sheet-close" data-close>닫기 ✕</button>` + html;
  $('#sheet').hidden = false;
  $('#sheetBody').scrollTop = 0;
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheetBody').innerHTML = '';
  speechSynthesis?.cancel();
}
$('#sheetBackdrop').addEventListener('click', closeSheet);
$('#sheetBody').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(); });

// ====================== 카드·기록 저장 ======================

function makeCard({ type, front, back, ctx = '', source, lookupId = null, lessonId = null }) {
  const card = { id: uid(), type, front, back, ctx, source, lookupId, lessonId,
    createdAt: nowIso(), updatedAt: nowIso(), srs: newSrs() };
  state.db.cards.push(card);
  return card;
}

function findRepeat(text) {
  const n = normalize(text);
  if (!n || n.split(' ').length > 6) return null; // 단어·짧은 표현만
  return state.db.lookups.find(l => l.result && l.result.kind !== 'sentence' && normalize(l.result.text) === n);
}

// Claude 결과를 기록에 저장하고 복습 카드를 만든다.
function saveLookup(result, input, source) {
  const repeatOf = result.kind !== 'sentence' ? findRepeat(result.text) : null;
  const entry = { id: uid(), createdAt: nowIso(), input, source, result, seen: false,
    repeatOf: repeatOf ? repeatOf.id : null };
  state.db.lookups.unshift(entry);

  if (repeatOf) {
    // 이미 찾았던 단어: 새 카드 대신 기존 카드를 오늘 복습으로 당긴다.
    const card = state.db.cards.find(c => c.lookupId === repeatOf.id && !c.deleted);
    if (card) { card.srs = pullForward(card.srs); card.updatedAt = nowIso(); entry.cardId = card.id; }
  } else if (result.kind === 'sentence') {
    const c = makeCard({ type: 'sentence', front: result.text,
      back: (result.translation || result.headline), ctx: result.headline, source, lookupId: entry.id });
    entry.cardId = c.id;
  } else {
    const c = makeCard({ type: 'word', front: result.text, back: result.headline,
      ctx: input.context || '', source, lookupId: entry.id });
    entry.cardId = c.id;
  }

  // 원서 진도: 사진에서 읽은 쪽수
  if (source?.type === 'book') {
    const b = state.db.books.find(x => x.id === source.bookId);
    if (b) {
      b.lastReadAt = nowIso(); touch(b);
      const p = parseInt(source.page, 10);
      if (p && (!b.currentPage || p > b.currentPage)) b.currentPage = p;
    }
  }
  save();
  updateBadge();
  return entry;
}

// ====================== 결과 화면 ======================

function renderResult(entry) {
  const r = entry.result;
  const src = sourceText(entry.source);
  const repeat = entry.repeatOf ? state.db.lookups.find(l => l.id === entry.repeatOf) : null;
  const card = entry.cardId ? state.db.cards.find(c => c.id === entry.cardId) : null;
  const lessons = (r.hailey_lessons || []).map(no => state.db.lessons.find(l => l.no === no)).filter(Boolean);

  return `<div class="result" data-entry="${entry.id}">
    <div class="row small muted">${src ? `<span class="chip">${esc(src)}</span>` : ''}<span>${fmtDate(entry.createdAt)}</span></div>
    <div class="src">${esc(r.text)} ${spk(r.text)}</div>
    ${r.pronunciation ? `<div class="ipa">${esc(r.pronunciation)}</div>` : ''}
    <div class="headline">${esc(r.headline)}</div>
    ${repeat ? `<div class="notice">🔁 전에 찾았던 표현이에요 (${esc(sourceText(repeat.source) || fmtDate(repeat.createdAt))}). 오늘 복습에 다시 넣었어요.</div>` : ''}
    ${lessons.map(l => `<div class="notice">💜 헤일리 Lesson ${l.no} <b>${esc(l.pattern)}</b> 패턴이 나왔어요!</div>`).join('')}
    ${r.translation && r.kind !== 'word' ? `<div class="translation">${esc(r.translation)}</div>` : ''}
    <details ${innerWidth > 700 ? 'open' : ''}><summary class="muted small">자세히 보기</summary>
      ${r.explanation ? `<div class="explain">${esc(r.explanation)}</div>` : ''}
      ${r.key_items?.length ? `<h3>외워 둘 표현</h3>${r.key_items.map((k, i) => `
        <div class="item"><div class="grow"><b>${esc(k.en)}</b> ${spk(k.en)} — ${esc(k.ko)}
        ${k.note ? `<div class="small muted">${esc(k.note)}</div>` : ''}</div>
        <button class="tiny" data-addkey="${i}">+ 복습</button></div>`).join('')}` : ''}
      ${r.examples?.length ? `<h3>예문</h3>${r.examples.map(x => `
        <div class="item"><div class="grow">${esc(x.en)} ${spk(x.en)}<div class="small muted">${esc(x.ko)}</div></div></div>`).join('')}` : ''}
    </details>
    <div class="row small" style="margin-top:10px">
      ${card ? `<span class="chip good">복습에 들어갔어요</span><button class="tiny" data-rmcard="${card.id}">빼기</button>` : ''}
    </div>
    <h3>더 물어보기</h3>
    <div class="row">
      <button class="tiny" data-fq="더 쉽게 설명해 줘">더 쉽게</button>
      <button class="tiny" data-fq="이 표현으로 일상 예문 3개 더 만들어 줘">예문 더</button>
      <button class="tiny" data-fq="비슷한 표현과 차이를 알려 줘">비슷한 표현</button>
    </div>
    <div class="row" style="margin-top:6px"><input type="text" class="grow" data-fqinput placeholder="궁금한 걸 적어 주세요"><button class="tiny primary" data-fqsend>묻기</button></div>
    <div data-fqout>${(entry.followups || []).map(f => `<div class="card small"><b>Q. ${esc(f.q)}</b><div class="explain">${esc(f.a)}</div></div>`).join('')}</div>
  </div>`;
}

function showEntry(entry) {
  if (!entry.seen) { entry.seen = true; touch(entry); }
  save();
  openSheet(renderResult(entry));
  bindResult(entry);
}

function bindResult(entry) {
  const root = $(`[data-entry="${entry.id}"]`);
  if (!root) return;
  root.addEventListener('click', async e => {
    const add = e.target.closest('[data-addkey]');
    if (add) {
      const k = entry.result.key_items[+add.dataset.addkey];
      makeCard({ type: 'word', front: k.en, back: k.ko, ctx: entry.result.text, source: entry.source, lookupId: entry.id });
      save(); updateBadge();
      add.textContent = '✓ 넣음'; add.disabled = true;
      return;
    }
    const rm = e.target.closest('[data-rmcard]');
    if (rm) {
      const c = state.db.cards.find(x => x.id === rm.dataset.rmcard);
      if (c) { c.deleted = true; c.updatedAt = nowIso(); }
      entry.cardId = null; touch(entry); save(); updateBadge();
      rm.parentElement.innerHTML = '<span class="chip warn">복습에서 뺐어요</span>';
      return;
    }
    const fq = e.target.closest('[data-fq]');
    const send = e.target.closest('[data-fqsend]');
    if (fq || send) {
      const input = $('[data-fqinput]', root);
      const q = fq ? fq.dataset.fq : input.value.trim();
      if (!q) return;
      const out = $('[data-fqout]', root);
      out.insertAdjacentHTML('beforeend', '<div class="spinner"></div>');
      try {
        const a = await followUp({ original: entry.result.text, question: q });
        entry.followups = [...(entry.followups || []), { q, a }]; touch(entry);
        save();
        out.querySelector('.spinner')?.remove();
        out.insertAdjacentHTML('beforeend', `<div class="card small"><b>Q. ${esc(q)}</b><div class="explain">${esc(a)}</div></div>`);
        input.value = '';
      } catch (err) {
        out.querySelector('.spinner')?.remove();
        toast(err.message || String(err));
      }
    }
  });
}

// ====================== 요청 처리 (텍스트·사진) ======================

let busy = 0;
function setBusy(delta) {
  busy += delta;
  $('#title').textContent = busy > 0 ? `영어 공부 · 처리 중 ${busy}` : '영어 공부';
}

function currentBookSource(page = '') {
  const { activeBookId } = getSettings();
  return activeBookId ? { type: 'book', bookId: activeBookId, page } : { type: 'other' };
}

async function runText({ text, kind = 'text', source, context = '', show = true }) {
  setBusy(1);
  if (show) openSheet('<div class="spinner"></div><p class="center muted">해석하는 중…</p>');
  try {
    const result = await lookupText({ text, context, lessons: state.db.lessons });
    const entry = saveLookup(result, { kind, text, context }, source);
    if (show && !$('#sheet').hidden) showEntry(entry); else toast('저장했어요: ' + result.headline);
    rerender();
  } catch (err) {
    handleFail(err, { kind: 'text', text, inputKind: kind, source, context });
    if (show) closeSheet();
  } finally { setBusy(-1); }
}

async function runPhoto({ base64, mediaType, source, show = true }) {
  setBusy(1);
  if (show) openSheet('<div class="spinner"></div><p class="center muted">사진을 읽는 중…</p>');
  try {
    const context = source.type === 'book' ? `the book "${sourceText({ ...source, page: '' })}"` : (SOURCE_LABEL[source.type] || '');
    const r = await lookupPhoto({ base64, mediaType, context, lessons: state.db.lessons });
    const src = { ...source, page: r.page_number || source.page || '' };
    if (r.marked_found && r.lookup?.text) {
      const entry = saveLookup(r.lookup, { kind: 'photo', text: r.marked_text, context }, src);
      if (show && !$('#sheet').hidden) showEntry(entry); else toast('저장했어요: ' + r.lookup.headline);
    } else {
      // 표시가 없으면 문장 목록에서 고르게 한다.
      if (src.type === 'book') saveLookupPageOnly(src);
      const pick = sentences => `<h2>어느 문장이 궁금하세요?</h2>
        <p class="small muted">밑줄이나 손가락 표시를 못 찾았어요${src.page ? ` (p.${esc(src.page)})` : ''}. 눌러서 고르세요.</p>
        <ul class="list">${sentences.map((s, i) => `<li data-pick="${i}">${esc(s)}</li>`).join('')}</ul>`;
      const sentences = r.page_sentences || [];
      if (!sentences.length) throw new ClaudeError('사진에서 영어 문장을 찾지 못했어요. 더 가까이 찍어 주세요.', 'empty');
      openSheet(pick(sentences));
      $('#sheetBody').onclick = e => {
        const li = e.target.closest('[data-pick]');
        if (li) runText({ text: sentences[+li.dataset.pick], kind: 'photo', source: src, context });
      };
    }
    rerender();
  } catch (err) {
    handleFail(err, { kind: 'photo', base64, mediaType, source });
    if (show) closeSheet();
  } finally { setBusy(-1); }
}

function saveLookupPageOnly(src) {
  const b = state.db.books.find(x => x.id === src.bookId);
  if (!b) return;
  b.lastReadAt = nowIso(); touch(b);
  const p = parseInt(src.page, 10);
  if (p && (!b.currentPage || p > b.currentPage)) b.currentPage = p;
  save();
}

function handleFail(err, job) {
  if (err instanceof ClaudeError && (err.kind === 'offline' || err.kind === 'rate')) {
    state.db.queue.push({ id: uid(), createdAt: nowIso(), ...job });
    save();
    toast(err.message + ' (대기함에 넣었어요)');
  } else {
    toast(err.message || String(err), 4000);
  }
}

let draining = false;
async function drainQueue() {
  if (draining || !navigator.onLine || !state.db.queue.length || !getSettings().apiKey) return;
  draining = true;
  const jobs = state.db.queue.splice(0);
  save();
  for (const j of jobs) {
    if (j.kind === 'text') await runText({ text: j.text, kind: j.inputKind, source: j.source, context: j.context, show: false });
    else if (j.kind === 'photo') await runPhoto({ base64: j.base64, mediaType: j.mediaType, source: j.source, show: false });
  }
  draining = false;
}

// 사진을 1600px 이하 JPEG로 줄여서 보낸다.
async function fileToJpegBase64(file, max = 1600) {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  return { base64: dataUrl.split(',')[1], mediaType: 'image/jpeg' };
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1]);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}

// ---------- 사진 입력 ----------
let photoTarget = null; // 'book' | 'ask'
function pickPhoto(target, camera = true) {
  photoTarget = target;
  (camera ? $('#photoInput') : $('#galleryInput')).click();
}
async function onPhotoChosen(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const { base64, mediaType } = await fileToJpegBase64(file);
  const source = photoTarget === 'book' ? currentBookSource() : { type: askSource };
  const show = !(photoTarget === 'book' && getSettings().bookMode === 'later');
  if (!show) toast('찍었어요. 뒤에서 해석해 둘게요 📚');
  runPhoto({ base64, mediaType, source, show });
}
$('#photoInput').addEventListener('change', onPhotoChosen);
$('#galleryInput').addEventListener('change', onPhotoChosen);

// ---------- 음성 입력 (한 번 눌러 시작, 다시 눌러 끝) ----------
// Azure 키가 있으면 Azure로 알아듣고(아이폰에서도 잘 됨), 없으면 브라우저 음성 인식을 쓴다.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function bindHoldToTalk(btn, onText, lang = 'en-US') {
  const label = btn.querySelector('em');
  const idle = '눌러서 말하기';
  label.textContent = idle;
  let rec = null, busy = false, timer = null, best = '';
  const reset = () => { btn.classList.remove('rec'); label.textContent = idle; clearTimeout(timer); };

  async function startAzure() {
    rec = new Recorder();
    try { await rec.start(); } catch (err) { rec = null; return toast(err.message, 5000); }
    btn.classList.add('rec');
    label.textContent = '듣는 중… 다 말하면 누르기';
    timer = setTimeout(() => btn.click(), 30000);
  }
  async function stopAzure() {
    const r = rec; rec = null; reset();
    const out = await r.stop();
    if (out.seconds < 0.5) return toast('너무 짧아요. 말한 뒤에 다시 눌러 주세요.');
    busy = true; label.textContent = '알아듣는 중…';
    try { onText(await transcribe(out.wav, lang)); }
    catch (err) { toast(err.message || String(err), 5000); }
    finally { busy = false; label.textContent = idle; }
  }
  function startBrowser() {
    if (!SR) return toast('이 브라우저는 음성 인식이 안 돼요. 설정에 Azure 음성 키를 넣으면 쓸 수 있어요.', 5000);
    best = '';
    rec = new SR();
    rec.lang = lang; rec.interimResults = true; rec.continuous = true;
    rec.onresult = ev => {
      let t = '';
      for (const r of ev.results) t += r[0].transcript;
      best = t; // 아이폰은 '확정' 표시 없이 끝나는 경우가 있어 마지막 들은 글을 그대로 쓴다
      label.textContent = t || '듣는 중…';
    };
    rec.onerror = ev => { if (!['aborted', 'no-speech'].includes(ev.error)) toast('음성 인식 오류: ' + ev.error + ' (설정에 Azure 키를 넣으면 더 잘 돼요)', 5000); };
    rec.onend = () => { rec = null; reset(); const t = best.trim(); if (t) onText(t); };
    btn.classList.add('rec');
    label.textContent = '듣는 중… 다 말하면 누르기';
    rec.start();
    timer = setTimeout(() => rec?.stop(), 30000);
  }
  btn.addEventListener('click', e => {
    e.preventDefault();
    if (busy) return;
    if (azureReady()) return rec ? stopAzure() : startAzure();
    if (rec) rec.stop(); else startBrowser();
  });
  btn.addEventListener('contextmenu', e => e.preventDefault());
}

// 음성으로 들은 문장은 먼저 확인받는다.
function confirmSpoken(text, source) {
  openSheet(`<h2>이렇게 들었어요</h2>
    <p class="small muted">틀린 단어가 있으면 고쳐 주세요.</p>
    <textarea id="spoken">${esc(text)}</textarea>
    <button class="primary full" id="spokenGo" style="margin-top:10px">해석하기</button>`);
  $('#spokenGo').onclick = () => {
    const t = $('#spoken').value.trim();
    if (t) runText({ text: t, kind: 'voice', source });
  };
}

// ====================== 화면들 ======================

function dueCards() {
  return state.db.cards.filter(c => isDue(c)).sort((a, b) => new Date(a.srs.due) - new Date(b.srs.due));
}

function updateBadge() {
  const n = dueCards().length;
  const b = $('#dueBadge');
  b.hidden = n === 0;
  b.textContent = n > 99 ? '99+' : n;
}

function reviewStreak() {
  const days = new Set(state.db.cards.filter(c => c.srs.lastReviewed).map(c => +dayStart(new Date(c.srs.lastReviewed))));
  let d = +dayStart(), n = 0;
  if (!days.has(d)) d -= 86400000; // 오늘 아직 안 했으면 어제부터 센다
  while (days.has(d)) { n++; d -= 86400000; }
  return n;
}

const screens = {};

screens.home = () => {
  const due = dueCards().length;
  const lessons = [...state.db.lessons].sort((a, b) => b.no - a.no);
  const last = lessons[0];
  const book = state.db.books.find(b => b.id === getSettings().activeBookId);
  const unseen = state.db.lookups.filter(l => !l.seen).length;
  const streak = reviewStreak();
  const recent = [
    ...state.db.lookups.slice(0, 5).map(l => ({ at: l.createdAt, html: `<li data-open="${l.id}">
      <div class="en">${esc(l.result.text.slice(0, 80))}</div>
      <div class="small muted">${esc(l.result.headline)} · ${esc(sourceText(l.source))}</div></li>` })),
    ...state.db.notes.slice(0, 5).map(n => ({ at: n.createdAt, html: `<li data-opennote="${n.id}">
      <div class="en">📝 ${esc(n.title)}</div><div class="small muted">${esc(n.core)}</div></li>` })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5);
  const pct = book?.totalPages ? Math.min(100, Math.round((book.currentPage || 0) / book.totalPages * 100)) : null;
  const ds = book ? daysSince(book.lastReadAt) : null;

  view.innerHTML = `
    <a class="card btn" href="#review" style="display:block;text-align:left">
      <h2>오늘 복습</h2>
      <div class="row"><div class="big">${due}</div><div class="grow muted">개 남음</div>
      ${streak ? `<span class="chip good">🔥 ${streak}일 연속</span>` : ''}</div>
    </a>
    <div class="card">
      <h2>헤일리 인앤아웃</h2>
      ${last ? `<div class="row"><b>Lesson ${last.no}</b><span class="grow">${esc(last.pattern)}</span></div>
        <div class="small muted">${fmtDate(last.importedAt)} 가져옴 · 모두 ${lessons.length}개 레슨</div>`
        : `<div class="muted">아직 가져온 레슨이 없어요.</div>`}
      <button class="full" style="margin-top:10px" id="homePdf">📄 워크북 PDF 가져오기</button>
    </div>
    <div class="card">
      <h2>원서</h2>
      ${book ? `<div class="row"><b class="grow">${esc(book.title)}</b>${pct !== null ? `<span>${pct}%</span>` : ''}</div>
        ${pct !== null ? `<div class="progress" style="margin:8px 0"><i style="width:${pct}%"></i></div>` : ''}
        <div class="small muted">p.${book.currentPage || '?'}${book.totalPages ? ' / ' + book.totalPages : ''}
        ${ds === null ? '' : ds === 0 ? ' · 오늘 읽음' : ` · <span style="color:var(--warn)">${ds}일째 안 읽음</span>`}</div>`
        : `<div class="muted">읽고 있는 책을 등록해 주세요.</div>`}
      ${unseen ? `<div class="notice" style="margin-top:8px">📥 아직 안 본 해석 ${unseen}개</div>` : ''}
    </div>
    <div class="card">
      <h2>최근 찾아본 것</h2>
      ${recent.length ? `<ul class="list">${recent.map(r => r.html).join('')}</ul>`
        : '<div class="muted">검색이나 원서 탭에서 물어보면 여기에 쌓여요.</div>'}
    </div>
    ${!getSettings().apiKey ? `<a class="card btn primary" href="#settings" style="display:block">⚙️ 먼저 설정에서 Claude API 키를 넣어 주세요</a>` : ''}
    ${state.db.queue.length ? `<div class="notice">⏳ 대기 중인 요청 ${state.db.queue.length}개 (인터넷 연결되면 자동 처리)</div>` : ''}
  `;
  $('#homePdf').onclick = () => $('#pdfInput').click();
};

let askSource = 'other';
let askMode = 'lookup'; // lookup = 한 번에 해석, chat = 대화하기, import = 챗봇 대화 가져오기
let importDraft = '';

function askModeBar() {
  return `<div class="row" style="justify-content:center;margin-bottom:12px"><div class="seg" id="askMode">
    ${[['lookup', '해석'], ['chat', '대화하기'], ['import', '대화 가져오기']].map(([k, t]) =>
      `<button data-mode="${k}" class="${askMode === k ? 'on' : ''}">${t}</button>`).join('')}</div></div>`;
}
function bindAskMode() {
  $('#askMode').onclick = e => {
    const b = e.target.closest('[data-mode]');
    if (b) { askMode = b.dataset.mode; rerender(); }
  };
}

screens.ask = () => {
  if (askMode === 'chat') return screens.chat();
  if (askMode === 'import') return screens.importChat();
  const recent = state.db.lookups.filter(l => l.source?.type !== 'book').slice(0, 15);
  view.innerHTML = askModeBar() + `
    <div class="card">
      <textarea id="askText" placeholder="단어나 문장을 입력하세요 (붙여넣기 가능)"></textarea>
      <label>어디서 나왔나요?</label>
      <div class="seg" id="askSrc">${['other', 'textbook', 'paper', 'hailey'].map(k =>
        `<button data-src="${k}" class="${askSource === k ? 'on' : ''}">${SOURCE_LABEL[k]}</button>`).join('')}</div>
      <div class="row" style="margin-top:12px">
        <button id="askPaste">📋 붙여넣고 해석</button>
        <button class="primary grow" id="askGo">해석하기</button>
      </div>
    </div>
    <div class="bigbtns">
      <button class="bigbtn" id="askMic"><span>🎤</span><em>눌러서 말하기</em></button>
      <button class="bigbtn" id="askCam"><span>📷</span>사진으로</button>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>최근 기록</h2>
      ${recent.length ? `<ul class="list">${recent.map(l => `<li data-open="${l.id}">
        <div class="en">${esc(l.result.text.slice(0, 80))}</div>
        <div class="small muted">${esc(l.result.headline)} · ${fmtDate(l.createdAt)}</div></li>`).join('')}</ul>`
        : '<div class="muted">아직 없어요.</div>'}
    </div>`;
  $('#askSrc').onclick = e => {
    const b = e.target.closest('[data-src]');
    if (!b) return;
    askSource = b.dataset.src;
    $$('#askSrc button').forEach(x => x.classList.toggle('on', x === b));
  };
  $('#askGo').onclick = () => {
    const t = $('#askText').value.trim();
    if (!t) return toast('단어나 문장을 입력해 주세요');
    runText({ text: t, kind: 'text', source: { type: askSource } });
    $('#askText').value = '';
  };
  $('#askPaste').onclick = async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (!t) return toast('복사한 글이 없어요');
      $('#askText').value = t;
      runText({ text: t, kind: 'text', source: { type: askSource } });
      $('#askText').value = '';
    } catch {
      toast('붙여넣기 권한이 없어요. 입력칸에 직접 붙여넣어 주세요.');
    }
  };
  bindHoldToTalk($('#askMic'), text => confirmSpoken(text, { type: askSource }));
  $('#askCam').onclick = () => pickPhoto('ask');
  bindAskMode();
};

// ---------- 대화하기 ----------
function bubble(m) {
  const mine = m.role === 'user';
  return `<div class="bubble ${mine ? 'me' : 'ai'}">${esc(m.content)}</div>`;
}

screens.chat = () => {
  const chat = state.db.chat;
  const msgs = chat?.messages || [];
  view.innerHTML = askModeBar() + `
    <div id="chatLog">${msgs.length ? msgs.map(bubble).join('')
      : `<div class="card muted small">단어 활용, 자연스러운 표현, 내가 쓴 문장 고치기 등을 편하게 물어보세요.<br>
        다 물어본 뒤 <b>📝 정리해서 저장</b>을 누르면 핵심·예문·고친 문장·복습 문제로 정리돼요.</div>`}</div>
    <div class="chatbar">
      <textarea id="chatInput" rows="2" placeholder="예: 'look forward to' 뒤에 동사원형 써도 돼?"></textarea>
      <div class="row">
        <button class="bigbtn" id="chatMic" style="padding:8px 12px;flex-direction:row;border-radius:12px"><span style="font-size:1.1rem">🎤</span><em>눌러서 말하기</em></button>
        <span class="grow"></span>
        <button class="primary" id="chatSend">보내기</button>
      </div>
      ${msgs.length ? `<div class="row"><button class="full primary" id="chatSave">📝 정리해서 저장</button></div>
        <div class="row" style="justify-content:flex-end"><button class="ghost small" id="chatNew">저장 안 하고 새 대화</button></div>` : ''}
    </div>`;
  bindAskMode();
  const log = $('#chatLog');
  log.lastElementChild?.scrollIntoView({ block: 'end' });

  const send = async text => {
    if (!text) return;
    if (!state.db.chat) state.db.chat = { startedAt: nowIso(), messages: [] };
    state.db.chat.messages.push({ role: 'user', content: text });
    save();
    rerender();
    $('#chatLog').insertAdjacentHTML('beforeend', '<div class="spinner"></div>');
    $('#chatLog .spinner').scrollIntoView({ block: 'end' });
    setBusy(1);
    try {
      const reply = await chatReply({ messages: state.db.chat.messages });
      state.db.chat.messages.push({ role: 'assistant', content: reply });
      save();
    } catch (err) {
      state.db.chat.messages.pop(); // 실패한 질문은 다시 보낼 수 있게 입력칸으로 되돌림
      save();
      toast(err.message || String(err), 4000);
      if (location.hash === '#ask' && askMode === 'chat') { rerender(); $('#chatInput').value = text; }
      return;
    } finally { setBusy(-1); }
    if (location.hash === '#ask' && askMode === 'chat') rerender();
  };
  $('#chatSend').onclick = () => { const t = $('#chatInput').value.trim(); $('#chatInput').value = ''; send(t); };
  bindHoldToTalk($('#chatMic'), text => { const box = $('#chatInput'); box.value = (box.value ? box.value + ' ' : '') + text; box.focus(); }, 'ko-KR');
  $('#chatSave')?.addEventListener('click', async () => {
    const transcript = state.db.chat.messages.map(m => `${m.role === 'user' ? '나' : 'Claude'}: ${m.content}`).join('\n\n');
    const note = await makeNote(transcript, 'chat');
    if (note) { state.db.chat = null; save(); rerender(); }
  });
  $('#chatNew')?.addEventListener('click', () => {
    if (!confirm('지금 대화를 저장하지 않고 지울까요?')) return;
    state.db.chat = null; save(); rerender();
  });
};

// ---------- 다른 챗봇 대화 가져오기 ----------
screens.importChat = () => {
  view.innerHTML = askModeBar() + `
    <div class="card">
      <h2>챗봇 대화 가져오기</h2>
      <p class="small muted">Claude 앱 등에서 물어본 대화를 복사해 붙여넣으세요. 답 하나만 복사해도 되고, 여러 번 나눠 붙여도 돼요.
        ${IS_IOS ? '' : 'Claude 앱에서 답을 길게 눌러 <b>공유 → 영어 공부</b>로 보내도 여기로 들어와요.'}</p>
      <button class="full" id="impPaste" style="margin-bottom:8px">📋 복사한 내용 붙여넣기</button>
      <textarea id="impText" style="min-height:200px" placeholder="여기에 붙여넣기">${esc(importDraft)}</textarea>
      <div class="row" style="margin-top:10px">
        <button id="impClear">비우기</button>
        <button class="primary grow" id="impGo">📝 정리해서 저장</button>
      </div>
    </div>`;
  bindAskMode();
  $('#impText').oninput = e => { importDraft = e.target.value; };
  $('#impPaste').onclick = async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (!t) return toast('복사한 내용이 없어요');
      importDraft = (importDraft.trim() ? importDraft.trim() + '\n\n' : '') + t;
      $('#impText').value = importDraft;
      toast('붙여넣었어요. 더 붙이거나 정리하세요.');
    } catch {
      toast('붙여넣기 권한이 없어요. 입력칸을 길게 눌러 붙여넣어 주세요.');
    }
  };
  $('#impClear').onclick = () => { importDraft = ''; $('#impText').value = ''; };
  $('#impGo').onclick = async () => {
    const t = $('#impText').value.trim();
    if (t.length < 10) return toast('대화를 붙여넣어 주세요');
    const note = await makeNote(t, 'import');
    if (note) { importDraft = ''; rerender(); }
  };
};

// ====================== 질문 노트 ======================

async function makeNote(transcript, kind) {
  setBusy(1);
  openSheet('<div class="spinner"></div><p class="center muted">공부 노트로 정리하는 중…</p>');
  try {
    const r = await summarizeNote({ transcript });
    const note = { id: uid(), createdAt: nowIso(), kind, transcript, ...r, cardIds: [] };
    // 복습 문제(한→영 말하기)는 바로 복습에 넣는다. 표현은 노트에서 골라 넣는다.
    for (const q of r.quiz) {
      const c = makeCard({ type: 'recall', front: q.ko, back: q.en, ctx: r.title, source: { type: 'note', noteId: note.id } });
      note.cardIds.push(c.id);
    }
    state.db.notes.unshift(note);
    save(); updateBadge();
    showNote(note);
    return note;
  } catch (err) {
    closeSheet();
    toast(err.message || String(err), 4000);
    return null;
  } finally { setBusy(-1); }
}

function renderNote(n) {
  const added = new Set(state.db.cards.filter(c => !c.deleted && c.source?.noteId === n.id).map(c => c.front));
  return `<div class="result" data-note="${n.id}">
    <div class="row small muted"><span class="chip">${n.kind === 'import' ? '가져온 대화' : '앱 대화'}</span><span>${fmtDate(n.createdAt)}</span></div>
    <div class="src">📝 ${esc(n.title)}</div>
    <div class="headline">${esc(n.core)}</div>
    ${n.points.length ? `<div class="explain">${n.points.map(p => '• ' + esc(p)).join('\n')}</div>` : ''}
    ${n.expressions.length ? `<h3>외워 둘 표현</h3>${n.expressions.map((k, i) => `
      <div class="item"><div class="grow"><b>${esc(k.en)}</b> ${spk(k.en)} — ${esc(k.ko)}
      ${k.note ? `<div class="small muted">${esc(k.note)}</div>` : ''}</div>
      ${added.has(k.en) ? '<span class="chip good">복습 중</span>' : `<button class="tiny" data-nadd="${i}">+ 복습</button>`}</div>`).join('')}` : ''}
    ${n.examples.length ? `<h3>예문</h3>${n.examples.map(x => `
      <div class="item"><div class="grow">${esc(x.en)} ${spk(x.en)}<div class="small muted">${esc(x.ko)}</div></div></div>`).join('')}` : ''}
    ${n.corrections.length ? `<h3>고친 문장</h3>${n.corrections.map(x => `
      <div class="item"><div class="grow"><s class="muted">${esc(x.wrong)}</s><br><b>${esc(x.right)}</b> ${spk(x.right)}
      <div class="small muted">${esc(x.why)}</div></div></div>`).join('')}` : ''}
    ${n.quiz.length ? `<h3>복습 문제 (한국어 보고 영어로)</h3>${n.quiz.map(q => `
      <div class="item"><div class="grow">${esc(q.ko)}<div class="small muted">${esc(q.en)}</div></div></div>`).join('')}
      <div class="small"><span class="chip good">복습에 ${n.quiz.length}문제 들어갔어요</span></div>` : ''}
    <details style="margin-top:12px"><summary class="muted small">원래 대화 보기</summary><div class="explain small">${esc(n.transcript)}</div></details>
    <div class="row" style="margin-top:12px;justify-content:flex-end"><button class="tiny" data-ndel>노트 삭제</button></div>
  </div>`;
}

function showNote(n) {
  openSheet(renderNote(n));
  $('#sheetBody').onclick = e => {
    const add = e.target.closest('[data-nadd]');
    if (add) {
      const k = n.expressions[+add.dataset.nadd];
      const c = makeCard({ type: 'word', front: k.en, back: k.ko, ctx: k.note || n.title, source: { type: 'note', noteId: n.id } });
      n.cardIds.push(c.id); touch(n);
      save(); updateBadge();
      add.outerHTML = '<span class="chip good">복습 중</span>';
      return;
    }
    if (e.target.closest('[data-ndel]')) {
      if (!confirm('이 노트와 노트에서 만든 복습 카드를 지울까요?')) return;
      for (const c of state.db.cards) if (c.source?.noteId === n.id) { c.deleted = true; c.updatedAt = nowIso(); }
      state.db.notes = state.db.notes.filter(x => x.id !== n.id);
      state.db.deleted[n.id] = nowIso();
      save(); updateBadge(); closeSheet(); rerender();
    }
  };
}

screens.book = () => {
  const s = getSettings();
  const books = state.db.books.filter(b => !b.deleted);
  const book = books.find(b => b.id === s.activeBookId);
  if (!book) {
    view.innerHTML = `
      <div class="card">
        <h2>읽고 있는 책</h2>
        ${books.length ? `<ul class="list">${books.map(b => `<li data-usebook="${b.id}"><b>${esc(b.title)}</b>
          <span class="small muted">p.${b.currentPage || '?'}</span></li>`).join('')}</ul>` : ''}
        <label>새 책 제목</label><input type="text" id="bkTitle" placeholder="예: The Midnight Library">
        <label>전체 쪽수 (선택)</label><input type="number" id="bkPages" inputmode="numeric">
        <button class="primary full" id="bkAdd" style="margin-top:12px">책 등록</button>
      </div>`;
    $('#bkAdd').onclick = () => {
      const title = $('#bkTitle').value.trim();
      if (!title) return toast('제목을 입력해 주세요');
      const b = { id: uid(), title, totalPages: parseInt($('#bkPages').value, 10) || null, currentPage: null,
        createdAt: nowIso(), lastReadAt: null };
      state.db.books.push(b);
      save();
      setSettings({ activeBookId: b.id });
      rerender();
    };
    view.onclick = e => {
      const li = e.target.closest('[data-usebook]');
      if (li) { setSettings({ activeBookId: li.dataset.usebook }); rerender(); }
    };
    return;
  }
  const items = state.db.lookups.filter(l => l.source?.bookId === book.id);
  const unseen = items.filter(l => !l.seen);
  const pct = book.totalPages ? Math.min(100, Math.round((book.currentPage || 0) / book.totalPages * 100)) : null;
  view.innerHTML = `
    <div class="card">
      <div class="row"><b class="grow">${esc(book.title)}</b><button class="tiny" id="bkChange">책 바꾸기</button></div>
      ${pct !== null ? `<div class="progress" style="margin:8px 0"><i style="width:${pct}%"></i></div>` : ''}
      <div class="row small muted"><span class="grow">p.${book.currentPage || '?'}${book.totalPages ? ' / ' + book.totalPages : ''} · 찾아본 것 ${items.length}개</span>
        <button class="tiny" id="bkPage">책 정보 고치기</button></div>
    </div>
    <div class="row" style="justify-content:center;margin-bottom:10px">
      <div class="seg" id="bkMode">
        <button data-mode="now" class="${s.bookMode === 'now' ? 'on' : ''}">바로 보기</button>
        <button data-mode="later" class="${s.bookMode === 'later' ? 'on' : ''}">나중에 보기</button>
      </div>
    </div>
    <div class="bigbtns">
      <button class="bigbtn wide primary" id="bkCam"><span>📷</span>찍어서 묻기</button>
      <button class="bigbtn" id="bkMic"><span>🎤</span><em>눌러서 말하기</em></button>
      <button class="bigbtn" id="bkType"><span>⌨️</span>입력하기</button>
    </div>
    <p class="small muted center">밑줄을 긋거나 손가락으로 짚고 찍으면 그 부분만 해석해요.</p>
    ${unseen.length ? `<div class="card"><h2>📥 아직 안 본 해석 ${unseen.length}개</h2>
      <ul class="list">${unseen.map(l => `<li data-open="${l.id}"><div class="en">${esc(l.result.text.slice(0, 80))}</div>
      <div class="small muted">${esc(l.result.headline)}${l.source.page ? ' · p.' + esc(l.source.page) : ''}</div></li>`).join('')}</ul></div>` : ''}
    <div class="card"><h2>이 책에서 찾은 것</h2>
      ${items.filter(l => l.seen).length ? `<ul class="list">${items.filter(l => l.seen).slice(0, 30).map(l => `<li data-open="${l.id}">
        <div class="en">${esc(l.result.text.slice(0, 80))}</div>
        <div class="small muted">${esc(l.result.headline)}${l.source.page ? ' · p.' + esc(l.source.page) : ''}</div></li>`).join('')}</ul>`
        : '<div class="muted">아직 없어요.</div>'}
    </div>`;
  $('#bkChange').onclick = () => { setSettings({ activeBookId: null }); rerender(); };
  $('#bkPage').onclick = () => {
    openSheet(`<h2>책 정보</h2>
      <label>제목</label><input type="text" id="biTitle" value="${esc(book.title)}">
      <label>지금 읽는 쪽</label><input type="number" id="biCur" inputmode="numeric" value="${book.currentPage || ''}">
      <label>전체 쪽수 (모르면 비워 두세요)</label><input type="number" id="biTotal" inputmode="numeric" value="${book.totalPages || ''}">
      <button class="primary full" id="biSave" style="margin-top:12px">저장</button>
      <button class="ghost full" id="biDone" style="margin-top:6px">다 읽은 책으로 정리 (목록에서 숨기기)</button>`);
    $('#biSave').onclick = () => {
      const title = $('#biTitle').value.trim();
      if (!title) return toast('제목을 입력해 주세요');
      const cur = parseInt($('#biCur').value, 10) || null;
      const total = parseInt($('#biTotal').value, 10) || null;
      if (cur && total && cur > total) return toast('읽는 쪽이 전체 쪽수보다 커요');
      if (cur !== book.currentPage) book.lastReadAt = nowIso();
      Object.assign(book, { title, currentPage: cur, totalPages: total });
      touch(book); save(); closeSheet(); rerender();
      toast('책 정보를 고쳤어요');
    };
    $('#biDone').onclick = () => {
      if (!confirm(`'${book.title}'을(를) 다 읽은 책으로 정리할까요? 찾아본 기록과 복습 카드는 그대로 남아요.`)) return;
      book.deleted = true; book.finishedAt = nowIso(); touch(book);
      setSettings({ activeBookId: null });
      save(); closeSheet(); rerender();
    };
  };
  $('#bkMode').onclick = e => {
    const b = e.target.closest('[data-mode]');
    if (b) { setSettings({ bookMode: b.dataset.mode }); rerender(); }
  };
  $('#bkCam').onclick = () => pickPhoto('book');
  bindHoldToTalk($('#bkMic'), text => {
    if (getSettings().bookMode === 'later') { toast('뒤에서 해석해 둘게요 📚'); runText({ text, kind: 'voice', source: currentBookSource(), show: false }); }
    else confirmSpoken(text, currentBookSource());
  });
  $('#bkType').onclick = () => {
    openSheet(`<h2>${esc(book.title)}</h2>
      <textarea id="bkText" placeholder="궁금한 단어나 문장"></textarea>
      <label>쪽수 (선택)</label><input type="number" id="bkTextPage" inputmode="numeric" value="${book.currentPage || ''}">
      <button class="primary full" id="bkTextGo" style="margin-top:10px">해석하기</button>`);
    $('#bkTextGo').onclick = () => {
      const t = $('#bkText').value.trim();
      if (t) runText({ text: t, kind: 'text', source: currentBookSource($('#bkTextPage').value), show: getSettings().bookMode !== 'later' });
      if (getSettings().bookMode === 'later') { closeSheet(); toast('뒤에서 해석해 둘게요 📚'); }
    };
  };
};

// ---------- 복습 ----------
let session = null;
screens.review = () => {
  if (!session || session.done) session = { queue: dueCards().map(c => c.id), done: false, count: 0 };
  // 이미 다른 기기에서 복습했으면 빼기
  session.queue = session.queue.filter(id => { const c = state.db.cards.find(x => x.id === id); return c && !c.deleted; });
  const id = session.queue[0];
  if (!id) {
    session.done = true;
    const later = state.db.cards.filter(c => !c.deleted).length;
    view.innerHTML = `<div class="card flash"><div class="big">🎉</div>
      <div class="front">${session.count ? `오늘 ${session.count}장 복습 끝!` : '오늘 복습할 카드가 없어요'}</div>
      <div class="ctx">전체 카드 ${later}장 · 연속 ${reviewStreak()}일</div></div>`;
    return;
  }
  const card = state.db.cards.find(c => c.id === id);
  const enFront = card.type !== 'hailey' && card.type !== 'recall';
  const english = enFront ? card.front : card.back;
  view.innerHTML = `
    <div class="row small muted" style="margin-bottom:8px"><span class="grow">남은 카드 ${session.queue.length}</span>
      <span class="chip">${esc(sourceText(card.source) || '기타')}</span></div>
    <div class="card flash" id="flash">
      <div class="front">${esc(card.front)} ${enFront ? spk(card.front) : ''}</div>
      ${!enFront ? `<div class="ctx">영어로 말해 보세요${card.type === 'recall' && card.ctx ? ` · ${esc(card.ctx)}` : ''}</div>` : ''}
      ${card.type === 'word' && card.ctx ? `<div class="ctx">${esc(card.ctx)}</div>` : ''}
      <div class="back hidden" id="back">${esc(card.back)} ${!enFront ? spk(card.back) : ''}
        ${card.type === 'sentence' && card.ctx && card.ctx !== card.back ? `<div class="ctx">${esc(card.ctx)}</div>` : ''}</div>
    </div>
    <button class="primary full" id="reveal">정답 보기</button>
    <div class="grades hidden" id="grades">
      ${[['again', '다시'], ['hard', '헷갈려요'], ['good', '알아요'], ['easy', '쉬워요']].map(([k, t]) =>
        `<button class="${k}" data-grade="${k}">${t}<small>${nextLabel(card.srs, k)}</small></button>`).join('')}
    </div>
    <button class="ghost full hidden" id="sayIt" style="margin-top:8px" data-pron="${esc(english)}">🎤 소리 내어 따라 말하기</button>
    ${card.lookupId ? `<button class="ghost full" id="openSrc" style="margin-top:8px">처음 찾아본 해석 보기</button>` : ''}
    ${card.source?.noteId ? `<button class="ghost full" id="openNote" style="margin-top:8px">질문 노트 보기</button>` : ''}`;
  $('#openNote')?.addEventListener('click', () => {
    const n = state.db.notes.find(x => x.id === card.source.noteId);
    if (n) showNote(n);
  });
  $('#reveal').onclick = () => {
    $('#back').classList.remove('hidden');
    $('#reveal').classList.add('hidden');
    $('#grades').classList.remove('hidden');
    $('#sayIt').classList.remove('hidden');
    if (!enFront) speak(english);
  };
  $('#grades').onclick = e => {
    const b = e.target.closest('[data-grade]');
    if (!b) return;
    card.srs = grade(card.srs, b.dataset.grade);
    card.updatedAt = nowIso();
    session.queue.shift();
    if (b.dataset.grade === 'again') session.queue.push(card.id);
    session.count++;
    save(); updateBadge();
    screens.review();
  };
  $('#openSrc')?.addEventListener('click', () => {
    const l = state.db.lookups.find(x => x.id === card.lookupId);
    if (l) showEntry(l);
  });
};

// ====================== 발음 연습 ======================

const pr = { rec: null, timer: null, audio: null, mineUrl: null, native: null };
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
const mic = text => `<button class="speak" data-pron="${esc(text)}" title="따라 말하기">🎤</button>`;

document.addEventListener('click', e => {
  const b = e.target.closest('[data-pron]');
  if (b) { e.preventDefault(); e.stopPropagation(); openPractice(b.dataset.pron); }
});

// 원어민 목소리: Azure가 있으면 Azure, 없으면 기기 목소리
async function playNative(text, slow) {
  if (!azureReady()) return speak(text, slow ? 0.7 : 0.95);
  // 아이폰은 버튼을 누른 그 순간에 재생을 시작해야 해서, 먼저 빈 소리로 열어 둔다
  if (!pr.audio) pr.audio = new Audio();
  pr.audio.src = SILENT;
  pr.audio.play().catch(() => {});
  try {
    pr.audio.src = await ttsUrl(text, slow);
    await pr.audio.play();
  } catch {
    speak(text, slow ? 0.7 : 0.95);
  }
}

function scoreClass(a) { return a == null ? '' : a >= 85 ? 'good' : a >= 65 ? 'ok' : 'bad'; }

function weakWords(r) {
  return r.words.filter(w => w.e === 'Mispronunciation' || (w.e === 'None' && w.a != null && w.a < 70));
}

// Claude에게 넘길 짧은 보고서
function pronReport(r) {
  const s = r.scores;
  const lines = [`Scores: overall ${s.pron}, accuracy ${s.acc}, fluency ${s.flu}, completeness ${s.comp}${s.pros != null ? `, prosody ${s.pros}` : ''}${r.monotone ? ' (intonation flagged as monotone)' : ''}`,
    `Recognized: "${r.heard}"`];
  for (const w of r.words) {
    const flags = [w.e !== 'None' ? w.e : '', w.br || ''].filter(Boolean).join(', ');
    const weakPh = w.ph.filter(p => p[1] != null && p[1] < 70).map(p => `/${p[0]}/ ${p[1]}`).join(' ');
    if (flags || (w.a != null && w.a < 85)) lines.push(`- ${w.w}: ${w.a ?? '-'}${flags ? ` [${flags}]` : ''}${weakPh ? ` weak phonemes: ${weakPh}` : ''}`);
  }
  return lines.join('\n');
}

function wordsHtml(r) {
  return r.words.map((w, i) => {
    const br = w.br === 'UnexpectedBreak' ? '<span class="pbreak bad" title="여기서 끊지 않아도 돼요">‖</span>'
      : w.br === 'MissingBreak' ? '<span class="pbreak warn" title="여기서 살짝 쉬어 주세요">/</span>' : '';
    const cls = w.e === 'Omission' ? 'omit' : w.e === 'Insertion' ? 'ins' : w.e === 'Mispronunciation' ? 'bad' : scoreClass(w.a);
    return `${br}<span class="pw ${cls}" data-wi="${i}">${esc(w.d || w.w)}</span>`;
  }).join(' ');
}

function scoreTiles(s) {
  const t = [['발음', s.pron, true], ['정확도', s.acc], ['유창성', s.flu], ['운율', s.pros], ['완성도', s.comp]].filter(x => x[1] != null);
  return `<div class="ptiles">${t.map(([k, v, main]) => `<div class="ptile ${main ? 'main' : ''} ${scoreClass(v)}"><b>${v}</b><span>${k}</span></div>`).join('')}</div>`;
}

function savePron(r, source) {
  const rec = { id: uid(), text: r.text, heard: r.heard, scores: r.scores, monotone: r.monotone,
    words: r.words.map(w => ({ w: w.w, a: w.a, e: w.e, br: w.br, ...(w.a != null && w.a < 85 ? { ph: w.ph } : {}) })),
    tips: null, source: source || null, createdAt: nowIso(), updatedAt: nowIso() };
  state.db.pron.unshift(rec);
  if (state.db.pron.length > 500) state.db.pron.length = 500;
  save();
  return rec;
}

// 약한 단어 → 발음 카드 (이미 있으면 복습을 앞당김)
function makePronCards(rec) {
  const made = [];
  const words = new Set(weakWords(rec).map(w => w.w.toLowerCase().replace(/[^a-z'-]/g, '')).filter(w => w.length > 1));
  for (const t of rec.tips?.focus_words || []) words.add(t.toLowerCase().replace(/[^a-z'-]/g, ''));
  const stressOf = {};
  for (const x of rec.stress?.words || []) if (!x.ok && !x.flat) {
    const k = x.w.toLowerCase().replace(/[^a-z'-]/g, '');
    words.add(k);
    stressOf[k] = `강세: ${x.syl.map((g, i) => (i === x.n ? String(g).toUpperCase() : String(g).toLowerCase())).join('·')}`;
  }
  for (const word of words) {
    if (!word) continue;
    const tip = rec.tips?.tips?.find(t => t.target.toLowerCase().replace(/[^a-z'-]/g, '') === word);
    const back = [stressOf[word], tip ? `${tip.problem} → ${tip.fix}` : ''].filter(Boolean).join(' / ') || '천천히 또박또박 다시 말해 보세요.';
    const old = state.db.cards.find(c => !c.deleted && c.type === 'pron' && c.front.toLowerCase() === word);
    if (old) { old.srs = pullForward(old.srs); old.back = back; old.ctx = rec.text; old.updatedAt = nowIso(); }
    else made.push(makeCard({ type: 'pron', front: word, back, ctx: rec.text, source: { type: 'pron', pronId: rec.id } }));
  }
  save(); updateBadge();
  return made.length;
}

// ---------- 강세 표시 ----------
const sylHtml = (syl, idx) => syl.map((g, i) => (i === idx ? `<b>${esc(String(g).toUpperCase())}</b>` : esc(String(g).toLowerCase()))).join('·');
const barH = p => `${Math.round(12 + 88 * Math.max(0, Math.min(1, ((p ?? -1.5) + 1.5) / 3.5)))}%`;

function stressHtml(cmp, tokens) {
  if (!cmp?.rows.length) return '';
  const word = r => esc(tokens[r.ri] || r.w);
  const ws = cmp.rows.filter(r => r.syl);
  const bad = ws.filter(r => !r.ok);
  const flat = cmp.flatness != null && cmp.flatness < 0.6;
  return `<div class="card stress"><h2>강세 — 원어민과 비교</h2>
    <div class="sbars">${cmp.rows.map(r => `<div class="sb"><div class="bars"><i class="n" style="height:${barH(r.native)}"></i><i class="m" style="height:${r.mine == null ? '0' : barH(r.mine)}"></i></div>
      <span class="${r.nFocus ? 'f' : ''}">${word(r)}</span></div>`).join('')}</div>
    <p class="small muted"><i class="lg n"></i>원어민 <i class="lg m"></i>나 · 굵은 단어가 원어민이 힘준 곳이에요.</p>
    ${flat ? `<div class="notice">강약 차이가 원어민의 ${Math.round(cmp.flatness * 100)}% 정도예요. 굵은 단어는 더 세고 길게, the·a·to 같은 작은 단어는 더 약하고 짧게 말해 보세요.</div>` : ''}
    ${ws.length ? `<div class="wstress">${ws.map(r => `<div class="row"><span class="grow"><b>${word(r)}</b></span>
      <span class="small">원어민 ${sylHtml(r.syl, r.nIdx)}</span>
      <span class="small ${r.ok ? 'okc' : 'badc'}">나 ${r.flat ? '<span class="muted">뚜렷하지 않음</span>' : sylHtml(r.syl, r.mIdx)} ${r.ok ? '✓' : '✗'}</span></div>`).join('')}</div>`
      : '<p class="small muted">두 음절 이상인 단어는 원어민과 음절이 맞는 경우에만 비교해요.</p>'}
    ${bad.length ? '' : ws.length ? '<p class="small" style="color:var(--good)">단어 강세는 모두 원어민과 같아요 👍</p>' : ''}
    <p class="small muted">폰 마이크·주변 소리에 따라 흔들릴 수 있는 참고 그래프예요.</p></div>`;
}

function stressReport(cmp, tokens) {
  if (!cmp?.rows.length) return '';
  const word = r => tokens[r.ri] || r.w;
  const out = [];
  const ws = cmp.rows.filter(r => r.syl && !r.ok);
  if (ws.length) out.push('Word stress differences (stressed syllable in caps):', ...ws.map(r =>
    `- ${word(r)}: native ${r.syl.map((g, i) => (i === r.nIdx ? String(g).toUpperCase() : g)).join('-')}, learner ${r.flat ? '(no clear stress)' : r.syl.map((g, i) => (i === r.mIdx ? String(g).toUpperCase() : g)).join('-')}`));
  out.push(`Sentence stress — native emphasized: ${cmp.rows.filter(r => r.nFocus).map(word).join(', ')}; learner emphasized: ${cmp.rows.filter(r => r.mFocus).map(word).join(', ')}.`);
  if (cmp.flatness != null) out.push(`Learner's strong/weak contrast is about ${Math.round(cmp.flatness * 100)}% of the native speaker's.`);
  return '\n(Stress measured from loudness/pitch/length; phone audio, so treat as hints.)\n' + out.join('\n');
}

function openPractice(text, source) {
  text = String(text || '').trim();
  if (!text) return;
  stopRecording(true);
  const past = state.db.pron.filter(p => p.text === text);
  const best = past.length ? Math.max(...past.map(p => p.scores.pron || 0)) : null;
  openSheet(`
    <h2>🎤 따라 말하기</h2>
    <div class="ptext" id="prText">${esc(text)}</div>
    <div class="row">
      <button id="prNative">🔊 원어민</button><button id="prSlow">🐢 천천히</button>
      <button id="prMine" hidden>▶ 내 목소리</button>
      <span class="grow"></span>${best != null ? `<span class="chip">최고 ${best}점 · ${past.length}번</span>` : ''}
    </div>
    ${azureReady() ? '' : `<div class="notice" style="margin-top:10px">발음 점수를 보려면 <a href="#settings" data-close>설정</a>에서 Azure 음성 키를 넣어 주세요.</div>`}
    <button class="recbtn" id="prRec" ${azureReady() ? '' : 'disabled'}><span class="dot"></span><span id="prRecTxt">눌러서 녹음 시작</span></button>
    <div class="level" id="prLevel"><i></i></div>
    <div id="prOut"></div>`);
  pr.native = azureReady() ? nativeStress(text).catch(() => null) : Promise.resolve(null);
  $('#prNative').onclick = () => playNative(text, false);
  $('#prSlow').onclick = () => playNative(text, true);
  $('#prMine').onclick = () => { if (pr.mineUrl) { if (!pr.audio) pr.audio = new Audio(); pr.audio.src = pr.mineUrl; pr.audio.play(); } };
  $('#prRec').onclick = () => (pr.rec ? finishRecording(text, source) : beginRecording());
}

async function beginRecording() {
  speechSynthesis?.cancel();
  pr.audio?.pause();
  const rec = new Recorder(lv => { const i = $('#prLevel i'); if (i) i.style.width = `${Math.round(lv * 100)}%`; });
  try {
    await rec.start();
  } catch (err) { return toast(err.message, 5000); }
  pr.rec = rec;
  $('#prRec').classList.add('on');
  $('#prRecTxt').textContent = '말하고 나서 눌러 끝내기';
  $('#prOut').innerHTML = '';
  pr.timer = setTimeout(() => $('#prRec')?.click(), 25000); // 너무 길면 자동으로 끝
}

async function stopRecording(discard) {
  clearTimeout(pr.timer);
  if (!pr.rec) return null;
  const rec = pr.rec;
  pr.rec = null;
  const out = await rec.stop();
  return discard ? null : out;
}

async function finishRecording(text, source) {
  const out = await stopRecording(false);
  $('#prRec')?.classList.remove('on');
  if ($('#prRecTxt')) $('#prRecTxt').textContent = '다시 녹음';
  if ($('#prLevel i')) $('#prLevel i').style.width = '0';
  if (!out) return;
  if (out.seconds < 0.6) return toast('너무 짧아요. 문장을 다 말한 뒤에 눌러 주세요.');
  if (pr.mineUrl) URL.revokeObjectURL(pr.mineUrl);
  pr.mineUrl = URL.createObjectURL(out.wav);
  $('#prMine').hidden = false;
  const box = $('#prOut');
  box.innerHTML = '<div class="muted center" style="padding:16px">듣고 채점하는 중…</div>';
  setBusy(1);
  let r;
  try {
    r = await assess(out.wav, text);
  } catch (err) {
    box.innerHTML = `<div class="notice">${esc(err.message || err)}</div>`;
    return;
  } finally { setBusy(-1); }
  const tokens = text.split(/\s+/).filter(Boolean);
  let cmp = null;
  try {
    const mine = analyzeStress(r.raw, out.pcm, tokens);
    cmp = compareStress(await pr.native, mine);
  } catch (e) { console.warn('강세 분석 실패', e); }
  const rec = savePron(r, source);
  if (cmp) {
    rec.stress = { flat: cmp.flatness != null ? +cmp.flatness.toFixed(2) : null,
      words: cmp.rows.filter(x => x.syl).map(x => ({ w: tokens[x.ri] || x.w, syl: x.syl, n: x.nIdx, m: x.mIdx, ok: x.ok, flat: x.flat })),
      nFocus: cmp.rows.filter(x => x.nFocus).map(x => tokens[x.ri] || x.w), mFocus: cmp.rows.filter(x => x.mFocus).map(x => tokens[x.ri] || x.w) };
    save();
  }
  $('#prText').innerHTML = wordsHtml(r);
  box.innerHTML = `${scoreTiles(r.scores)}
    <p class="small muted">초록 잘함 · 주황 아쉬움 · 빨강 틀림 · 회색 빠뜨림 · <b style="color:var(--bad)">‖</b> 끊지 않아도 되는 곳 · <b style="color:var(--warn)">/</b> 쉬면 좋은 곳. 단어를 누르면 자세히 볼 수 있어요.</p>
    ${r.monotone ? '<div class="notice">억양이 조금 평평해요. 중요한 단어를 더 높고 길게 말해 보세요.</div>' : ''}
    <div id="prWord"></div>
    ${stressHtml(cmp, tokens)}
    <div class="card coach" id="prCoach"><h2>Claude 코치</h2><div class="muted small">결과를 보고 고칠 점을 정리하는 중…</div></div>`;
  $('#prText').onclick = e => {
    const s = e.target.closest('[data-wi]');
    if (!s) return;
    const w = r.words[+s.dataset.wi];
    $('#prWord').innerHTML = `<div class="card small"><div class="row"><b class="grow" style="font-size:1.1rem">${esc(w.d || w.w)}</b>
      <span class="chip ${scoreClass(w.a)}">${w.e === 'Omission' ? '빠뜨림' : w.e === 'Insertion' ? '덧붙임' : `${w.a ?? '-'}점`}</span>
      <button class="tiny" id="prWordPlay">🔊</button></div>
      ${w.ph.length ? `<div class="phs">${w.ph.map(([p, a]) => `<span class="ph ${scoreClass(a)}">/${esc(p)}/<small>${a ?? ''}</small></span>`).join('')}</div>` : ''}</div>`;
    $('#prWordPlay').onclick = () => playNative(w.w, true);
  };
  // Claude 코칭 (키가 없으면 건너뜀)
  if (!getSettings().apiKey && !window.__mockClaude) {
    $('#prCoach').innerHTML = '<h2>Claude 코치</h2><div class="small muted">Claude API 키를 넣으면 고칠 점을 한국어로 알려줘요.</div>';
    const n = makePronCards(rec);
    if (n) toast(`약한 단어 ${n}개를 발음 카드로 저장했어요`);
    return;
  }
  try {
    const tips = await pronunciationCoach({ text, report: pronReport(r) + stressReport(cmp, tokens) });
    rec.tips = tips; rec.updatedAt = nowIso(); save();
    if (!$('#prCoach')) return;
    $('#prCoach').innerHTML = `<h2>Claude 코치</h2><p>${esc(tips.summary)}</p>
      ${tips.tips.map(t => `<div class="tip"><b>${esc(t.target)}</b> <span class="muted">${esc(t.problem)}</span><div>→ ${esc(t.fix)}</div></div>`).join('')}`;
  } catch (err) {
    if ($('#prCoach')) $('#prCoach').innerHTML = `<h2>Claude 코치</h2><div class="small muted">${esc(err.message || err)}</div>`;
  }
  const n = makePronCards(rec);
  if (n) toast(`약한 단어 ${n}개를 발음 카드로 저장했어요`);
}

// ---------- 발음 화면 ----------
screens.pron = () => {
  const recs = state.db.pron;
  const lesson = [...state.db.lessons].sort((a, b) => b.no - a.no)[0];
  // 자주 틀리는 단어
  const tally = new Map();
  for (const p of recs.slice(0, 100)) for (const w of weakWords(p)) {
    const k = w.w.toLowerCase();
    tally.set(k, (tally.get(k) || 0) + 1);
  }
  const weak = [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  const avg = list => list.length ? Math.round(list.reduce((n, p) => n + (p.scores.pron || 0), 0) / list.length) : null;
  const week = recs.filter(p => Date.now() - new Date(p.createdAt) < 7 * 86400000);
  const prevWeek = recs.filter(p => { const d = Date.now() - new Date(p.createdAt); return d >= 7 * 86400000 && d < 14 * 86400000; });
  view.innerHTML = `
    <div class="card">
      <h2>🎤 발음 연습</h2>
      <textarea id="prInput" rows="2" placeholder="연습할 영어 문장을 넣으세요"></textarea>
      <button class="primary full" id="prGo" style="margin-top:8px">따라 말하기</button>
      ${azureReady() ? '' : '<p class="small muted">점수를 보려면 <a href="#settings">설정</a>에서 Azure 음성 키를 넣어 주세요.</p>'}
    </div>
    ${week.length ? `<div class="card"><h2>이번 주</h2><div class="row"><div class="big">${avg(week)}</div>
      <div class="grow muted">평균 점수 · ${week.length}번 연습</div>
      ${avg(prevWeek) != null ? `<span class="chip ${avg(week) >= avg(prevWeek) ? 'good' : 'warn'}">지난주 ${avg(prevWeek)}</span>` : ''}</div></div>` : ''}
    ${lesson ? `<div class="card"><h2>헤일리 Lesson ${lesson.no} · ${esc(lesson.pattern)}</h2>
      <ul class="list">${lesson.sentences.map(s => {
        const b = recs.filter(p => p.text === s.en);
        const top = b.length ? Math.max(...b.map(p => p.scores.pron || 0)) : null;
        return `<li data-practice="${esc(s.en)}"><div class="row"><div class="grow"><div class="en">${esc(s.en)}</div>
          <div class="small muted">${esc(s.ko)}</div></div>${top != null ? `<span class="chip ${scoreClass(top)}">${top}</span>` : '<span class="muted">🎤</span>'}</div></li>`;
      }).join('')}</ul></div>` : ''}
    ${weak.length ? `<div class="card"><h2>자주 틀리는 단어</h2><div class="row">${weak.map(([w, n]) =>
      `<button class="tiny" data-practice="${esc(w)}">${esc(w)} <small class="muted">${n}</small></button>`).join('')}</div></div>` : ''}
    <div class="card"><h2>연습 기록</h2><ul class="list">${recs.slice(0, 30).map(p => `<li data-practice="${esc(p.text)}">
      <div class="row"><div class="grow"><div class="en">${esc(p.text)}</div><div class="small muted">${fmtDate(p.createdAt)}${p.tips?.summary ? ' · ' + esc(p.tips.summary) : ''}</div></div>
      <span class="chip ${scoreClass(p.scores.pron)}">${p.scores.pron ?? '-'}</span></div></li>`).join('') || '<li class="muted">아직 없어요. 헤일리 문장부터 해 보세요.</li>'}</ul></div>`;
  $('#prGo').onclick = () => openPractice($('#prInput').value);
  view.onclick = e => {
    const li = e.target.closest('[data-practice]');
    if (li) openPractice(li.dataset.practice, lesson && lesson.sentences.some(s => s.en === li.dataset.practice) ? { type: 'hailey', lessonNo: lesson.no } : null);
  };
};

// ---------- 더보기 ----------
screens.more = () => {
  view.innerHTML = `
    <a class="card btn" href="#pron" style="display:flex;justify-content:flex-start">🎤 발음 연습 (${state.db.pron.length})</a>
    <a class="card btn" href="#lessons" style="display:flex;justify-content:flex-start">💜 헤일리 레슨 (${state.db.lessons.length})</a>
    <a class="card btn" href="#library" style="display:flex;justify-content:flex-start">🗂️ 저장함 (찾아본 것 ${state.db.lookups.length} · 질문 노트 ${state.db.notes.length})</a>
    <a class="card btn" href="#cards" style="display:flex;justify-content:flex-start">🃏 복습 카드 (${state.db.cards.filter(c => !c.deleted).length})</a>
    <a class="card btn" href="#settings" style="display:flex;justify-content:flex-start">⚙️ 설정·백업</a>`;
};

// ---------- 헤일리 레슨 ----------
async function importPdfs(files) {
  for (const file of files) {
    setBusy(1);
    toast(`${file.name} 읽는 중…`, 8000);
    try {
      const base64 = await fileToBase64(file);
      const r = await parseLessonPdf({ base64 });
      const exists = state.db.lessons.find(l => l.no === r.lesson_no);
      if (exists) { toast(`Lesson ${r.lesson_no}은 이미 있어요`); continue; }
      const lesson = { id: uid(), no: r.lesson_no, pattern: r.pattern, explanation: r.explanation,
        meanings: r.meanings, sentences: r.sentences, vocab: r.vocab, reviewTitle: r.review_title,
        quiz: r.review_quiz, importedAt: nowIso(), fileName: file.name };
      state.db.lessons.push(lesson);
      const source = { type: 'hailey', lessonNo: lesson.no };
      for (const s of lesson.sentences) {
        makeCard({ type: 'hailey', front: s.ko, back: s.en, ctx: lesson.pattern, source, lessonId: lesson.id });
      }
      save(); updateBadge();
      toast(`Lesson ${lesson.no} 가져왔어요: ${lesson.pattern} (카드 ${lesson.sentences.length}장)`, 4000);
      rerender();
    } catch (err) {
      toast(`${file.name}: ${err.message || err}`, 5000);
    } finally { setBusy(-1); }
  }
}
$('#pdfInput').addEventListener('change', e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) importPdfs(files);
});

screens.lessons = () => {
  const lessons = [...state.db.lessons].sort((a, b) => b.no - a.no);
  view.innerHTML = `
    <button class="primary full" id="lsImport">📄 워크북 PDF 가져오기 (여러 개 가능)</button>
    <p class="small muted">${IS_IOS
      ? '아이폰: 카톡에서 PDF를 열고 공유 → <b>파일에 저장</b>한 뒤, 위 버튼에서 그 파일을 고르세요.'
      : '카톡에서 받은 PDF는 공유 → 영어 공부 앱으로 보내도 돼요.'}</p>
    <div class="card"><ul class="list">${lessons.map(l => `<li data-lesson="${l.id}">
      <b>Lesson ${l.no}</b> ${esc(l.pattern)}</li>`).join('') || '<li class="muted">아직 없어요.</li>'}</ul></div>`;
  $('#lsImport').onclick = () => $('#pdfInput').click();
  view.onclick = e => {
    const li = e.target.closest('[data-lesson]');
    if (li) showLesson(state.db.lessons.find(l => l.id === li.dataset.lesson));
  };
};

function showLesson(l) {
  openSheet(`<h2>Lesson ${l.no}</h2><div class="headline" style="font-size:1.3rem;font-weight:700;color:var(--accent)">${esc(l.pattern)}</div>
    <p class="explain">${esc(l.explanation)}</p>
    ${l.meanings?.length ? `<p class="small muted">${l.meanings.map(esc).join(' · ')}</p>` : ''}
    <h3>오늘의 문장</h3>
    <ul class="list sentences">${l.sentences.map(s => `<li><div class="en">${esc(s.en)} ${spk(s.en)}${mic(s.en)}</div><div class="small muted">${esc(s.ko)}</div></li>`).join('')}</ul>
    ${l.vocab?.length ? `<h3>Vocab</h3><p class="small">${l.vocab.map(v => `<b>${esc(v.en)}</b> ${esc(v.ko)}`).join(' · ')}</p>` : ''}
    ${l.quiz?.length ? `<h3>복습 퀴즈 — ${esc(l.reviewTitle)}</h3>${l.quiz.map((q, i) => `
      <div class="card small" data-q="${i}"><div>${esc(q.ko)}</div><div><b>${esc(q.en)}</b></div>
      <div>${q.options.map(o => `<button class="tiny quiz-opt" data-opt="${esc(o)}">${esc(o)}</button>`).join('')}</div></div>`).join('')}` : ''}`);
  $('#sheetBody').onclick = e => {
    const b = e.target.closest('[data-opt]');
    if (!b) return;
    const q = l.quiz[+b.closest('[data-q]').dataset.q];
    const ok = b.dataset.opt.replace(/^[①②③④⑤]\s*/, '') === q.answer.replace(/^[①②③④⑤]\s*/, '');
    b.classList.add(ok ? 'right' : 'wrong');
    if (ok) speak(q.en.replace(/_{2,}/, q.answer.replace(/^[①②③④⑤]\s*/, '')));
  };
}

// ---------- 저장함 ----------
let libFilter = { q: '', src: 'all' };
screens.library = () => {
  view.innerHTML = `
    <input type="text" id="libQ" placeholder="저장한 단어·문장 찾기" value="${esc(libFilter.q)}">
    <div class="seg" id="libSrc" style="margin:10px 0;flex-wrap:wrap">${['all', 'note', 'book', 'hailey', 'textbook', 'paper', 'other'].map(k =>
      `<button data-src="${k}" class="${libFilter.src === k ? 'on' : ''}">${k === 'all' ? '전체' : SOURCE_LABEL[k]}</button>`).join('')}</div>
    <div class="card"><ul class="list" id="libList"></ul></div>`;
  const draw = () => {
    const q = libFilter.q.toLowerCase();
    const notes = (libFilter.src === 'all' || libFilter.src === 'note') ? state.db.notes.filter(n => !q ||
      [n.title, n.core, ...n.points, ...n.expressions.map(x => x.en + ' ' + x.ko), ...n.examples.map(x => x.en)].join(' ').toLowerCase().includes(q))
      .map(n => ({ at: n.createdAt, html: `<li data-opennote="${n.id}"><div class="en">📝 ${esc(n.title)}</div>
        <div class="small muted">${esc(n.core)} · ${fmtDate(n.createdAt)}</div></li>` })) : [];
    const looks = libFilter.src === 'note' ? [] : state.db.lookups.filter(l => (libFilter.src === 'all' || l.source?.type === libFilter.src)
      && (!q || (l.result.text + ' ' + l.result.headline + ' ' + (l.result.translation || '')).toLowerCase().includes(q)))
      .map(l => ({ at: l.createdAt, html: `<li data-open="${l.id}"><div class="en">${esc(l.result.text.slice(0, 90))}</div>
        <div class="small muted">${esc(l.result.headline)} · ${esc(sourceText(l.source))} · ${fmtDate(l.createdAt)}</div></li>` }));
    const rows = [...notes, ...looks].sort((a, b) => b.at.localeCompare(a.at));
    $('#libList').innerHTML = rows.slice(0, 200).map(r => r.html).join('') || '<li class="muted">없어요.</li>';
  };
  $('#libQ').oninput = e => { libFilter.q = e.target.value; draw(); };
  $('#libSrc').onclick = e => {
    const b = e.target.closest('[data-src]');
    if (!b) return;
    libFilter.src = b.dataset.src;
    $$('#libSrc button').forEach(x => x.classList.toggle('on', x === b));
    draw();
  };
  draw();
};

// ---------- 카드 목록 ----------
screens.cards = () => {
  const cards = state.db.cards.filter(c => !c.deleted).sort((a, b) => new Date(a.srs.due) - new Date(b.srs.due));
  view.innerHTML = `<div class="card"><h2>복습 카드 ${cards.length}장</h2><ul class="list">${cards.slice(0, 300).map(c => `
    <li><div class="row"><div class="grow"><div class="en">${esc(c.front)}</div><div class="small muted">${esc(c.back)}</div></div>
    <div class="small muted center">${isDue(c) ? '<span class="chip warn">오늘</span>' : fmtDate(c.srs.due)}<br>
    <button class="tiny" data-del="${c.id}">삭제</button></div></div></li>`).join('')}</ul></div>`;
  view.onclick = e => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    const c = state.db.cards.find(x => x.id === b.dataset.del);
    c.deleted = true; c.updatedAt = nowIso();
    save(); updateBadge(); rerender();
  };
};

// ---------- 설정 ----------
screens.settings = () => {
  const s = getSettings();
  view.innerHTML = `
    <div class="card">
      <h2>Claude API</h2>
      <label>API 키 (이 기기에만 저장돼요)</label>
      <input type="password" id="stKey" value="${esc(s.apiKey)}" placeholder="sk-ant-..." autocomplete="off">
      <label>모델</label>
      <select id="stModel">
        ${[['claude-opus-5-5', 'Claude Opus 5.5 (기본·가장 정확)'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (빠름·저렴)'], ['claude-haiku-5-5', 'Claude Haiku 5.5 (가장 빠름·가장 저렴)']]
          .map(([v, t]) => `<option value="${v}" ${s.model === v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <button class="primary full" id="stSave" style="margin-top:12px">저장</button>
    </div>
    <div class="card">
      <h2>기기 간 동기화 (GitHub)</h2>
      <p class="small muted">폰·태블릿·노트북의 기록을 비공개 저장소 <b>${esc(s.ghRepo)}</b>에 모아요.
        토큰은 이 기기에만 저장돼요. <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">토큰 만들기</a></p>
      <label>GitHub 토큰</label>
      <input type="password" id="stGh" value="${esc(s.ghToken)}" placeholder="github_pat_..." autocomplete="off">
      <label>저장소</label>
      <input type="text" id="stRepo" value="${esc(s.ghRepo)}">
      <div class="row" style="margin-top:12px"><button class="primary" id="stGhSave">저장하고 동기화</button>
        <span class="small muted grow" id="stSyncState">${s.lastSyncError ? `<span style="color:var(--bad)">${esc(s.lastSyncError)}</span>`
          : s.lastSyncAt ? `마지막 동기화 ${fmtDate(s.lastSyncAt)}` : '아직 동기화 안 함'}</span></div>
    </div>
    <div class="card">
      <h2>발음 평가 (Azure 음성)</h2>
      <p class="small muted">Azure 포털 → 음성 서비스 → <b>키 및 엔드포인트</b>의 키 1과 지역. 키는 이 기기에만 저장돼요.</p>
      <label>키</label>
      <input type="password" id="stAzKey" value="${esc(s.azKey)}" placeholder="Azure 음성 키" autocomplete="off">
      <label>지역</label>
      <input type="text" id="stAzRegion" value="${esc(s.azRegion)}" placeholder="koreacentral">
      <label>발음 코치 모델 <span class="muted small">(연습 한 번당 대략: Opus 20~35원 · Sonnet 10~17원 · Haiku 1원 미만)</span></label>
      <select id="stCoach">${[['claude-sonnet-5-5', 'Claude Sonnet 5.5 (기본)'], ['claude-haiku-5-5', 'Claude Haiku 5.5 (가장 저렴)'], ['claude-opus-5-5', 'Claude Opus 5.5 (가장 정확)']]
        .map(([v, t]) => `<option value="${v}" ${s.coachModel === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <label>원어민 목소리</label>
      <select id="stAzVoice">${VOICES.map(([v, t]) => `<option value="${v}" ${s.azVoice === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <div class="row" style="margin-top:12px"><button class="primary" id="stAzSave">저장</button><button id="stAzTest">🔊 목소리 시험</button></div>
    </div>
    <div class="card">
      <h2>백업</h2>
      <p class="small muted">동기화와 별개로, 기록 전체를 파일로 받아 둘 수 있어요.</p>
      <div class="row"><button id="stExport">⬇️ 백업 받기</button><button id="stImport">⬆️ 백업 불러오기</button></div>
      <p class="small muted">레슨 ${state.db.lessons.length} · 기록 ${state.db.lookups.length} · 카드 ${state.db.cards.filter(c => !c.deleted).length} · 책 ${state.db.books.length}</p>
    </div>`;
  $('#stSave').onclick = () => {
    setSettings({ apiKey: $('#stKey').value.trim(), model: $('#stModel').value });
    toast('저장했어요');
    drainQueue();
  };
  $('#stGhSave').onclick = async () => {
    setSettings({ ghToken: $('#stGh').value.trim(), ghRepo: $('#stRepo').value.trim() || 'Ungchan/english-study-data', lastSyncError: '' });
    $('#stSyncState').textContent = '동기화하는 중…';
    const ok = await sync();
    if (ok) toast('동기화했어요');
    if (location.hash === '#settings') rerender();
  };
  $('#stExport').onclick = () => {
    const blob = new Blob([JSON.stringify(state.db, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `english-study-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  };
  $('#stImport').onclick = () => $('#restoreInput').click();
  const saveAz = () => setSettings({ azKey: $('#stAzKey').value.trim(), azRegion: $('#stAzRegion').value.trim().toLowerCase().replace(/\s+/g, '') || 'koreacentral', azVoice: $('#stAzVoice').value, coachModel: $('#stCoach').value });
  $('#stAzSave').onclick = () => { saveAz(); toast('저장했어요'); };
  $('#stCoach').onchange = () => { saveAz(); toast('발음 코치 모델을 바꿨어요'); };
  $('#stAzTest').onclick = async () => {
    saveAz();
    if (!azureReady()) return toast('키를 먼저 넣어 주세요');
    if (!pr.audio) pr.audio = new Audio();
    pr.audio.src = SILENT; pr.audio.play().catch(() => {});
    try { pr.audio.src = await ttsUrl('Hi! Your pronunciation coach is ready.'); await pr.audio.play(); toast('연결됐어요'); }
    catch (err) { toast(err.message || String(err), 5000); }
  };
};
$('#restoreInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.cards) || !Array.isArray(data.lookups)) throw new Error('백업 파일 형식이 아니에요');
    if (!confirm('지금 기기의 학습 기록을 백업 파일 내용으로 바꿀까요?')) return;
    await replaceAll(data);
    toast('불러왔어요'); updateBadge(); rerender();
  } catch (err) { toast(err.message || String(err)); }
});

// ====================== 라우터 ======================

const TAB_OF = { pron: 'more', lessons: 'more', library: 'more', cards: 'more', settings: 'more' };
function rerender() {
  const name = (location.hash || '#home').slice(1);
  const fn = screens[name] || screens.home;
  view.onclick = null;
  fn();
  const tab = TAB_OF[name] || name;
  $$('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
}
window.addEventListener('hashchange', () => { if (location.hash !== '#review') session = null; rerender(); });

// 목록에서 기록 열기 (모든 화면 공통)
view.addEventListener('click', e => {
  const nli = e.target.closest('[data-opennote]');
  if (nli) {
    const n = state.db.notes.find(x => x.id === nli.dataset.opennote);
    if (n) showNote(n);
    return;
  }
  const li = e.target.closest('[data-open]');
  if (!li) return;
  const l = state.db.lookups.find(x => x.id === li.dataset.open);
  if (l) { showEntry(l); rerender(); }
});

function updateNet() { $('#netstate').hidden = navigator.onLine; if (navigator.onLine) drainQueue(); }
window.addEventListener('online', updateNet);
window.addEventListener('offline', updateNet);

// ---------- 다른 앱에서 공유받은 파일 (카톡 PDF, 갤러리 사진) ----------
async function takeShared() {
  if (!new URLSearchParams(location.search).has('shared') || !('caches' in window)) return;
  history.replaceState(null, '', location.pathname + (location.hash || '#home'));
  const cache = await caches.open('share-inbox');
  const keys = await cache.keys();
  const pdfs = [], images = [], texts = [];
  for (const req of keys) {
    const res = await cache.match(req);
    const blob = await res.blob();
    if (new URL(req.url).searchParams.get('kind') === 'text') {
      texts.push(await blob.text());
      await cache.delete(req);
      continue;
    }
    const name = decodeURIComponent(new URL(req.url).searchParams.get('name') || 'shared');
    const file = new File([blob], name, { type: blob.type });
    (file.type === 'application/pdf' ? pdfs : images).push(file);
    await cache.delete(req);
  }
  if (texts.length) {
    // 챗봇 답 등 글을 공유받으면 '대화 가져오기'에 채워 둔다.
    importDraft = (importDraft ? importDraft + '\n\n' : '') + texts.join('\n\n');
    askMode = 'import';
    location.hash = '#ask';
    rerender();
    toast('공유받은 글을 넣어 뒀어요. 더 붙여넣거나 바로 정리하세요.');
  }
  if (pdfs.length) importPdfs(pdfs);
  for (const img of images) {
    const { base64, mediaType } = await fileToJpegBase64(img);
    const book = state.db.books.find(b => b.id === getSettings().activeBookId);
    runPhoto({ base64, mediaType, source: book ? currentBookSource() : { type: 'other' } });
  }
}

// ====================== 시작 ======================

(async function start() {
  await load();
  updateBadge();
  rerender();
  updateNet();
  takeShared();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  // 동기화: 저장하면 20초 뒤 올리고, 앱을 열거나 돌아올 때 받아 온다.
  hooks.afterSave = () => scheduleSync();
  onSyncChange(st => {
    const el = $('#syncstate');
    el.hidden = st.state === 'ok';
    el.textContent = st.state === 'running' ? '동기화 중' : '동기화 실패';
    el.title = st.message || '';
    el.className = st.state === 'error' ? 'err' : '';
    if (st.state === 'ok' && st.changedLocal) {
      updateBadge();
      // 복습 중이나 입력 중에는 화면을 갈아엎지 않는다
      const name = (location.hash || '#home').slice(1);
      if (!['review', 'ask', 'settings'].includes(name) && $('#sheet').hidden) rerender();
    }
  });
  if (syncEnabled()) sync();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { updateBadge(); drainQueue(); sync(); }
    else sync(); // 앱을 내릴 때 바로 올리기
  });
})();

// 테스트용 노출
window.__app = { state, rerender, saveNow };
