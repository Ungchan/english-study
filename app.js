import { state, load, save, saveNow, replaceAll, uid, nowIso, getSettings, setSettings } from './store.js';
import { newSrs, grade, isDue, nextLabel, pullForward, dayStart } from './srs.js';
import { lookupText, lookupPhoto, parseLessonPdf, followUp, ClaudeError } from './claude.js';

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

const SOURCE_LABEL = { hailey: '헤일리', book: '원서', textbook: '교재', paper: '논문', other: '기타' };

function sourceText(src) {
  if (!src) return '';
  if (src.type === 'book') {
    const b = state.db.books.find(x => x.id === src.bookId);
    return `${b ? b.title : '원서'}${src.page ? ' p.' + src.page : ''}`;
  }
  if (src.type === 'hailey') return `헤일리 Lesson ${src.lessonNo}`;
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
      b.lastReadAt = nowIso();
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
  entry.seen = true;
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
      entry.cardId = null; save(); updateBadge();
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
        entry.followups = [...(entry.followups || []), { q, a }];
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
  b.lastReadAt = nowIso();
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

// ---------- 음성 입력 (누르고 있는 동안 녹음) ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function bindHoldToTalk(btn, onText) {
  if (!SR) {
    btn.addEventListener('click', () => toast('이 브라우저는 음성 인식을 지원하지 않아요. 크롬을 써 주세요.'));
    return;
  }
  let rec = null, finalText = '', active = false;
  const start = e => {
    e.preventDefault();
    if (active) return;
    active = true; finalText = '';
    rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = ev => {
      let interim = '';
      finalText = '';
      for (const r of ev.results) (r.isFinal ? (finalText += r[0].transcript) : (interim += r[0].transcript));
      btn.querySelector('em').textContent = (finalText + interim) || '듣는 중…';
    };
    rec.onerror = ev => { if (ev.error !== 'aborted') toast('음성 인식 오류: ' + ev.error); };
    rec.onend = () => {
      btn.classList.remove('rec');
      btn.querySelector('em').textContent = '누르고 말하기';
      const text = finalText.trim();
      active = false;
      if (text) onText(text);
    };
    btn.classList.add('rec');
    btn.querySelector('em').textContent = '듣는 중…';
    rec.start();
  };
  const stop = () => { if (rec && active) setTimeout(() => rec.stop(), 250); };
  btn.addEventListener('pointerdown', start);
  btn.addEventListener('pointerup', stop);
  btn.addEventListener('pointerleave', stop);
  btn.addEventListener('pointercancel', stop);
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
  const recent = state.db.lookups.slice(0, 5);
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
      ${recent.length ? `<ul class="list">${recent.map(l => `<li data-open="${l.id}">
        <div class="en">${esc(l.result.text.slice(0, 80))}</div>
        <div class="small muted">${esc(l.result.headline)} · ${esc(sourceText(l.source))}</div></li>`).join('')}</ul>`
        : '<div class="muted">검색이나 원서 탭에서 물어보면 여기에 쌓여요.</div>'}
    </div>
    ${!getSettings().apiKey ? `<a class="card btn primary" href="#settings" style="display:block">⚙️ 먼저 설정에서 Claude API 키를 넣어 주세요</a>` : ''}
    ${state.db.queue.length ? `<div class="notice">⏳ 대기 중인 요청 ${state.db.queue.length}개 (인터넷 연결되면 자동 처리)</div>` : ''}
  `;
  $('#homePdf').onclick = () => $('#pdfInput').click();
};

let askSource = 'other';
screens.ask = () => {
  const recent = state.db.lookups.filter(l => l.source?.type !== 'book').slice(0, 15);
  view.innerHTML = `
    <div class="card">
      <textarea id="askText" placeholder="단어나 문장을 입력하세요 (붙여넣기 가능)"></textarea>
      <label>어디서 나왔나요?</label>
      <div class="seg" id="askSrc">${['other', 'textbook', 'paper', 'hailey'].map(k =>
        `<button data-src="${k}" class="${askSource === k ? 'on' : ''}">${SOURCE_LABEL[k]}</button>`).join('')}</div>
      <button class="primary full" id="askGo" style="margin-top:12px">해석하기</button>
    </div>
    <div class="bigbtns">
      <button class="bigbtn" id="askMic"><span>🎤</span><em>누르고 말하기</em></button>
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
  bindHoldToTalk($('#askMic'), text => confirmSpoken(text, { type: askSource }));
  $('#askCam').onclick = () => pickPhoto('ask');
};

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
        <button class="tiny" id="bkPage">쪽수 고치기</button></div>
    </div>
    <div class="row" style="justify-content:center;margin-bottom:10px">
      <div class="seg" id="bkMode">
        <button data-mode="now" class="${s.bookMode === 'now' ? 'on' : ''}">바로 보기</button>
        <button data-mode="later" class="${s.bookMode === 'later' ? 'on' : ''}">나중에 보기</button>
      </div>
    </div>
    <div class="bigbtns">
      <button class="bigbtn wide primary" id="bkCam"><span>📷</span>찍어서 묻기</button>
      <button class="bigbtn" id="bkMic"><span>🎤</span><em>누르고 말하기</em></button>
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
    const p = prompt('지금 몇 쪽까지 읽었나요?', book.currentPage || '');
    const n = parseInt(p, 10);
    if (n) { book.currentPage = n; book.lastReadAt = nowIso(); save(); rerender(); }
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
  const enFront = card.type !== 'hailey';
  const english = enFront ? card.front : card.back;
  view.innerHTML = `
    <div class="row small muted" style="margin-bottom:8px"><span class="grow">남은 카드 ${session.queue.length}</span>
      <span class="chip">${esc(sourceText(card.source) || '기타')}</span></div>
    <div class="card flash" id="flash">
      <div class="front">${esc(card.front)} ${enFront ? spk(card.front) : ''}</div>
      ${card.type === 'hailey' ? `<div class="ctx">영어로 말해 보세요</div>` : ''}
      ${card.type === 'word' && card.ctx ? `<div class="ctx">${esc(card.ctx)}</div>` : ''}
      <div class="back hidden" id="back">${esc(card.back)} ${!enFront ? spk(card.back) : ''}
        ${card.type === 'sentence' && card.ctx && card.ctx !== card.back ? `<div class="ctx">${esc(card.ctx)}</div>` : ''}</div>
    </div>
    <button class="primary full" id="reveal">정답 보기</button>
    <div class="grades hidden" id="grades">
      ${[['again', '다시'], ['hard', '헷갈려요'], ['good', '알아요'], ['easy', '쉬워요']].map(([k, t]) =>
        `<button class="${k}" data-grade="${k}">${t}<small>${nextLabel(card.srs, k)}</small></button>`).join('')}
    </div>
    ${card.lookupId ? `<button class="ghost full" id="openSrc" style="margin-top:8px">처음 찾아본 해석 보기</button>` : ''}`;
  $('#reveal').onclick = () => {
    $('#back').classList.remove('hidden');
    $('#reveal').classList.add('hidden');
    $('#grades').classList.remove('hidden');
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

// ---------- 더보기 ----------
screens.more = () => {
  view.innerHTML = `
    <a class="card btn" href="#lessons" style="display:flex;justify-content:flex-start">💜 헤일리 레슨 (${state.db.lessons.length})</a>
    <a class="card btn" href="#library" style="display:flex;justify-content:flex-start">🗂️ 저장함 (${state.db.lookups.length})</a>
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
    <p class="small muted">카톡에서 받은 PDF는 공유 → 영어 공부 앱으로 보내도 돼요.</p>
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
    <ul class="list sentences">${l.sentences.map(s => `<li><div class="en">${esc(s.en)} ${spk(s.en)}</div><div class="small muted">${esc(s.ko)}</div></li>`).join('')}</ul>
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
    <div class="seg" id="libSrc" style="margin:10px 0">${['all', 'book', 'hailey', 'textbook', 'paper', 'other'].map(k =>
      `<button data-src="${k}" class="${libFilter.src === k ? 'on' : ''}">${k === 'all' ? '전체' : SOURCE_LABEL[k]}</button>`).join('')}</div>
    <div class="card"><ul class="list" id="libList"></ul></div>`;
  const draw = () => {
    const q = libFilter.q.toLowerCase();
    const rows = state.db.lookups.filter(l => (libFilter.src === 'all' || l.source?.type === libFilter.src)
      && (!q || (l.result.text + ' ' + l.result.headline + ' ' + (l.result.translation || '')).toLowerCase().includes(q)));
    $('#libList').innerHTML = rows.slice(0, 200).map(l => `<li data-open="${l.id}"><div class="en">${esc(l.result.text.slice(0, 90))}</div>
      <div class="small muted">${esc(l.result.headline)} · ${esc(sourceText(l.source))} · ${fmtDate(l.createdAt)}</div></li>`).join('')
      || '<li class="muted">없어요.</li>';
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
      <h2>백업</h2>
      <p class="small muted">OneDrive 자동 동기화는 다음 단계에서 붙여요. 그전까지는 백업 파일로 옮길 수 있어요.</p>
      <div class="row"><button id="stExport">⬇️ 백업 받기</button><button id="stImport">⬆️ 백업 불러오기</button></div>
      <p class="small muted">레슨 ${state.db.lessons.length} · 기록 ${state.db.lookups.length} · 카드 ${state.db.cards.filter(c => !c.deleted).length} · 책 ${state.db.books.length}</p>
    </div>`;
  $('#stSave').onclick = () => {
    setSettings({ apiKey: $('#stKey').value.trim(), model: $('#stModel').value });
    toast('저장했어요');
    drainQueue();
  };
  $('#stExport').onclick = () => {
    const blob = new Blob([JSON.stringify(state.db, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `english-study-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  };
  $('#stImport').onclick = () => $('#restoreInput').click();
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

const TAB_OF = { lessons: 'more', library: 'more', cards: 'more', settings: 'more' };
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
  const pdfs = [], images = [];
  for (const req of keys) {
    const res = await cache.match(req);
    const blob = await res.blob();
    const name = decodeURIComponent(new URL(req.url).searchParams.get('name') || 'shared');
    const file = new File([blob], name, { type: blob.type });
    (file.type === 'application/pdf' ? pdfs : images).push(file);
    await cache.delete(req);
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
  // 다른 기기에서 바뀐 내용 대비: 앱으로 돌아올 때 배지 갱신
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { updateBadge(); drainQueue(); } });
})();

// 테스트용 노출
window.__app = { state, rerender, saveNow };
