// =============================================================
// QUIZ ENGINE · AZ-900
// Modos: study (resposta imediata) / exam (60q, 65min, score final)
//        review (modo estudo só com erradas + marcadas)
// Persistência: js/quiz-store.js (Firestore por usuário + cache local)
// =============================================================

import { loadI18n, mountLangSelector, t } from './i18n.js';
import { getLang } from './i18n.js';
import * as store from './quiz-store.js';

const EXAM_QUESTIONS = 60;
const EXAM_DURATION_MS = 65 * 60 * 1000; // 65 minutos
const PASSING_PCT = 70;
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

let allQuestions = [];
let validIds = new Set();
let currentSet = [];      // questões da sessão atual
let currentIdx = 0;
let mode = 'study';
let filter = 'all';
let answers = {};         // { qid: { selected: [], correct: bool, question } } (simulado)
let examStartTime = null;
let examEndTime = null;
let timerInterval = null;
let lastResult = null;    // resultado do último simulado (para re-render ao trocar idioma)
let listView = null;      // 'wrong' | 'bookmarked' quando a lista está aberta

// ============ UTILS ============

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  const aSorted = [...a].sort();
  const bSorted = [...b].sort();
  return aSorted.every((v, i) => v === bSorted[i]);
}

function getQuestionText(q) {
  return getLang() === 'en' ? q.question_en : q.question_pt;
}
function getOptions(q) {
  return getLang() === 'en' ? q.options_en : q.options_pt;
}
function getExplanation(q) {
  return getLang() === 'en' ? q.explanation_en : q.explanation_pt;
}

function show(id, visible) {
  const el = document.getElementById(id);
  if (el) el.style.display = visible ? 'block' : 'none';
}

// Rola para o topo de um elemento, compensando o header fixo
function scrollToEl(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const nav = document.getElementById('topnav');
  const navH = (nav && getComputedStyle(nav).position === 'fixed') ? nav.offsetHeight : 0;
  const y = el.getBoundingClientRect().top + window.pageYOffset - navH - 10;
  window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
}

// ============ POOLS ============

function byDomainFilter(list) {
  return filter === 'all' ? list : list.filter(q => q.domain === filter);
}

function getReviewPool() {
  const wrong = store.getWrongIds();
  const marked = store.getBookmarkedIds();
  return allQuestions.filter(q => wrong.has(q.id) || marked.has(q.id));
}

function getPool() {
  return byDomainFilter(mode === 'review' ? getReviewPool() : allQuestions);
}

// ============ UI · STATS ============

function refreshStats() {
  const s = store.getStats(validIds);
  const rate = s.answered > 0 ? Math.round((s.correct / s.answered) * 100) : null;

  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set('stat-total', allQuestions.length);
  set('stat-answered', s.answered);
  set('stat-correct', s.correct);
  set('stat-wrong', s.wrong);
  set('stat-bookmarked', s.bookmarked);
  set('quiz-review-count', getReviewPool().length);

  const elRate = document.getElementById('stat-rate');
  if (elRate) {
    elRate.innerHTML = rate === null ? '—<span class="pct">%</span>' : `${rate}<span class="pct">%</span>`;
  }

  const sync = document.getElementById('quiz-sync-status');
  if (sync) {
    const st = store.getSyncStatus();
    sync.className = `quiz-sync ${st}`;
    sync.textContent = st === 'cloud'
      ? t('quiz.sync_cloud', 'Sincronizado na sua conta (igual em todos os aparelhos)')
      : t('quiz.sync_local', 'Sem conexão com o banco: progresso salvo só neste aparelho');
  }
}

function updateFilterCount() {
  const el = document.getElementById('quiz-filter-count');
  if (el) el.textContent = getPool().length;
}

// ============ UI · BOOKMARK ============

function bookmarkBtn(qid) {
  const on = store.isBookmarked(qid);
  const label = on ? t('quiz.bookmark_remove', 'Marcada para revisar') : t('quiz.bookmark_add', 'Marcar para revisar');
  return `<button type="button" class="quiz-bookmark ${on ? 'on' : ''}" data-qid="${qid}" aria-pressed="${on}" title="${label}">
    <span class="quiz-bookmark-icon">${on ? '★' : '☆'}</span><span class="quiz-bookmark-label">${label}</span>
  </button>`;
}

function onBookmarkClick(e) {
  const btn = e.target.closest('.quiz-bookmark');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const qid = btn.dataset.qid;
  store.toggleBookmark(qid);
  // Atualiza todos os botões dessa questão na tela
  document.querySelectorAll(`.quiz-bookmark[data-qid="${qid}"]`).forEach(b => {
    b.outerHTML = bookmarkBtn(qid);
  });
  refreshStats();
  updateFilterCount();
}

