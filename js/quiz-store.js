// =============================================================
// QUIZ STORE · AZ-900
// Progresso único por usuário no Firestore: users/{uid}/quiz/az900
//   questions: { [qid]: { attempts, corrects, last: { selected, correct, at } } }
//   bookmarks: { [qid]: timestamp }
// localStorage guarda só uma cópia (cache/offline).
//
// Migração: na 1ª abertura em cada navegador, o progresso antigo do
// localStorage (sem data) é SOMADO ao do banco. Conflito na mesma questão
// entre dois aparelhos antigos → a resposta errada prevalece como "última"
// (a questão fica em revisão até ser acertada de novo).
// =============================================================

import { loadFirebase } from './firebase-config.js';
import { getCurrentUser } from './auth.js';

const CACHE_KEY = 'study-hub-az900-progress-v2';
const LEGACY_KEYS = ['study-hub-az900-progress', 'study-hub-az900-aprendizado-progress'];
const migratedKey = uid => `study-hub-az900-migrated-${uid}`;

let state = emptyState();
let fb = null;
let ref = null;
let status = 'local'; // 'cloud' | 'local' | 'error'

function emptyState() {
  return { questions: {}, bookmarks: {} };
}

function normalize(data) {
  return {
    questions: (data && data.questions) || {},
    bookmarks: (data && data.bookmarks) || {},
  };
}

function readJSON(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache() {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(state)); } catch { /* cache é opcional */ }
}

// Progresso legado → entradas no formato novo
function readLegacy() {
  const out = {};
  LEGACY_KEYS.forEach(key => {
    const data = readJSON(key);
    Object.entries((data && data.answered) || {}).forEach(([qid, a]) => {
      const entry = {
        attempts: 1,
        corrects: a.correct ? 1 : 0,
        last: { selected: a.selected || [], correct: !!a.correct, at: null },
      };
      out[qid] = out[qid] ? mergeEntry(out[qid], entry) : entry;
    });
  });
  return out;
}

function mergeEntry(a, b) {
  let last;
  if (a.last?.at || b.last?.at) {
    // Quem tem data é posterior à migração → mais recente
    last = (a.last?.at || 0) >= (b.last?.at || 0) ? a.last : b.last;
  } else {
    // Ambos legados, sem data: a errada prevalece
    last = (a.last?.correct && !b.last?.correct) ? b.last : a.last;
  }
  return {
    attempts: (a.attempts || 0) + (b.attempts || 0),
    corrects: (a.corrects || 0) + (b.corrects || 0),
    last,
  };
}

function mergeLegacyInto(base, legacy) {
  const merged = normalize(JSON.parse(JSON.stringify(base)));
  Object.entries(legacy).forEach(([qid, entry]) => {
    merged.questions[qid] = merged.questions[qid] ? mergeEntry(merged.questions[qid], entry) : entry;
  });
  return merged;
}

// ============ LOAD ============

export async function loadStore() {
  state = normalize(readJSON(CACHE_KEY));
  ref = null;
  status = 'local';

  const user = getCurrentUser();
  fb = await loadFirebase();
  if (!fb || !user) {
    if (!Object.keys(state.questions).length) state = mergeLegacyInto(state, readLegacy());
    return status;
  }

  const { doc, getDoc, runTransaction, serverTimestamp } = fb.dbMod;
  ref = doc(fb.db, 'users', user.uid, 'quiz', 'az900');

  try {
    let alreadyMigrated = false;
    try { alreadyMigrated = !!localStorage.getItem(migratedKey(user.uid)); } catch { /* ignore */ }
    const legacy = alreadyMigrated ? {} : readLegacy();

    if (Object.keys(legacy).length) {
      const merged = await runTransaction(fb.db, async tx => {
        const snap = await tx.get(ref);
        const m = mergeLegacyInto(snap.exists() ? snap.data() : emptyState(), legacy);
        tx.set(ref, { ...m, updatedAt: serverTimestamp() });
        return m;
      });
      state = merged;
    } else {
      const snap = await getDoc(ref);
      state = normalize(snap.exists() ? snap.data() : null);
    }
    // Chaves legadas ficam como backup; o flag evita somar duas vezes
    try { localStorage.setItem(migratedKey(user.uid), new Date().toISOString()); } catch { /* ignore */ }
    status = 'cloud';
  } catch (err) {
    console.error('Falha ao sincronizar progresso do quiz:', err);
    ref = null;
    status = 'error';
    if (!Object.keys(state.questions).length) state = mergeLegacyInto(state, readLegacy());
  }

  writeCache();
  return status;
}

export function getSyncStatus() { return status; }

// ============ WRITE ============

async function remoteMerge(payload) {
  if (!ref || !fb) return;
  try {
    const { setDoc, serverTimestamp } = fb.dbMod;
    await setDoc(ref, { ...payload, updatedAt: serverTimestamp() }, { merge: true });
  } catch (err) {
    console.error('Falha ao gravar progresso no banco:', err);
  }
}

/** list: [{ qid, selected, correct }] */
export function recordAnswers(list) {
  if (!list.length) return;
  const at = Date.now();
  const questions = {};
  const inc = fb?.dbMod?.increment;

  list.forEach(({ qid, selected, correct }) => {
    const prev = state.questions[qid] || { attempts: 0, corrects: 0 };
    const last = { selected, correct, at };
    state.questions[qid] = {
      attempts: prev.attempts + 1,
      corrects: prev.corrects + (correct ? 1 : 0),
      last,
    };
    if (inc) questions[qid] = { attempts: inc(1), corrects: inc(correct ? 1 : 0), last };
  });

  writeCache();
  if (inc) remoteMerge({ questions });
}

export function isBookmarked(qid) {
  return !!state.bookmarks[qid];
}

export function toggleBookmark(qid) {
  const on = !state.bookmarks[qid];
  if (on) state.bookmarks[qid] = Date.now();
  else delete state.bookmarks[qid];
  writeCache();
  if (fb) {
    remoteMerge({ bookmarks: { [qid]: on ? state.bookmarks[qid] : fb.dbMod.deleteField() } });
  }
  return on;
}

// ============ READ ============

export function getEntry(qid) {
  return state.questions[qid] || null;
}

/** Só conta questões que existem no banco atual */
export function getStats(validIds) {
  const ids = Object.keys(state.questions).filter(id => validIds.has(id));
  const correct = ids.filter(id => state.questions[id].last?.correct).length;
  const bookmarked = Object.keys(state.bookmarks).filter(id => validIds.has(id)).length;
  return { answered: ids.length, correct, wrong: ids.length - correct, bookmarked };
}

export function getWrongIds() {
  return new Set(Object.keys(state.questions).filter(id => !state.questions[id].last?.correct));
}

export function getBookmarkedIds() {
  return new Set(Object.keys(state.bookmarks));
}
