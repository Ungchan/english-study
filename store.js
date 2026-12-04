// 학습 데이터 저장소: 기기 안(IndexedDB)에 JSON 한 덩어리로 저장한다.
// 나중에 OneDrive 동기화를 붙일 때도 이 한 덩어리를 그대로 주고받는다.

const DB_NAME = 'english-study';
const STORE = 'kv';
const KEY = 'db';

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function emptyDb() {
  return {
    version: 1,
    lookups: [],   // 물어본 것(단어·문장·사진·음성) 기록
    cards: [],     // 복습 카드
    lessons: [],   // 헤일리 인앤아웃 클럽 레슨
    books: [],     // 원서
    queue: [],     // 인터넷이 안 될 때 등 아직 처리 못 한 요청
    notes: [],     // 대화를 정리한 질문 노트
    pron: [],      // 발음 연습 기록
    chat: null,    // 지금 진행 중인 대화 { startedAt, messages: [{role, content}] }
    deleted: {},   // 지운 기록 { id: 지운 시각 } — 다른 기기에서 되살아나지 않게
  };
}

export const state = { db: emptyDb() };

export async function load() {
  const saved = await idbGet(KEY);
  state.db = Object.assign(emptyDb(), saved || {});
  return state.db;
}

// 저장 뒤에 할 일(동기화 예약)을 app.js에서 끼워 넣는다.
export const hooks = { afterSave: null };

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => { await idbSet(KEY, state.db); hooks.afterSave?.(); }, 150);
}

// 고친 기록에 시각을 찍는다 (동기화 때 최신 것을 고르는 기준)
export function touch(obj) {
  if (obj) obj.updatedAt = new Date().toISOString();
  return obj;
}

export async function saveNow() {
  clearTimeout(saveTimer);
  await idbSet(KEY, state.db);
}

export async function replaceAll(newDb) {
  state.db = Object.assign(emptyDb(), newDb);
  await saveNow();
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function nowIso() {
  return new Date().toISOString();
}

// 설정(API 키 등)은 기기마다 따로 둔다. 동기화되는 학습 데이터에는 넣지 않는다.
const SETTINGS_KEY = 'english-study-settings';
const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'claude-opus-5-5',
  activeBookId: null,
  bookMode: 'now', // now = 바로 보기, later = 나중에 보기
  ghToken: '',
  ghRepo: 'Ungchan/english-study-data',
  lastSyncAt: null,
  lastSyncError: '',
  coachModel: 'claude-sonnet-5-5', // 발음 코치는 짧은 팁이라 더 싼 모델
  azKey: '',
  azRegion: 'koreacentral',
  azVoice: 'en-US-AvaNeural',
};

export function getSettings() {
  try {
    return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function setSettings(patch) {
  const next = Object.assign(getSettings(), patch);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}