// ============ UI · QUESTION RENDER ============

function renderQuestion() {
  const q = currentSet[currentIdx];
  if (!q) return;

  const isMulti = q.type === 'multi';
  const isTF = q.type === 'tf';
  const options = getOptions(q);

  const domainPillText = t(`quiz.domain_pill_${q.domain}`, q.domain.toUpperCase());
  const hint = isMulti ? t('quiz.select_multiple', 'Select all correct.')
              : t('quiz.select_one', 'Select the best option.');

  const optionsHTML = options.map((opt, i) => `
    <label class="quiz-option" data-idx="${i}">
      <input type="${isMulti ? 'checkbox' : 'radio'}" name="opt-${q.id}" value="${i}">
      <span class="quiz-option-letter">${isTF ? '' : LETTERS[i] + '.'}</span>
      <span class="quiz-option-text">${opt}</span>
    </label>
  `).join('');

  const card = document.getElementById('quiz-question-card');
  card.innerHTML = `
    <div class="quiz-q-meta">
      <span class="quiz-q-domain ${q.domain}">${domainPillText}</span>
      <span class="quiz-q-hint">${hint}</span>
      ${bookmarkBtn(q.id)}
    </div>
    <div class="quiz-q-text">${getQuestionText(q)}</div>
    <div class="quiz-options" id="quiz-options-list">${optionsHTML}</div>
    <div id="quiz-feedback-slot"></div>
  `;

  // Click handlers
  card.querySelectorAll('.quiz-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      if (opt.classList.contains('locked')) return;
      const input = opt.querySelector('input');
      if (e.target !== input) input.checked = !input.checked || isMulti;
      card.querySelectorAll('.quiz-option').forEach(o => {
        const inp = o.querySelector('input');
        o.classList.toggle('selected', inp.checked);
      });
    });
  });

  // Progress
  const progressText = document.getElementById('quiz-progress-text');
  const progressFill = document.getElementById('quiz-progress-fill');
  if (progressText) progressText.textContent = `${currentIdx + 1} / ${currentSet.length}`;
  if (progressFill) progressFill.style.width = `${((currentIdx + 1) / currentSet.length) * 100}%`;

  renderActions();
}

function renderActions() {
  const actions = document.getElementById('quiz-actions');
  if (!actions) return;

  const isLast = currentIdx === currentSet.length - 1;

  if (mode !== 'exam') {
    actions.innerHTML = `
      <button class="quiz-btn quiz-btn-primary" id="btn-check">${t('quiz.check', 'Verificar')}</button>
    `;
    document.getElementById('btn-check').addEventListener('click', checkAnswer);
  } else {
    actions.innerHTML = `
      <button class="quiz-btn quiz-btn-primary" id="btn-next">
        ${isLast ? t('quiz.finish', 'Finalizar') : t('quiz.next', 'Próxima')}
      </button>
    `;
    document.getElementById('btn-next').addEventListener('click', () => {
      recordAnswer();
      if (isLast) {
        finishExam();
      } else {
        currentIdx++;
        renderQuestion();
        scrollToEl('quiz-active');
      }
    });
  }
}

// ============ CHECK ANSWER (study / review) ============

function getSelectedIndices() {
  const inputs = document.querySelectorAll('#quiz-options-list input');
  const selected = [];
  inputs.forEach((inp, i) => { if (inp.checked) selected.push(i); });
  return selected;
}

function feedbackHTML(q, cls, title) {
  const refLink = q.reference
    ? `<div class="quiz-feedback-ref"><a href="${q.reference}" target="_blank" rel="noopener">${t('quiz.results_study_link', 'Estudar no Microsoft Learn')} →</a></div>`
    : '';
  return `
    <div class="quiz-feedback ${cls}">
      <div class="quiz-feedback-title">${title}</div>
      <div class="quiz-feedback-text">${getExplanation(q)}</div>
      ${refLink}
    </div>`;
}

