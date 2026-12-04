// GitHub 비공개 저장소로 기기 간 동기화
// 저장소의 data.json 하나에 학습 기록을 두고, 기기마다 받아서 합친 뒤 다시 올린다.
import { state, getSettings, setSettings, saveNow } from './store.js';

const FILE = 'data.json';
const SYNCED = ['lookups', 'cards', 'lessons', 'books', 'notes', 'pron'];   // 목록형 기록
// queue(대기 요청), chat(진행 중 대화)은 기기 안에만 둔다.

export class SyncError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

// ---------- 합치기 ----------
const stamp = x => x.updatedAt || x.createdAt || x.importedAt || '';

export function merge(local, remote) {
  if (!remote) return local;
  const out = { ...local };
  const deleted = { ...(remote.deleted || {}), ...(local.deleted || {}) };
  out.deleted = deleted;
  for (const key of SYNCED) {
    const map = new Map();
    for (const item of remote[key] || []) map.set(item.id, item);
    for (const item of local[key] || []) {
      const other = map.get(item.id);
      if (!other || stamp(item) >= stamp(other)) map.set(item.id, item);
    }
    let list = [...map.values()].filter(x => !deleted[x.id]);
    // 헤일리 레슨은 같은 번호가 두 기기에서 따로 들어온 경우 하나만 남긴다.
    if (key === 'lessons') {
      const byNo = new Map();
      for (const l of list) if (!byNo.has(l.no) || stamp(l) < stamp(byNo.get(l.no))) byNo.set(l.no, l);
      const keep = new Set([...byNo.values()].map(l => l.id));
      list = list.filter(l => keep.has(l.id));
    }
    // 최신 것이 앞에 오게 (레슨·책·카드는 순서 무관)
    list.sort((a, b) => stamp(b).localeCompare(stamp(a)));
    out[key] = list;
  }
  // 같은 레슨에서 두 기기가 각각 만든 카드 중복 정리
  const lessonIds = new Set(out.lessons.map(l => l.id));
  out.cards = out.cards.filter(c => !c.lessonId || lessonIds.has(c.lessonId));
  return out;
}

function syncedPart(db) {
  const o = { version: db.version || 1, deleted: db.deleted || {} };
  for (const k of SYNCED) o[k] = db[k] || [];
  return o;
}

// ---------- GitHub API ----------
function headers(token, accept = 'application/vnd.github+json') {
  return { Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromBase64(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function api(url, opts) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...opts });
  } catch {
    throw new SyncError('인터넷 연결이 안 돼서 동기화를 못 했어요.', 'offline');
  }
  if (res.status === 401) throw new SyncError('GitHub 토큰이 맞지 않거나 만료됐어요. 설정에서 새 토큰을 넣어 주세요.', 'auth');
  if (res.status === 403) throw new SyncError('GitHub 토큰에 이 저장소 권한이 없어요 (Contents 읽기·쓰기 필요).', 'auth');
  return res;
}

async function getRemote(repo, token) {
  const url = `https://api.github.com/repos/${repo}/contents/${FILE}`;
  const res = await api(url, { headers: headers(token) });
  if (res.status === 404) return { db: null, sha: null };
  if (!res.ok) throw new SyncError(`GitHub 오류 (${res.status})`, 'api');
  const meta = await res.json();
  let text;
  if (meta.content) text = fromBase64(meta.content);
  else {
    // 1MB가 넘으면 내용이 비어서 오므로 원본으로 다시 받는다.
    const raw = await api(url, { headers: headers(token, 'application/vnd.github.raw+json') });
    text = await raw.text();
  }
  return { db: JSON.parse(text), sha: meta.sha };
}

async function putRemote(repo, token, db, sha) {
  const url = `https://api.github.com/repos/${repo}/contents/${FILE}`;
  const device = deviceName();
  const body = { message: `동기화 (${device}) ${new Date().toLocaleString('ko-KR')}`, content: toBase64(JSON.stringify(db, null, 1)) };
  if (sha) body.sha = sha;
  const res = await api(url, { method: 'PUT', headers: { ...headers(token), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 409 || res.status === 422) return null; // 다른 기기가 먼저 올림 → 다시 받아서 합치기
  if (!res.ok) throw new SyncError(`GitHub 저장 오류 (${res.status})`, 'api');
  return (await res.json()).content.sha;
}

export function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return '아이폰';
  // 아이패드 사파리는 맥처럼 자신을 알리므로 터치 지원으로 구분
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return '아이패드';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? '안드로이드 폰' : '태블릿';
  // 갤럭시탭 크롬은 컴퓨터처럼 알릴 때가 있어 터치 화면이면 태블릿으로 본다
  if (/Linux/i.test(ua) && navigator.maxTouchPoints > 1) return '태블릿';
  return 'PC';
}

// ---------- 동기화 한 번 ----------
let running = null;
const listeners = new Set();
export function onSyncChange(fn) { listeners.add(fn); }
function emit(status) { for (const fn of listeners) fn(status); }

export function syncEnabled() {
  const s = getSettings();
  return !!(s.ghToken && s.ghRepo);
}

export function sync() {
  if (!syncEnabled()) return Promise.resolve(false);
  if (running) { running.again = true; return running.promise; }
  running = { again: false };
  running.promise = (async () => {
    const { ghToken, ghRepo } = getSettings();
    emit({ state: 'running' });
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await getRemote(ghRepo, ghToken);
        const before = JSON.stringify(syncedPart(state.db));
        const merged = merge(state.db, remote.db);
        // 기기 안에만 두는 것(queue, chat)은 그대로 유지
        state.db = { ...merged, queue: state.db.queue, chat: state.db.chat };
        const after = syncedPart(state.db);
        const afterText = JSON.stringify(after);
        const changedLocal = before !== afterText;
        if (changedLocal) await saveNow();
        const remoteText = remote.db ? JSON.stringify(syncedPart(remote.db)) : null;
        if (remoteText !== afterText) {
          const sha = await putRemote(ghRepo, ghToken, after, remote.sha);
          if (!sha) continue; // 충돌 → 다시
        }
        setSettings({ lastSyncAt: new Date().toISOString(), lastSyncError: '' });
        emit({ state: 'ok', changedLocal });
        return true;
      }
      throw new SyncError('다른 기기와 동시에 저장하느라 실패했어요. 잠시 뒤 다시 할게요.', 'conflict');
    } catch (err) {
      const msg = err instanceof SyncError ? err.message : `동기화 오류: ${err.message || err}`;
      setSettings({ lastSyncError: msg });
      emit({ state: 'error', message: msg, kind: err.kind });
      return false;
    } finally {
      const again = running.again;
      running = null;
      if (again) sync();
    }
  })();
  return running.promise;
}

// 저장할 때마다 바로 올리지 않고, 잠잠해지면(20초) 한 번에 올린다.
let timer = null;
export function scheduleSync(delay = 20000) {
  if (!syncEnabled()) return;
  clearTimeout(timer);
  timer = setTimeout(sync, delay);
}