function checkAnswer() {
  const q = currentSet[currentIdx];
  const selected = getSelectedIndices();
  if (selected.length === 0) return;

  const isCorrect = arraysEqual(selected, q.correct);
  store.recordAnswers([{ qid: q.id, selected, correct: isCorrect }]);

  const card = document.getElementById('quiz-question-card');
  card.querySelectorAll('.quiz-option').forEach((opt, i) => {
    opt.classList.add('locked');
    if (q.correct.includes(i)) opt.classList.add('correct');
    else if (selected.includes(i)) opt.classList.add('incorrect');
  });

  document.getElementById('quiz-feedback-slot').innerHTML = feedbackHTML(
    q,
    isCorrect ? 'correct' : 'incorrect',
    isCorrect ? t('quiz.correct', 'Correto!') : t('quiz.incorrect', 'Incorreto.')
  );

  const actions = document.getElementById('quiz-actions');
  const isLast = currentIdx === currentSet.length - 1;
  const nextLabel = isLast ? t('quiz.restart', 'Reiniciar') : t('quiz.next', 'Próxima');
  actions.innerHTML = `<button class="quiz-btn quiz-btn-primary" id="btn-next">${nextLabel}</button>`;
  document.getElementById('btn-next').addEventListener('click', () => {
    if (isLast) {
      backToSetup();
    } else {
      currentIdx++;
      renderQuestion();
      scrollToEl('quiz-active');
    }
  });

  refreshStats();
}

// ============ EXAM MODE ============

function recordAnswer() {
  const q = currentSet[currentIdx];
  const selected = getSelectedIndices();
  answers[q.id] = {
    selected,
    correct: arraysEqual(selected, q.correct),
    question: q
  };
}

function startTimer() {
  examStartTime = Date.now();
  examEndTime = examStartTime + EXAM_DURATION_MS;
  const timerEl = document.getElementById('quiz-timer');
  if (timerEl) timerEl.style.display = 'inline';

  timerInterval = setInterval(() => {
    const remaining = examEndTime - Date.now();
    if (remaining <= 0) {
      clearInterval(timerInterval);
      finishExam();
      return;
    }
    const mins = Math.floor(remaining / 60000);
    const secs = Math.floor((remaining % 60000) / 1000);
    if (timerEl) {
      timerEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      timerEl.classList.toggle('warning', remaining < 5 * 60 * 1000);
    }
  }, 1000);
}

function finishExam() {
  if (currentSet[currentIdx] && !answers[currentSet[currentIdx].id]) {
    recordAnswer();
  }
  if (timerInterval) clearInterval(timerInterval);

  const total = currentSet.length;
  const correctCount = Object.values(answers).filter(a => a.correct).length;
  const pct = Math.round((correctCount / total) * 100);
  const passed = pct >= PASSING_PCT;

  const byDomain = { d1: { total: 0, correct: 0 }, d2: { total: 0, correct: 0 }, d3: { total: 0, correct: 0 } };
  Object.values(answers).forEach(a => {
    byDomain[a.question.domain].total++;
    if (a.correct) byDomain[a.question.domain].correct++;
  });

  // Salva no progresso (só as questões efetivamente respondidas)
  store.recordAnswers(
    Object.entries(answers)
      .filter(([, a]) => a.selected.length > 0)
      .map(([qid, a]) => ({ qid, selected: a.selected, correct: a.correct }))
  );

  const elapsedMs = Date.now() - examStartTime;
  const elapsedTxt = `${Math.floor(elapsedMs / 60000)}m ${Math.floor((elapsedMs % 60000) / 1000)}s`;

  // Questões erradas ou não respondidas (na ordem do simulado)
  const wrong = currentSet
    .map((q, i) => ({ q, num: i + 1, selected: answers[q.id]?.selected || [] }))
    .filter(({ q }) => !answers[q.id]?.correct);

  lastResult = { total, correctCount, pct, passed, byDomain, elapsedTxt, wrong };

  show('quiz-active', false);
  renderResults();
}

// ============ REVIEW CARDS (resultado + listas) ============

function reviewCardHTML({ q, num, selected, extra = '' }) {
  const isTF = q.type === 'tf';
  const options = getOptions(q).map((opt, i) => {
    const cls = q.correct.includes(i) ? 'correct' : (selected.includes(i) ? 'incorrect' : '');
    return `
      <div class="quiz-option locked ${cls}">
        <span class="quiz-option-letter">${isTF ? '' : LETTERS[i] + '.'}</span>
        <span class="quiz-option-text">${opt}</span>
      </div>`;
  }).join('');
  const notAnswered = selected.length === 0
    ? `<span class="quiz-review-unanswered">${t('quiz.results_not_answered', 'Não respondida')}</span>`
    : '';
  const wasCorrect = selected.length > 0 && arraysEqual(selected, q.correct);
  return `
    <div class="quiz-question quiz-review-item">
      <div class="quiz-q-meta">
        ${num ? `<span class="quiz-review-num">#${num}</span>` : ''}
        <span class="quiz-q-domain ${q.domain}">${t(`quiz.domain_pill_${q.domain}`, q.domain.toUpperCase())}</span>
        ${notAnswered}
        ${extra}
        ${bookmarkBtn(q.id)}
      </div>
      <div class="quiz-q-text">${getQuestionText(q)}</div>
      <div class="quiz-options">${options}</div>
      ${feedbackHTML(q, wasCorrect ? 'correct' : 'incorrect', t('quiz.explanation', 'Explicação'))}
    </div>`;
}

function renderResults() {
  if (!lastResult) return;
  const { total, correctCount, pct, passed, byDomain, elapsedTxt, wrong } = lastResult;
  const domainName = (d, n) => t(`quiz.filter_${d}`, d).replace(`Domínio ${n} · `, '').replace(`Domain ${n} · `, '');

  const resultsEl = document.getElementById('quiz-results');
  resultsEl.style.display = 'block';
  resultsEl.innerHTML = `
    <div class="quiz-results-hero">
      <div class="quiz-results-detail">${t('quiz.results_score', 'Pontuação')}</div>
      <div class="quiz-results-score ${passed ? 'pass' : 'fail'}">${pct}%</div>
      <div class="quiz-results-detail">
        ${t('quiz.results_correct', 'Você acertou')} <strong>${correctCount}</strong>
        ${t('quiz.results_of', 'de')} <strong>${total}</strong> ${t('quiz.results_questions', 'questões')}
      </div>
      <div class="quiz-results-verdict">
        ${passed ? t('quiz.results_pass', 'Aprovado (≥ 70%)') : t('quiz.results_fail', 'Ainda não está pronto.')}
      </div>
      <div class="quiz-results-detail" style="margin-top:14px">
        ${t('quiz.results_time', 'Tempo usado')}: <strong>${elapsedTxt}</strong>
      </div>
    </div>

    <div class="quiz-panel">
      <div class="quiz-panel-title">${t('quiz.results_by_domain', 'Acertos por domínio')}</div>
      <div class="quiz-results-by-domain">
        ${['d1', 'd2', 'd3'].map((d, i) => `
        <div class="quiz-domain-card ${d}">
          <div class="quiz-domain-card-title">D${i + 1} · ${domainName(d, i + 1)}</div>
          <div class="quiz-domain-card-value">${byDomain[d].correct}/${byDomain[d].total}</div>
        </div>`).join('')}
      </div>

      <div style="margin-top:20px;display:flex;gap:12px;justify-content:flex-end;flex-wrap:wrap">
        <button class="quiz-btn quiz-btn-secondary" id="btn-back-setup">${t('quiz.restart', 'Voltar')}</button>
        <button class="quiz-btn quiz-btn-primary" id="btn-retry">${t('quiz.results_retry', 'Tentar novamente')}</button>
      </div>
    </div>

    <div class="quiz-panel quiz-review">
      <div class="quiz-panel-title">${t('quiz.results_wrong_title', 'Questões erradas')} (${wrong.length})</div>
      ${wrong.length
        ? `<p class="quiz-review-hint">${t('quiz.results_wrong_hint', '')}</p>${wrong.map(reviewCardHTML).join('')}`
        : `<p class="quiz-review-empty">${t('quiz.results_no_wrong', 'Nenhum erro neste simulado. Parabéns!')}</p>`}
    </div>
  `;

  document.getElementById('btn-back-setup').addEventListener('click', backToSetup);
  document.getElementById('btn-retry').addEventListener('click', () => {
    backToSetup();
    setTimeout(startQuiz, 100);
  });
}

// ============ LISTAS (erradas / marcadas) ============

function openList(kind) {
  listView = kind;
  renderList();
  show('quiz-list', true);
  scrollToEl('quiz-list');
}

function closeList() {
  listView = null;
  show('quiz-list', false);
}

function renderList() {
  const el = document.getElementById('quiz-list');
  if (!el || !listView) return;

  const ids = listView === 'wrong' ? store.getWrongIds() : store.getBookmarkedIds();
  const items = allQuestions.filter(q => ids.has(q.id));
  const title = listView === 'wrong'
    ? t('quiz.list_wrong_title', 'Questões que você errou')
    : t('quiz.list_bookmarked_title', 'Questões marcadas para revisar');
  const hint = listView === 'wrong'
    ? t('quiz.list_wrong_hint', 'Mostra a sua última resposta. Ao acertar a questão de novo, ela sai desta lista.')
    : t('quiz.list_bookmarked_hint', 'Questões que você marcou com ☆. Clique em ★ para desmarcar.');
  const empty = listView === 'wrong'
    ? t('quiz.list_wrong_empty', 'Nenhuma questão errada no momento.')
    : t('quiz.list_bookmarked_empty', 'Nenhuma questão marcada. Use ☆ “Marcar para revisar” em qualquer questão.');

  const cards = items.map(q => {
    const e = store.getEntry(q.id);
    const extra = e
      ? `<span class="quiz-review-attempts">${t('quiz.list_attempts', 'Tentativas')}: ${e.attempts} · ${t('quiz.list_corrects', 'acertos')}: ${e.corrects}</span>`
      : '';
    return reviewCardHTML({ q, selected: e?.last?.selected || [], extra });
  }).join('');

  el.innerHTML = `
    <div class="quiz-panel quiz-review">
      <div class="quiz-list-head">
        <div class="quiz-panel-title">${title} (${items.length})</div>
        <button type="button" class="quiz-btn quiz-btn-secondary" id="btn-list-close">${t('quiz.list_close', 'Fechar')}</button>
      </div>
      ${items.length ? `<p class="quiz-review-hint">${hint}</p>${cards}` : `<p class="quiz-review-empty">${empty}</p>`}
    </div>
  `;
  document.getElementById('btn-list-close').addEventListener('click', closeList);
}

// ============ FLOW ============

function startQuiz() {
  const modeInput = document.querySelector('input[name="quiz-mode"]:checked');
  mode = modeInput ? modeInput.value : 'study';
  const filterSel = document.getElementById('quiz-filter');
  filter = filterSel ? filterSel.value : 'all';

  let pool = getPool();
  if (pool.length === 0) {
    alert(mode === 'review'
      ? t('quiz.review_empty', 'Nenhuma questão errada ou marcada para revisar.')
      : t('quiz.no_questions', 'Sem questões para o filtro.'));
    return;
  }

  pool = shuffle(pool);
  currentSet = mode === 'exam' ? pool.slice(0, Math.min(EXAM_QUESTIONS, pool.length)) : pool;
  currentIdx = 0;
  answers = {};

  closeList();
  show('quiz-setup', false);
  show('quiz-active', true);
  show('quiz-results', false);

  if (mode === 'exam') {
    startTimer();
  } else {
    document.getElementById('quiz-timer').style.display = 'none';
  }

  renderQuestion();
}

function backToSetup() {
  if (timerInterval) clearInterval(timerInterval);
  show('quiz-setup', true);
  show('quiz-active', false);
  show('quiz-results', false);
  refreshStats();
  updateFilterCount();
}

// ============ INIT ============

export async function initQuiz() {
  await loadI18n('az900');
  const mount = document.getElementById('quiz-lang-mount');
  if (mount) {
    mountLangSelector(mount, 'az900', () => {
      const active = document.getElementById('quiz-active');
      if (active && active.style.display !== 'none' && currentSet[currentIdx]) {
        renderQuestion();
      }
      const results = document.getElementById('quiz-results');
      if (results && results.style.display !== 'none') renderResults();
      if (listView) renderList();
      refreshStats();
      updateFilterCount();
    });
  }

  // Carrega questões e progresso em paralelo
  const [questions] = await Promise.all([
    fetch('data/az900-questions.json')
      .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })
      .then(data => data.questions || [])
      .catch(err => { console.error('Falha ao carregar banco de questões:', err); return []; }),
    store.loadStore(),
  ]);
  allQuestions = questions;
  validIds = new Set(allQuestions.map(q => q.id));

  refreshStats();
  updateFilterCount();

  // Eventos
  document.getElementById('quiz-start')?.addEventListener('click', startQuiz);
  document.getElementById('quiz-filter')?.addEventListener('change', () => {
    filter = document.getElementById('quiz-filter').value;
    updateFilterCount();
  });
  document.getElementById('stat-card-wrong')?.addEventListener('click', () => openList('wrong'));
  document.getElementById('stat-card-bookmarked')?.addEventListener('click', () => openList('bookmarked'));
  document.querySelector('.quiz-page')?.addEventListener('click', onBookmarkClick);

  // Radios visualmente refletindo seleção + contagem por modo
  const syncRadios = () => {
    document.querySelectorAll('.quiz-radio').forEach(label => {
      const inp = label.querySelector('input');
      label.classList.toggle('checked', inp && inp.checked);
    });
    mode = document.querySelector('input[name="quiz-mode"]:checked')?.value || 'study';
    updateFilterCount();
  };
  document.querySelectorAll('input[name="quiz-mode"]').forEach(r => r.addEventListener('change', syncRadios));
  syncRadios();
}
